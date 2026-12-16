/**
 * Own-key reads for payloads and lookup tables.
 *
 * `source[key]` also finds what the object inherits: a field named
 * `constructor`, `toString` or `valueOf` that the payload does not carry read
 * as an `Object.prototype` function, and a label table printed that
 * function's source in a message. The Rust engine sees parsed JSON, which has
 * no prototype, so reading inherited members also made the two paths give
 * opposite verdicts on the same schema.
 */

/** `source[key]` when `source` itself carries `key`, otherwise `undefined`. */
export function ownValue(source: object, key: string): unknown {
	return Object.hasOwn(source, key) ? Reflect.get(source, key) : undefined;
}

/** {@link ownValue} for a table of one value type. */
export function ownEntry<T>(
	table: Readonly<Record<string, T>>,
	key: string,
): T | undefined {
	return Object.hasOwn(table, key) ? table[key] : undefined;
}
