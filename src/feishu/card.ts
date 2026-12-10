// Pure Feishu card (schema 2.0) building for one turn, including pending-UI
// rendering and size-limit trimming. No SDK or hub dependencies.
import type { UiRequest } from "../shared/protocol.ts";
import type { JsonRecord } from "../shared/messages.ts";
import { otherKey, parseSimpleForm, type FormField, type ParsedForm } from "./form-html.ts";

/** Keep the serialized card comfortably under Feishu's ~30 KB card limit. */
export const CARD_JSON_LIMIT = 28_000;
export const REPLY_LIMIT = 6_000;
export const PROMPT_LIMIT = 600;
export const MAX_TOOL_LINES = 12;
export const TRIM_NOTE = "… *(earlier output trimmed)*";

export interface ToolLine {
	toolCallId: string;
	label: string;
	/** `soft`: an error result that is an ordinary outcome (non-zero exit, refused edit), described by `note`. */
	state: "running" | "ok" | "error" | "soft";
	note?: string;
}

export interface TurnCardModel {
	title: string;
	/** running | waiting | completed | aborted | error | idle */
	status: string;
	prompt: string;
	/** Assistant reply markdown rebuilt from deltas / final messages. */
	reply: string;
	tools: ToolLine[];
	model?: string;
	contextPercent?: number;
	running: boolean;
	pendingUi: UiRequest[];
	/** Deep link to the web session, shown on the final card. */
	webUrl?: string;
	/** Extra note (e.g. "Answered in the web workspace"). */
	note?: string;
}

/** Trims markdown from the top (keeps the tail) and notes the cut. */
export function trimTop(text: string, max: number): string {
	if (text.length <= max) return text;
	let tail = text.slice(text.length - Math.max(0, max - TRIM_NOTE.length - 1));
	const firstNewline = tail.indexOf("\n");
	if (firstNewline > 0 && firstNewline < 200) tail = tail.slice(firstNewline + 1);
	return `${TRIM_NOTE}\n${tail}`;
}

const STATUS_COLOR: Record<string, string> = {
	running: "blue",
	waiting: "orange",
	completed: "green",
	idle: "green",
	aborted: "grey",
	error: "red",
};

export interface UiActionValue {
	a: "abort" | "ui";
	ui?: string;
	kind?: "confirm" | "select" | "select_form" | "form" | "cancel";
	/** confirm: 1 = confirmed; select: option index. */
	v?: number;
	[k: string]: unknown;
}

function markdownEl(content: string, id?: string): JsonRecord {
	const el: JsonRecord = { tag: "markdown", content };
	if (id) el.element_id = id;
	return el;
}

function button(label: string, value: UiActionValue, type: "default" | "primary" | "danger", extra?: JsonRecord): JsonRecord {
	return {
		tag: "button",
		text: { tag: "plain_text", content: label },
		type,
		width: "default",
		behaviors: [{ type: "callback", value }],
		...extra,
	};
}

function buttonRow(buttons: JsonRecord[]): JsonRecord {
	return {
		tag: "column_set",
		horizontal_spacing: "8px",
		columns: buttons.map((b) => ({ tag: "column", width: "auto", elements: [b] })),
	};
}

function selectStatic(name: string, options: { value: string; label: string }[], initial?: string | string[], multiple = false): JsonRecord {
	const el: JsonRecord = {
		tag: multiple ? "multi_select_static" : "select_static",
		name,
		width: "fill",
		options: options.map((o) => ({ text: { tag: "plain_text", content: o.label || o.value }, value: o.value })),
	};
	const values = Array.isArray(initial) ? initial : initial === undefined ? [] : [initial];
	if (values.length) {
		if (multiple) el.initial_options = values;
		else el.initial_option = values[0];
	}
	return el;
}

/** Renders the first pending UI request into card elements, or a web-workspace note. */
export function buildUiElements(ui: UiRequest): JsonRecord[] {
	const fallback = [markdownEl(`🔔 **${labelOf(ui)}** — answer in the web workspace.`)];
	switch (ui.method) {
		case "confirm": {
			const lines = [`🔔 **${ui.title}**`];
			if (ui.message) lines.push(ui.message);
			return [
				markdownEl(lines.join("\n")),
				buttonRow([
					button("Confirm", { a: "ui", ui: ui.id, kind: "confirm", v: 1 }, "primary"),
					button("Cancel", { a: "ui", ui: ui.id, kind: "confirm", v: 0 }, "default"),
				]),
			];
		}
		case "select": {
			if (ui.selectionMarker === "checkbox" || (ui.markableCount !== undefined && ui.markableCount !== ui.options.length)) return fallback;
			const elements: JsonRecord[] = [markdownEl(`🔔 **${ui.title}**`)];
			if (ui.options.length <= 6) {
				elements.push(
					buttonRow(ui.options.map((label, i) => button(label.length > 40 ? `${label.slice(0, 39)}…` : label, { a: "ui", ui: ui.id, kind: "select", v: i }, i === (ui.initialIndex ?? -1) ? "primary" : "default"))),
				);
			} else {
				elements.push({
					tag: "form",
					name: `uiform_${ui.id}`,
					elements: [
						selectStatic("choice", ui.options.map((label, i) => ({ value: String(i), label })), ui.initialIndex !== undefined ? String(ui.initialIndex) : undefined),
						buttonRow([button("Submit", { a: "ui", ui: ui.id, kind: "select_form" }, "primary", { action_type: "form_submit", name: `submit_${ui.id}` })]),
					],
				});
			}
			return elements;
		}
		case "form": {
			const parsed = parseSimpleForm(ui.html);
			if (!parsed) return fallback;
			return [markdownEl("🔔 **Input requested**"), buildFormContainer(ui.id, parsed), buttonRow([button("Cancel", { a: "ui", ui: ui.id, kind: "cancel" }, "default")])];
		}
		default:
			return fallback;
	}
}

function labelOf(ui: UiRequest): string {
	if ("title" in ui && ui.title) return ui.title;
	return ui.method === "ask" ? "Questions pending" : "Input requested";
}

function buildFormContainer(uiId: string, parsed: ParsedForm): JsonRecord {
	const elements: JsonRecord[] = [];
	for (const item of parsed.items) {
		if (item.kind === "text") {
			elements.push(markdownEl(item.text));
			continue;
		}
		elements.push(...formFieldElements(item.field));
		const key = otherKey(item.field, parsed.fields);
		if (key) elements.push({ tag: "input", name: key, placeholder: { tag: "plain_text", content: "Other (custom answer)" } });
	}
	elements.push(buttonRow([button("Submit", { a: "ui", ui: uiId, kind: "form" }, "primary", { action_type: "form_submit", name: `submit_${uiId}` })]));
	return { tag: "form", name: `uiform_${uiId}`, elements };
}

function formFieldElements(field: FormField): JsonRecord[] {
	switch (field.kind) {
		case "hidden":
			return [];
		case "radio":
			return [selectStatic(field.name, field.options, field.initial)];
		case "checkbox":
			return [selectStatic(field.name, field.options, field.checked, true)];
		case "select":
			return [selectStatic(field.name, field.options, field.initial, field.multiple && field.options.length >= 2)];
		case "text": {
			const el: JsonRecord = {
				tag: "input",
				name: field.name,
				width: "fill",
				input_type: field.inputType === "textarea" ? "multiline_text" : "text",
			};
			if (field.label) el.placeholder = { tag: "plain_text", content: field.label.slice(0, 100) };
			if (field.initial) el.default_value = field.initial;
			return [el];
		}
	}
}

function statusLabel(model: TurnCardModel): string {
	const parts: string[] = [];
	if (model.model) parts.push(model.model);
	if (model.contextPercent !== undefined) parts.push(`ctx ${Math.round(model.contextPercent)}%`);
	parts.push(model.status);
	return parts.join(" · ");
}

function buildWithBudget(model: TurnCardModel, replyLimit: number): JsonRecord {
	const elements: JsonRecord[] = [];
	if (model.prompt) elements.push(markdownEl(`**user>** ${trimTop(model.prompt, PROMPT_LIMIT)}`, "prompt_md"));
	const reply = model.reply.trim();
	elements.push(markdownEl(reply ? trimTop(reply, replyLimit) : model.running ? "*working…*" : "*(no output)*", "reply_md"));
	if (model.tools.length > 0) {
		const shown = model.tools.slice(-MAX_TOOL_LINES);
		const lines = shown.map((t) => {
			const mark = t.state === "ok" ? "✓" : t.state === "error" ? "✗" : t.state === "soft" ? "!" : "…";
			return t.note ? `${mark} ${t.label} (${t.note})` : `${mark} ${t.label}`;
		});
		if (model.tools.length > shown.length) lines.unshift(`… ${model.tools.length - shown.length} earlier tool calls`);
		elements.push(markdownEl(lines.map((l) => `\`${l.replace(/`/g, "'")}\``).join("\n"), "tools_md"));
	}
	const ui = model.pendingUi[0];
	if (ui) elements.push(...buildUiElements(ui));
	if (model.note) elements.push(markdownEl(model.note, "note_md"));
	const footer: string[] = [statusLabel(model)];
	if (!model.running && model.webUrl) footer.push(`[Open in omp-ws](${model.webUrl})`);
	elements.push(markdownEl(footer.join(" · "), "footer_md"));
	if (model.running) elements.push(buttonRow([button("Abort", { a: "abort" }, "danger")]));
	return {
		schema: "2.0",
		config: { update_multi: true },
		header: {
			title: { tag: "plain_text", content: model.title || "omp-ws" },
			template: STATUS_COLOR[model.status] ?? "blue",
		},
		body: { elements },
	};
}

/** Builds the turn card, shrinking the reply budget until the JSON fits the card limit. */
export function buildTurnCard(model: TurnCardModel): JsonRecord {
	let replyLimit = REPLY_LIMIT;
	let card = buildWithBudget(model, replyLimit);
	while (Buffer.byteLength(JSON.stringify(card)) > CARD_JSON_LIMIT) {
		if (replyLimit <= 400) {
			// Never truncate the text of an approval and leave its Confirm button active.
			return buildWithBudget({ ...model, title: model.title.slice(0, 60), status: model.status.slice(0, 40), model: undefined,
				webUrl: undefined, tools: [], pendingUi: [], note: "Card details omitted — view and answer in the web workspace." }, replyLimit);
		}
		replyLimit = Math.floor(replyLimit / 2);
		card = buildWithBudget(model, replyLimit);
	}
	return card;
}
