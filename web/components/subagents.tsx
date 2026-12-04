// Subagents drawer: list, transcript (read-only), steer, cancel.
import { useEffect, useState } from "preact/hooks";
import type { DisplayMessage, SessionSnapshot, SubagentInfo } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { app } from "../lib/store.ts";
import { buildTranscript } from "../lib/transcript.ts";
import { TranscriptItemView } from "./messages.tsx";

function subagentLabel(info: SubagentInfo): string {
	for (const key of ["name", "task", "title", "kind", "agent"]) {
		const value = info[key];
		if (typeof value === "string" && value) return value.length > 60 ? `${value.slice(0, 57)}…` : value;
	}
	return info.id;
}

function SubagentTranscript({ sessionId, subagentId, cwd }: { sessionId: string; subagentId: string; cwd: string }) {
	const [messages, setMessages] = useState<DisplayMessage[] | null>(null);
	const [error, setError] = useState("");

	useEffect(() => {
		let cancelled = false;
		setMessages(null);
		setError("");
		app
			.cmd({ type: "subagent_messages", subagentId }, sessionId)
			.then(data => {
				if (cancelled || !isRecord(data)) return;
				const list = Array.isArray(data.messages) ? data.messages : [];
				setMessages(
					list
						.filter(isRecord)
						.filter(m => typeof m.role === "string")
						.map((message, index) => ({ index, message }) as DisplayMessage),
				);
			})
			.catch(err => !cancelled && setError(err instanceof Error ? err.message : String(err)));
		return () => {
			cancelled = true;
		};
	}, [sessionId, subagentId]);

	if (error) return <div class="form-error">{error}</div>;
	if (!messages) {
		return (
			<div class="drawer-loading">
				<span class="spinner" />
			</div>
		);
	}
	const items = buildTranscript({ messages });
	return (
		<div class="subagent-transcript">
			{items.map(item => (
				<TranscriptItemView key={item.key} item={item} cwd={cwd} />
			))}
			{items.length === 0 && <div class="empty-note">No messages yet.</div>}
		</div>
	);
}

export function SubagentsDrawer({ snapshot }: { snapshot: SessionSnapshot }) {
	const selectedId = app.subagentDrawer || snapshot.subagents[0]?.id || "";
	const selected = snapshot.subagents.find(s => s.id === selectedId);
	const [steer, setSteer] = useState("");

	const close = () => {
		app.subagentDrawer = null;
		app.touch();
	};

	const sendSteer = () => {
		const message = steer.trim();
		if (!message || !selected) return;
		setSteer("");
		app.run({ type: "steer_subagent", subagentId: selected.id, message });
	};

	return (
		<div class="drawer-overlay" onClick={e => e.target === e.currentTarget && close()}>
			<div class="drawer">
				<div class="drawer-head">
					<span class="drawer-title">subagents</span>
					<button class="btn-ghost" onClick={close}>
						×
					</button>
				</div>
				<div class="drawer-tabs">
					{snapshot.subagents.map(info => (
						<button
							key={info.id}
							class={`drawer-tab ${info.id === selectedId ? "active" : ""} sa-${info.status}`}
							onClick={() => ((app.subagentDrawer = info.id), app.touch())}
						>
							<span class={`dot sa-dot-${info.status}`} />
							{subagentLabel(info)}
						</button>
					))}
				</div>
				{selected ? (
					<>
						<div class="drawer-meta">
							<span class={`status-pill st-${selected.status === "running" ? "running" : "idle"}`}>{selected.status}</span>
							{(selected.status === "running" || selected.status === "idle" || selected.status === "parked") && (
								<button class="btn-danger" onClick={() => app.run({ type: "cancel_subagent", subagentId: selected.id })}>
									cancel
								</button>
							)}
						</div>
						<SubagentTranscript sessionId={snapshot.summary.id} subagentId={selected.id} cwd={snapshot.summary.cwd} />
						<div class="drawer-steer">
							<input
								value={steer}
								placeholder="Steer this subagent…"
								onInput={e => setSteer((e.target as HTMLInputElement).value)}
								onKeyDown={e => e.key === "Enter" && sendSteer()}
							/>
							<button class="btn-primary" onClick={sendSteer}>
								send
							</button>
						</div>
					</>
				) : (
					<div class="empty-note">No subagents.</div>
				)}
			</div>
		</div>
	);
}
