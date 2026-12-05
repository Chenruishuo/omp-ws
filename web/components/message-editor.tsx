import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MessageEdit } from "../lib/message-edit.ts";

export function MessageEditor({ edit, atSource, pending, onClose, children }: { edit: MessageEdit; atSource: boolean; pending: boolean; onClose: () => void; children?: ComponentChildren }) {
	const root = useRef<HTMLElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const [, redraw] = useState(0);
	const { phase, source } = edit;
	const ready = atSource && phase === "editing";
	const terminal = edit.needsHistoryReview;
	const waitReason = ready ? edit.waitReason : "";
	const images = useMemo(() => source?.images.map((img, i) => (
		<img key={i} class="user-thumb" src={`data:${img.mimeType};base64,${img.data}`} alt={`Original attachment ${i + 1}`} />
	)), [source]);

	useLayoutEffect(() => {
		// Don't take focus back from a hook, the composer or another pane after an async response.
		if (document.activeElement === document.body || document.activeElement === root.current || document.activeElement === root.current?.nextElementSibling) {
			if (phase === "loading") root.current?.focus();
			else if (ready) input.current?.focus();
		}
	}, [edit, phase, ready]);

	useEffect(() => {
		const el = input.current;
		if (!el) return;
		const syncHeight = () => {
			el.style.height = "0px";
			el.style.height = `${Math.max(88, Math.min(el.scrollHeight, window.innerHeight * 0.4))}px`;
		};
		syncHeight();
		if (typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(syncHeight);
		ro.observe(el);
		return () => ro.disconnect();
	}, [edit.text, ready]);

	return (
		<section ref={root} tabIndex={-1} class="msg-user message-editor" aria-label="Edit message" data-phase={phase}
			onKeyDown={e => {
				if (e.isComposing || e.keyCode === 229) return;
				if (e.repeat && e.key === "Enter" && e.target instanceof HTMLButtonElement) { e.preventDefault(); return; }
				if (e.key === "Escape" && phase !== "sending") { e.preventDefault(); onClose(); }
				if (e.target === input.current && e.key === "Enter" && !e.shiftKey && !e.altKey) {
					e.preventDefault();
					if (ready && !e.repeat && !waitReason && edit.hasInput) void edit.send();
				}
			}}>
			{phase === "loading" && <div role="status">Loading original message…</div>}
			{phase === "sending" && <div role="status">{pending ? "Waiting for the omp request below. Answer it to continue." : "Returning to this point and sending…"}</div>}
			{edit.message && <div class="form-error" role="alert">{edit.message}</div>}
			{children}
			{!atSource && !terminal && phase !== "sending" && <div role="status">The original message is no longer displayed, or history is refreshing. Nothing will be sent.</div>}
			{source && <>
				<label class="edit-label" for="message-edit-text">{terminal || !atSource ? "Your edited message" : "Edit message"}</label>
				<textarea ref={input} id="message-edit-text" class="ui-editor" value={edit.text} readOnly={!ready} rows={4}
					onInput={e => { if (ready && edit.phase === "editing") { edit.text = e.currentTarget.value; redraw(n => n + 1); } }} />
				{images?.length ? <div class="message-edit-images" aria-label="Original attachments, kept with this message">{images}</div> : null}
			</>}
			{ready && <div class="edit-hint">Enter to send · Shift+Enter for newline · Esc to cancel. Original messages stay on an alternate path in this session.{waitReason && ` ${waitReason}`}</div>}
			<div class="edit-actions">
				{phase !== "sending" && <button type="button" class="btn-ghost edit-cancel" onClick={onClose}>{terminal || phase === "load_error" ? "Close" : "Cancel"}</button>}
				{(ready || phase === "sending") && <button type="button" class="btn-primary edit-send" title="Send edited message (Enter)"
					disabled={!ready || !!waitReason || !edit.hasInput} onClick={() => void edit.send()}>Send ↵</button>}
			</div>
		</section>
	);
}
