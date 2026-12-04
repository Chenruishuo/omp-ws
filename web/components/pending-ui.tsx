// Pending extension-UI requests rendered above the composer:
// confirm, select, input, editor, ask, form.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { UiRequest, UiResponse } from "../../src/shared/protocol.ts";
import type { ControlInfo } from "../lib/form.ts";
import { groupTakesOther, serializeControls } from "../lib/form.ts";
import { sanitizeFormHtml } from "../lib/markdown.ts";
import { app } from "../lib/store.ts";

function respond(response: UiResponse): void {
	app.run({ type: "ui_response", response });
}

function ConfirmCard({ req }: { req: UiRequest & { method: "confirm" } }) {
	return (
		<div class="ui-card">
			<div class="ui-title">{req.title}</div>
			{req.message && <div class="ui-message">{req.message}</div>}
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, confirmed: false })}>
					No
				</button>
				<button class="btn-primary" autoFocus onClick={() => respond({ id: req.id, confirmed: true })}>
					Yes
				</button>
			</div>
		</div>
	);
}

function SelectCard({ req }: { req: UiRequest & { method: "select" } }) {
	const markable = req.selectionMarker ? (req.markableCount ?? req.options.length) : 0;
	const checked = new Set(req.checkedIndices ?? []);
	return (
		<div class="ui-card">
			<div class="ui-title">{req.title}</div>
			<div class="ui-options" role="listbox">
				{req.options.map((option, i) => {
					const detail = req.optionDetails?.[i]?.description;
					const marker =
						i < markable && req.selectionMarker
							? req.selectionMarker === "checkbox"
								? checked.has(i)
									? "☑"
									: "☐"
								: checked.has(i) || req.initialIndex === i
									? "◉"
									: "○"
							: "";
					return (
						<button
							key={i}
							class={`ui-option ${i >= markable && req.selectionMarker ? "ui-option-action" : ""}`}
							autoFocus={i === (req.initialIndex ?? 0)}
							onClick={() => respond({ id: req.id, value: option })}
						>
							{marker && <span class="ui-marker">{marker}</span>}
							<span class="ui-option-label">{option}</span>
							{detail && <span class="ui-option-desc">{detail}</span>}
						</button>
					);
				})}
			</div>
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, cancelled: true })}>
					Cancel
				</button>
			</div>
		</div>
	);
}

function InputCard({ req }: { req: UiRequest & { method: "input" } }) {
	const [value, setValue] = useState("");
	const submit = () => respond({ id: req.id, value });
	const shared = {
		class: "ui-input",
		placeholder: req.placeholder ?? "",
		value,
		autoFocus: true,
		onInput: (e: Event) => setValue((e.target as HTMLInputElement).value),
		onKeyDown: (e: KeyboardEvent) => {
			if (e.key === "Enter") submit();
			if (e.key === "Escape") respond({ id: req.id, cancelled: true });
		},
	};
	return (
		<div class="ui-card">
			<div class="ui-title">{req.title}</div>
			{req.secret ? <input type="password" {...shared} /> : <input type="text" {...shared} />}
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, cancelled: true })}>
					Cancel
				</button>
				<button class="btn-primary" onClick={submit}>
					OK
				</button>
			</div>
		</div>
	);
}

function EditorCard({ req }: { req: UiRequest & { method: "editor" } }) {
	const [value, setValue] = useState(req.prefill ?? "");
	return (
		<div class="ui-card">
			<div class="ui-title">{req.title}</div>
			<textarea class="ui-editor" value={value} autoFocus rows={8} onInput={e => setValue((e.target as HTMLTextAreaElement).value)} />
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, cancelled: true })}>
					Cancel
				</button>
				<button class="btn-primary" onClick={() => respond({ id: req.id, value })}>
					Save
				</button>
			</div>
		</div>
	);
}

interface AskAnswerDraft {
	selected: Set<string>;
	custom: string;
}

function AskCard({ req }: { req: UiRequest & { method: "ask" } }) {
	const [drafts, setDrafts] = useState<AskAnswerDraft[]>(() => req.questions.map(() => ({ selected: new Set<string>(), custom: "" })));
	const [error, setError] = useState("");

	const toggle = (qi: number, label: string, multi: boolean) => {
		setDrafts(prev =>
			prev.map((draft, i) => {
				if (i !== qi) return draft;
				const selected = new Set(draft.selected);
				if (selected.has(label)) selected.delete(label);
				else {
					if (!multi) selected.clear();
					selected.add(label);
				}
				// single-select: an option replaces the custom text
				return { selected, custom: multi ? draft.custom : selected.size > 0 ? "" : draft.custom };
			}),
		);
	};

	const submit = () => {
		const answers = req.questions.map((q, i) => {
			const draft = drafts[i] ?? { selected: new Set<string>(), custom: "" };
			const custom = draft.custom.trim();
			return {
				id: q.id,
				selectedOptions: [...draft.selected],
				...(custom ? { customInput: custom } : {}),
			};
		});
		for (const [i, answer] of answers.entries()) {
			const q = req.questions[i]!;
			if (!q.multi && answer.selectedOptions.length > 0 && answer.customInput) {
				setError(`"${q.question}": choose an option or write an answer, not both`);
				return;
			}
		}
		setError("");
		respond({ id: req.id, answers });
	};

	return (
		<div class="ui-card">
			{req.questions.map((q, qi) => {
				const draft = drafts[qi] ?? { selected: new Set<string>(), custom: "" };
				return (
					<div key={q.id} class="ask-question">
						{q.header && <div class="ask-header">{q.header}</div>}
						<div class="ui-title">{q.question}</div>
						<div class="ui-options">
							{q.options.map((option, oi) => (
								<label key={oi} class={`ask-option ${draft.selected.has(option.label) ? "selected" : ""}`}>
									<input
										type={q.multi ? "checkbox" : "radio"}
										name={`ask-${req.id}-${qi}`}
										checked={draft.selected.has(option.label)}
										onClick={() => toggle(qi, option.label, q.multi === true)}
									/>
									<span class="ui-option-label">
										{option.label}
										{q.recommended === oi && <span class="ask-recommended"> ★</span>}
									</span>
									{option.description && <span class="ui-option-desc">{option.description}</span>}
								</label>
							))}
						</div>
						<input
							class="ui-input ask-custom"
							placeholder="Or write your own answer…"
							value={draft.custom}
							onInput={e => {
								const value = (e.target as HTMLInputElement).value;
								setDrafts(prev => prev.map((d, i) => (i === qi ? { ...d, custom: value } : d)));
							}}
						/>
					</div>
				);
			})}
			{error && <div class="form-error">{error}</div>}
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, cancelled: true })}>
					Cancel
				</button>
				<button class="btn-primary" onClick={submit}>
					Answer
				</button>
			</div>
		</div>
	);
}

/** Injects the automatic "Other" rows into rendered radio/checkbox groups. */
function injectOtherRows(form: HTMLFormElement): void {
	const groups: Record<string, HTMLInputElement[]> = Object.create(null);
	for (const el of [...form.querySelectorAll<HTMLInputElement>("input[type=radio][name],input[type=checkbox][name]")]) {
		(groups[`${el.type}:${el.name}`] ??= []).push(el);
	}
	for (const sameType of Object.values(groups)) {
		const { type, name } = sameType[0]!;
		if (sameType.length < 2) continue;
		const labels = sameType.map(input => input.labels?.[0]?.textContent?.trim() || input.value);
		if (!groupTakesOther(labels)) continue;
		const row = document.createElement("label");
		row.className = "form-other-row";
		const marker = document.createElement("input");
		marker.type = type;
		marker.name = name;
		marker.dataset.ompwsOther = "1";
		const text = document.createElement("input");
		text.type = "text";
		text.placeholder = "Other…";
		text.className = "form-other-text";
		text.addEventListener("input", () => {
			if (text.value.trim()) marker.checked = true;
		});
		marker.addEventListener("change", () => {
			if (marker.checked) text.focus();
		});
		row.append(marker, document.createTextNode(" Other: "), text);
		const anchor = sameType[sameType.length - 1]?.closest("label") ?? sameType[sameType.length - 1];
		anchor?.insertAdjacentElement("afterend", row);
	}
}

function extractControls(form: HTMLFormElement): ControlInfo[] {
	const controls: ControlInfo[] = [];
	for (const el of [...form.elements]) {
		if (el.matches(":disabled") && !(el instanceof HTMLInputElement && (el.type === "radio" || el.type === "checkbox"))) continue;
		if (el instanceof HTMLInputElement) {
			if (el.type === "submit" || el.type === "button" || el.type === "reset" || el.type === "file" || el.type === "image") continue;
			if (el.dataset.ompwsOther === "1") {
				const text = el.closest("label")?.querySelector<HTMLInputElement>(".form-other-text");
				controls.push({ name: el.name, type: el.type, value: text?.value ?? "", checked: el.checked, isOther: true, disabled: el.disabled });
				continue;
			}
			if (el.classList.contains("form-other-text")) continue;
			controls.push({
				name: el.name,
				type: el.type,
				value: el.value,
				checked: el.checked,
				disabled: el.matches(":disabled"),
				required: el.required,
				min: el.min,
				max: el.max,
				...(el.minLength >= 0 ? { minLength: el.minLength } : {}),
				...(el.maxLength >= 0 ? { maxLength: el.maxLength } : {}),
				...(el.pattern ? { pattern: el.pattern } : {}),
			});
		} else if (el instanceof HTMLSelectElement) {
			const options = [...el.options];
			const enabled = new Set(options.filter(o => !o.matches(":disabled")).map(o => o.value));
			controls.push({
				name: el.name,
				type: el.multiple ? "select-multiple" : "select",
				value: el.value,
				options: options.map(o => o.value),
				disabledOptions: options.filter(o => !enabled.has(o.value)).map(o => o.value),
				selected: [...el.selectedOptions].filter(o => !o.matches(":disabled")).map(o => o.value),
				disabled: el.disabled,
				required: el.required,
			});
		} else if (el instanceof HTMLTextAreaElement) {
			controls.push({
				name: el.name,
				type: "textarea",
				value: el.value,
				disabled: el.disabled,
				required: el.required,
				...(el.minLength >= 0 ? { minLength: el.minLength } : {}),
				...(el.maxLength >= 0 ? { maxLength: el.maxLength } : {}),
			});
		}
	}
	return controls;
}

function FormCard({ req }: { req: UiRequest & { method: "form" } }) {
	const ref = useRef<HTMLFormElement>(null);
	const [error, setError] = useState("");
	const html = useMemo(() => sanitizeFormHtml(req.html), [req.html]);

	useEffect(() => {
		const host = ref.current;
		if (!host) return;
		const inner = host.querySelector("form");
		// The sanitized HTML usually carries its own <form>; hoist its children.
		if (inner) inner.replaceWith(...inner.childNodes);
		injectOtherRows(host);
	}, [html]);

	const submit = () => {
		const form = ref.current;
		if (!form) return;
		const { data, issues } = serializeControls(extractControls(form));
		if (issues.length > 0) {
			setError(issues.map(issue => `${issue.name}: ${issue.message}`).join("; "));
			return;
		}
		setError("");
		respond({ id: req.id, data });
	};

	return (
		<div class="ui-card ui-form-card">
			<form
				ref={ref}
				class="ui-form"
				noValidate
				onSubmit={e => {
					e.preventDefault();
					submit();
				}}
				// eslint-disable-next-line react/no-danger
				dangerouslySetInnerHTML={{ __html: html }}
			/>
			{error && <div class="form-error">{error}</div>}
			<div class="ui-actions">
				<button class="btn-ghost" onClick={() => respond({ id: req.id, cancelled: true })}>
					Cancel
				</button>
				<button class="btn-primary" onClick={submit}>
					Submit
				</button>
			</div>
		</div>
	);
}

export function PendingUi({ requests }: { requests: UiRequest[] }) {
	if (requests.length === 0) return null;
	return (
		<div class="pending-ui">
			{requests.map(req => {
				switch (req.method) {
					case "confirm":
						return <ConfirmCard key={req.id} req={req} />;
					case "select":
						return <SelectCard key={req.id} req={req} />;
					case "input":
						return <InputCard key={req.id} req={req} />;
					case "editor":
						return <EditorCard key={req.id} req={req} />;
					case "ask":
						return <AskCard key={req.id} req={req} />;
					case "form":
						return <FormCard key={req.id} req={req} />;
				}
			})}
		</div>
	);
}
