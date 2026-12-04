// Pure `form` UiRequest serialization per omp://rpc.md "Inbound response":
//  - radio group / single <select> / lone checkbox → one option value (omitted when unchosen)
//  - checkbox group or multi-select of ≥2 options → array of values (single-option ones → lone value)
//  - text-like → string; number/range → number (empty → omitted)
//  - hidden inputs keep the form's own values
//  - radio/checkbox groups of ≥2 options take an automatic free-text "Other"
//    answer unless an option labelled `Other` already exists (render side).
// The DOM layer extracts `ControlInfo`s from the sanitized form; tests feed
// them directly.

export type FormData = Record<string, string | number | string[]>;

export interface ControlInfo {
	name: string;
	/** input type, or "select" / "select-multiple" / "textarea". */
	type: string;
	value: string;
	checked?: boolean;
	disabled?: boolean;
	/** select controls: all option values, and the selected ones. */
	options?: string[];
	selected?: string[];
	/** Synthetic free-text "Other" entry injected for a radio/checkbox group. */
	isOther?: boolean;
	required?: boolean;
	min?: string;
	max?: string;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
}

const TEXT_TYPES: Record<string, true> = {
	text: true,
	search: true,
	email: true,
	url: true,
	tel: true,
	password: true,
	textarea: true,
	date: true,
	time: true,
	"datetime-local": true,
	month: true,
	week: true,
	color: true,
};
export function groupTakesOther(optionLabels: string[]): boolean {
	if (optionLabels.length < 2) return false;
	return !optionLabels.some(label => label.trim().toLowerCase() === "other");
}

export interface SerializeIssue {
	name: string;
	message: string;
}

export interface SerializeResult {
	data: FormData;
	issues: SerializeIssue[];
}

/** Serializes extracted controls into the `data` record omp expects. */
export function serializeControls(controls: ControlInfo[]): SerializeResult {
	const data: FormData = {};
	const issues: SerializeIssue[] = [];
	const byName = new Map<string, ControlInfo[]>();
	for (const control of controls) {
		if (!control.name || control.disabled) continue;
		const list = byName.get(control.name) ?? [];
		list.push(control);
		byName.set(control.name, list);
	}

	for (const [name, list] of byName) {
		const radios = list.filter(c => c.type === "radio" && !c.isOther);
		const checkboxes = list.filter(c => c.type === "checkbox" && !c.isOther);
		const other = list.find(c => c.isOther);
		const otherText = other?.checked ? other.value.trim() : "";

		if (radios.length > 0) {
			const picked = radios.find(c => c.checked);
			if (otherText) data[name] = otherText;
			else if (picked) data[name] = picked.value;
			else if (radios.some(c => c.required)) issues.push({ name, message: "Choose an option" });
			continue;
		}
		if (checkboxes.length >= 2) {
			const values = checkboxes.filter(c => c.checked).map(c => c.value);
			if (otherText) values.push(otherText);
			data[name] = values;
			if (values.length === 0 && checkboxes.some(c => c.required)) issues.push({ name, message: "Check at least one option" });
			continue;
		}
		if (checkboxes.length === 1) {
			const box = checkboxes[0]!;
			if (box.checked) data[name] = box.value;
			else if (box.required) issues.push({ name, message: "Required" });
			continue;
		}

		const control = list[0]!;
		if (control.type === "select-multiple") {
			const selected = control.selected ?? [];
			const optionCount = control.options?.length ?? 0;
			if (optionCount >= 2) data[name] = selected;
			else if (selected.length > 0) data[name] = selected[0]!;
			if (selected.length === 0 && control.required) issues.push({ name, message: "Select an option" });
			continue;
		}
		if (control.type === "select") {
			const selected = control.selected?.[0] ?? control.value;
			if (selected !== "") data[name] = selected;
			else if (control.required) issues.push({ name, message: "Select an option" });
			continue;
		}
		if (control.type === "number" || control.type === "range") {
			const raw = control.value.trim();
			if (raw === "") {
				if (control.required) issues.push({ name, message: "Required" });
				continue;
			}
			const num = Number(raw);
			if (Number.isNaN(num)) {
				issues.push({ name, message: "Not a number" });
				continue;
			}
			if (control.min !== undefined && control.min !== "" && num < Number(control.min)) issues.push({ name, message: `Minimum ${control.min}` });
			if (control.max !== undefined && control.max !== "" && num > Number(control.max)) issues.push({ name, message: `Maximum ${control.max}` });
			data[name] = num;
			continue;
		}
		if (control.type === "hidden") {
			data[name] = control.value;
			continue;
		}
		if (TEXT_TYPES[control.type]) {
			const text = control.value;
			if (control.required && text.trim() === "") {
				issues.push({ name, message: "Required" });
				continue;
			}
			validateText(control, text, issues);
			data[name] = text;
			continue;
		}
		// Unknown control types (button/submit/file) are skipped.
	}
	return { data, issues };
}

function validateText(control: ControlInfo, text: string, issues: SerializeIssue[]): void {
	const { name } = control;
	if (control.minLength !== undefined && control.minLength > 0 && text.length < control.minLength) {
		issues.push({ name, message: `At least ${control.minLength} characters` });
	}
	if (control.maxLength !== undefined && control.maxLength >= 0 && text.length > control.maxLength) {
		issues.push({ name, message: `At most ${control.maxLength} characters` });
	}
	if (control.pattern) {
		try {
			const re = new RegExp(`^(?:${control.pattern})$`, "u");
			if (text !== "" && !re.test(text)) issues.push({ name, message: "Does not match the required pattern" });
		} catch {
			/* invalid pattern is ignored, per spec */
		}
	}
	if (control.type === "email" && text !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
		issues.push({ name, message: "Not an email address" });
	}
	if (control.type === "url" && text !== "") {
		try {
			new URL(text);
		} catch {
			issues.push({ name, message: "Not a URL" });
		}
	}
}
