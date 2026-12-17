import { describe, expect, it } from "vitest";
import { type RuleChain, rules, schema } from "../../src/index.js";

/**
 * `~standard.jsonSchema.input()` describes what a caller may SEND. A value the
 * validator accepts must validate against it, and the other way round, so
 * each case here runs the same values through both and compares the verdicts.
 *
 * No JSON Schema validator is a dependency of this package, so `accepts` is a
 * direct check of the draft 2020-12 keywords these schemas use. It throws on
 * any other keyword rather than skip it: a keyword it ignored would make a
 * disagreement pass unnoticed.
 */

const KNOWN_KEYWORDS = new Set([
	"type",
	"enum",
	"anyOf",
	"properties",
	"required",
	"additionalProperties",
	"prefixItems",
	"items",
	"minItems",
	"maxItems",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasType(value: unknown, type: unknown): boolean {
	if (Array.isArray(type)) return type.some((entry) => hasType(value, entry));
	switch (type) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "number":
			return typeof value === "number";
		case "integer":
			return Number.isInteger(value);
		case "array":
			return Array.isArray(value);
		case "object":
			return isRecord(value);
		default:
			throw new Error(`unknown type ${String(type)}`);
	}
}

function accepts(node: unknown, value: unknown): boolean {
	if (typeof node === "boolean") return node;
	if (!isRecord(node)) throw new Error("not a schema node");
	for (const keyword of Object.keys(node)) {
		if (!KNOWN_KEYWORDS.has(keyword)) {
			throw new Error(`keyword '${keyword}' is not checked here`);
		}
	}
	if ("type" in node && !hasType(value, node.type)) return false;
	if (Array.isArray(node.enum) && !node.enum.includes(value)) return false;
	if (
		Array.isArray(node.anyOf) &&
		!node.anyOf.some((branch) => accepts(branch, value))
	) {
		return false;
	}
	if (isRecord(value)) {
		const properties = isRecord(node.properties) ? node.properties : {};
		const required = Array.isArray(node.required) ? node.required : [];
		if (required.some((key) => !(key in value))) return false;
		for (const [key, item] of Object.entries(value)) {
			const sub =
				key in properties ? properties[key] : node.additionalProperties;
			if (sub !== undefined && !accepts(sub, item)) return false;
		}
	}
	if (Array.isArray(value)) {
		const prefix = Array.isArray(node.prefixItems) ? node.prefixItems : [];
		if (typeof node.minItems === "number" && value.length < node.minItems) {
			return false;
		}
		if (typeof node.maxItems === "number" && value.length > node.maxItems) {
			return false;
		}
		for (const [i, item] of value.entries()) {
			const sub = i < prefix.length ? prefix[i] : node.items;
			if (sub !== undefined && !accepts(sub, item)) return false;
		}
	}
	return true;
}

/** Each value's verdict from the validator and from the input schema. */
function verdicts(
	chain: RuleChain,
	values: unknown[],
): Array<{ value: unknown; rune: boolean; schema: boolean }> {
	const validator = schema({ field: chain });
	const input = validator["~standard"].jsonSchema.input({
		target: "draft-2020-12",
	});
	return values.map((value) => ({
		value,
		rune: validator.validateResult({ field: value }).valid,
		schema: accepts(input, { field: value }),
	}));
}

function expectAgreement(chain: RuleChain, values: unknown[]): void {
	const results = verdicts(chain, values);
	expect(results.filter((result) => result.rune !== result.schema)).toEqual([]);
	// Both verdicts occur, so the comparison is not vacuous.
	expect(new Set(results.map((result) => result.rune)).size).toBe(2);
}

describe("rune > the input JSON Schema agrees with the validator", () => {
	it("literal(true) takes the spellings boolean() reads as true", () => {
		expectAgreement(rules.literal(true), [
			true,
			"on",
			"1",
			1,
			"true",
			false,
			"0",
			0,
			"false",
			"off",
			"yes",
			"TRUE",
			2,
			null,
		]);
	});

	it("literal(false) takes the spellings boolean() reads as false", () => {
		expectAgreement(rules.literal(false), [
			false,
			"0",
			0,
			"false",
			true,
			"on",
			"1",
			1,
			"off",
			"no",
			null,
		]);
	});

	it("a nullable boolean literal still takes null and its spellings", () => {
		expectAgreement(rules.literal(true).nullable(), [
			null,
			true,
			"on",
			1,
			false,
			"off",
		]);
	});

	it("tuple() takes items past the last position, which it drops", () => {
		expectAgreement(rules.tuple([rules.number(), rules.string()]), [
			[1, "a"],
			[1, "a", 9],
			[1, "a", "b", null],
			[1],
			[],
			[true, "a"],
			[1, 2],
			"not an array",
			null,
		]);
	});

	it("tuple() requires positions up to the last one that is not optional", () => {
		expectAgreement(rules.tuple([rules.number(), rules.string().optional()]), [
			[1],
			[1, "a"],
			[1, "a", 9],
			[],
			["a"],
		]);
	});

	it("an open tuple takes extra items too", () => {
		expectAgreement(
			rules.tuple([rules.number(), rules.string()]).allowUnknownProperties(),
			[[1, "a"], [1, "a", 9], [1], [1, 2]],
		);
	});

	it("an empty tuple omits prefixItems, which draft 2020-12 requires non-empty", () => {
		const validator = schema({ pair: rules.tuple([]) });
		const input = validator["~standard"].jsonSchema.input({
			target: "draft-2020-12",
		});
		const properties = isRecord(input.properties) ? input.properties : {};
		const pair = properties.pair;
		expect(isRecord(pair)).toBe(true);
		expect(pair).toMatchObject({ type: "array" });
		expect(isRecord(pair) && "prefixItems" in pair).toBe(false);
		// The extra-items policy is unchanged: nothing is refused past the
		// (absent) positions, and no minimum is required.
		expectAgreement(rules.tuple([]), [[], [1], [1, "a"], "no", null]);
	});

	it("agrees on the review's payload", () => {
		const validator = schema({
			pair: rules.tuple([rules.number(), rules.string()]),
			agreed: rules.literal(true),
		});
		const payload = { pair: [1, "a", 9], agreed: "on" };
		expect(validator.validateOrThrow(payload)).toEqual({
			pair: [1, "a"],
			agreed: true,
		});
		const input = validator["~standard"].jsonSchema.input({
			target: "draft-2020-12",
		});
		expect(accepts(input, payload)).toBe(true);
	});
});
