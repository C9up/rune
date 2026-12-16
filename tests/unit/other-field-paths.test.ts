/**
 * A rule that reads another field takes upstream's `getNestedValue` path:
 * a dotted name is read from the root of the payload, a bare name from the
 * parent. The `requiredIf*` family also takes upstream's array, `Any` and
 * callback forms.
 */
import { describe, expect, it } from "vitest";
import rune from "../../src/index.js";
import type { RuleChain } from "../../src/Schema.js";

const nested = (f: RuleChain) =>
	rune.create({
		a: rune.object({ b: rune.string().optional() }).optional(),
		f,
	});

const rulesOf = (chain: RuleChain, data: Record<string, unknown>) => {
	const result = nested(chain).validateResult(data);
	return result.valid
		? []
		: result.errors.map((error) => [error.field, error.rule]);
};

describe("rune > a dotted other-field path reads from the root", () => {
	it("requiredIfExists('a.b') fires when a.b is present", () => {
		const f = () => rune.string().requiredIfExists("a.b");
		expect(rulesOf(f(), { a: { b: "x" } })).toEqual([["f", "required"]]);
		expect(rulesOf(f(), { a: {} })).toEqual([]);
	});

	it("requiredIfMissing('a.b') fires when a.b is absent", () => {
		const f = () => rune.string().optional().requiredIfMissing("a.b");
		expect(rulesOf(f(), { a: {} })).toEqual([["f", "required"]]);
		expect(rulesOf(f(), { a: { b: "x" } })).toEqual([]);
	});

	it("requiredWhen('a.b', '=', 'x') compares a.b", () => {
		const f = () => rune.string().optional().requiredWhen("a.b", "=", "x");
		expect(rulesOf(f(), { a: { b: "x" } })).toEqual([["f", "required"]]);
		expect(rulesOf(f(), { a: { b: "y" } })).toEqual([]);
	});

	it("sameAs('a.b') and notSameAs('a.b') compare a.b", () => {
		const data = { a: { b: "x" }, f: "x" };
		expect(rulesOf(rune.string().sameAs("a.b"), data)).toEqual([]);
		expect(rulesOf(rune.string().notSameAs("a.b"), data)).toEqual([
			["f", "notSameAs"],
		]);
		expect(
			rulesOf(rune.string().sameAs("a.b"), { a: { b: "y" }, f: "x" }),
		).toEqual([["f", "sameAs"]]);
	});

	it("the date field comparisons read a dotted path too", () => {
		const s = rune.create({
			trip: rune.object({ start: rune.date() }),
			end: rune.date().afterField("trip.start"),
		});
		expect(
			s.validateResult({ trip: { start: "2024-01-01" }, end: "2024-02-01" })
				.valid,
		).toBe(true);
		expect(
			s.validateResult({ trip: { start: "2024-03-01" }, end: "2024-02-01" })
				.valid,
		).toBe(false);
	});

	it("a bare name still reads the parent, inside a nested object", () => {
		const s = rune.create({
			card: rune.string().optional(),
			billing: rune.object({
				card: rune.string().optional(),
				cvv: rune.string().optional().requiredIfExists("card"),
			}),
		});
		expect(s.validateResult({ card: "1", billing: {} }).valid).toBe(true);
		expect(s.validateResult({ billing: { card: "1" } }).valid).toBe(false);
	});
});

describe("rune > the upstream forms of the requiredIf family", () => {
	const shape = (f: RuleChain) =>
		rune.create({
			x: rune.string().optional(),
			y: rune.string().optional(),
			f,
		});
	const required = (f: RuleChain, data: Record<string, unknown>) =>
		!shape(f).validateResult(data).valid;

	it("requiredIfExists([...]) needs every field present", () => {
		const f = () => rune.string().optional().requiredIfExists(["x", "y"]);
		expect(required(f(), { x: "1", y: "2" })).toBe(true);
		expect(required(f(), { x: "1" })).toBe(false);
	});

	it("requiredIfAnyExists([...]) needs one field present", () => {
		const f = () => rune.string().optional().requiredIfAnyExists(["x", "y"]);
		expect(required(f(), { y: "2" })).toBe(true);
		expect(required(f(), {})).toBe(false);
	});

	it("requiredIfMissing([...]) needs every field missing", () => {
		const f = () => rune.string().optional().requiredIfMissing(["x", "y"]);
		expect(required(f(), {})).toBe(true);
		expect(required(f(), { x: "1" })).toBe(false);
	});

	it("requiredIfAnyMissing([...]) needs one field missing", () => {
		const f = () => rune.string().optional().requiredIfAnyMissing(["x", "y"]);
		expect(required(f(), { x: "1" })).toBe(true);
		expect(required(f(), { x: "1", y: "2" })).toBe(false);
	});

	it("requiredWhen(callback) asks the callback with the field context", () => {
		const f = () =>
			rune
				.string()
				.optional()
				.requiredWhen((field) => field.data.x === "admin");
		expect(required(f(), { x: "admin" })).toBe(true);
		expect(required(f(), { x: "guest" })).toBe(false);
	});
});
