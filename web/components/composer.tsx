// Composer: autosize, Enter/Shift+Enter, steer vs queue, Esc abort+restore,
// image paste/drag, slash completion, queue chips.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ClientCommand, ImageContent, SessionSnapshot, SlashCommandInfo } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp } from "../lib/hooks.ts";
import { app, CmdError } from "../lib/store.ts";
import {
	buildPromptHistory,
	canStepHistory,
	INITIAL_HISTORY_NAV,
	loadPromptHistory,
	recordPromptHistory,
	stepPromptHistory,
	type HistoryNavState,
	type PromptHistoryItem,
} from "../lib/prompt-history.ts";

const sessionSelectors: SlashCommandInfo[] = [
	{ name: "new", description: "Open the new session dialog" },
	{ name: "resume", description: "Choose a past conversation to resume" },
];

const workspaceCommands: SlashCommandInfo[] = [
	{ name: "btw", description: "Ask a side question without interrupting the main turn", input: { hint: "<question>" } },
	{ name: "restart", description: "Restart this session's omp process" },
	{ name: "sleep", aliases: ["suspend"], description: "Close omp process (free memory/GPU, keep in sidebar)" },
	{ name: "wake", description: "Wake a closed session's omp process" },
];

/** Workspace commands always apply; advertised RPC commands take precedence over TUI-only selectors. */
function slashCatalog(commands: SlashCommandInfo[]) {
	const names = new Map<string, SlashCommandInfo>();
	for (const cmd of workspaceCommands) {
		names.set(cmd.name.toLowerCase(), cmd);
		for (const alias of cmd.aliases ?? []) {
			if (!names.has(alias.toLowerCase())) names.set(alias.toLowerCase(), { ...cmd, name: alias });
		}
	}
	for (const cmd of commands) {
		const key = cmd.name.toLowerCase();
		if (!names.has(key)) names.set(key, cmd);
	}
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
	const history = state.historyOf(snapshot);
	const { text, images } = draft;
	const [, redraw] = useState(0);
	const [queueMode, setQueueMode] = useState(false);
	const [slashIndex, setSlashIndex] = useState(0);
	const [globalHistory, setGlobalHistory] = useState<PromptHistoryItem[]>(() => loadPromptHistory());
	const [browsingHistory, setBrowsingHistory] = useState(false);
	const taRef = useRef<HTMLTextAreaElement>(null);
	const pendingImages = useRef(0);
	const navRef = useRef<HistoryNavState>(INITIAL_HISTORY_NAV);
	const catalog = useMemo(() => slashCatalog(snapshot.commands), [snapshot.commands]);
	const historyEntries = useMemo(() => buildPromptHistory(snapshot.messages, globalHistory), [snapshot.messages, globalHistory]);

	const resetHistoryNav = () => {
		if (navRef.current.index !== -1) {
			navRef.current = INITIAL_HISTORY_NAV;
			setBrowsingHistory(false);
		}
	};

	useEffect(() => {
		resetHistoryNav();
	}, [history?.token]);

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
	if (!state.modal && !browsingHistory && slashActive && !/\s/.test(text)) {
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
	const interceptUiCommand = (body: string, expectedSessionId: string, expectedHistoryToken: string): "consume" | "keep" | false => {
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
			app.setModal({ kind: "new-session", resumeOnly: name === "resume" });
			return "consume";
		}
		if (images.length || (cmd?.source && cmd.source !== "builtin")) return false;
		// Native selectors can specify effort and speed (:high, :fast); those are not picker search terms.
		if ((name === "model" || name === "models" || name === "switch") && !rest.includes(":")) {
			app.setModal({ kind: "model", query: rest });
			return "consume";
		}
		if (name === "modelpreset" && (rest === "" || rest === "switch")) {
			app.setModal({ kind: "preset", expectedSessionId, expectedHistoryToken });
			return "consume";
		}
		if ((name === "effort" || name === "thinking") && rest === "") {
			app.setModal({ kind: "effort" });
			return "consume";
		}
		return false;
	};

	const send = (modeOverride?: "steer" | "followUp") => {
		if (snapshot.summary.id !== app.currentId || text !== draft.text || images !== draft.images) return;
		const body = text.trim();
		if (!body && images.length === 0) return;
		const restartMatch = /^\/restart(?:\s+([\s\S]*))?$/i.exec(body);
		if (restartMatch) {
			if (restartMatch[1]?.trim() || images.length || pendingImages.current > 0) {
				app.toast("warning", "Use /restart without arguments or attachments. Nothing was sent.");
				return;
			}
			if (snapshot.summary.historyRecovery === "resume") {
				app.toast("warning", "This session cannot be restarted in place. Resume the saved branch separately.");
				return;
			}
			const canRecoverUnloaded = !history && (snapshot.summary.status === "error" || snapshot.summary.status === "exited" || snapshot.summary.status === "dormant" || snapshot.summary.status === "suspended");
			if (!history && !canRecoverUnloaded) {
				app.toast("warning", "Wait for the current conversation to load before restarting.");
				return;
			}
			const guard = history ? { expectedSessionId: history.sessionId, expectedHistoryToken: history.token } : undefined;
			resetHistoryNav();
			editDraft({ text: "" });
			void app.restartSession(snapshot.summary.id, guard).catch(err => {
				const code = err instanceof CmdError ? err.code : undefined;
				const msg = err instanceof Error ? err.message : String(err);
				// Server already emits an error notice for restart_failed/spawn_failed.
				if (code !== "spawn_failed" && code !== "restart_failed") app.toast("error", msg);
				if (code !== "connection_lost") editDraft({ text: [text, draft.text].filter(Boolean).join("\n") });
			});
			return;
		}
		const sleepMatch = /^\/(?:sleep|suspend)(?:\s+([\s\S]*))?$/i.exec(body);
		if (sleepMatch) {
			if (sleepMatch[1]?.trim() || images.length || pendingImages.current > 0) {
				app.toast("warning", "Use /sleep without arguments or attachments. Nothing was sent.");
				return;
			}
			const canSleepUnloaded = !history && (snapshot.summary.status === "error" || snapshot.summary.status === "exited" || snapshot.summary.status === "dormant" || snapshot.summary.status === "suspended");
			if (!history && !canSleepUnloaded) {
				app.toast("warning", "Wait for the current conversation to load before closing the process.");
				return;
			}
			const guard = history ? { expectedSessionId: history.sessionId, expectedHistoryToken: history.token } : undefined;
			resetHistoryNav();
			editDraft({ text: "" });
			void app.suspendSession(snapshot.summary.id, guard).catch(err => {
				app.toast("error", err instanceof Error ? err.message : String(err));
				editDraft({ text: [text, draft.text].filter(Boolean).join("\n") });
			});
			return;
		}
		const wakeMatch = /^\/wake(?:\s+([\s\S]*))?$/i.exec(body);
		if (wakeMatch) {
			if (wakeMatch[1]?.trim() || images.length || pendingImages.current > 0) {
				app.toast("warning", "Use /wake without arguments or attachments. Nothing was sent.");
				return;
			}
			resetHistoryNav();
			editDraft({ text: "" });
			void app.wakeSession(snapshot.summary.id).catch(err => {
				app.toast("error", err instanceof Error ? err.message : String(err));
				editDraft({ text: [text, draft.text].filter(Boolean).join("\n") });
			});
			return;
		}
		if (/^\/(?:new|resume)(?:\s|$)/i.test(body)) {
			const action = interceptUiCommand(body, snapshot.summary.ompSessionId, snapshot.summary.historyToken);
			if (action === "consume") {
				resetHistoryNav();
				editDraft({ text: "" });
			}
			return;
		}
		if (snapshot.summary.status === "suspended") {
			app.toast("warning", "Session is closed — click Wake or type /wake to resume.");
			return;
		}
		const btwMatch = /^\/btw(?:\s+([\s\S]*))?$/i.exec(body);
		if (btwMatch) {
			if (images.length || pendingImages.current > 0) {
				app.toast("warning", "Use /btw without image attachments. Nothing was sent.");
				return;
			}
			const question = (btwMatch[1] ?? "").trim();
			if (!question) {
				resetHistoryNav();
				editDraft({ text: "" });
				app.setModal({ kind: "btw" });
				return;
			}
			if (!history || app.historyOf(snapshot) !== history) {
				app.toast("warning", "Wait for the current conversation to load. Nothing was sent.");
				return;
			}
			resetHistoryNav();
			editDraft({ text: "" });
			app.setModal({ kind: "btw" });
			void app.cmd(
				{ type: "btw", question, expectedSessionId: history.sessionId, expectedHistoryToken: history.token },
				history.workspaceId,
			).then(
				() => setGlobalHistory(recordPromptHistory(body)),
				err => {
					app.toast("error", err instanceof Error ? err.message : String(err));
					editDraft({ text: [text, draft.text].filter(Boolean).join("\n") });
				},
			);
			return;
		}
		if (!history || app.historyOf(snapshot) !== history) {
			app.toast("warning", "Wait for the current conversation to load. Nothing was sent.");
			return;
		}
		const { sessionId: expectedSessionId, token: expectedHistoryToken } = history;
		const action = interceptUiCommand(body, expectedSessionId, expectedHistoryToken);
		if (action) {
			if (action === "consume") {
				resetHistoryNav();
				editDraft({ text: "" });
			}
			return;
		}
		app.ensureNotificationPermission();
		resetHistoryNav();
		const mode = running ? (modeOverride ?? (queueMode ? "followUp" : "steer")) : undefined;
		editDraft({ text: "", images: [] });
		app.cmd({ type: "prompt", expectedSessionId, expectedHistoryToken, text: body, ...(images.length ? { images } : {}), ...(mode ? { mode } : {}) }, history.workspaceId).then(
			() => setGlobalHistory(recordPromptHistory(body)),
			err => {
				app.toast("error", err instanceof Error ? err.message : String(err));
				editDraft({ text: [text, draft.text].filter(Boolean).join("\n"), ...(images.length ? { images: [...images, ...draft.images] } : {}) });
			},
		);
	};

	const changeQueue = (cmd: Extract<ClientCommand, { type: "remove_queued" | "promote_queued" }>) => {
		if (history && app.historyOf(snapshot) === history) app.run(cmd, history.workspaceId);
	};

	const abortRestore = () => {
		if (!history || app.historyOf(snapshot) !== history) return;
		app
			.cmd({ type: "abort_and_restore_queue" }, history.workspaceId)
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
		if ((event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			const el = taRef.current;
			const dir = event.key === "ArrowUp" ? "up" : "down";
			if (el && canStepHistory(dir, text, el.selectionStart, el.selectionEnd, navRef.current)) {
				const res = stepPromptHistory(navRef.current, dir, text, historyEntries);
				if (res) {
					event.preventDefault();
					navRef.current = res.nav;
					setBrowsingHistory(res.nav.index !== -1);
					editDraft({ text: res.text });
					requestAnimationFrame(() => {
						const ta = taRef.current;
						if (ta) ta.setSelectionRange(res.text.length, res.text.length);
					});
					return;
				}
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
		pendingImages.current++;
		void Promise.all(files.map(readImageFile))
			.then(list => {
				const good = list.filter((i): i is ImageContent => i !== null);
				if (good.length) editDraft({ images: [...draft.images, ...good] });
			})
			.finally(() => { pendingImages.current--; });
	};

	const onDrop = (event: DragEvent) => {
		const files = [...(event.dataTransfer?.files ?? [])];
		if (files.length === 0) return;
		event.preventDefault();
		pendingImages.current++;
		void Promise.all(files.map(readImageFile))
			.then(list => {
				const good = list.filter((i): i is ImageContent => i !== null);
				if (good.length) editDraft({ images: [...draft.images, ...good] });
			})
			.finally(() => { pendingImages.current--; });
	};

	const queue = snapshot.state?.queuedMessages;

	return (
		<div class="composer">
			{queue && (queue.steering.length > 0 || queue.followUp.length > 0) && (
				<div class="queue-chips">
					{queue.steering.map((entry, i) => (
						<span key={`s${i}`} class="chip chip-steer" title="steering">
							<span class="chip-text">{entry}</span>
							<button title="Remove" disabled={!history} onClick={() => changeQueue({ type: "remove_queued", text: entry, queue: "steering" })}>
								×
							</button>
						</span>
					))}
					{queue.followUp.map((entry, i) => (
						<span key={`f${i}`} class="chip chip-queue" title="follow-up">
							<span class="chip-text">{entry}</span>
							<button title="Send now (promote)" disabled={!history} onClick={() => changeQueue({ type: "promote_queued", text: entry })}>
								↑
							</button>
							<button title="Remove" disabled={!history} onClick={() => changeQueue({ type: "remove_queued", text: entry, queue: "followUp" })}>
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
					placeholder={
						snapshot.summary.status === "suspended"
							? "Session is closed — click Wake or type /wake to resume"
							: running
								? (queueMode ? "Queue a follow-up… (Enter; /btw for side Q&A)" : "Steer the agent… (Enter; Alt+Enter queues; /btw)")
								: "Message the agent… (Enter to send · ↑↓ history · /btw)"
					}
					onInput={e => {
						resetHistoryNav();
						editDraft({ text: (e.target as HTMLTextAreaElement).value });
					}}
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
						<button class="btn-stop" title="Abort (Esc restores queued input)" onClick={() => app.currentId === snapshot.summary.id && app.run({ type: "abort" }, snapshot.summary.id)}>
							■ stop
						</button>
					) : snapshot.summary.status === "suspended" && !text.trim() && images.length === 0 ? (
						<button
							class="btn-primary btn-send"
							title="Wake session (start omp process)"
							onClick={() => void app.wakeSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
						>
							wake
						</button>
					) : (
						<button class="btn-primary btn-send" title="Send (Enter)" onClick={() => send()}>
							send ↵
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
