// Composer: autosize, Enter/Shift+Enter, steer vs queue, Esc abort+restore,
// image paste/drag, slash completion, queue chips.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ImageContent, SessionSnapshot, SlashCommandInfo } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";
import { RewindDialog } from "./rewind-dialog.tsx";

const sessionSelectors: SlashCommandInfo[] = [
	{ name: "branch", description: "Rewind the conversation; keep the original and files" },
	{ name: "rewind", description: "Rewind the conversation (alias of /branch)" },
	{ name: "new", description: "Open the new session dialog" },
	{ name: "resume", description: "Choose a past conversation to resume" },
];

/** Advertised RPC commands and their aliases take precedence over our TUI-only selectors. */
function slashCatalog(commands: SlashCommandInfo[]) {
	const names = new Map<string, SlashCommandInfo>();
	for (const cmd of commands) names.set(cmd.name.toLowerCase(), cmd);
	for (const cmd of commands) {
		for (const alias of cmd.aliases ?? []) {
			if (!names.has(alias.toLowerCase())) names.set(alias.toLowerCase(), { ...cmd, name: alias });
		}
	}
	for (const cmd of sessionSelectors) if (!names.has(cmd.name)) names.set(cmd.name, cmd);
	return names;
}

interface RestoredQueue {
	steering?: { text: string; images?: ImageContent[] }[];
	followUp?: { text: string; images?: ImageContent[] }[];
	imagesDropped?: boolean;
	truncated?: boolean;
}

function readImageFile(file: File): Promise<ImageContent | null> {
	if (!file.type.startsWith("image/")) return Promise.resolve(null);
	const { promise, resolve } = Promise.withResolvers<ImageContent | null>();
	const reader = new FileReader();
	reader.onload = () => {
		const url = typeof reader.result === "string" ? reader.result : "";
		const comma = url.indexOf(",");
		resolve(comma > 0 ? { type: "image", mimeType: file.type, data: url.slice(comma + 1) } : null);
	};
	reader.onerror = () => resolve(null);
	reader.readAsDataURL(file);
	return promise;
}

export function Composer({ snapshot }: { snapshot: SessionSnapshot }) {
	const state = useApp();
	const draft = state.draftFor(snapshot.summary.id);
	const expectedSessionId = state.transcriptSessionId;
	const { text, images } = draft;
	const [, redraw] = useState(0);
	const [queueMode, setQueueMode] = useState(false);
	const [slashIndex, setSlashIndex] = useState(0);
	const taRef = useRef<HTMLTextAreaElement>(null);
	const catalog = useMemo(() => slashCatalog(snapshot.commands), [snapshot.commands]);

	// Keystrokes only re-render this composer; delayed image reads and failures still belong to the originating draft.
	const editDraft = (changes: { text?: string; images?: ImageContent[] }) => {
		Object.assign(draft, changes);
		if (taRef.current) redraw(n => n + 1);
		else app.touch();
	};

	const running = snapshot.summary.status === "running" || snapshot.summary.status === "waiting";

	useEffect(() => {
		if (draft.focusRequested && !app.modal) {
			draft.focusRequested = false;
			taRef.current?.focus();
		}
	});

	useEffect(() => {
		const el = taRef.current;
		if (!el) return;
		el.style.height = "0px";
		el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
	}, [text]);

	const slashActive = text.startsWith("/") && !text.includes("\n");
	const slashWord = slashActive ? (text.split(/\s/, 1)[0] ?? "").slice(1).toLowerCase() : "";
	const completions: SlashCommandInfo[] = [];
	if (!state.modal && slashActive && !/\s/.test(text)) {
		const exact = catalog.get(slashWord);
		if (exact) completions.push(exact);
		for (const [name, cmd] of catalog) {
			if (cmd !== exact && name.startsWith(slashWord)) completions.push(cmd);
			if (completions.length === 12) break;
		}
	}
	const popupOpen = completions.length > 0;

	useEffect(() => setSlashIndex(0), [slashWord]);

	const applyCompletion = (cmd: SlashCommandInfo) => {
		editDraft({ text: `/${cmd.name} ` });
		taRef.current?.focus();
	};

	/** Slash commands that open a picker in the omp TUI get the workspace's picker instead. */
	const interceptUiCommand = (body: string): "consume" | "keep" | false => {
		const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(body);
		if (!match) return false;
		const name = match[1]!.toLowerCase();
		const rest = (match[2] ?? "").trim();
		const cmd = catalog.get(name);
		if (cmd && sessionSelectors.includes(cmd)) {
			if (rest || images.length) {
				app.toast("warning", `Use /${name} without arguments or attachments. Nothing was sent.`);
				return "keep";
			}
			if (name === "new" || name === "resume") app.setModal({ kind: "new-session", resumeOnly: name === "resume" });
			else app.openRewind();
			return "consume";
		}
		if (images.length || (cmd?.source && cmd.source !== "builtin")) return false;
		// Native selectors can specify effort and speed (:high, :fast); those are not picker search terms.
		if ((name === "model" || name === "models" || name === "switch") && !rest.includes(":")) {
			app.setModal({ kind: "model", query: rest });
			return "consume";
		}
		if (name === "modelpreset" && (rest === "" || rest === "switch")) {
			app.setModal({ kind: "preset", expectedSessionId });
			return "consume";
		}
		if ((name === "effort" || name === "thinking") && rest === "") {
			app.setModal({ kind: "effort" });
			return "consume";
		}
		return false;
	};

	const send = (modeOverride?: "steer" | "followUp") => {
		if (snapshot.summary.id !== app.currentId) return;
		const body = text.trim();
		if (!body && images.length === 0) return;
		const action = interceptUiCommand(body);
		if (action) {
			if (action === "consume") editDraft({ text: "" });
			return;
		}
		if (!expectedSessionId || !app.isDisplayedSession(snapshot.summary.id, expectedSessionId)) {
			app.toast("warning", "Wait for the current conversation to load. Nothing was sent.");
			return;
		}
		app.ensureNotificationPermission();
		const mode = running ? (modeOverride ?? (queueMode ? "followUp" : "steer")) : undefined;
		editDraft({ text: "", images: [] });
		app.cmd({ type: "prompt", expectedSessionId, text: body, ...(images.length ? { images } : {}), ...(mode ? { mode } : {}) }, snapshot.summary.id).catch(err => {
			app.toast("error", err instanceof Error ? err.message : String(err));
			editDraft({ text: [body, draft.text].filter(Boolean).join("\n"), ...(images.length ? { images: [...images, ...draft.images] } : {}) });
		});
	};

	const abortRestore = () => {
		app
			.cmd({ type: "abort_and_restore_queue" })
			.then(data => {
				if (!isRecord(data)) return;
				const restored = data as RestoredQueue;
				const entries = [...(restored.steering ?? []), ...(restored.followUp ?? [])];
				const texts = entries.map(e => e.text).filter(Boolean);
				const attachments = entries.flatMap(e => e.images ?? []);
				if (restored.truncated || restored.imagesDropped) app.toast("warning", "The restored queue exceeded the transport limit; some content was not returned.");
				editDraft({ ...(texts.length ? { text: [draft.text, ...texts].filter(Boolean).join("\n") } : {}), ...(attachments.length ? { images: [...draft.images, ...attachments] } : {}) });
			})
			.catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.isComposing || event.keyCode === 229) return;
		// Selecting a user target returns focus here. Holding Enter must not send its restored draft.
		if (event.key === "Enter" && event.repeat && !event.shiftKey) {
			event.preventDefault();
			return;
		}
		if (popupOpen) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setSlashIndex(i => (i + 1) % completions.length);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				setSlashIndex(i => (i - 1 + completions.length) % completions.length);
				return;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				const chosen = completions[slashIndex];
				if (chosen && (event.key === "Tab" || chosen.name.toLowerCase() !== slashWord)) {
					event.preventDefault();
					applyCompletion(chosen);
					return;
				}
			}
			if (event.key === "Escape") {
				event.preventDefault();
				editDraft({ text: text + " " });
				return;
			}
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			send(event.altKey ? "followUp" : undefined);
			return;
		}
		if (event.key === "Escape" && running) {
			event.preventDefault();
			abortRestore();
		}
	};

	const onPaste = (event: ClipboardEvent) => {
		const items = [...(event.clipboardData?.items ?? [])];
		const files = items.filter(i => i.kind === "file").map(i => i.getAsFile()).filter((f): f is File => f !== null);
		if (files.length === 0) return;
		event.preventDefault();
		void Promise.all(files.map(readImageFile)).then(list => {
			const good = list.filter((i): i is ImageContent => i !== null);
			if (good.length) editDraft({ images: [...draft.images, ...good] });
		});
	};

	const onDrop = (event: DragEvent) => {
		const files = [...(event.dataTransfer?.files ?? [])];
		if (files.length === 0) return;
		event.preventDefault();
		void Promise.all(files.map(readImageFile)).then(list => {
			const good = list.filter((i): i is ImageContent => i !== null);
			if (good.length) editDraft({ images: [...draft.images, ...good] });
		});
	};

	const queue = snapshot.state?.queuedMessages;

	return (
		<div class="composer">
			{queue && (queue.steering.length > 0 || queue.followUp.length > 0) && (
				<div class="queue-chips">
					{queue.steering.map((entry, i) => (
						<span key={`s${i}`} class="chip chip-steer" title="steering">
							<span class="chip-text">{entry}</span>
							<button title="Remove" onClick={() => app.run({ type: "remove_queued", text: entry, queue: "steering" })}>
								×
							</button>
						</span>
					))}
					{queue.followUp.map((entry, i) => (
						<span key={`f${i}`} class="chip chip-queue" title="follow-up">
							<span class="chip-text">{entry}</span>
							<button title="Send now (promote)" onClick={() => app.run({ type: "promote_queued", text: entry })}>
								↑
							</button>
							<button title="Remove" onClick={() => app.run({ type: "remove_queued", text: entry, queue: "followUp" })}>
								×
							</button>
						</span>
					))}
				</div>
			)}
			{images.length > 0 && (
				<div class="composer-images">
					{images.map((img, i) => (
						<span key={i} class="composer-thumb">
							<img src={`data:${img.mimeType};base64,${img.data}`} alt="pasted" />
							<button aria-label="Remove image" onClick={() => editDraft({ images: draft.images.filter((_, j) => j !== i) })}>×</button>
						</span>
					))}
				</div>
			)}
			{popupOpen && (
				<div class="slash-popup">
					{completions.map((cmd, i) => (
						<button key={cmd.name} class={`slash-item ${i === slashIndex ? "selected" : ""}`} onMouseDown={e => e.preventDefault()} onClick={() => applyCompletion(cmd)}>
							<span class="slash-name">/{cmd.name}</span>
							{cmd.input?.hint && <span class="slash-hint">{cmd.input.hint}</span>}
							{cmd.description && <span class="slash-desc">{cmd.description}</span>}
						</button>
					))}
				</div>
			)}
			<div class="composer-row" onDrop={onDrop} onDragOver={e => e.preventDefault()}>
				<textarea
					ref={taRef}
					class="composer-input"
					value={text}
					placeholder={running ? (queueMode ? "Queue a follow-up… (Enter)" : "Steer the agent… (Enter; Alt+Enter queues)") : "Message the agent… (Enter to send)"}
					onInput={e => editDraft({ text: (e.target as HTMLTextAreaElement).value })}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
					rows={1}
				/>
				<div class="composer-side">
					{running && (
						<button
							class={`btn-toggle ${queueMode ? "on" : ""}`}
							title="Toggle queue mode: Enter sends as follow-up after this turn (Alt+Enter once)"
							onClick={() => setQueueMode(v => !v)}
						>
							queue
						</button>
					)}
					{running ? (
						<button class="btn-stop" title="Abort (Esc restores queued input)" onClick={() => app.run({ type: "abort" })}>
							■ stop
						</button>
					) : (
						<button class="btn-primary btn-send" title="Send (Enter)" onClick={() => send()}>
							send ↵
						</button>
					)}
				</div>
			</div>
			{state.modal?.kind === "rewind" && <RewindDialog picker={state.modal} hasDraft={!!(text || images.length)} suspended={state.modal.view.phase === "applying" && snapshot.pendingUi.length > 0} />}
		</div>
	);
}
