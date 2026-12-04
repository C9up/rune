import { describe, expect, it } from "vitest";
import {
	create,
	createRule,
	type RuleChain,
	rules,
	schema,
} from "../../src/index.js";

/**
 * `.nullable()` lets `null` through the validator, so the JSON Schema has to
 * let it through too. A consumer that fills a value from the schema (a model's
 * structured output, a tool's input, a generated form) otherwise has no way to
 * say "none" and invents one of the listed values.
 */
const NULL = { type: "null" };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldSchema(chain: RuleChain): Record<string, unknown> {
	const built = schema({ field: chain })["~standard"].jsonSchema.input({
		target: "draft-2020-12",
	});
	const properties = built.properties;
	if (!isRecord(properties) || !isRecord(properties.field)) {
		throw new Error("no field in the emitted schema");
	}
	return properties.field;
}

describe("rune > JSON Schema of a nullable field admits null", () => {
	it("enum().nullable() adds null beside the listed values", async () => {
		const chain = rules.enum(["single", "married"] as const).nullable();
		expect(fieldSchema(chain)).toEqual({
			anyOf: [{ enum: ["single", "married"] }, NULL],
		});
		const result = await schema({ field: chain }).validateResult({
			field: null,
		});
		expect(result.valid).toBe(true);
	});

	it("string().in().nullable() adds null beside the listed values", () => {
		expect(fieldSchema(rules.string().in(["x", "y"]).nullable())).toEqual({
			anyOf: [{ type: "string", enum: ["x", "y"] }, NULL],
		});
	});

	it("literal().nullable() adds null beside the literal", () => {
		expect(fieldSchema(rules.literal("on").nullable())).toEqual({
			anyOf: [{ type: "string", enum: ["on"] }, NULL],
		});
	});

	it("non-strict boolean().nullable() adds null beside the accepted spellings", () => {
		const node = fieldSchema(rules.boolean().nullable());
		expect(node.anyOf).toEqual([
			{ enum: expect.arrayContaining([true, false, "on", "off"]) },
			NULL,
		]);
	});

	it("a nullable nested object keeps null in its type", () => {
		expect(
			fieldSchema(rules.object({ x: rules.string() }).nullable()),
		).toMatchObject({
			type: ["object", "null"],
			properties: { x: { type: "string" } },
		});
	});

	it("a .use() modifier returning a fresh node does not drop null", () => {
		const even = createRule(() => {}, {
			toJSONSchema: (node) => ({ ...node, multipleOf: 2 }),
		});
		expect(fieldSchema(rules.number().nullable().use(even()))).toEqual({
			type: ["number", "null"],
			multipleOf: 2,
		});
	});

	it("meta() stays on the outer node when null forces an anyOf", () => {
		expect(
			fieldSchema(
				rules
					.enum(["a", "b"] as const)
					.nullable()
					.meta({ description: "status" }),
			),
		).toEqual({
			anyOf: [{ enum: ["a", "b"] }, NULL],
			description: "status",
		});
	});

	it("a type-less node already admits null and is not narrowed to it", () => {
		expect(fieldSchema(rules.any().nullable())).toEqual({});
	});

	it("an array of nullable enums admits null items", () => {
		expect(
			fieldSchema(rules.array(rules.enum(["a"] as const).nullable())),
		).toEqual({
			type: "array",
			items: { anyOf: [{ enum: ["a"] }, NULL] },
		});
	});

	it("a nullable root object admits null", async () => {
		const validator = create(rules.object({ x: rules.string() }).nullable());
		expect(validator.toJSONSchema()).toMatchObject({
			type: ["object", "null"],
		});
		const [error] = await validator.tryValidate(null);
		expect(error).toBeNull();
	});
});
