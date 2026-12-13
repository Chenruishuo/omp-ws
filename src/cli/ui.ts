// Pending extension dialogs: rendering them for `ui` and turning `answer` flags into
// the response(s) omp expects. Shapes follow omp://rpc.md "Inbound response" and the
// browser's pending-ui.tsx; `form` reuses the Feishu bridge's form parser so both
// clients answer forms by the same HTML-form rules.
import { otherKey, formValueToUiData, parseSimpleForm, type FormField } from "../feishu/form-html.ts";
import { isRecord } from "../shared/messages.ts";
import type { UiRequest, UiResponse } from "../shared/protocol.ts";
import { usageError } from "./errors.ts";
import { oneLine } from "./format.ts";

/** Human label of a dialog: what the user must decide. */
export function dialogTitle(request: UiRequest): string {
	switch (request.method) {
		case "ask":
			return request.questions.map(q => q.header ?? q.question).join(" / ");
		case "form":
			return "form";
		default:
			return request.title;
	}
}

/** Leading options that are choices; the rest are actions (`markableCount` contract). */
export function markableCount(request: Extract<UiRequest, { method: "select" }>): number {
	if (request.selectionMarker === undefined) return request.options.length;
	return Math.max(0, Math.min(request.markableCount ?? request.options.length, request.options.length));
}

/** Index of the option a `--choose` argument names (1-based number, label, or unique label substring). */
export function optionIndex(request: Extract<UiRequest, { method: "select" }>, arg: string, flag = "--choose"): number {
	const trimmed = arg.trim();
	if (/^\d+$/.test(trimmed)) {
		const index = Number(trimmed) - 1;
		if (index < 0 || index >= request.options.length) throw usageError(`${flag} ${trimmed} is out of range (1-${request.options.length})`);
		return index;
	}
	const exact = request.options.findIndex(option => option === trimmed);
	if (exact >= 0) return exact;
	const lower = trimmed.toLowerCase();
	const folded = request.options.findIndex(option => option.toLowerCase() === lower);
	if (folded >= 0) return folded;
	const partial = request.options.flatMap((option, index) => (option.toLowerCase().includes(lower) ? [index] : []));
	if (partial.length === 1) return partial[0]!;
	throw usageError(`${flag} "${trimmed}" matches no single option of "${dialogTitle(request)}". Options:\n${optionsList(request)}`);
}

function optionsList(request: Extract<UiRequest, { method: "select" }>): string {
	const markable = markableCount(request);
	return request.options.map((option, i) => `  ${i + 1}) ${option}${i >= markable ? " (action)" : ""}`).join("\n");
}

/** `ui` output for one dialog (`hints`: how to answer it). */
export function describeDialog(request: UiRequest, sessionArg: string, hints = true): string[] {
	sessionArg = `${sessionArg} --id '${request.id.replaceAll("'", "'\\''")}'`;
	const lines = [`${request.id}  [${request.method}]  ${oneLine(dialogTitle(request), 120)}`];
	switch (request.method) {
		case "confirm":
			if (request.message) lines.push(`  ${oneLine(request.message, 300)}`);
			if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --yes   (or --no)`);
			break;
		case "select": {
			const markable = markableCount(request);
			for (const [i, option] of request.options.entries()) {
				const checked = request.checkedIndices?.includes(i) === true || (i === request.initialIndex && request.selectionMarker !== "checkbox");
				const desc = request.optionDetails?.[i]?.description;
				lines.push(`  ${checked ? "*" : " "}${i + 1}) ${option}${i >= markable ? " (action)" : ""}${desc ? ` — ${oneLine(desc, 100)}` : ""}`);
			}
			if (!hints) break;
			lines.push(request.selectionMarker === "checkbox"
				? `  answer: omp-ws-ctl answer ${sessionArg} --choose 1   (repeat --choose for more clicks; choose the action explicitly)`
				: `  answer: omp-ws-ctl answer ${sessionArg} --choose 1`);
			break;
		}
		case "input":
			if (request.placeholder) lines.push(`  placeholder: ${request.placeholder}`);
			if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --text '…'   (or pipe stdin)`);
			break;
		case "editor":
			if (request.prefill) lines.push(`  prefill: ${oneLine(request.prefill, 300)}`);
			if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --text '…'   (or pipe stdin)`);
			break;
		case "ask":
			for (const [i, question] of request.questions.entries()) {
				lines.push(`  q${i + 1} ${question.id}${question.multi ? " [multi]" : ""}: ${oneLine(question.question, 160)}`);
				for (const [oi, option] of question.options.entries()) {
					lines.push(`     ${oi + 1}) ${option.label}${question.recommended === oi ? " ★" : ""}${option.description ? ` — ${oneLine(option.description, 100)}` : ""}`);
				}
			}
			if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --answer 1=1   (qid or 1-based index; --custom for free text)`);
			break;
		case "form": {
			const parsed = parseSimpleForm(request.html);
			if (!parsed) {
				lines.push("  (markup is not in the simple subset the CLI reads)");
				if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --raw '{"data":{…}}'`);
				break;
			}
			for (const field of parsed.fields) lines.push(`  ${fieldLine(field)}`);
			if (hints) lines.push(`  answer: omp-ws-ctl answer ${sessionArg} --field ${parsed.fields[0]?.name ?? "name"}=…   (repeatable)`);
			break;
		}
	}
	return lines;
}

function fieldLine(field: FormField): string {
	switch (field.kind) {
		case "radio":
			return `radio ${field.name}: ${field.options.map(o => `${o.value}${o.label !== o.value ? `="${o.label}"` : ""}`).join(" | ")}`;
		case "checkbox":
			return `checkbox ${field.name}: ${field.options.map(o => o.value).join(" | ")}${field.checked.length ? ` (checked: ${field.checked.join(",")})` : ""}`;
		case "select":
			return `select${field.multiple ? "[multiple]" : ""} ${field.name}: ${field.options.map(o => o.value).join(" | ")}`;
		case "text":
			return `text(${field.inputType}) ${field.name}${field.label ? ` — ${oneLine(field.label, 60)}` : ""}`;
		case "hidden":
			return `hidden ${field.name}=${field.value}`;
	}
}

/**
 * What `answer` must send. A checkbox `select` is one response per toggle (omp re-emits
 * the dialog with a fresh id after each one), so it becomes a sequence; everything else
 * is a single response.
 */
export type AnswerPlan =
	| { kind: "single"; response: UiResponse }
	| { kind: "checkbox"; values: string[] };

/** The option surface `answer` reads; `Args` satisfies it structurally. */
export interface AnswerOptions {
	flag(name: string): boolean;
	value(name: string): string | undefined;
	values(name: string): string[];
}

export interface AnswerInput {
	options: AnswerOptions;
	/** stdin reader for `--text` fallbacks. */
	readStdin: () => Promise<string>;
}

export async function planAnswer(request: UiRequest, input: AnswerInput): Promise<AnswerPlan> {
	const args = input.options;
	const raw = args.value("raw");
	if (raw !== undefined) {
		if (args.flag("cancel")) throw usageError("--raw and --cancel exclude each other");
		rejectFlags(args, []);
		return { kind: "single", response: withId(request, raw) };
	}
	if (args.flag("cancel")) {
		for (const name of ["yes", "no", "choose", "text", "answer", "custom", "field"]) {
			if (name === "yes" || name === "no" ? args.flag(name) : args.values(name).length > 0) throw usageError(`--cancel and --${name} exclude each other`);
		}
		return { kind: "single", response: { id: request.id, cancelled: true } };
	}
	switch (request.method) {
		case "confirm": {
			rejectFlags(args, ["yes", "no"]);
			const yes = args.flag("yes"), no = args.flag("no");
			if (yes === no) throw usageError("confirm needs exactly one of --yes / --no (or --cancel)");
			return { kind: "single", response: { id: request.id, confirmed: yes } };
		}
		case "select": {
			rejectFlags(args, ["choose"]);
			const choices = args.values("choose");
			if (choices.length === 0) throw usageError(`select needs --choose (1-${request.options.length}) or --cancel`);
			const indices = choices.map(choice => optionIndex(request, choice));
			if (request.selectionMarker !== "checkbox") {
				if (indices.length > 1) throw usageError("this select takes one --choose; it is not a checkbox list");
				return { kind: "single", response: { id: request.id, value: request.options[indices[0]!]! } };
			}
			if (indices.slice(0, -1).some(index => index >= markableCount(request))) throw usageError("a checkbox action must be the final --choose");
			return { kind: "checkbox", values: indices.map(index => request.options[index]!) };
		}
		case "input":
		case "editor": {
			rejectFlags(args, ["text"]);
			const text = args.value("text") ?? await input.readStdin();
			return { kind: "single", response: { id: request.id, value: text } };
		}
		case "ask":
			return { kind: "single", response: askAnswer(request, args) };
		case "form":
			return { kind: "single", response: formAnswer(request, args) };
	}
}

function rejectFlags(args: AnswerOptions, allowed: readonly string[]): void {
	for (const name of ["yes", "no", "choose", "text", "answer", "custom", "field"]) {
		if (!allowed.includes(name) && (name === "yes" || name === "no" ? args.flag(name) : args.values(name).length > 0)) {
			throw usageError(`--${name} does not apply to this dialog`);
		}
	}
}

function withId(request: UiRequest, raw: string): UiResponse {
	const { id } = request;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw usageError("--raw needs a JSON object");
	}
	if (!isRecord(parsed)) throw usageError("--raw needs a JSON object");
	if (parsed.id !== undefined && parsed.id !== id) throw usageError(`--raw carries id ${String(parsed.id)} but the dialog is ${id}`);
	const keys = Object.keys(parsed).filter(key => key !== "id");
	if (parsed.cancelled === true && keys.every(k => k === "cancelled" || k === "timedOut") && (parsed.timedOut === undefined || typeof parsed.timedOut === "boolean")) return { id, cancelled: true, ...(parsed.timedOut === true ? { timedOut: true } : {}) };
	if (keys.length === 1) switch (request.method) {
		case "confirm": if (typeof parsed.confirmed === "boolean") return { id, confirmed: parsed.confirmed }; break;
		case "select":
			if (typeof parsed.value === "string" && request.options.includes(parsed.value)) return { id, value: parsed.value };
			throw usageError(`invalid select value. Options:\n${optionsList(request)}`);
		case "editor": case "input": if (typeof parsed.value === "string") return { id, value: parsed.value }; break;
		case "form":
			if (isRecord(parsed.data) && Object.values(parsed.data).every(v => typeof v === "string" || typeof v === "number" && Number.isFinite(v) || Array.isArray(v) && v.every(s => typeof s === "string"))) return { id, data: parsed.data as Record<string, string | number | string[]> };
			break;
		case "ask": {
			if (!Array.isArray(parsed.answers) || parsed.answers.length !== request.questions.length) break;
			const answers: Extract<UiResponse, { answers: unknown }>["answers"] = [];
			for (const q of request.questions) {
				const a = parsed.answers.find(a => isRecord(a) && a.id === q.id);
				if (!isRecord(a) || !Array.isArray(a.selectedOptions) || !a.selectedOptions.every(s => q.options.some(o => o.label === s)) || (a.customInput !== undefined && typeof a.customInput !== "string") || (!q.multi && a.selectedOptions.length + (a.customInput ? 1 : 0) > 1)) throw usageError(`invalid answer for ${q.id}; options: ${q.options.map(o => o.label).join(", ")}`);
				answers.push({ id: q.id, selectedOptions: a.selectedOptions, ...(a.customInput ? { customInput: a.customInput } : {}) });
			}
			return { id, answers };
		}
	}
	throw usageError(`--raw is not a ${request.method} response`);
}

function askAnswer(request: Extract<UiRequest, { method: "ask" }>, args: AnswerOptions): UiResponse {
	rejectFlags(args, ["answer", "custom"]);
	const pick = (ref: string): number => {
		if (/^\d+$/.test(ref)) {
			const index = Number(ref) - 1;
			if (index < 0 || index >= request.questions.length) throw usageError(`question ${ref} is out of range (1-${request.questions.length})`);
			return index;
		}
		const index = request.questions.findIndex(question => question.id === ref);
		if (index < 0) throw usageError(`unknown question "${ref}". Questions: ${request.questions.map((q, i) => `q${i + 1}/${q.id}`).join(", ")}`);
		return index;
	};
	const answers = request.questions.map(question => ({ id: question.id, selected: [] as string[], custom: undefined as string | undefined }));
	for (const spec of args.values("answer")) {
		const eq = spec.indexOf("=");
		if (eq <= 0) throw usageError(`--answer needs <qid|qindex>=<label|index>[,..], got "${spec}"`);
		const index = pick(spec.slice(0, eq));
		const question = request.questions[index]!;
		const target = answers[index]!;
		const labels = spec.slice(eq + 1).split(",").map(part => part.trim()).filter(part => part !== "");
		if (labels.length === 0) throw usageError(`--answer ${spec} names no option`);
		for (const label of labels) {
			const option = /^\d+$/.test(label) ? question.options[Number(label) - 1] : question.options.find(o => o.label === label) ?? question.options.find(o => o.label.toLowerCase() === label.toLowerCase());
			if (!option) throw usageError(`"${label}" is not an option of "${oneLine(question.question, 60)}". Options:\n${question.options.map((o, i) => `  ${i + 1}) ${o.label}`).join("\n")}`);
			if (!target.selected.includes(option.label)) target.selected.push(option.label);
		}
		if (question.multi !== true && target.selected.length > 1) throw usageError(`"${oneLine(question.question, 60)}" takes one option`);
	}
	for (const spec of args.values("custom")) {
		const eq = spec.indexOf("=");
		if (eq <= 0) throw usageError(`--custom needs <qid>=<text>, got "${spec}"`);
		answers[pick(spec.slice(0, eq))]!.custom = spec.slice(eq + 1).trim();
	}
	for (const [index, answer] of answers.entries()) {
		const question = request.questions[index]!;
		if (question.multi !== true && answer.custom && answer.selected.length > 0) {
			throw usageError(`question "${oneLine(question.question, 60)}" takes an option or free text, not both`);
		}
	}
	return {
		id: request.id,
		answers: answers.map(a => ({ id: a.id, selectedOptions: a.selected, ...(a.custom ? { customInput: a.custom } : {}) })),
	};
}

function formAnswer(request: Extract<UiRequest, { method: "form" }>, args: AnswerOptions): UiResponse {
	rejectFlags(args, ["field"]);
	const specs = args.values("field");
	if (specs.length === 0) throw usageError("form needs --field name=value (repeatable) or --cancel");
	const parsed = parseSimpleForm(request.html);
	if (!parsed) throw usageError('this form\'s markup is not in the simple subset; answer it with --raw \'{"data":{…}}\'');
	const byName = new Map<string, FormField>(parsed.fields.map(field => [field.name, field]));
	const otherKeys = new Map<string, { field: FormField; key: string }>();
	for (const field of parsed.fields) {
		const key = otherKey(field, parsed.fields);
		if (key !== undefined) otherKeys.set(key, { field, key });
	}
	const submitted: Record<string, string | string[]> = Object.create(null);
	for (const f of parsed.fields) {
		if (f.kind === "text") submitted[f.name] = f.initial;
		if (f.kind === "radio" && f.initial !== undefined) submitted[f.name] = f.initial;
		if (f.kind === "checkbox") submitted[f.name] = f.checked;
		if (f.kind === "select") submitted[f.name] = f.initial;
	}
	const changed = new Set<string>();
	for (const spec of specs) {
		const eq = spec.indexOf("=");
		if (eq <= 0) throw usageError(`--field needs name=value, got "${spec}"`);
		const name = spec.slice(0, eq).trim();
		const raw = spec.slice(eq + 1);
		const other = otherKeys.get(name);
		const field = other?.field ?? byName.get(name);
		if (!field) throw usageError(`unknown field "${name}". Fields: ${[...byName.keys(), ...otherKeys.keys()].join(", ")}`);
		const target = other ? other.key : name;
		if (other) { submitted[target] = raw; continue; }
		if (field.kind === "hidden") throw usageError(`hidden field ${name} cannot be edited`);
		if (field.kind === "radio" || field.kind === "checkbox" || field.kind === "select") {
			const values = field.options.some(o => o.value === raw || o.label === raw) ? [raw] : raw.split(",").map(part => part.trim()).filter(Boolean);
			const mapped = values.map(part => {
				const option = field.options.find(o => o.value === part) ?? field.options.find(o => o.label === part) ?? field.options.find(o => o.label.toLowerCase() === part.toLowerCase());
				if (!option) throw usageError(`"${part}" is not an option of "${field.name}". Options: ${field.options.map(o => `${o.value}${o.label !== o.value ? ` (${o.label})` : ""}`).join(", ")}`);
				return option.value;
			});
			if (field.kind === "checkbox" || field.kind === "select" && field.multiple) {
				const prior = submitted[target];
				submitted[target] = changed.has(target) && Array.isArray(prior) ? [...prior, ...mapped] : mapped;
			} else {
				if (mapped.length > 1 || changed.has(target)) throw usageError(`${name} takes one option`);
				submitted[target] = mapped[0] ?? "";
			}
			changed.add(target);
			continue;
		}
		submitted[target] = raw;
	}
	const data = formValueToUiData(parsed.fields, submitted);
	if (data === null) throw usageError("the form values could not be read; check the options with `ui`");
	return { id: request.id, data };
}

