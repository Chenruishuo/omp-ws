// Parses the simple HTML <form> of an omp `form` UiRequest into a model the
// Feishu card form container can render, and converts a card form submit
// (`action.form_value`) back into the `data` shape omp expects
// (see omp://rpc.md "Inbound response": Record<string, string|number|string[]>).
import { isRecord } from "../shared/messages.ts";

export interface FormOption {
	value: string;
	label: string;
}

export type FormField =
	| { kind: "radio"; name: string; options: FormOption[]; initial?: string }
	| { kind: "checkbox"; name: string; options: FormOption[]; checked: string[] }
	| { kind: "select"; name: string; multiple: boolean; options: FormOption[]; initial: string[] }
	| { kind: "text"; name: string; inputType: "text" | "number" | "textarea"; initial: string; label?: string }
	| { kind: "hidden"; name: string; value: string };

export type FormItem = { kind: "text"; text: string } | { kind: "field"; field: FormField };

export interface ParsedForm {
	items: FormItem[];
	fields: FormField[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function decodeEntities(text: string): string {
	return text.replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+\d*);/g, (whole, body: string) => {
		if (body.startsWith("#")) {
			const cp = body.startsWith("#x") ? parseInt(body.slice(2), 16) : Number(body.slice(1));
			return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : "\uFFFD";
		}
		return Object.hasOwn(ENTITIES, body) ? ENTITIES[body]! : whole;
	});
}

interface TagToken {
	kind: "tag";
	name: string;
	closing: boolean;
	attrs: Record<string, string>;
}
interface TextToken {
	kind: "text";
	text: string;
}

function parseAttrs(raw: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s"'>]+))?/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(raw)) !== null) {
		const name = m[1]!.toLowerCase();
		const quoted = m[3] ?? m[4];
		attrs[name] = decodeEntities(quoted ?? (m[2] === undefined ? "" : m[2]));
	}
	return attrs;
}

function tokenize(html: string): (TagToken | TextToken)[] {
	const tokens: (TagToken | TextToken)[] = [];
	const re = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) !== null) {
		if (m.index > last) tokens.push({ kind: "text", text: decodeEntities(html.slice(last, m.index)) });
		tokens.push({ kind: "tag", name: m[2]!.toLowerCase(), closing: m[1] === "/", attrs: parseAttrs(m[3] ?? "") });
		last = re.lastIndex;
	}
	if (last < html.length) tokens.push({ kind: "text", text: decodeEntities(html.slice(last)) });
	return tokens;
}

/** Tags with no form semantics whose text content still shows as question text. */
const PASSTHROUGH_TAGS: Record<string, true> = {
	form: true, p: true, div: true, span: true, label: true, fieldset: true, legend: true,
	h1: true, h2: true, h3: true, h4: true, h5: true, h6: true,
	b: true, strong: true, i: true, em: true, u: true, small: true,
	ul: true, ol: true, li: true, br: true, hr: true, code: true, pre: true, section: true,
};
const SUPPORTED_INPUT_TYPES: Record<string, true> = { radio: true, checkbox: true, text: true, number: true, hidden: true, "": true };

/**
 * Parses a "simple" form: radio / checkbox groups, selects, text / number
 * inputs, textareas, hidden inputs, plus free text. Returns null when the form
 * uses anything else (date pickers, file inputs, buttons with semantics, ...):
 * the caller then shows "Answer in the web workspace".
 */
export function parseSimpleForm(html: string): ParsedForm | null {
	const tokens = tokenize(html);
	const items: FormItem[] = [];
	const fieldsByName = new Map<string, FormField>();
	let textBuffer = "";
	/** Option whose label is the next text run (radio/checkbox just seen). */
	let awaitingLabel: FormOption | null = null;
	let select: { field: Extract<FormField, { kind: "select" }>; option: FormOption | null; selected: FormOption[] } | null = null;
	let textarea: { field: Extract<FormField, { kind: "text" }>; buffer: string } | null = null;

	const flushText = (): void => {
		const text = textBuffer.replace(/\s+/g, " ").trim();
		textBuffer = "";
		if (text) items.push({ kind: "text", text });
	};
	const addField = (field: FormField): boolean => {
		if (fieldsByName.has(field.name)) return false; // same-name shape merging is out of "simple" scope
		fieldsByName.set(field.name, field);
		items.push({ kind: "field", field });
		return true;
	};

	for (const token of tokens) {
		if (token.kind === "text") {
			if (textarea) {
				textarea.buffer += token.text;
			} else if (select?.option) {
				select.option.label += token.text;
			} else if (awaitingLabel) {
				const label = token.text.replace(/\s+/g, " ").trim();
				if (label) {
					awaitingLabel.label = label;
					awaitingLabel = null;
				}
			} else {
				textBuffer += token.text;
			}
			continue;
		}
		const tag = token.name;
		// These constraints cannot be represented faithfully by the card controls.
		if (["disabled", "readonly", "required", "min", "max", "minlength", "maxlength", "pattern", "step"].some(k => k in token.attrs)) return null;
		if (textarea) {
			if (tag === "textarea" && token.closing) {
				textarea.field.initial = textarea.buffer;
				textarea = null;
			} else {
				return null; // markup inside textarea: not simple
			}
			continue;
		}
		if (select) {
			if (tag === "option") {
				if (select.option) select.option.label = select.option.label.trim();
				if (token.closing) {
					select.option = null;
				} else {
					const option: FormOption = { value: token.attrs.value ?? "", label: "" };
					if ("value" in token.attrs && token.attrs.value === "") return null; // a card option cannot carry an empty value
					if ("selected" in token.attrs) select.selected.push(option);
					select.field.options.push(option);
					select.option = option;
				}
				continue;
			}
			if (tag === "select" && token.closing) {
				if (select.option) select.option.label = select.option.label.trim();
				for (const option of select.field.options) {
					if (!option.label) option.label = option.value;
					if (!option.value) option.value = option.label;
				}
				const chosen = select.selected.length ? select.selected : !select.field.multiple ? select.field.options.slice(0, 1) : [];
				select.field.initial = chosen.map(o => o.value);
				select = null;
				continue;
			}
			return null;
		}
		switch (tag) {
			case "input": {
				if (token.closing) break;
				awaitingLabel = null;
				const type = (token.attrs.type ?? "").toLowerCase();
				if (!SUPPORTED_INPUT_TYPES[type]) return null;
				const name = token.attrs.name ?? "";
				if (!name && type !== "hidden") return null;
				if (type === "radio" || type === "checkbox") {
					const option: FormOption = { value: token.attrs.value ?? "on", label: "" };
					const existing = fieldsByName.get(name);
					if (existing) {
						if (existing.kind !== type) return null;
						existing.options.push(option);
						if ("checked" in token.attrs) {
							if (existing.kind === "checkbox") existing.checked.push(option.value);
							else existing.initial = option.value;
						}
					} else {
						flushText();
						const field: FormField =
							type === "radio"
								? { kind: "radio", name, options: [option], initial: "checked" in token.attrs ? option.value : undefined }
								: { kind: "checkbox", name, options: [option], checked: "checked" in token.attrs ? [option.value] : [] };
						if (!addField(field)) return null;
					}
					awaitingLabel = option;
				} else if (type === "hidden") {
					if (name && !addField({ kind: "hidden", name, value: token.attrs.value ?? "" })) return null;
				} else {
					flushText();
					const prev = items[items.length - 1];
					const lastText = prev?.kind === "text" ? prev.text : undefined;
					const field: FormField = {
						kind: "text",
						name,
						inputType: type === "number" ? "number" : "text",
						initial: token.attrs.value ?? "",
						label: token.attrs.placeholder ?? lastText,
					};
					if (!addField(field)) return null;
				}
				break;
			}
			case "select": {
				if (token.closing) break;
				flushText();
				awaitingLabel = null;
				const name = token.attrs.name ?? "";
				if (!name) return null;
				const field: Extract<FormField, { kind: "select" }> = {
					kind: "select",
					name,
					multiple: "multiple" in token.attrs,
					options: [],
					initial: [],
				};
				if (!addField(field)) return null;
				select = { field, option: null, selected: [] };
				break;
			}
			case "textarea": {
				if (token.closing) break;
				flushText();
				awaitingLabel = null;
				const name = token.attrs.name ?? "";
				if (!name) return null;
				const prev = items[items.length - 1];
				const lastText = prev?.kind === "text" ? prev.text : undefined;
				const field: Extract<FormField, { kind: "text" }> = {
					kind: "text",
					name,
					inputType: "textarea",
					initial: "",
					label: token.attrs.placeholder ?? lastText,
				};
				if (!addField(field)) return null;
				textarea = { field, buffer: "" };
				break;
			}
			default: {
				if (!PASSTHROUGH_TAGS[tag]) return null;
				if (token.closing && (tag === "label" || tag === "p" || tag === "div" || tag === "li")) awaitingLabel = null;
				if (!token.closing && (tag === "p" || tag === "div" || tag === "li" || tag === "br")) flushText();
			}
		}
	}
	if (select || textarea) return null; // unterminated control
	flushText();
	if (fieldsByName.size === 0) return null;
	// Unlabeled radio/checkbox options fall back to their value.
	for (const field of fieldsByName.values()) {
		if (field.kind === "radio" || field.kind === "checkbox") {
			for (const option of field.options) if (!option.label) option.label = option.value;
		}
	}
	return { items, fields: [...fieldsByName.values()] };
}

/** Name of the synthetic free-text answer without shadowing an actual control. */
export function otherKey(field: FormField, fields: readonly FormField[]): string | undefined {
	if ((field.kind !== "checkbox" && field.kind !== "radio") || field.options.length < 2 || field.options.some(o => o.label.trim().toLowerCase() === "other")) return undefined;
	let key = `other_${fields.indexOf(field)}`;
	while (fields.some(f => f.name === key)) key += "_";
	return key;
}

function submittedStrings(raw: unknown): string[] {
	if (typeof raw === "string") return raw ? [raw] : [];
	if (typeof raw === "number" || typeof raw === "boolean") return [String(raw)];
	if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string" && v !== "");
	return [];
}

/**
 * Builds the omp `form` answer from a Feishu form-container submit, following
 * the HTML-form `data` rules of omp://rpc.md: radio / single select / lone
 * checkbox give one value (omitted when unset), checkbox groups and
 * multi-selects of 2+ options give arrays, number inputs give numbers, hidden
 * inputs keep the form's own values.
 */
export function formValueToUiData(fields: readonly FormField[], formValue: unknown): Record<string, string | number | string[]> | null {
	const submitted = isRecord(formValue) ? formValue : {};
	const data: Record<string, string | number | string[]> = Object.create(null);
	for (const field of fields) {
		const raw = submitted[field.name];
		const key = otherKey(field, fields);
		const extra = key ? submitted[key] : undefined;
		const custom = typeof extra === "string" ? extra.trim() : "";
		if (field.kind === "select" || field.kind === "radio" || field.kind === "checkbox") {
			if (submittedStrings(raw).some(v => !field.options.some(option => option.value === v))) return null;
		}
		switch (field.kind) {
			case "hidden":
				data[field.name] = field.value;
				break;
			case "radio": {
				const values = submittedStrings(raw);
				if (custom) data[field.name] = custom;
				else if (values.length > 0) data[field.name] = values[0]!;
				break;
			}
			case "checkbox": {
				const values = [...new Set([...submittedStrings(raw), ...(custom ? [custom] : [])])];
				if (field.options.length >= 2) data[field.name] = values;
				else if (values.length > 0) data[field.name] = values[0]!;
				break;
			}
			case "select": {
				const values = [...new Set(submittedStrings(raw))];
				if (field.multiple && field.options.length >= 2) data[field.name] = values;
				else if (values.length > 0) data[field.name] = values[0]!;
				break;
			}
			case "text": {
				const text = typeof raw === "string" ? raw : typeof raw === "number" ? String(raw) : "";
				if (field.inputType === "number") {
					if (text.trim() !== "") {
						const num = Number(text);
						if (!Number.isFinite(num)) return null;
						data[field.name] = num;
					}
				} else {
					data[field.name] = text;
				}
				break;
			}
		}
	}
	return data;
}
