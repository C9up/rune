/**
 * `uuid()`, `coordinates()`, `creditCard()`, `iban()` and `hexCode()` answer
 * as validator.js answers when upstream calls it, so a value upstream refuses
 * is refused here too.
 */

import { describe, expect, it } from "vitest";
import { errors, type RuleChain, rules, schema } from "../../src/index.js";

const accepts = (chain: RuleChain, value: unknown): boolean =>
	schema({ v: chain }).validateResult({ v: value }).valid;

describe("rune > format rules match validator.js", () => {
	it("uuid() wants a version 1-8 and the RFC variant, or the nil / max UUID", () => {
		expect(
			accepts(rules.string().uuid(), "00000000-0000-0000-0000-000000000001"),
		).toBe(false);
		expect(
			accepts(rules.string().uuid(), "123e4567-e89b-42d3-c456-426614174000"),
		).toBe(false);
		expect(
			accepts(rules.string().uuid(), "123e4567-e89b-42d3-a456-426614174000"),
		).toBe(true);
		expect(
			accepts(rules.string().uuid(), "00000000-0000-0000-0000-000000000000"),
		).toBe(true);
		expect(
			accepts(rules.string().uuid(), "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF"),
		).toBe(true);
	});

	it("uuid({ version }) checks the variant nibble too", () => {
		const v4 = rules.string().uuid({ version: [4] });
		expect(accepts(v4, "12345678-1234-4234-0234-123456789012")).toBe(false);
		expect(accepts(v4, "12345678-1234-4234-8234-123456789012")).toBe(true);
	});

	it("coordinates() reads decimal numbers only, and pairs its parentheses", () => {
		for (const bad of [",", "1e1,0x10", "(1,2", "1,2)", "1,2,3"]) {
			expect(accepts(rules.string().coordinates(), bad), bad).toBe(false);
		}
		for (const good of ["(1,2)", "48.8566, 2.3522", "-90,-180"]) {
			expect(accepts(rules.string().coordinates(), good), good).toBe(true);
		}
	});

	it("creditCard() wants an issuer pattern on top of Luhn", () => {
		// Twelve zeros pass Luhn and belong to no issuer.
		expect(accepts(rules.string().creditCard(), "000000000000")).toBe(false);
		expect(accepts(rules.string().creditCard(), "4242424242424242")).toBe(true);
	});

	it("creditCard({ provider }) narrows the issuers", () => {
		const mastercard = rules.string().creditCard({ provider: ["mastercard"] });
		expect(accepts(mastercard, "4242424242424242")).toBe(false);
		expect(accepts(mastercard, "5555555555554444")).toBe(true);

		const result = schema({
			v: rules.string().creditCard({ provider: ["amex", "visa"] }),
		}).validateResult({
			v: "5555555555554444",
		});
		expect(result.errors[0]?.message).toBe(
			"The v field must be a valid amex/visa card number",
		);
		const anyIssuer = schema({ v: rules.string().creditCard() }).validateResult(
			{ v: "000000000000" },
		);
		expect(anyIssuer.errors[0]?.message).toBe(
			"The v field must be a valid credit card number",
		);
	});

	it("creditCard() takes the providers from a callback", () => {
		const s = schema({
			kind: rules.string(),
			card: rules.string().creditCard((field) => ({
				provider: field.data.kind === "amex" ? ["amex"] : ["visa"],
			})),
		});
		expect(
			s.validateResult({ kind: "amex", card: "4242424242424242" }).valid,
		).toBe(false);
		expect(
			s.validateResult({ kind: "visa", card: "4242424242424242" }).valid,
		).toBe(true);
	});

	it("creditCard() raises for a provider it has no pattern for", () => {
		// What a JavaScript caller, or options read from a file, can pass.
		const options = JSON.parse('{ "provider": ["maestro"] }');
		expect(() => rules.string().creditCard(options)).toThrow(
			errors.E_RUNE_UNSUPPORTED_CARD_PROVIDER,
		);
	});

	it("iban() checks the country's own pattern and refuses an unknown country", () => {
		expect(accepts(rules.string().iban(), "XX471234567890ABCD")).toBe(false);
		expect(accepts(rules.string().iban(), "DE791234567890")).toBe(false);
		expect(accepts(rules.string().iban(), "DE89370400440532013000")).toBe(true);
		// validator.js strips hyphens as it strips spaces.
		expect(accepts(rules.string().iban(), "GB82-WEST-1234-5698-7654-32")).toBe(
			true,
		);
	});

	it("hexCode() wants the leading #", () => {
		expect(accepts(rules.string().hexCode(), "ffffff")).toBe(false);
		expect(accepts(rules.string().hexCode(), "#ffffff")).toBe(true);
	});
});
