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
	disabledOptions?: string[];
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
	const data: FormData = Object.create(null);
	const issues: SerializeIssue[] = [];
	const byName = new Map<string, ControlInfo[]>();
	for (const control of controls) {
		if (!control.name || (control.disabled && control.type !== "radio" && control.type !== "checkbox")) continue;
		const list = byName.get(control.name) ?? [];
		list.push(control);
		byName.set(control.name, list);
	}

	for (const [name, list] of byName) {
		if (list.length > 1) {
			const fields: ControlInfo[][] = [];
			const choices = new Map<string, ControlInfo[]>();
			for (const c of list) {
				if (c.type === "hidden") continue;
				if (c.type !== "radio" && c.type !== "checkbox") { fields.push([c]); continue; }
				let group = choices.get(c.type);
				if (!group) { group = []; choices.set(c.type, group); fields.push(group); }
				group.push(c);
			}
			if (fields.length > 1) {
				serializeSharedName(name, fields, data, issues);
				continue;
			}
		}
		const radios = list.filter(c => c.type === "radio" && !c.isOther);
		const checkboxes = list.filter(c => c.type === "checkbox" && !c.isOther);
		if (list.every(c => c.disabled)) continue;
		const other = list.find(c => c.isOther && !c.disabled);
		const otherText = other?.checked ? other.value.trim() : "";
		if (otherText && list.some(c => c.disabled && c.value === otherText) && !list.some(c => !c.disabled && !c.isOther && c.value === otherText)) {
			issues.push({ name, message: "Option is disabled" });
			continue;
		}

		if (radios.length > 0) {
			const picked = radios.find(c => c.checked && !c.disabled);
			if (otherText) data[name] = otherText;
			else if (picked) data[name] = picked.value;
			else if (radios.some(c => c.required)) issues.push({ name, message: "Choose an option" });
			continue;
		}
		if (checkboxes.length >= 2) {
			const values = checkboxes.filter(c => c.checked && !c.disabled).map(c => c.value);
			if (otherText) values.push(otherText);
			data[name] = [...new Set(values)];
			if (values.length === 0 && checkboxes.some(c => c.required)) issues.push({ name, message: "Check at least one option" });
			continue;
		}
		if (checkboxes.length === 1) {
			const box = checkboxes[0]!;
			if (box.checked) data[name] = box.value;
			else if (box.required) issues.push({ name, message: "Required" });
			continue;
		}

		const control = list.find(c => c.type !== "hidden") ?? list[0]!;
		if (control.type === "select-multiple") {
			const selected = [...new Set(control.selected ?? [])];
			const optionCount = control.options?.length ?? 0;
			if (optionCount >= 2) data[name] = selected;
			else if (selected.length > 0) data[name] = selected[0]!;
			if (selected.length === 0 && control.required) issues.push({ name, message: "Select an option" });
			continue;
		}
		if (control.type === "select") {
			const selected = control.selected === undefined ? control.value : (control.selected[0] ?? "");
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
			if (!Number.isFinite(num)) {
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

/** RPC has one entry per name, not one per field. Never silently discard a conflicting answer. */
function serializeSharedName(name: string, fields: ControlInfo[][], data: FormData, issues: SerializeIssue[]): void {
	let entry: FormData[string] | undefined;
	for (const field of fields) {
		const result = serializeControls(field);
		const value = result.data[name];
		if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) continue;
		if (entry !== undefined && JSON.stringify(value) !== JSON.stringify(entry)) {
			issues.push({ name, message: "Fields with the same name must share one answer" });
			return;
		}
		entry = value;
	}
	if (entry !== undefined) data[name] = entry;
	for (const group of fields) {
		const c = group[0]!;
		const required = group.some(f => f.required && !f.disabled);
		if (c.type === "radio" || c.type === "checkbox" || c.type === "select" || c.type === "select-multiple") {
			const choices = group.filter(f => !f.isOther);
			const options = c.options ?? choices.map(f => f.value);
			const enabled = c.options ? options.filter(v => !c.disabledOptions?.includes(v)) : choices.filter(f => !f.disabled).map(f => f.value);
			const multi = (c.type === "select-multiple" || c.type === "checkbox") && options.length >= 2;
			const values = Array.isArray(entry) ? entry : typeof entry === "string" ? [entry] : [];
			const unknown = values.filter(v => !options.includes(v));
			const carried = Array.isArray(entry) === multi && values.every(v => !options.includes(v) || enabled.includes(v)) &&
				(unknown.length === 0 || (unknown.length === 1 && group.some(f => f.isOther)));
			if (required && (!carried || !values.length)) issues.push({ name, message: "Required choice cannot use the shared answer" });
		} else {
			const numeric = c.type === "number" || c.type === "range";
			const value = typeof entry === "string" || (numeric && typeof entry === "number") ? String(entry) : "";
			issues.push(...serializeControls([{ ...c, value }]).issues);
		}
	}
}

function validateText(control: ControlInfo, text: string, issues: SerializeIssue[]): void {
	if (!text.trim()) return;
	const { name } = control;
	if (control.minLength !== undefined && control.minLength > 0 && text.length < control.minLength) {
		issues.push({ name, message: `At least ${control.minLength} characters` });
	}
	if (control.maxLength !== undefined && control.maxLength >= 0 && text.length > control.maxLength) {
		issues.push({ name, message: `At most ${control.maxLength} characters` });
	}
	if (control.pattern) {
		try {
			const re = new RegExp(`^(?:${control.pattern})$`, "v");
			if (text !== "" && !re.test(text)) issues.push({ name, message: "Does not match the required pattern" });
		} catch {
			/* invalid pattern is ignored, per spec */
		}
	}
	if (control.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) {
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
