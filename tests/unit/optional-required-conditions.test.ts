/**
 * `optional()` does not cancel a `requiredIf*` / `requiredWhen` condition.
 * Upstream registers each condition as an implicit rule that reports
 * `required` on an absent value when it holds, and documents the idiom as
 * `.optional().requiredIfExists('x')`.
 */
import { describe, expect, it } from "vitest";
import rune from "../../src/index.js";
import type { RuleChain } from "../../src/Schema.js";

const verdict = (chain: RuleChain, data: Record<string, unknown>) => {
	const result = rune
		.create({ x: rune.string().optional(), f: chain })
		.validateResult(data);
	return result.valid
		? { valid: true, data: result.data }
		: {
				valid: false,
				errors: result.errors.map((error) => [error.field, error.rule]),
			};
};

const REQUIRED = { valid: false, errors: [["f", "required"]] };

describe("rune > optional() with a required condition", () => {
	const conditions: Array<
		[string, () => RuleChain, Record<string, unknown>, Record<string, unknown>]
	> = [
		[
			"requiredIfExists",
			() => rune.string().optional().requiredIfExists("x"),
			{ x: "a" },
			{},
		],
		[
			"requiredIfMissing",
			() => rune.string().optional().requiredIfMissing("x"),
			{},
			{ x: "a" },
		],
		[
			"requiredWhen",
			() => rune.string().optional().requiredWhen("x", "=", "a"),
			{ x: "a" },
			{ x: "b" },
		],
	];

	for (const [name, build, holds, fails] of conditions) {
		it(`${name}: requires an absent or null value when the condition holds`, () => {
			expect(verdict(build(), holds)).toEqual(REQUIRED);
			expect(verdict(build(), { ...holds, f: null })).toEqual(REQUIRED);
			expect(verdict(build(), { ...holds, f: "v" })).toEqual({
				valid: true,
				data: { ...holds, f: "v" },
			});
		});

		it(`${name}: leaves the field optional when the condition does not hold`, () => {
			expect(verdict(build(), fails)).toEqual({ valid: true, data: fails });
			// optional() drops a null value from the output.
			expect(verdict(build(), { ...fails, f: null })).toEqual({
				valid: true,
				data: fails,
			});
		});
	}

	it("nullable() does not cancel the condition either, and keeps null otherwise", () => {
		const build = () =>
			rune.string().nullable().optional().requiredIfExists("x");
		expect(verdict(build(), { x: "a", f: null })).toEqual(REQUIRED);
		expect(verdict(build(), { f: null })).toEqual({
			valid: true,
			data: { f: null },
		});
	});

	it("an optional field with no condition still accepts an absent value", () => {
		expect(verdict(rune.string().optional(), { x: "a" })).toEqual({
			valid: true,
			data: { x: "a" },
		});
	});
});
