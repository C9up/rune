import { describe, expect, it } from "vitest";
import { type RuleChain, rules, schema } from "../../src/index.js";

/**
 * Each place where rune differed from `@vinejs/vine` 4.4.0 without saying so
 * is either aligned (checked here against upstream's verdict) or a named
 * deviation (checked here so the deviation stays the one documented).
 */

function jsonNode(chain: RuleChain): unknown {
	const built = schema({ field: chain })["~standard"].jsonSchema.input({
		target: "draft-2020-12",
	});
	return JSON.parse(JSON.stringify(built.properties)).field;
}

describe("rune > upstream parity and named deviations", () => {
	it("date() reads YYYY-MM-DD and YYYY-MM-DD HH:mm:ss by default, as upstream", () => {
		const v = schema({ at: rules.date() });
		expect(v.validateResult({ at: "2024-01-01" }).valid).toBe(true);
		expect(v.validateResult({ at: "2024-01-01 10:00:00" }).valid).toBe(true);
		expect(v.validateResult({ at: "2024-01-01T10:00:00Z" }).valid).toBe(false);
		const iso = schema({ at: rules.date({ formats: ["iso8601"] }) });
		expect(iso.validateResult({ at: "2024-01-01T10:00:00Z" }).valid).toBe(true);
	});

	it("tuple() drops extra items, or keeps them under allowUnknownProperties()", () => {
		const closed = schema({
			pair: rules.tuple([rules.number(), rules.string()]),
		});
		expect(closed.validateOrThrow({ pair: [1, "a", 99] }).pair).toEqual([
			1,
			"a",
		]);
		const open = schema({
			pair: rules
				.tuple([rules.number(), rules.string()])
				.allowUnknownProperties(),
		});
		expect(open.validateOrThrow({ pair: [1, "a", 99] }).pair).toEqual([
			1,
			"a",
			99,
		]);
		// Dropped or kept, an extra item is never refused, so neither schema
		// closes the tuple.
		expect(jsonNode(rules.tuple([rules.number()]))).not.toHaveProperty("items");
		expect(
			jsonNode(rules.tuple([rules.number()]).allowUnknownProperties()),
		).not.toHaveProperty("items");
	});

	it("literal() reads the input as the literal's type, as upstream", () => {
		const v = schema({
			count: rules.literal(1),
			agreed: rules.literal(true),
		});
		expect(v.validateOrThrow({ count: "1", agreed: "on" })).toEqual({
			count: 1,
			agreed: true,
		});
		expect(v.validateResult({ count: "2", agreed: "on" }).valid).toBe(false);
	});

	it("literal() keeps number()'s reading: a blank string or a boolean is no number", () => {
		const v = schema({ n: rules.literal(0) });
		expect(v.validateResult({ n: "" }).valid).toBe(false);
		expect(
			schema({ n: rules.literal(1) }).validateResult({ n: true }).valid,
		).toBe(false);
	});

	it("number() coerces only a string (named deviation)", () => {
		const v = schema({ n: rules.number() });
		expect(v.validateOrThrow({ n: "5" }).n).toBe(5);
		expect(v.validateResult({ n: true }).valid).toBe(false);
		expect(v.validateResult({ n: [5] }).valid).toBe(false);
	});

	it("boolean()'s JSON schema lists only the spellings it accepts", () => {
		const node = jsonNode(rules.boolean());
		expect(node).toMatchObject({
			enum: expect.arrayContaining(["1", 1, "true", true, "on", "0", 0]),
		});
		expect(node).toMatchObject({ enum: expect.not.arrayContaining(["off"]) });
		expect(
			schema({ b: rules.boolean() }).validateResult({ b: "off" }).valid,
		).toBe(false);
	});

	it("jwt() wants a header and a payload (named deviation)", () => {
		const v = schema({ token: rules.string().jwt() });
		expect(v.validateResult({ token: ".." }).valid).toBe(false);
		expect(v.validateResult({ token: "a.b." }).valid).toBe(true);
	});

	it("ipAddress() refuses an IPv6 zone id (named deviation)", () => {
		const v = schema({ ip: rules.string().ipAddress() });
		expect(v.validateResult({ ip: "fe80::1" }).valid).toBe(true);
		expect(v.validateResult({ ip: "fe80::1%eth0" }).valid).toBe(false);
	});
});
