/**
 * Default messages read the args their template names: upstream's
 * `nativeFile.minSize` / `maxSize` texts read `{{ min }}` / `{{ max }}`, and
 * `number().in()` reports the rule `in` with the `number.in` text and its
 * values.
 */
import { describe, expect, it } from "vitest";
import { rules, schema } from "../../src/index.js";

const messageOf = (
	validator: ReturnType<typeof schema>,
	data: Record<string, unknown>,
): { rule: string | undefined; message: string | undefined } => {
	const error = validator.validateResult(data).errors[0];
	return { rule: error?.rule, message: error?.message };
};

describe("rune > size and in() messages", () => {
	it("nativeFile().minSize() names the size", () => {
		const v = schema({ f: rules.nativeFile().minSize(10) });
		expect(messageOf(v, { f: new File(["a"], "a.txt") })).toEqual({
			rule: "nativeFile.minSize",
			message: "The f field must be at least 10 bytes in size",
		});
	});

	it("nativeFile().maxSize() names the size, in bytes", () => {
		const v = schema({ f: rules.nativeFile().maxSize("1kb") });
		expect(messageOf(v, { f: new File(["a".repeat(2000)], "a.txt") })).toEqual({
			rule: "nativeFile.maxSize",
			message: "The f field must not exceed 1024 bytes in size",
		});
	});

	it("file().minSize() keeps the size as written", () => {
		const v = schema({ f: rules.file().minSize("2kb") });
		const f = { size: 1, type: "text/plain", name: "a.txt", path: "/tmp/a" };
		const { message } = messageOf(v, { f });
		expect(message).toBe("The f field must be at least 2kb in size");
	});

	it("number().in() reports `in` with the number.in text, on both paths", () => {
		const expected = {
			rule: "in",
			message: "The selected n is not in 1,2",
		};
		const native = schema({ n: rules.number().in([1, 2]) });
		expect(messageOf(native, { n: 3 })).toEqual(expected);
		const typescript = schema({ n: rules.number().in([1, 2]).nullable() });
		expect(messageOf(typescript, { n: 3 })).toEqual(expected);
	});

	it("string().in() keeps the plain in text", () => {
		const v = schema({ s: rules.string().in(["a"]) });
		expect(messageOf(v, { s: "b" }).message).toBe("The selected s is invalid");
	});
});
