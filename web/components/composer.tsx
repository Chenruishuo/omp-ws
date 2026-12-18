// Composer: autosize, Enter/Shift+Enter, steer vs queue, Esc abort+restore,
// image & file upload/paste/drag, slash & @file completion, queue chips.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ClientCommand, FileSearchEntry, FileSearchResponse, ImageContent, SessionSnapshot, SlashCommandInfo, UploadedFileInfo } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { api } from "../lib/api.ts";
import { useApp } from "../lib/hooks.ts";
import { applyAtMention, findAtMention } from "../lib/mention.ts";
import { app, CmdError } from "../lib/store.ts";
import { fmtBytes } from "../lib/time.ts";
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

const browseSkills: SlashCommandInfo = { name: "skills", description: "Browse this session's skills", input: { hint: "[search]" } };

const sessionSelectors: SlashCommandInfo[] = [
	browseSkills,
	{ name: "new", description: "Open the new session dialog" },
	{ name: "resume", description: "Choose a past conversation to resume" },
	{ name: "temp", aliases: ["tmp", "scratch"], description: "Open a quick ephemeral chat (deleted when closed)" },
];

const workspaceCommands: SlashCommandInfo[] = [
	{ name: "btw", description: "Ask a side question without interrupting the main turn", input: { hint: "<question>" } },
	{ name: "restart", description: "Restart this session's omp process" },
	{ name: "sleep", aliases: ["suspend"], description: "Close omp process (free memory/GPU, keep in sidebar)" },
	{ name: "wake", description: "Wake a closed session's omp process" },
];

const ephemeralCommands: SlashCommandInfo[] = [
	{ name: "btw", description: "Ask a side question without interrupting the main turn", input: { hint: "<question>" } },
	{ name: "done", aliases: ["discard"], description: "Delete this temp chat & clean up" },
];

/** Workspace commands always apply; advertised RPC commands take precedence over TUI-only selectors. */
function slashCatalog(commands: SlashCommandInfo[], ephemeral = false) {
	const names = new Map<string, SlashCommandInfo>();
	for (const cmd of ephemeral ? ephemeralCommands : workspaceCommands) {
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
	for (const cmd of sessionSelectors) {
		if (!names.has(cmd.name)) names.set(cmd.name, cmd);
		for (const alias of cmd.aliases ?? []) {
			if (!names.has(alias.toLowerCase())) names.set(alias.toLowerCase(), { ...cmd, name: alias });
		}
	}
	return names;
}

interface RestoredQueue {
	steering?: { text: string; images?: ImageContent[] }[];
	followUp?: { text: string; images?: ImageContent[] }[];
	imagesDropped?: boolean;
	truncated?: boolean;
}

function isRasterImageFile(file: File): boolean {
	return file.type.startsWith("image/") && file.type !== "image/svg+xml";
}

function readImageFile(file: File): Promise<ImageContent | null> {
	if (!isRasterImageFile(file)) return Promise.resolve(null);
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

function formatAttachedFiles(files: UploadedFileInfo[]): string {
	return files.map(f => `[file: ${f.path} (${f.name}, ${fmtBytes(f.size)})]`).join("\n");
}
/** `loading`: the session's snapshot has not arrived. The draft stays editable, but no prompt or slash command is
 * submitted and ↑/↓ do not browse history (its reset on load would lose the draft). Stop, Wake and uploads still act. */
export function Composer({ snapshot, loading = false }: { snapshot: SessionSnapshot; loading?: boolean }) {
	const state = useApp();
	const draft = state.draftFor(snapshot.summary.id);
	const history = state.historyOf(snapshot);
	const { text, images, files, recoveredEdit } = draft;
	const editBlock = !recoveredEdit ? ""
		: !history || history.sessionId !== recoveredEdit.sessionId || history.token !== recoveredEdit.historyToken
			? "The reviewed conversation is not displayed. Keep a copy of the edit and clear the input to start a new draft."
			: snapshot.summary.status !== "idle" || snapshot.summary.queued || snapshot.pendingUi.length
				? "Wait for the conversation to be idle before sending this edit."
				: /^\s*\//.test(text) ? "A leading slash could run a command. Rephrase the edit before sending." : "";
	const [, redraw] = useState(0);
	const [queueMode, setQueueMode] = useState(false);
	const [slashIndex, setSlashIndex] = useState(0);
	const [cursorPos, setCursorPos] = useState(0);
	const [mentionDismissedAt, setMentionDismissedAt] = useState<number | null>(null);
	const [mentionResult, setMentionResult] = useState<FileSearchResponse | null>(null);
	const [mentionIndex, setMentionIndex] = useState(0);
	const [dragging, setDragging] = useState(false);
	const [globalHistory, setGlobalHistory] = useState<PromptHistoryItem[]>(() => loadPromptHistory());
	const [browsingHistory, setBrowsingHistory] = useState(false);
	const taRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const dragDepth = useRef(0);
	const navRef = useRef<HistoryNavState>(INITIAL_HISTORY_NAV);
	const catalog = useMemo(() => slashCatalog(snapshot.commands, !!snapshot.summary.ephemeral), [snapshot.commands, snapshot.summary.ephemeral]);
	// ↑/↓ browsing is off while loading; skip the walk over the preview's messages until then.
	const historyEntries = useMemo(() => loading ? [] : buildPromptHistory(snapshot.messages, globalHistory), [loading, snapshot.messages, globalHistory]);

	const resetHistoryNav = () => {
		if (navRef.current.index !== -1) {
			navRef.current = INITIAL_HISTORY_NAV;
			setBrowsingHistory(false);
		}
	};

	useEffect(() => {
		resetHistoryNav();
	}, [history?.token]);

	// Keystrokes only re-render this composer; delayed reads/uploads still belong to the originating draft.
	const editDraft = (changes: { text?: string; images?: ImageContent[]; files?: UploadedFileInfo[] }) => {
		Object.assign(draft, changes);
		if (draft.recoveredEdit && !draft.text && !draft.images.length && !draft.files.length) delete draft.recoveredEdit;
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

	const slashActive = !recoveredEdit && text.startsWith("/") && !text.includes("\n");
	const slashWord = slashActive ? (text.split(/\s/, 1)[0] ?? "").slice(1).toLowerCase() : "";
	const completions: SlashCommandInfo[] = [];
	if (!state.modal && !browsingHistory && slashActive && !/\s/.test(text)) {
		const exact = catalog.get(slashWord);
		if (exact) completions.push(exact);
		for (const [name, cmd] of catalog) {
			if (cmd !== exact && name.startsWith(slashWord)) completions.push(cmd);
			if (completions.length === 12) break;
		}
		// Native commands win; a bare skill-name prefix completes to its actual RPC invocation.
		if (slashWord && !slashWord.includes(":") && completions.length < 12) {
			const prefix = `skill:${slashWord}`;
			for (const cmd of snapshot.commands) {
				if (cmd.source === "skill" && cmd.name.toLowerCase().startsWith(prefix) && !completions.includes(cmd)) completions.push(cmd);
				if (completions.length === 12) break;
			}
		}
	}
	const popupOpen = completions.length > 0;

	useEffect(() => setSlashIndex(0), [slashWord]);

	const activeMention = useMemo(() => {
		if (state.modal || browsingHistory || popupOpen) return null;
		const m = findAtMention(text, cursorPos);
		if (!m || m.start === mentionDismissedAt) return null;
		return m;
	}, [state.modal, browsingHistory, popupOpen, text, cursorPos, mentionDismissedAt]);

	useEffect(() => {
		if (!activeMention) {
			setMentionResult(null);
			return;
		}
		const cwd = snapshot.summary.cwd;
		const query = activeMention.query;
		const ac = new AbortController();
		const timer = setTimeout(() => {
			void api.fsSearch(cwd, query, 25, ac.signal).then(
				data => {
					if (!ac.signal.aborted) {
						setMentionResult(data);
						setMentionIndex(0);
					}
				},
				() => {
					if (!ac.signal.aborted) setMentionResult(null);
				},
			);
		}, 45);
		return () => {
			clearTimeout(timer);
			ac.abort();
		};
	}, [activeMention?.query, snapshot.summary.cwd]);

	const mentionEntries: FileSearchEntry[] =
		activeMention && mentionResult && mentionResult.cwd === snapshot.summary.cwd && mentionResult.query === activeMention.query
			? mentionResult.entries
			: [];
	const mentionPopupOpen = mentionEntries.length > 0;

	const applyMention = (entry: FileSearchEntry) => {
		if (!activeMention) return;
		const next = applyAtMention(text, activeMention, entry.path);
		setMentionDismissedAt(null);
		editDraft({ text: next.text });
		setCursorPos(next.cursor);
		requestAnimationFrame(() => {
			const ta = taRef.current;
			if (ta) {
				ta.focus();
				ta.setSelectionRange(next.cursor, next.cursor);
			}
		});
	};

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
		if (cmd === browseSkills) {
			app.setModal({ kind: "skills", query: rest });
			return "consume";
		}
		if (cmd && (sessionSelectors.includes(cmd) || sessionSelectors.some(s => s.aliases?.includes(cmd.name)))) {
			if (rest || images.length || files.length) {
				app.toast("warning", `Use /${name} without arguments or attachments. Nothing was sent.`);
				return "keep";
			}
			if (name === "temp" || name === "tmp" || name === "scratch") {
				void app.createTempSession().catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
				return "consume";
			}
			app.setModal({ kind: "new-session", resumeOnly: name === "resume" });
			return "consume";
		}
		if (images.length || files.length || (cmd?.source && cmd.source !== "builtin")) return false;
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
		if (loading || editBlock || snapshot.summary.id !== app.currentId || text !== draft.text || images !== draft.images || files !== draft.files || recoveredEdit !== draft.recoveredEdit) return;
		const body = text.trim();
		if (!body && images.length === 0 && files.length === 0) return;
		if (draft.pendingUploads > 0) {
			app.toast("warning", "Wait for file uploads to finish before sending.");
			return;
		}
		if (draft.pendingImages > 0) {
			app.toast("warning", "Wait for pasted images to finish loading before sending.");
			return;
		}
		const doneMatch = /^\/(?:done|discard)(?:\s+([\s\S]*))?$/i.exec(body);
		if (doneMatch && snapshot.summary.ephemeral) {
			if (doneMatch[1]?.trim() || images.length || files.length) {
				app.toast("warning", "Use /done without arguments or attachments. Nothing was sent.");
				return;
			}
			resetHistoryNav();
			editDraft({ text: "" });
			void app.deleteSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
			return;
		}
		const restartMatch = /^\/restart(?:\s+([\s\S]*))?$/i.exec(body);
		if (restartMatch) {
			if (restartMatch[1]?.trim() || images.length || files.length) {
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
			if (sleepMatch[1]?.trim() || images.length || files.length) {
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
			if (wakeMatch[1]?.trim() || images.length || files.length) {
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
		if (/^\/(?:new|resume|temp|tmp|scratch)(?:\s|$)/i.test(body)) {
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
			if (images.length || files.length) {
				app.toast("warning", "Use /btw without attachments. Nothing was sent.");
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
		setMentionDismissedAt(null);
		const mode = running ? (modeOverride ?? (queueMode ? "followUp" : "steer")) : undefined;
		const attachmentBlock = files.length > 0 ? formatAttachedFiles(files) : "";
		const prompt = recoveredEdit ? text : body;
		const finalText = prompt && attachmentBlock ? `${prompt}\n\n${attachmentBlock}` : (prompt || attachmentBlock);
		editDraft({ text: "", images: [], files: [] });
		app.cmd({ type: "prompt", expectedSessionId, expectedHistoryToken, text: finalText, ...(images.length ? { images } : {}), ...(mode ? { mode } : {}) }, history.workspaceId).then(
			() => { if (body) setGlobalHistory(recordPromptHistory(body)); },
			err => {
				if (recoveredEdit && err instanceof CmdError && (err.code === "connection_lost" || err.code === "timeout" || err.code === "prompt_unknown")) {
					draft.uncertainEdit = { text: finalText, images };
					app.touch();
					return;
				}
				if (recoveredEdit) draft.recoveredEdit = recoveredEdit;
				app.toast("error", err instanceof Error ? err.message : String(err));
				editDraft({
					text: [text, draft.text].filter(Boolean).join("\n"),
					...(images.length ? { images: [...images, ...draft.images] } : {}),
					...(files.length ? { files: [...files, ...draft.files] } : {}),
				});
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
		if (mentionPopupOpen && activeMention) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setMentionIndex(i => (i + 1) % mentionEntries.length);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				setMentionIndex(i => (i - 1 + mentionEntries.length) % mentionEntries.length);
				return;
			}
			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				const chosen = mentionEntries[mentionIndex];
				if (chosen) {
					event.preventDefault();
					applyMention(chosen);
					return;
				}
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setMentionDismissedAt(activeMention.start);
				return;
			}
		}
		if (!loading && !recoveredEdit && (event.key === "ArrowUp" || event.key === "ArrowDown") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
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

	const attachFiles = (incoming: File[]) => {
		if (incoming.length === 0) return;
		if (snapshot.summary.status === "suspended") {
			app.toast("warning", "Session is closed — wake it before attaching files.");
			return;
		}
		const imageFiles = incoming.filter(isRasterImageFile);
		const otherFiles = incoming.filter(f => !isRasterImageFile(f));
		// Pending counts live on the draft: a remounted composer (after a session switch) must still wait for them.
		if (imageFiles.length > 0) {
			draft.pendingImages++;
			editDraft({}); // the send button waits for it
			void Promise.all(imageFiles.map(readImageFile))
				.then(list => {
					const good = list.filter((i): i is ImageContent => i !== null);
					if (good.length) editDraft({ images: [...draft.images, ...good] });
				})
				.finally(() => { draft.pendingImages--; editDraft({}); });
		}
		if (otherFiles.length > 0) {
			const sessionId = snapshot.summary.id;
			draft.pendingUploads += otherFiles.length;
			editDraft({}); // redraw the uploading chip
			for (const file of otherFiles) {
				void api.uploadFile(sessionId, file).then(
					uploaded => {
						editDraft({ files: [...draft.files, uploaded] });
					},
					err => {
						app.toast("error", `Upload failed (${file.name}): ${err instanceof Error ? err.message : String(err)}`);
					},
				).finally(() => {
					draft.pendingUploads = Math.max(0, draft.pendingUploads - 1);
					editDraft({});
				});
			}
		}
	};

	const onPaste = (event: ClipboardEvent) => {
		const items = [...(event.clipboardData?.items ?? [])];
		const incoming = items.filter(i => i.kind === "file").map(i => i.getAsFile()).filter((f): f is File => f !== null);
		if (incoming.length === 0) return;
		event.preventDefault();
		attachFiles(incoming);
	};

	const onDrop = (event: DragEvent) => {
		dragDepth.current = 0;
		setDragging(false);
		const incoming = [...(event.dataTransfer?.files ?? [])];
		if (incoming.length === 0) return;
		event.preventDefault();
		attachFiles(incoming);
	};
	const queue = snapshot.state?.queuedMessages;

	return (
		<div class="composer">
			{draft.uncertainEdit && <div class="history-recovery">
				<span role="alert">Delivery is unknown. Check the conversation; do not resend. Copy this message before dismissing.</span>
				<textarea class="ui-editor" aria-label="Unconfirmed message" readOnly value={draft.uncertainEdit.text} />
				{draft.uncertainEdit.images.map((img, i) => <img key={i} class="user-thumb" alt={`Attachment ${i + 1}`} src={`data:${img.mimeType};base64,${img.data}`} />)}
				<button class="btn-ghost" type="button" onClick={() => { delete draft.uncertainEdit; app.touch(); }}>Dismiss</button>
			</div>}
			{recoveredEdit && <div class="edit-hint" role="status">{editBlock || "Review the edit and the active path. Send adds a new message here without rewinding again."}</div>}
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
			{(images.length > 0 || files.length > 0 || draft.pendingUploads > 0) && (
				<div class="composer-attachments">
					{images.map((img, i) => (
						<span key={`img-${i}`} class="composer-thumb">
							<img src={`data:${img.mimeType};base64,${img.data}`} alt="pasted" />
							<button aria-label="Remove image" onClick={() => editDraft({ images: draft.images.filter((_, j) => j !== i) })}>×</button>
						</span>
					))}
					{files.map((file, i) => (
						<span key={`file-${file.path}-${i}`} class="composer-file-chip" title={file.path}>
							<button type="button" class="composer-file-open" onClick={() => app.openViewer({ type: "file", path: file.path })}>
								<span class="composer-file-name">{file.name}</span>
								<span class="composer-file-size">{fmtBytes(file.size)}</span>
							</button>
							<button type="button" class="composer-file-rm" aria-label={`Remove ${file.name}`} onClick={() => editDraft({ files: draft.files.filter((_, j) => j !== i) })}>
								×
							</button>
						</span>
					))}
					{draft.pendingUploads > 0 && (
						<span class="composer-file-chip uploading">
							<span class="spinner" />
							<span>uploading{draft.pendingUploads > 1 ? ` (${draft.pendingUploads})` : "…"}</span>
						</span>
					)}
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
			{mentionPopupOpen && (
				<div class="slash-popup mention-popup">
					{mentionEntries.map((entry, i) => (
						<button key={entry.path} class={`slash-item ${i === mentionIndex ? "selected" : ""}`} onMouseDown={e => e.preventDefault()} onClick={() => applyMention(entry)}>
							<span class="mention-icon">{entry.kind === "dir" ? "▸" : "·"}</span>
							<span class="slash-name mention-path">{entry.path}</span>
						</button>
					))}
					<div class="mention-foot">↑↓ select · Tab / Enter insert · Esc close</div>
				</div>
			)}
			<div
				class={`composer-row ${dragging ? "dragging" : ""}`}
				onDrop={onDrop}
				onDragOver={e => e.preventDefault()}
				onDragEnter={e => {
					if (e.dataTransfer?.types?.includes("Files")) {
						dragDepth.current++;
						setDragging(true);
					}
				}}
				onDragLeave={() => {
					dragDepth.current = Math.max(0, dragDepth.current - 1);
					if (dragDepth.current === 0) setDragging(false);
				}}
			>
				<input
					ref={fileInputRef}
					type="file"
					multiple
					hidden
					onChange={e => {
						const input = e.target as HTMLInputElement;
						const picked = [...(input.files ?? [])];
						input.value = "";
						attachFiles(picked);
					}}
				/>
				<button
					type="button"
					class="btn-ghost composer-attach"
					disabled={snapshot.summary.status === "suspended"}
					title="Attach files or images (or drag & drop / paste)"
					aria-label="Attach files or images"
					onClick={() => fileInputRef.current?.click()}
				>
					<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
						<path d="M13.2 7.4 7.7 12.9a3.2 3.2 0 1 1-4.5-4.5l6.1-6.1a2.1 2.1 0 1 1 3 3L6.2 11.4a1 1 0 1 1-1.4-1.4l5.2-5.2" />
					</svg>
				</button>
				<textarea
					ref={taRef}
					class="composer-input"
					value={text}
					placeholder={
						snapshot.summary.status === "suspended"
							? "Session is closed — click Wake or type /wake to resume"
							: running
								? (queueMode ? "Queue a follow-up… (Enter; @file; /btw)" : "Steer the agent… (Enter; Alt+Enter queues; @file; /btw)")
								: "Message the agent… (Enter send · @file · ↑↓ history · /btw)"
					}
					onInput={e => {
						const el = e.target as HTMLTextAreaElement;
						resetHistoryNav();
						setMentionDismissedAt(null);
						editDraft({ text: el.value });
						setCursorPos(el.selectionStart ?? el.value.length);
					}}
					onClick={e => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
					onKeyUp={e => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
					onSelect={e => setCursorPos((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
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
					) : snapshot.summary.status === "suspended" && !text.trim() && images.length === 0 && files.length === 0 ? (
						<button
							class="btn-primary btn-send"
							title="Wake session (start omp process)"
							onClick={() => void app.wakeSession(snapshot.summary.id).catch(err => app.toast("error", err instanceof Error ? err.message : String(err)))}
						>
							wake
						</button>
					) : (
						<button class="btn-primary btn-send" title={loading ? "Loading the session…" : editBlock || "Send (Enter)"} disabled={loading || !!editBlock || draft.pendingUploads > 0 || draft.pendingImages > 0} onClick={() => send()}>
							send ↵
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
