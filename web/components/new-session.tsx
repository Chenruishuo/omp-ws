// New-session dialog: cwd suggestions, launch overrides, and past conversations.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ClientCommand, CreateSessionRequest, OmpSessionInfo, PresetsResponse, SessionSummary } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { app } from "../lib/store.ts";
import { CwdPicker } from "./cwd-picker.tsx";

const THINKING_LEVELS = ["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"];
function ago(mtimeMs: number): string {
	const mins = Math.max(0, Math.round((Date.now() - mtimeMs) / 60_000));
	if (mins < 60) return `${mins}m ago`;
	if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
	return `${Math.round(mins / (60 * 24))}d ago`;
}

export function NewSessionDialog({ resumeOnly, move }: { resumeOnly: boolean; move?: SessionSummary }) {
	const initialInput = useRef<HTMLInputElement>(null);
	useLayoutEffect(() => { initialInput.current?.focus(); }, [resumeOnly, !!move]);
	const [presets, setPresets] = useState<PresetsResponse | null>(null);
	const [cwd, setCwd] = useState(move?.cwd ?? "");
	const cwdTouched = useRef(false);
	const [preset, setPreset] = useState("");
	const [model, setModel] = useState("");
	const [thinking, setThinking] = useState("");
	const [resume, setResume] = useState("");
	const [past, setPast] = useState<OmpSessionInfo[]>([]);
	const [listingStatus, setListingStatus] = useState("Loading past conversations…");
	const [filter, setFilter] = useState("");
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [creatingFolder, setCreatingFolder] = useState(false);
	const [error, setError] = useState("");

	useEffect(() => {
		if (!move) void api.ompSessions().then(sessions => {
			setPast(sessions);
			setListingStatus(sessions.length ? "" : "No past conversations available.");
		}, err => setListingStatus(`Could not list past conversations: ${err instanceof Error ? err.message : String(err)}`));
		void api.presets().then(
			p => {
				setPresets(p);
				if (!move && !cwdTouched.current) setCwd(prev => prev || p.recentCwds[0] || p.home);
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
			cwd: cwd.trim() ? cwd : presets?.home || "~",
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

	const targetCwd = cwd.trim() ? cwd : "";
	const moveBlocked = move
		? (move.status === "running" || move.status === "waiting" || move.status === "starting"
			? "This session is busy. Stop it before moving."
			: !targetCwd
				? "Choose a target directory."
				: targetCwd === move.cwd
					? "Already in this directory."
					: "")
		: "";

	const doMove = async () => {
		if (!move || busy || moveBlocked || !targetCwd) return;
		setBusy(true);
		setError("");
		const cmd: ClientCommand = {
			type: "move",
			cwd: targetCwd,
			expectedSessionId: move.ompSessionId,
			expectedHistoryToken: move.historyToken,
			expectedCwd: move.cwd,
		};
		// A startup hook can ask for input before restart completes. Never cover it with a modal.
		close();
		try {
			await app.cmd(cmd, move.id);
			app.toast("info", `Moved ${move.title} to ${targetCwd}`);
		} catch (err) {
			app.toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const selectedPreset = presets?.presets.find(p => p.name === preset);

	const needle = filter.trim().toLowerCase();
	const shown = needle ? past.filter(s => `${s.title} ${s.cwd} ${s.id}`.toLowerCase().includes(needle)) : past;
	const recentDirs = [...new Set([...(presets?.recentCwds ?? []), ...(presets?.home ? [presets.home] : [])])];

	const onCwdEnter = () => {
		if (!busy && !creatingFolder && (cwd.trim() || presets) && (!resumeOnly || resume.trim())) void create();
	};

	return (
		<div class="overlay" onClick={e => !busy && e.target === e.currentTarget && close()} onKeyDown={e => {
			if (!busy && e.key === "Escape" && !e.isComposing && e.keyCode !== 229) {
				e.stopPropagation();
				close();
			}
		}}>
			<div class="dialog new-session-dialog" role="dialog" aria-modal="true" aria-label={move ? "Move session" : resumeOnly ? "Resume session" : "New session"}>
				<div class="dialog-title">{move ? "Move session" : resumeOnly ? "Resume a past conversation" : "New session"}</div>
				<div class="session-fields">
				{move && (
					<div class="move-summary">
						<div class="move-row">
							<span class="move-label">Session</span>
							<span class="move-value">{move.title || move.id.slice(0, 8)}</span>
						</div>
						<div class="move-row">
							<span class="move-label">From</span>
							<span class="move-value move-path" title={move.cwd}>{move.cwd}</span>
						</div>
						<div class="move-row">
							<span class="move-label">To</span>
							<span class="move-value move-path" title={targetCwd}>{targetCwd || "Choose a directory"}</span>
						</div>
						<div class="move-note">
							Conversation history follows the session. Project files stay where they are. An idle session will restart; a sleeping one stays asleep.
						</div>
					</div>
				)}
				<CwdPicker
					id="new-session-cwd"
					value={cwd}
					onChange={path => { cwdTouched.current = true; setCwd(path); }}
					onEnter={move ? undefined : onCwdEnter}
					placeholder={presets?.home ?? "~"}
					recentDirs={recentDirs}
					inputRef={resumeOnly ? undefined : initialInput}
					disabled={busy}
					onCreating={active => { if (active) cwdTouched.current = true; setCreatingFolder(active); }}
					label={move ? "New working directory" : "Working directory"}
				/>
				{resume.trim() && <div class="empty-note">Resume uses the saved project if available. To change it, resume first and then use Move in the sidebar.</div>}
				{!move && <>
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
				</>}
				{!move && listingStatus && <div class="empty-note" role="status">{listingStatus}</div>}
				{!move && (resumeOnly || past.length > 0) && (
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
									disabled={creatingFolder || s.held !== false}
									title={s.held === null ? "Could not verify session ownership" : s.held ? "A running omp process holds this session" : s.id}
									onClick={() => {
										if (resume.trim() === s.id) {
											setResume("");
										} else {
											cwdTouched.current = true;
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
				{!move && <label class="field">
					<span>Resume omp session id{resumeOnly ? "" : " (optional)"}</span>
					<input value={resume} onInput={e => setResume((e.target as HTMLInputElement).value)} placeholder="existing session UUID" />
				</label>}
				{error && <div class="form-error">{error}</div>}
				</div>
				<div class="dialog-actions">
					{move && moveBlocked && <span class="empty-note" role="status">{moveBlocked}</span>}
					<button class="btn-ghost" disabled={busy} onClick={close}>
						Cancel
					</button>
					{move ? (
						<button class="btn-primary" disabled={busy || creatingFolder || !!moveBlocked} onClick={() => void doMove()}>
							{busy ? "Moving…" : "Move here"}
						</button>
					) : (
						<button class="btn-primary" disabled={busy || creatingFolder || (!cwd.trim() && !presets) || (resumeOnly && !resume.trim())} onClick={() => void create()}>
							{busy ? "Opening…" : resumeOnly || resume.trim() ? "Resume" : "Create"}
						</button>
					)}
				</div>
			</div>
		</div>
	);
}
