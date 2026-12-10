// Tracks one linked session's current turn from SessionEvents and produces the
// TurnCardModel rendered into the Feishu card. Pure state machine: no I/O.
import type { AssistantDeltaEvent, AssistantMessage, SessionEvent, SessionSummary, UiRequest } from "../shared/protocol.ts";
import { applyAssistantDelta, expectedFailureNote, isRecord, messageText, toolCallLabel, type JsonRecord } from "../shared/messages.ts";
import type { ToolLine, TurnCardModel } from "./card.ts";

export interface TurnUpdate {
	changed: boolean;
	/** A new turn began: the bridge starts a fresh card. */
	turnStarted: boolean;
	/** The turn reached its terminal event: flush the final card now. */
	turnEnded: boolean;
}

const NO_UPDATE: TurnUpdate = { changed: false, turnStarted: false, turnEnded: false };

export class TurnTracker {
	private open = false;
	/** True once there is anything worth showing (turn or pending UI). */
	private active = false;
	private prompt = "";
	private finalText = "";
	private streaming: AssistantMessage | null = null;
	private tools: ToolLine[] = [];
	private pendingUi: UiRequest[] = [];
	private outcome: "completed" | "aborted" | "error" | null = null;
	private title: string;
	private modelName?: string;
	private contextPercent?: number;
	note?: string;

	constructor(summary: SessionSummary) {
		this.title = summary.title;
		this.modelName = summary.model ? summary.model.id : undefined;
		this.contextPercent = summary.contextPercent;
	}

	get hasOpenTurn(): boolean {
		return this.open;
	}

	get shouldDisplay(): boolean {
		return this.active;
	}

	get pending(): readonly UiRequest[] {
		return this.pendingUi;
	}

	pendingById(id: string): UiRequest | undefined {
		return this.pendingUi.find((u) => u.id === id);
	}

	private startTurn(): void {
		this.open = true;
		this.active = true;
		this.prompt = "";
		this.finalText = "";
		this.streaming = null;
		this.tools = [];
		this.outcome = null;
		this.note = undefined;
	}

	handle(event: SessionEvent): TurnUpdate {
		switch (event.kind) {
			case "omp":
				return this.handleFrame(event.frame);
			case "message": {
				const message = event.message.message;
				if (message.role === "user") {
					const started = !this.open;
					if (started) this.startTurn();
					if (message.attribution === undefined || message.attribution === "user") {
						const text = messageText(message);
						this.prompt = this.prompt ? `${this.prompt}\n${text}` : text;
					}
					return { changed: true, turnStarted: started, turnEnded: false };
				}
				if (message.role === "assistant") {
					const text = messageText(message);
					if (text) this.finalText = this.finalText ? `${this.finalText}\n\n${text}` : text;
					this.streaming = null;
					return { changed: true, turnStarted: false, turnEnded: false };
				}
				if (message.role === "toolResult" && typeof message.toolCallId === "string") {
					return this.markTool(message.toolCallId, message.isError === true, typeof message.toolName === "string" ? message.toolName : "", messageText(message));
				}
				return NO_UPDATE;
			}
			case "state": {
				const state = event.state;
				const modelName = state.model ? (typeof state.model.name === "string" && state.model.name ? state.model.name : state.model.id) : this.modelName;
				const percent = state.contextUsage ? state.contextUsage.percent : this.contextPercent;
				const changed = modelName !== this.modelName || percent !== this.contextPercent;
				this.modelName = modelName;
				this.contextPercent = percent;
				return { changed, turnStarted: false, turnEnded: false };
			}
			case "summary": {
				const summary = event.summary;
				const changed = summary.title !== this.title || (summary.contextPercent !== undefined && summary.contextPercent !== this.contextPercent);
				this.title = summary.title;
				if (summary.contextPercent !== undefined) this.contextPercent = summary.contextPercent;
				return { changed, turnStarted: false, turnEnded: false };
			}
			case "ui_pending": {
				this.pendingUi = event.pendingUi;
				if (this.pendingUi.length > 0) this.active = true;
				return { changed: true, turnStarted: false, turnEnded: false };
			}
			case "reset": {
				const ended = this.open;
				this.open = false;
				const hadPendingUi = this.pendingUi.length > 0;
				this.pendingUi = [];
				if (ended) {
					this.foldStreaming();
					for (const tool of this.tools) if (tool.state === "running") tool.state = "error";
					if (!this.outcome) this.outcome = "error";
				}
				return { changed: ended || hadPendingUi, turnStarted: false, turnEnded: ended };
			}
			default:
				return NO_UPDATE;
		}
	}

	private handleFrame(frame: JsonRecord & { type: string }): TurnUpdate {
		switch (frame.type) {
			case "agent_start": {
				const started = !this.open;
				if (started) this.startTurn();
				return { changed: true, turnStarted: started, turnEnded: false };
			}
			case "message_update": {
				const ev = frame.assistantMessageEvent;
				if (!isRecord(ev) || typeof ev.type !== "string") return NO_UPDATE;
				// omp wire boundary: delta events are open records (AssistantDeltaEvent's catch-all member).
				const delta = ev as AssistantDeltaEvent;
				const base: AssistantMessage = this.streaming ?? { role: "assistant", content: [] };
				this.streaming = applyAssistantDelta(base, delta);
				return { changed: true, turnStarted: false, turnEnded: false };
			}
			case "tool_execution_start": {
				if (typeof frame.toolCallId !== "string" || typeof frame.toolName !== "string") return NO_UPDATE;
				this.tools.push({ toolCallId: frame.toolCallId, label: toolCallLabel(frame.toolName, frame.args), state: "running" });
				return { changed: true, turnStarted: false, turnEnded: false };
			}
			case "tool_execution_end": {
				if (typeof frame.toolCallId !== "string") return NO_UPDATE;
				const result = isRecord(frame.result) ? frame.result : {};
				const isError = frame.isError === true || result.isError === true;
				const toolName = typeof frame.toolName === "string" ? frame.toolName : "";
				return this.markTool(frame.toolCallId, isError, toolName, messageText({ role: "toolResult", content: result.content }));
			}
			case "agent_end": {
				if ((frame.yielded ?? frame.isTerminal) === false || !this.open) return NO_UPDATE;
				this.open = false;
				this.foldStreaming();
				if (!this.outcome) this.outcome = "completed";
				return { changed: true, turnStarted: false, turnEnded: true };
			}
			case "prompt_result": {
				// Local commands or a concurrently admitted prompt can finish inside another run.
				if (this.open || frame.agentInvoked === false) return NO_UPDATE;
				const status = typeof frame.status === "string" ? frame.status : "completed";
				this.outcome = status === "aborted" ? "aborted" : status === "error" ? "error" : "completed";
				if (this.outcome === "error" && isRecord(frame.error) && typeof frame.error.message === "string") this.note = frame.error.message;
				return { changed: true, turnStarted: false, turnEnded: false };
			}
			default:
				return NO_UPDATE;
		}
	}

	/** Keeps text already streamed when the turn closes without a final `message` event. */
	private foldStreaming(): void {
		if (!this.streaming) return;
		const text = messageText(this.streaming);
		if (text) this.finalText = this.finalText ? `${this.finalText}\n\n${text}` : text;
		this.streaming = null;
	}

	/** Drops previous-turn card content once its final card has been retired. */
	clearDisplay(): void {
		this.active = false;
		this.prompt = "";
		this.finalText = "";
		this.streaming = null;
		this.tools = [];
		this.pendingUi = [];
		this.outcome = null;
		this.note = undefined;
	}

	private markTool(toolCallId: string, isError: boolean, toolName: string, text: string): TurnUpdate {
		const tool = this.tools.find((t) => t.toolCallId === toolCallId);
		if (!tool || tool.state !== "running") return NO_UPDATE;
		const note = isError ? expectedFailureNote(toolName, text) : undefined;
		tool.state = !isError ? "ok" : note ? "soft" : "error";
		if (note) tool.note = note;
		return { changed: true, turnStarted: false, turnEnded: false };
	}

	model(webUrl?: string): TurnCardModel {
		let reply = this.finalText;
		if (this.streaming) {
			const streamText = messageText(this.streaming);
			if (streamText) reply = reply ? `${reply}\n\n${streamText}` : streamText;
		}
		const running = this.open;
		const status = this.pendingUi.length > 0 ? "waiting" : running ? "running" : (this.outcome ?? "idle");
		return {
			title: this.title,
			status,
			prompt: this.prompt,
			reply,
			tools: this.tools,
			model: this.modelName,
			contextPercent: this.contextPercent,
			running,
			pendingUi: [...this.pendingUi],
			webUrl,
			note: this.note,
		};
	}
}
