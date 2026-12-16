/**
 * With `convertEmptyStringsToNull` on, a blank string reads as `null`, as
 * upstream's compiler tests `value.trim() === ''`: a form that posts spaces
 * does not satisfy a required field. Checked on the native path (a plain
 * `string()`) and on the TypeScript path (a `trim()` mutator keeps it there).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
	rules,
	schema,
	setConvertEmptyStringsToNull,
} from "../../src/index.js";

const native = schema({ f: rules.string() });
const typescript = schema({ f: rules.string().trim() });

const ruleOf = (validator: typeof native, f: string): string | undefined =>
	validator.validateResult({ f }).errors[0]?.rule;

describe("rune > convertEmptyStringsToNull and blank strings", () => {
	afterEach(() => {
		setConvertEmptyStringsToNull(false);
	});

	it("reads a blank string as missing when the switch is on", () => {
		setConvertEmptyStringsToNull(true);
		for (const f of ["", "   ", "\t\n"]) {
			expect(ruleOf(native, f)).toBe("required");
			expect(ruleOf(typescript, f)).toBe("required");
		}
	});

	it("keeps a blank string as a string when the switch is off", () => {
		for (const f of ["", "   ", "\t\n"]) {
			expect(native.validateResult({ f }).valid).toBe(true);
			expect(typescript.validateResult({ f }).valid).toBe(true);
		}
	});

	it("leaves a string with content alone", () => {
		setConvertEmptyStringsToNull(true);
		expect(native.validateOrThrow({ f: " a " }).f).toBe(" a ");
		expect(typescript.validateOrThrow({ f: " a " }).f).toBe("a");
	});
});
