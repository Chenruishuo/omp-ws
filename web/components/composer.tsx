// Composer: autosize, Enter/Shift+Enter, steer vs queue, Esc abort+restore,
// image paste/drag, slash completion, queue chips.
import { useEffect, useRef, useState } from "preact/hooks";
import type { ImageContent, SessionSnapshot, SlashCommandInfo } from "../../src/shared/protocol.ts";
import { isRecord } from "../../src/shared/messages.ts";
import { useApp } from "../lib/hooks.ts";
import { app } from "../lib/store.ts";

interface RestoredQueue {
	steering?: { text: string; images?: ImageContent[] }[];
	followUp?: { text: string; images?: ImageContent[] }[];
	imagesDropped?: boolean;
	truncated?: boolean;
}

function readImageFile(file: File): Promise<ImageContent | null> {
	const { promise, resolve } = Promise.withResolvers<ImageContent | null>();
	if (!file.type.startsWith("image/")) {
		resolve(null);
		return promise;
	}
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
	const [text, setText] = useState("");
	const [images, setImages] = useState<ImageContent[]>([]);
	const [queueMode, setQueueMode] = useState(false);
	const [slashIndex, setSlashIndex] = useState(0);
	const taRef = useRef<HTMLTextAreaElement>(null);

	const running = snapshot.summary.status === "running" || snapshot.summary.status === "waiting";

	// Drain "Insert into chat" blocks.
	useEffect(() => {
		const blocks = app.takeInserts();
		if (blocks.length) {
			setText(prev => `${prev ? `${prev}\n` : ""}${blocks.join("\n")}\n`);
			taRef.current?.focus();
		}
	}, [state.insertSeq]);

	useEffect(() => {
		const el = taRef.current;
		if (!el) return;
		el.style.height = "0px";
		el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px`;
	}, [text]);

	const slashActive = text.startsWith("/") && !text.includes("\n");
	const slashWord = slashActive ? (text.split(/\s/, 1)[0] ?? "").slice(1).toLowerCase() : "";
	const completions: SlashCommandInfo[] =
		slashActive && !text.includes(" ")
			? snapshot.commands.filter(c => c.name.toLowerCase().startsWith(slashWord) || c.aliases?.some(a => a.toLowerCase().startsWith(slashWord)))
			: [];
	const popupOpen = completions.length > 0 && slashWord.length >= 0 && !text.includes(" ");

	useEffect(() => setSlashIndex(0), [slashWord]);

	const applyCompletion = (cmd: SlashCommandInfo) => {
		setText(`/${cmd.name} `);
		taRef.current?.focus();
	};

	/** Slash commands that open a picker in the omp TUI get the workspace's picker instead. */
	const interceptUiCommand = (body: string): boolean => {
		const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(body);
		if (!match) return false;
		const name = match[1]!.toLowerCase();
		const rest = (match[2] ?? "").trim();
		if (name === "model" || name === "switch") {
			app.modelPickerQuery = rest;
			app.touch();
			return true;
		}
		if (name === "modelpreset" && (rest === "" || rest === "list" || rest === "switch")) {
			app.quickPick = "preset";
			app.touch();
			return true;
		}
		if ((name === "effort" || name === "thinking") && rest === "") {
			app.quickPick = "effort";
			app.touch();
			return true;
		}
		return false;
	};

	const send = (modeOverride?: "steer" | "followUp") => {
		const body = text.trim();
		if (!body && images.length === 0) return;
		if (images.length === 0 && interceptUiCommand(body)) {
			setText("");
			return;
		}
		app.ensureNotificationPermission();
		const mode = running ? (modeOverride ?? (queueMode ? "followUp" : "steer")) : undefined;
		setText("");
		setImages([]);
		app.prompt(body, images, mode).catch(err => {
			app.toast("error", err instanceof Error ? err.message : String(err));
			setText(prev => [body, prev].filter(Boolean).join("\n"));
			if (images.length) setImages(prev => [...images, ...prev]);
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
				if (attachments.length) setImages(prev => [...prev, ...attachments]);
				if (restored.truncated || restored.imagesDropped) app.toast("warning", "The restored queue exceeded the transport limit; some content was not returned.");
				if (texts.length) setText(prev => [prev, ...texts].filter(Boolean).join("\n"));
			})
			.catch(err => app.toast("error", err instanceof Error ? err.message : String(err)));
	};

	const onKeyDown = (event: KeyboardEvent) => {
		if (event.isComposing || event.keyCode === 229) return;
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
				if (chosen && `/${chosen.name} ` !== `${text} `) {
					event.preventDefault();
					applyCompletion(chosen);
					return;
				}
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setText(text + " ");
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
			if (good.length) setImages(prev => [...prev, ...good]);
		});
	};

	const onDrop = (event: DragEvent) => {
		const files = [...(event.dataTransfer?.files ?? [])];
		if (files.length === 0) return;
		event.preventDefault();
		void Promise.all(files.map(readImageFile)).then(list => {
			const good = list.filter((i): i is ImageContent => i !== null);
			if (good.length) setImages(prev => [...prev, ...good]);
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
							<button onClick={() => setImages(prev => prev.filter((_, j) => j !== i))}>×</button>
						</span>
					))}
				</div>
			)}
			{popupOpen && (
				<div class="slash-popup">
					{completions.slice(0, 12).map((cmd, i) => (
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
					onInput={e => setText((e.target as HTMLTextAreaElement).value)}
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
		</div>
	);
}
