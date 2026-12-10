// Transcript item renderers: user, assistant markdown, thinking, tool groups, dividers.
import { useState } from "preact/hooks";
import type { ContentBlock, UserMessage } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useClock } from "../lib/hooks.ts";
import { fmtDuration } from "../lib/time.ts";
import { toolResultText, type ToolRow, type TranscriptItem } from "../lib/transcript.ts";
import { Md } from "./markdown.tsx";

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

function ToolRowView({ row }: { row: ToolRow }) {
	const [open, setOpen] = useState(false);
	const resultText = open ? toolResultText(row) : "";
	return (
		<div class={`tool-row tr-${row.status}`}>
			<button class="tool-head" onClick={() => setOpen(v => !v)} title={row.name}>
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
					<div class="tool-section">args</div>
					<pre class="tool-pre">{argsPreview(row.args)}</pre>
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
				<ToolRowView key={row.key} row={row} />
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
				<div class={`msg-assistant ${item.streaming ? "streaming" : ""}`}>
					<Md text={item.text} cwd={cwd} />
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
