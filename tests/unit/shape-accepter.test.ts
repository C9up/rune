/**
 * An object or an array whose children are all plain values is accepted by
 * one generated function. Anything it does not accept goes through the
 * generic traversal, so the verdict, the errors and the output must be the
 * ones the traversal alone produces.
 */
import { describe, expect, it, vi } from "vitest";
import rune from "../../src/index.js";
import { RuleChain } from "../../src/Schema.js";

const noop = rune.createRule(() => {});

/** Adds a `.use()` rule, which keeps a chain out of the generated accepters. */
type Wrap = <T extends RuleChain>(chain: T) => T;
const same: Wrap = (chain) => chain;
const traversed: Wrap = (chain) => chain.use(noop());

function build(wrap: Wrap) {
	return rune.schema({
		customer: wrap(
			rune.object({
				email: wrap(rune.string().email()),
				name: wrap(rune.string().trim().minLength(2).maxLength(10)),
				tags: wrap(
					wrap(rune.array(wrap(rune.string().minLength(1)))).maxLength(3),
				),
			}),
		),
		note: wrap(rune.string().maxLength(5).optional()),
		lines: wrap(
			wrap(
				rune.array(
					wrap(
						rune.object({
							sku: wrap(rune.string().minLength(3)),
							quantity: wrap(rune.number({ strict: true }).min(1).max(9)),
							gift: wrap(rune.boolean({ strict: true })),
						}),
					),
				),
			).minLength(1),
		),
	});
}

/** A value drawn from `values`, the first (valid) one four times out of five. */
function pick<T>(random: () => number, values: readonly [T, ...T[]]): T {
	const index = random() < 0.8 ? 0 : Math.floor(random() * values.length);
	return values[index] ?? values[0];
}

/** A small deterministic generator, so a failure is reproducible. */
function seeded(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) % 4294967296;
		return state / 4294967296;
	};
}

function payload(random: () => number): unknown {
	const line = () => ({
		sku: pick(random, ["SKU-1", "ab", "", 7, undefined]),
		quantity: pick(random, [2, 5, 9, 0, 10, "3", null, 2.5]),
		gift: pick(random, [false, true, "yes", undefined]),
		extra: pick(random, [1, undefined]),
	});
	return {
		customer: pick(random, [
			{
				email: pick(random, ["a@b.co", "nope", "", 3]),
				name: pick(random, [" Ada ", "A", "x".repeat(11), "Grace", null]),
				tags: pick(random, [
					["a"],
					[],
					["a", "", "c"],
					["a", "b", "c", "d"],
					"a",
				]),
			},
			"not an object",
			null,
			{},
		]),
		note: pick(random, ["ok", undefined, null, "too long", 4]),
		lines: pick(random, [
			[line()],
			[],
			[line(), line(), line()],
			Array.from({ length: 5 }, line),
			"lines",
			undefined,
		]),
	};
}

describe("rune > shape accepter", () => {
	it("accepts a valid payload without walking its children", () => {
		const walked = vi.spyOn(RuleChain.prototype, "_validateWithTransform");
		try {
			const result = build(same).validateResult({
				customer: { email: "a@b.co", name: " Ada ", tags: ["x"] },
				note: "hi",
				lines: [
					{ sku: "SKU-1", quantity: 2, gift: false },
					{ sku: "SKU-2", quantity: 3, gift: true },
				],
			});
			expect(result.valid).toBe(true);
			expect(result.data).toEqual({
				customer: { email: "a@b.co", name: "Ada", tags: ["x"] },
				note: "hi",
				lines: [
					{ sku: "SKU-1", quantity: 2, gift: false },
					{ sku: "SKU-2", quantity: 3, gift: true },
				],
			});
			expect(walked).toHaveBeenCalledTimes(1);
		} finally {
			walked.mockRestore();
		}
	});

	it("falls back to the traversal for a payload it does not accept", () => {
		const result = build(same).validateResult({
			customer: { email: "a@b.co", name: "Ada", tags: [] },
			lines: [{ sku: "SKU-1", quantity: 0, gift: false }],
		});
		expect(result.valid).toBe(false);
		expect(result.errors.map((e) => e.field)).toEqual(["lines.0.quantity"]);
	});

	it("gives the verdict, the errors and the output of the traversal alone, on random payloads", () => {
		const random = seeded(7);
		const fast = build(same);
		const reference = build(traversed);
		let accepted = 0;
		for (let i = 0; i < 3000; i++) {
			const input = payload(random);
			const got = fast.validateResult(structuredClone(input));
			expect(got).toEqual(reference.validateResult(structuredClone(input)));
			if (got.valid) accepted++;
		}
		// The generator must reach the accepting path, or the comparison proves nothing.
		expect(accepted).toBeGreaterThan(20);
	});

	it("keeps the fast path when an optional field is absent", () => {
		// `trim()` runs once per accepted `name`: twice when the root's attempt
		// is refused and the traversal reads the field again.
		const trimmed = vi.spyOn(String.prototype, "trim");
		try {
			const result = build(same).validateResult({
				customer: { email: "a@b.co", name: "Ada", tags: [] },
				lines: [{ sku: "SKU-1", quantity: 2, gift: false }],
			});
			expect(result.valid).toBe(true);
			expect(result.data).toEqual({
				customer: { email: "a@b.co", name: "Ada", tags: [] },
				lines: [{ sku: "SKU-1", quantity: 2, gift: false }],
			});
			expect(Object.hasOwn(result.data ?? {}, "note")).toBe(false);
			expect(trimmed).toHaveBeenCalledTimes(1);
		} finally {
			trimmed.mockRestore();
		}
	});
});

/**
 * Optional, nullable and nullish fields, some named after members of
 * `Object.prototype`: an absent field must read as absent, never as the
 * function it would inherit.
 */
function buildAbsent(wrap: Wrap) {
	return rune.schema({
		constructor: wrap(rune.string().minLength(2).optional()),
		toString: wrap(rune.string().maxLength(4).nullable()),
		hasOwnProperty: wrap(rune.number({ strict: true }).nullish()),
		valueOf: wrap(rune.string().optional()),
		required: wrap(rune.string().minLength(1)),
		inner: wrap(
			rune.object({
				a: wrap(rune.string().optional()),
				b: wrap(rune.number({ strict: true }).nullable()),
			}),
		),
		items: wrap(
			rune.array(wrap(rune.string().minLength(1).optional())).optional(),
		),
	});
}

describe("rune > shape accepter > absent fields", () => {
	it("never reads a key inherited from Object.prototype", () => {
		const fast = buildAbsent(same);
		const reference = buildAbsent(traversed);
		const input = { required: "x", toString: null, inner: { b: null } };
		const got = fast.validateResult(structuredClone(input));
		expect(got).toEqual(reference.validateResult(structuredClone(input)));
		expect(got.valid).toBe(true);
		const data = got.data as Record<string, unknown>;
		expect(Object.hasOwn(data, "constructor")).toBe(false);
		expect(Object.hasOwn(data, "valueOf")).toBe(false);
		expect(Object.hasOwn(data, "hasOwnProperty")).toBe(false);
		expect(data.toString).toBeNull();
	});

	it("gives the verdict, the errors and the output of the traversal alone, absent fields included", () => {
		const random = seeded(11);
		const fast = buildAbsent(same);
		const reference = buildAbsent(traversed);
		const absent = Symbol("absent");
		const maybe = (values: readonly unknown[]): unknown =>
			random() < 0.4
				? absent
				: values[random() < 0.7 ? 0 : Math.floor(random() * values.length)];
		let accepted = 0;
		for (let i = 0; i < 4000; i++) {
			const input: Record<string, unknown> = {};
			const set = (key: string, value: unknown) => {
				if (value !== absent) input[key] = value;
			};
			set("constructor", maybe(["ab", "a", null, undefined, "", 5]));
			set("toString", maybe(["abc", "abcde", null, undefined, "", 5]));
			set("hasOwnProperty", maybe([3, null, undefined, "3", 0]));
			set("valueOf", maybe(["v", null, undefined, "", 1]));
			set("required", random() < 0.9 ? "x" : maybe(["", null, undefined]));
			set(
				"inner",
				maybe([
					{},
					{ a: "s", b: 1 },
					{ b: null },
					{ a: null, b: "1" },
					null,
					"no",
				]),
			);
			set(
				"items",
				maybe([[], ["a"], ["a", undefined], ["a", null, ""], null, "no"]),
			);
			const got = fast.validateResult(structuredClone(input));
			expect(got).toEqual(reference.validateResult(structuredClone(input)));
			if (got.valid) accepted++;
		}
		expect(accepted).toBeGreaterThan(20);
	});
});
