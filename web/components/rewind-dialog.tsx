import { useLayoutEffect, useRef } from "preact/hooks";
import type { RewindPicker } from "../lib/rewind.ts";
import { app } from "../lib/store.ts";
import { ReloadHistory } from "./reload-history.tsx";

export function RewindDialog({ picker, hasDraft, suspended }: { picker: RewindPicker; hasDraft: boolean; suspended: boolean }) {
	const dialog = useRef<HTMLDialogElement>(null);
	const view = picker.view;
	const expectedSessionId = app.transcriptSessionId;
	const stale = view.phase === "targets" && !app.isDisplayedSession(picker.workspaceId, view.list.sourceSessionId);
	const close = () => {
		if (app.modal !== picker) return;
		dialog.current?.close();
		app.setModal(null);
	};

	// Release the native focus trap for extension hooks. The underlying transaction and its draft
	// live in the store, even when the phone's Board pane unmounts this whole component.
	useLayoutEffect(() => {
		if (suspended) {
			document.getElementById("rewind-pending")?.focus();
			return;
		}
		const el = dialog.current!;
		el.showModal();
		return () => el.close();
	}, [picker, suspended]);

	return (
		<dialog ref={dialog} class="dialog" style={{ color: "inherit" }} aria-labelledby="rewind-title" aria-describedby="rewind-help"
			onCancel={e => { e.preventDefault(); close(); }}>
			<div id="rewind-title" class="dialog-title">Rewind conversation</div>
			<p id="rewind-help">When the session is idle and has no queued input, choose a message on the current branch. Rewind keeps the original conversation and does not change your files. A user message opens as an unsent draft.</p>
			{view.phase === "loading" && <p role="status">Loading messages…</p>}
			{(view.phase === "error" || view.phase === "unknown") && <>
				<div class="form-error" role="alert">{view.message}</div>
				<ReloadHistory key={picker.workspaceId} workspaceId={picker.workspaceId} />
			</>}
			{view.phase === "applying" && <p role="status">Rewinding… Closing now won’t cancel the rewind or load its draft.</p>}
			{view.phase === "committed" && <>
				<p class="ui-message" role="status">{view.message}</p>
				{view.recovery && <div class="field">
					<label for="rewind-recovered-text">Recovered input (not inserted). Check the current conversation before using it.</label>
					<textarea id="rewind-recovered-text" class="ui-editor" readOnly value={view.recovery.text} />
					{view.recovery.images.map((img, i) => <a key={i} href={`data:${img.mimeType};base64,${img.data}`} download>Save recovered image {i + 1}</a>)}
					<button type="button" class="btn-ghost" disabled={view.refresh !== "done" || hasDraft || !app.isDisplayedSession(picker.workspaceId, expectedSessionId)}
						onClick={() => picker.useRecoveredDraft(expectedSessionId)}>Use in the current empty composer</button>
				</div>}
			</>}
			{view.phase === "targets" && <>
				{hasDraft && <p class="ui-message">Clear or save your draft before choosing a user message. Other targets keep your draft.</p>}
				{stale && <div class="form-error" role="alert">The active conversation changed. Reload the targets.</div>}
				{view.list.targets.length === 0 ? <p class="empty-note">No messages to rewind to.</p> : (
					<div class="resume-list" aria-label="Messages, newest first">
						{view.list.targets.map(row => (
							<button type="button" key={row.entryId} class="resume-item" disabled={stale || (row.role === "user" && hasDraft)} onClick={() => void picker.pick(view.list, row)}>
								<span class="resume-meta">{row.role}</span>
								<span class="resume-title" title={row.preview}>{row.preview || "(no preview)"}</span>
							</button>
						))}
					</div>
				)}
			</>}
			<div class="dialog-actions">
				{(stale || view.phase === "error") && <button type="button" class="btn-ghost" onClick={() => void picker.load()}>Reload targets</button>}
				{view.phase === "committed" && view.refresh !== "done" && <button type="button" class="btn-ghost" disabled={view.refresh === "loading"} onClick={() => void picker.reloadHistory()}>Reload history</button>}
				<button type="button" autoFocus class="btn-ghost" onClick={close}>{view.phase === "applying" || view.phase === "unknown" || view.phase === "committed" ? "Close" : "Cancel"}</button>
			</div>
		</dialog>
	);
}
