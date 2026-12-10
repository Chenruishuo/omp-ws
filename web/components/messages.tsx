// Transcript item renderers: user, assistant markdown, thinking, tool groups, dividers.
import { useEffect, useState } from "preact/hooks";
import type { ContentBlock, ToolResultMessage, UserMessage } from "../../src/shared/protocol.ts";
import { isRecord, messageText } from "../../src/shared/messages.ts";
import { useClock } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { fmtDuration } from "../lib/time.ts";
import { toolResultText, type ToolRow, type TranscriptItem } from "../lib/transcript.ts";
import { CopyButton, Md } from "./markdown.tsx";

function UserBubble({ message, cwd }: { message: UserMessage; cwd: string }) {
	const blocks: ContentBlock[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
	const agentSent = message.attribution !== undefined && message.attribution !== "user";
	return (
		<div class={`msg-user ${agentSent ? "attributed" : ""}`}>
			{agentSent && <div class="attribution">{String(message.attribution)}</div>}
			{blocks.map((block, i) => {
				if (block.type === "text" && typeof block.text === "string") {
					return (
						<div key={i} class="user-text">
							{block.text}
						</div>
					);
				}
				if (block.type === "image" && typeof block.data === "string") {
					return <img key={i} class="user-thumb" src={`data:${String(block.mimeType ?? "image/png")};base64,${block.data}`} alt="attachment" />;
				}
				return null;
			})}
		</div>
	);
}

function argsPreview(args: unknown): string {
	if (!isRecord(args)) return String(args ?? "");
	try {
		return JSON.stringify(args, null, 2);
	} catch {
		return "";
	}
}

function ToolElapsed({ startedAt }: { startedAt: number }) {
	const now = useClock(1000);
	return <span class="tool-elapsed">{fmtDuration(now - startedAt)}</span>;
}

type ToolDetail = { loading: boolean; error?: string; args?: unknown; result?: ToolResultMessage };

function ToolRowView({ row }: { row: ToolRow }) {
	const [open, setOpen] = useState(false);
	const [detail, setDetail] = useState<ToolDetail>({ loading: false });
	// The transcript wire cuts long arguments and output. Fetch what is still cut while the row is open,
	// including a cut result that lands after the row was opened on a running call.
	const missing = (!!row.argsElided && detail.args === undefined) || (!!row.result?.elided && !detail.result);
	useEffect(() => {
		// A preview is the last visit's transcript, not the server's current one: show only what it holds.
		if (!open || !missing || detail.loading || detail.error !== undefined || !app.snapshot) return;
		setDetail(d => ({ ...d, loading: true }));
		const wantArgs = !!row.argsElided, wantResult = !!row.result?.elided;
		app.cmd({ type: "tool_detail", toolCallId: row.toolCallId }).then(
			data => setDetail(d => {
				const args = isRecord(data) && data.args !== undefined ? data.args : d.args;
				const result = isRecord(data) && isRecord(data.result) ? data.result as ToolResultMessage : d.result;
				// An answer without the cut part would otherwise be requested again on every render.
				const short = (wantArgs && args === undefined) || (wantResult && !result);
				return { loading: false, args, result, ...(short ? { error: "the server no longer has this call" } : {}) };
			}),
			(err: unknown) => setDetail(d => ({ ...d, loading: false, error: err instanceof Error ? err.message : String(err) })),
		);
	}, [open, missing, detail.loading, detail.error]);
	const toggle = () => {
		if (!open && detail.error !== undefined) setDetail(d => ({ ...d, error: undefined })); // reopening retries
		setOpen(v => !v);
	};
	const resultText = !open ? "" : detail.result ? messageText(detail.result) : toolResultText(row);
	return (
		<div class={`tool-row tr-${row.status}`}>
			<button class="tool-head" onClick={toggle} title={row.name}>
				<span class="tool-ind">
					{row.status === "running" ? <span class="spinner" /> : row.status === "ok" ? "✓" : row.status === "error" ? "✗" : row.status === "soft" ? "!" : "·"}
				</span>
				<span class="tool-label">{row.label}</span>
				{row.note && <span class="tool-note">{row.note}</span>}
				{row.status === "running" && row.startedAt !== undefined && <ToolElapsed startedAt={row.startedAt} />}
				<span class="tool-caret">{open ? "▾" : "▸"}</span>
			</button>
			{open && (
				<div class="tool-detail">
					{detail.loading && <div class="tool-section">loading full call…</div>}
					{detail.error !== undefined && <div class="tool-section">full call unavailable: {detail.error}</div>}
					<div class="tool-section">args</div>
					<pre class="tool-pre">{argsPreview(detail.args ?? row.args)}</pre>
					{(row.result || row.partial !== undefined) && (
						<>
							<div class="tool-section">{row.result ? "result" : "partial"}</div>
							<pre class="tool-pre">{resultText || "(empty)"}</pre>
						</>
					)}
				</div>
			)}
		</div>
	);
}

function ToolGroup({ rows }: { rows: ToolRow[] }) {
	const [expanded, setExpanded] = useState(false);
	const collapsible = rows.length > 4;
	const shown = collapsible && !expanded ? rows.slice(-3) : rows;
	return (
		<div class="tool-group">
			{collapsible && (
				<button class="tool-group-toggle" onClick={() => setExpanded(v => !v)}>
					{expanded ? "▾" : "▸"} {rows.length} tool calls
				</button>
			)}
			{shown.map(row => (
				<ToolRowView key={`${row.key}:${row.toolCallId}`} row={row} />
			))}
		</div>
	);
}

function ThinkingBlock({ text, streaming }: { text: string; streaming: boolean }) {
	const [open, setOpen] = useState(false);
	return (
		<div class={`thinking ${streaming ? "streaming" : ""}`}>
			<button class="thinking-head" onClick={() => setOpen(v => !v)}>
				{open ? "▾" : "▸"} thinking{streaming ? "…" : ""}
				<span class="thinking-len">{text.length > 600 ? ` · ${(text.length / 1000).toFixed(1)}k chars` : ""}</span>
			</button>
			{open && <pre class="thinking-body">{text}</pre>}
		</div>
	);
}

function Divider({ role, text }: { role: string; text: string }) {
	const [open, setOpen] = useState(false);
	const label = role.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
	return (
		<div class="divider-item">
			<button class="divider-head" onClick={() => text && setOpen(v => !v)} disabled={!text}>
				<span class="divider-line" />
				<span class="divider-role">
					{text ? `${open ? "▾ " : "▸ "}` : ""}
					{label}
				</span>
				<span class="divider-line" />
			</button>
			{open && text && <pre class="divider-body">{text}</pre>}
		</div>
	);
}

export function TranscriptItemView({ item, cwd }: { item: TranscriptItem; cwd: string }) {
	switch (item.kind) {
		case "user":
			return <UserBubble message={item.message} cwd={cwd} />;
		case "text":
			return (
				<div class={`msg-assistant ${item.streaming ? "streaming" : ""}`} data-copy-scope>
					<Md text={item.text} cwd={cwd} streaming={item.streaming} />
					{!item.streaming && <CopyButton text={item.text} />}
				</div>
			);
		case "thinking":
			return <ThinkingBlock text={item.text} streaming={item.streaming} />;
		case "image":
			return <img class="user-thumb" src={item.src} alt="Assistant image" />;
		case "tools":
			return <ToolGroup rows={item.rows} />;
		case "error":
			return <div class="msg-error">⚠ {item.message}</div>;
		case "divider":
			return <Divider role={item.role} text={item.text} />;
	}
}
