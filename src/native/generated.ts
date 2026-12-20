// GENERATED FROM THE RUST — do not edit.
//
// Produced by scripts/generate-napi-types.mjs from napi-derive's type-def
// output. Editing this file by hand puts it back where it started: a
// description that can disagree with the code it describes.

/** A schema parsed once, to validate many payloads against it. */

export declare class CompiledSchema {
	/** Parse a schema description (JSON string) once. */
	constructor(schemaJson: string);
	/** Validate a payload (JSON string) against the compiled schema. */
	validate(dataJson: string): string;
}
