// New-session dialog: cwd suggestions, launch overrides, and past conversations.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CreateSessionRequest, OmpSessionInfo, PresetsResponse } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { app } from "../lib/store.ts";

const THINKING_LEVELS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];

function ago(mtimeMs: number): string {
	const mins = Math.max(0, Math.round((Date.now() - mtimeMs) / 60_000));
	if (mins < 60) return `${mins}m ago`;
	if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
	return `${Math.round(mins / (60 * 24))}d ago`;
}

export function NewSessionDialog({ resumeOnly }: { resumeOnly: boolean }) {
	const initialInput = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => { initialInput.current?.focus(); }, [resumeOnly]);
	const [presets, setPresets] = useState<PresetsResponse | null>(null);
	const [cwd, setCwd] = useState("");
	const [preset, setPreset] = useState("");
	const [model, setModel] = useState("");
	const [thinking, setThinking] = useState("");
	const [resume, setResume] = useState("");
	const [past, setPast] = useState<OmpSessionInfo[]>([]);
	const [listingStatus, setListingStatus] = useState("Loading past conversations…");
	const [filter, setFilter] = useState("");
	const [cwdOpen, setCwdOpen] = useState(false);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	useEffect(() => {
		void api.ompSessions().then(sessions => {
			setPast(sessions);
			setListingStatus(sessions.length ? "" : "No past conversations available.");
		}, err => setListingStatus(`Could not list past conversations: ${err instanceof Error ? err.message : String(err)}`));
		void api.presets().then(
			p => {
				setPresets(p);
				setCwd(prev => prev || p.recentCwds[0] || p.home);
			},
			() => { setPresets({ presets: [], recentCwds: [], home: "~" }); setError("Could not load presets or recent directories."); },
		);
	}, []);

	const close = () => app.setModal(null);

	const create = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		const req: CreateSessionRequest = {
			cwd: cwd.trim() || presets?.home || "~",
			...(preset ? { preset } : {}),
			...(model.trim() ? { model: model.trim() } : {}),
			...(thinking ? { thinkingLevel: thinking } : {}),
			...(resume.trim() ? { resumeSessionId: resume.trim() } : {}),
			...(name.trim() ? { name: name.trim() } : {}),
		};
		try {
			const summary = await api.createSession(req);
			close();
			await app.refreshSessions();
			app.selectSession(summary.id);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const selectedPreset = presets?.presets.find(p => p.name === preset);

	const needle = filter.trim().toLowerCase();
	const shown = needle ? past.filter(s => `${s.title} ${s.cwd} ${s.id}`.toLowerCase().includes(needle)) : past;
	const recentDirs = [...new Set([...(presets?.recentCwds ?? []), ...(presets?.home ? [presets.home] : [])])];

	return (
		<div class="overlay" onClick={e => !busy && e.target === e.currentTarget && close()} onKeyDown={e => {
			if (!busy && e.key === "Escape" && !e.isComposing) {
				e.stopPropagation();
				if (cwdOpen) setCwdOpen(false); else close();
			}
		}}>
			<div class="dialog new-session-dialog" role="dialog" aria-modal="true" aria-label={resumeOnly ? "Resume session" : "New session"}>
				<div class="dialog-title">{resumeOnly ? "Resume a past conversation" : "New session"}</div>
				<div class="session-fields">
				<div class="field">
					<label for="new-session-cwd">Working directory</label>
					<div class="cwd-wrap">
						<input
							id="new-session-cwd"
							value={cwd}
							ref={resumeOnly ? undefined : initialInput}
							onInput={e => setCwd((e.target as HTMLInputElement).value)}
							placeholder={presets?.home ?? "~"}
						/>
						{recentDirs.length > 0 && (
							<button type="button" class="cwd-toggle" aria-label="Recent directories" aria-expanded={cwdOpen} onClick={() => setCwdOpen(o => !o)}>
								▾
							</button>
						)}
					</div>
					{cwdOpen && (
						<div class="resume-list cwd-menu">
							{recentDirs.map(dir => (
								<button
									key={dir}
									type="button"
									class={`resume-item${cwd === dir ? " selected" : ""}`}
									onClick={() => {
										setCwd(dir);
										setCwdOpen(false);
									}}
								>
									<span class="resume-title">{dir}</span>
								</button>
							))}
						</div>
					)}
				</div>
				<div class="field-row">
					<label class="field">
						<span>Preset</span>
						<select value={preset} onInput={e => setPreset((e.target as HTMLSelectElement).value)}>
							<option value="">(none)</option>
							{(presets?.presets ?? []).map(p => (
								<option key={p.name} value={p.name}>
									{p.name}
									{p.defaultModel ? ` — ${p.defaultModel}` : ""}
								</option>
							))}
						</select>
					</label>
					<label class="field">
						<span>Thinking</span>
						<select value={thinking} onInput={e => setThinking((e.target as HTMLSelectElement).value)}>
							{THINKING_LEVELS.map(level => (
								<option key={level} value={level}>
									{level || "(default)"}
								</option>
							))}
						</select>
					</label>
				</div>
				<label class="field">
					<span>Model override (provider/model)</span>
					<input
						value={model}
						onInput={e => setModel((e.target as HTMLInputElement).value)}
						placeholder={selectedPreset?.defaultModel ?? presets?.defaultModel ?? "provider/model-id"}
					/>
				</label>
				<label class="field">
					<span>Session name (optional)</span>
					<input value={name} onInput={e => setName((e.target as HTMLInputElement).value)} placeholder="auto" />
				</label>
				{listingStatus && <div class="empty-note" role="status">{listingStatus}</div>}
				{(resumeOnly || past.length > 0) && (
					<div class="field">
						<span>Resume a past conversation ({past.length})</span>
						<input
							class="resume-filter"
							aria-label="Search past conversations"
							ref={resumeOnly ? initialInput : undefined}
							value={filter}
							onInput={e => setFilter((e.target as HTMLInputElement).value)}
							placeholder="search title / directory / id"
						/>
						<div class="resume-list">
							{!shown.length && !listingStatus && <div class="empty-note">No matching conversations.</div>}
							{shown.map(s => (
								<button
									key={s.id}
									type="button"
									class={`resume-item${resume.trim() === s.id ? " selected" : ""}`}
									disabled={s.held !== false}
									title={s.held === null ? "Could not verify session ownership" : s.held ? "A running omp process holds this session" : s.id}
									onClick={() => {
										if (resume.trim() === s.id) {
											setResume("");
										} else {
											setResume(s.id);
											setCwd(s.cwd);
										}
									}}
								>
									<span class="resume-title">{s.title || s.id.slice(0, 8)}</span>
									<span class="resume-meta">
										{s.cwd} · {ago(s.mtimeMs)}
										{s.held === null ? " · ownership unknown" : s.held ? " · in use" : ""}
									</span>
								</button>
							))}
						</div>
					</div>
				)}
				<label class="field">
					<span>Resume omp session id{resumeOnly ? "" : " (optional)"}</span>
					<input value={resume} onInput={e => setResume((e.target as HTMLInputElement).value)} placeholder="existing session UUID" />
				</label>
				{error && <div class="form-error">{error}</div>}
				</div>
				<div class="dialog-actions">
					<button class="btn-ghost" disabled={busy} onClick={close}>
						Cancel
					</button>
					<button class="btn-primary" disabled={busy || (!cwd.trim() && !presets) || (resumeOnly && !resume.trim())} onClick={() => void create()}>
						{busy ? "Opening…" : resumeOnly || resume.trim() ? "Resume" : "Create"}
					</button>
				</div>
			</div>
		</div>
	);
}
