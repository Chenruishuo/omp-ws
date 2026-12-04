import { describe, expect, test } from "bun:test";
import { type ControlInfo, groupTakesOther, serializeControls } from "../../web/lib/form.ts";

const radio = (name: string, value: string, checked = false, extra: Partial<ControlInfo> = {}): ControlInfo => ({
	name,
	type: "radio",
	value,
	checked,
	...extra,
});
const checkbox = (name: string, value: string, checked = false, extra: Partial<ControlInfo> = {}): ControlInfo => ({
	name,
	type: "checkbox",
	value,
	checked,
	...extra,
});

describe("serializeControls", () => {
	test("radio group → single value", () => {
		const { data, issues } = serializeControls([radio("c", "yes", true), radio("c", "no")]);
		expect(data).toEqual({ c: "yes" });
		expect(issues).toEqual([]);
	});

	test("unchosen radio group is omitted", () => {
		const { data } = serializeControls([radio("c", "yes"), radio("c", "no")]);
		expect(data).toEqual({});
	});

	test("required unchosen radio group is an issue", () => {
		const { issues } = serializeControls([radio("c", "yes", false, { required: true }), radio("c", "no")]);
		expect(issues.length).toBe(1);
	});

	test("checkbox group ≥2 → array of checked values", () => {
		const { data } = serializeControls([checkbox("t", "a", true), checkbox("t", "b"), checkbox("t", "c", true)]);
		expect(data).toEqual({ t: ["a", "c"] });
	});

	test("checkbox group with nothing checked → empty array", () => {
		const { data } = serializeControls([checkbox("t", "a"), checkbox("t", "b")]);
		expect(data).toEqual({ t: [] });
	});

	test("lone checkbox → value when checked, omitted when not", () => {
		expect(serializeControls([checkbox("ok", "1", true)]).data).toEqual({ ok: "1" });
		expect(serializeControls([checkbox("ok", "1", false)]).data).toEqual({});
	});

	test("radio group 'Other' free text wins", () => {
		const { data } = serializeControls([
			radio("c", "yes"),
			radio("c", "no"),
			{ name: "c", type: "radio", value: "something else", checked: true, isOther: true },
		]);
		expect(data).toEqual({ c: "something else" });
	});

	test("checkbox group 'Other' free text appends to the array", () => {
		const { data } = serializeControls([
			checkbox("t", "a", true),
			checkbox("t", "b"),
			{ name: "t", type: "checkbox", value: "custom", checked: true, isOther: true },
		]);
		expect(data).toEqual({ t: ["a", "custom"] });
	});

	test("unchecked Other is ignored", () => {
		const { data } = serializeControls([
			radio("c", "yes", true),
			radio("c", "no"),
			{ name: "c", type: "radio", value: "ignored", checked: false, isOther: true },
		]);
		expect(data).toEqual({ c: "yes" });
	});

	test("number and range → numbers; empty omitted", () => {
		const { data } = serializeControls([
			{ name: "n", type: "number", value: "42" },
			{ name: "r", type: "range", value: "3.5" },
			{ name: "e", type: "number", value: "" },
		]);
		expect(data).toEqual({ n: 42, r: 3.5 });
	});

	test("number min/max enforced", () => {
		const { issues } = serializeControls([{ name: "n", type: "number", value: "5", min: "10" }]);
		expect(issues.length).toBe(1);
	});

	test("single select → value; multi-select ≥2 options → array", () => {
		const { data } = serializeControls([
			{ name: "s", type: "select", value: "b", options: ["a", "b"], selected: ["b"] },
			{ name: "m", type: "select-multiple", value: "", options: ["x", "y", "z"], selected: ["x", "z"] },
		]);
		expect(data).toEqual({ s: "b", m: ["x", "z"] });
	});

	test("a visible select overrides its same-name hidden default and duplicate option values are sent once", () => {
		const { data } = serializeControls([{ name: "kind", type: "hidden", value: "default" },
			{ name: "kind", type: "select", value: "chosen", selected: ["chosen"] }, checkbox("flag", "x", true), checkbox("flag", "x", true)]);
		expect(data).toEqual({ kind: "chosen", flag: ["x"] });
	});

	test("a shared name uses the selected field's shape, while a required incompatible field is still checked", () => {
		const controls = [radio("x", "a"), checkbox("x", "b", true), checkbox("x", "c")];
		expect(serializeControls(controls)).toEqual({ data: { x: ["b"] }, issues: [] });
		controls[0]!.required = true;
		expect(serializeControls(controls).issues[0]?.name).toBe("x");
	});

	test("multi-select with a single option → lone value", () => {
		const { data } = serializeControls([{ name: "m", type: "select-multiple", value: "", options: ["only"], selected: ["only"] }]);
		expect(data).toEqual({ m: "only" });
	});

	test("text fields give text; hidden keeps form value", () => {
		const { data } = serializeControls([
			{ name: "t", type: "text", value: "hello" },
			{ name: "h", type: "hidden", value: "token" },
			{ name: "ta", type: "textarea", value: "multi\nline" },
		]);
		expect(data).toEqual({ t: "hello", h: "token", ta: "multi\nline" });
	});

	test("required text: whitespace-only counts as empty", () => {
		const { issues } = serializeControls([{ name: "t", type: "text", value: "   ", required: true }]);
		expect(issues.length).toBe(1);
	});

	test("pattern anchored to the whole value; invalid pattern ignored", () => {
		expect(serializeControls([{ name: "t", type: "text", value: "ab", pattern: "a" }]).issues.length).toBe(1);
		expect(serializeControls([{ name: "t", type: "text", value: "a", pattern: "a" }]).issues.length).toBe(0);
		expect(serializeControls([{ name: "t", type: "text", value: "x", pattern: "[" }]).issues.length).toBe(0);
	});

	test("minlength/maxlength enforced", () => {
		expect(serializeControls([{ name: "t", type: "text", value: "ab", minLength: 3 }]).issues.length).toBe(1);
		expect(serializeControls([{ name: "t", type: "text", value: "abcd", maxLength: 3 }]).issues.length).toBe(1);
	});

	test("disabled controls are skipped", () => {
		const { data } = serializeControls([{ name: "t", type: "text", value: "x", disabled: true }]);
		expect(data).toEqual({});
	});
});

describe("groupTakesOther", () => {
	test("≥2 options without an Other label", () => {
		expect(groupTakesOther(["Yes", "No"])).toBe(true);
	});
	test("existing Other option disables it", () => {
		expect(groupTakesOther(["Yes", "No", "Other"])).toBe(false);
		expect(groupTakesOther(["Yes", "other "])).toBe(false);
	});
	test("single option never takes Other", () => {
		expect(groupTakesOther(["Only"])).toBe(false);
	});
});
