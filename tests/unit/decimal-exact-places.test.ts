/**
 * `decimal(n)` wants exactly `n` decimal places, as upstream's
 * `decimal(2)` does ("accepts 1.23, rejects 1.2 or 1.234"); only the
 * `[min, max]` form is a range.
 */
import { describe, expect, it } from "vitest";
import { rules, schema } from "../../src/index.js";

const accepts = (digits: number | [number, number], n: number): boolean =>
	schema({ n: rules.number().decimal(digits) }).validateResult({ n }).valid;

describe("rune > decimal() place count", () => {
	it("decimal(2) wants exactly two places", () => {
		expect(accepts(2, 1.25)).toBe(true);
		expect(accepts(2, 1.5)).toBe(false);
		expect(accepts(2, 3)).toBe(false);
		expect(accepts(2, 1.234)).toBe(false);
	});

	it("decimal(0) wants a whole number", () => {
		expect(accepts(0, 3)).toBe(true);
		expect(accepts(0, 3.5)).toBe(false);
	});

	it("decimal([0, 2]) is a range that includes whole numbers", () => {
		expect(accepts([0, 2], 3)).toBe(true);
		expect(accepts([0, 2], 1.5)).toBe(true);
		expect(accepts([0, 2], 1.25)).toBe(true);
		expect(accepts([0, 2], 1.234)).toBe(false);
	});

	it("names the places as upstream does", () => {
		const exact = schema({ n: rules.number().decimal(2) }).validateResult({
			n: 3,
		});
		expect(exact.errors[0]?.message).toBe(
			"The n field must have 2 decimal places",
		);
		const ranged = schema({
			n: rules.number().decimal([0, 2]),
		}).validateResult({ n: 1.234 });
		expect(ranged.errors[0]?.message).toBe(
			"The n field must have 0-2 decimal places",
		);
	});
});
