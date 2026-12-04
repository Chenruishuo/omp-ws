// LarkTransport: the thin seam between the bridge and @larksuiteoapi/node-sdk.
// Tests inject a fake; the real implementation uses a WSClient long connection
// (no public callback URL) with an EventDispatcher for `im.message.receive_v1`
// and `card.action.trigger`. Card-action replies (toast + optional raw card)
// travel back over the same WebSocket: the WSClient serializes the handler's
// return value into the frame response payload.
import * as lark from "@larksuiteoapi/node-sdk";
import type { ImageContent } from "../shared/protocol.ts";
import { isRecord, type JsonRecord } from "../shared/messages.ts";
import type { FeishuConfig, FeishuLog } from "./config.ts";

export interface FeishuIncomingMessage {
	messageId: string;
	chatId: string;
	chatType?: string;
	/** `open_id` of the sender, when present. */
	senderId?: string;
	/** `user` for humans; bot/app messages carry other types and are ignored. */
	senderType?: string;
	messageType: string;
	/** Raw JSON string of the message content (Feishu wire format). */
	content: string;
}

export interface FeishuCardAction {
	messageId?: string;
	chatId?: string;
	operatorId?: string;
	tag?: string;
	/** `name` of the button inside a form container. */
	name?: string;
	/** Developer-defined `action.value` bound to the pressed element. */
	value: JsonRecord;
	/** `action.form_value` for form-container submits, keyed by element name. */
	formValue?: JsonRecord;
}

export interface CardActionReply {
	toast?: { type: "info" | "success" | "warning" | "error"; content: string };
	/** Raw card JSON to replace the card with (card.action.trigger `card: {type:"raw", data}`). */
	card?: JsonRecord;
}

export interface TransportHandlers {
	onMessage(msg: FeishuIncomingMessage): Promise<void>;
	onCardAction(action: FeishuCardAction): Promise<CardActionReply | undefined>;
}

export interface LarkTransport {
	start(handlers: TransportHandlers): Promise<void>;
	stop(): Promise<void>;
	/** Sends an interactive card to a chat; resolves with the new message id. */
	sendCard(chatId: string, card: JsonRecord): Promise<string>;
	/** Patches a previously sent interactive card (`im.v1.message.patch`). */
	patchCard(messageId: string, card: JsonRecord): Promise<void>;
	sendText(chatId: string, text: string): Promise<void>;
	/** Downloads an image attached to a message via the message resource API. */
	downloadImage(messageId: string, fileKey: string): Promise<ImageContent>;
}

function str(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function apiError(what: string, code: unknown, msg: unknown): Error {
	return new Error(`feishu ${what} failed: code ${typeof code === "number" ? code : "?"} ${typeof msg === "string" ? msg : ""}`.trim());
}

/** Workspace per-image memory budget, independent of Feishu's endpoint-specific limits. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** Returns the MIME type from the file's magic bytes; null when it is not a supported image. */
export function sniffImageMime(bytes: Buffer): string | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 6 && (bytes.subarray(0, 6).equals(Buffer.from("GIF87a")) || bytes.subarray(0, 6).equals(Buffer.from("GIF89a")))) return "image/gif";
	if (bytes.length >= 12 && bytes.subarray(0, 4).equals(Buffer.from("RIFF")) && bytes.subarray(8, 12).equals(Buffer.from("WEBP"))) return "image/webp";
	if (bytes.length >= 14 && bytes.readUInt16BE(0) === 0x424d) return "image/bmp";
	if (bytes.length >= 6 && bytes.readUInt32BE(0) === 0x00000100 && bytes.readUInt16LE(4) > 0) return "image/x-icon";
	if (bytes.length >= 8 && (bytes.readUInt32BE(0) === 0x49492a00 || bytes.readUInt32BE(0) === 0x4d4d002a)) return "image/tiff";
	if (bytes.length >= 16 && bytes.toString("latin1", 4, 8) === "ftyp") {
		const end = bytes.readUInt32BE(0);
		if (end < 16 || end > bytes.length || end % 4 !== 0) return null;
		let heic = false, heif = false;
		for (let pos = 8; pos < end; pos += 4) {
			if (pos === 12) continue; // minor version is not a brand
			const brand = bytes.toString("latin1", pos, pos + 4);
			if (brand === "avif" || brand === "avis") return "image/avif";
			if (/^hei[cx]$/.test(brand)) heic = true;
			if (brand === "mif1") heif = true;
		}
		if (heic) return "image/heic";
		if (heif) return "image/heif";
	}
	return null;
}

export function createLarkTransport(config: FeishuConfig, log: FeishuLog): LarkTransport {
	const domain = config.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu;
	// The SDK logs raw Axios errors (including request bodies) on token and API failures.
	// Emit operation-level diagnostics in the bridge; never pass SDK objects to the logger.
	const logger = { error: () => log("error", "feishu: SDK request failed"), warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} };
	const client = new lark.Client({
		appId: config.appId,
		appSecret: config.appSecret,
		domain,
		logger,
		loggerLevel: lark.LoggerLevel.error,
	});
	let wsClient: lark.WSClient | null = null;

	return {
		async start(handlers: TransportHandlers): Promise<void> {
			const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register<{
				"card.action.trigger": (data: unknown) => Promise<unknown>;
			}>({
				"im.message.receive_v1": async (data) => {
					const msg: FeishuIncomingMessage = {
						messageId: data.message.message_id,
						chatId: data.message.chat_id,
						chatType: data.message.chat_type,
						senderId: str(data.sender.sender_id?.open_id),
						senderType: data.sender.sender_type,
						messageType: data.message.message_type,
						content: data.message.content,
					};
					try {
						await handlers.onMessage(msg);
					} catch (err) {
						log("error", `feishu: message handler failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				},
				"card.action.trigger": async (data: unknown) => {
					if (!isRecord(data)) return undefined;
					const context = isRecord(data.context) ? data.context : {};
					const operator = isRecord(data.operator) ? data.operator : {};
					const rawAction = isRecord(data.action) ? data.action : {};
					const action: FeishuCardAction = {
						messageId: str(context.open_message_id) ?? str(data.open_message_id),
						chatId: str(context.open_chat_id) ?? str(data.open_chat_id),
						operatorId: str(operator.open_id),
						tag: str(rawAction.tag),
						name: str(rawAction.name),
						value: isRecord(rawAction.value) ? rawAction.value : {},
						formValue: isRecord(rawAction.form_value) ? rawAction.form_value : undefined,
					};
					try {
						const reply = await handlers.onCardAction(action);
						if (!reply) return undefined;
						const out: JsonRecord = {};
						if (reply.toast) out.toast = reply.toast;
						if (reply.card) out.card = { type: "raw", data: reply.card };
						return out;
					} catch (err) {
						log("error", `feishu: card action handler failed: ${err instanceof Error ? err.message : String(err)}`);
						return { toast: { type: "error", content: "omp-ws: action failed" } };
					}
				},
			});
			wsClient = new lark.WSClient({
				appId: config.appId,
				appSecret: config.appSecret,
				domain,
				logger,
				loggerLevel: lark.LoggerLevel.error,
				autoReconnect: true,
				onReady: () => log("info", "feishu: long connection established"),
				onError: (err) => log("error", `feishu: long connection failed: ${err.message}`),
				onReconnecting: () => log("warn", "feishu: long connection lost, reconnecting"),
				onReconnected: () => log("info", "feishu: long connection re-established"),
			});
			await wsClient.start({ eventDispatcher: dispatcher });
		},

		async stop(): Promise<void> {
			wsClient?.close();
			wsClient = null;
		},

		async sendCard(chatId: string, card: JsonRecord): Promise<string> {
			const res = await client.im.v1.message.create({
				params: { receive_id_type: "chat_id" },
				data: { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
			});
			if (res?.code !== 0 || !res.data?.message_id) throw apiError("send card", res?.code, res?.msg);
			return res.data.message_id;
		},

		async patchCard(messageId: string, card: JsonRecord): Promise<void> {
			const res = await client.im.v1.message.patch({
				path: { message_id: messageId },
				data: { content: JSON.stringify(card) },
			});
			if (res?.code !== 0) throw apiError("patch card", res?.code, res?.msg);
		},

		async sendText(chatId: string, text: string): Promise<void> {
			const res = await client.im.v1.message.create({
				params: { receive_id_type: "chat_id" },
				data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
			});
			if (res?.code !== 0) throw apiError("send text", res?.code, res?.msg);
		},

		async downloadImage(messageId: string, fileKey: string): Promise<ImageContent> {
			const res = await client.im.v1.messageResource.get({
				params: { type: "image" },
				path: { message_id: messageId, file_key: fileKey },
			});
			const chunks: Buffer[] = [];
			let received = 0;
			for await (const chunk of res.getReadableStream()) {
				const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
				received += buf.byteLength;
				if (received > MAX_IMAGE_BYTES) throw new Error(`image ${fileKey} exceeds ${MAX_IMAGE_BYTES} bytes`);
				chunks.push(buf);
			}
			const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, received);
			const mimeType = sniffImageMime(bytes);
			if (mimeType === null) throw new Error(`downloaded resource ${fileKey} is not a supported image`);
			return { type: "image", mimeType, data: bytes.toString("base64") };
		},
	};
}
