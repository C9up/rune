/**
 * Rune Validation Schema — fluent validation rules.
 *
 * @implements FR38, FR39, FR40, FR41
 */

import {
	type CompareUnit,
	type DateFormat,
	DEFAULT_DATE_FORMATS,
	parseDateValue,
	resolveOperand,
	truncateTo,
} from "./date.js";
import {
	fields as defaultFieldLabels,
	messages as defaultMessages,
	requiredMessage,
} from "./defaults.js";
import type { RuneErrorNode } from "./errors.js";
import {
	E_RUNE_ASYNC_RULE_NOT_AWAITED,
	E_RUNE_DUPLICATE_UNION_TYPE,
	E_RUNE_INVALID_ERROR_REPORTER,
	E_RUNE_INVALID_RULE,
	E_RUNE_INVALID_SIZE,
	E_RUNE_NAPI_REQUEST_REFUSED,
	E_RUNE_NO_DATABASE_RESOLVER,
	E_RUNE_NO_HOST_RESOLVER,
	E_RUNE_NO_OUTPUT_SCHEMA,
	E_RUNE_NO_RULE,
	E_RUNE_NO_TYPE_RULE,
	E_RUNE_NOT_AN_OBJECT,
	E_RUNE_PARTIAL_NOT_APPLICABLE,
	E_RUNE_UNSUPPORTED_CARD_PROVIDER,
	E_RUNE_UNSUPPORTED_COUNTRY,
	E_RUNE_UNSUPPORTED_JSON_SCHEMA_TARGET,
	E_RUNE_UNSUPPORTED_LOCALE,
	E_VALIDATION_ERROR,
} from "./errors.js";
import {
	type AlphaOptions,
	alphaPattern,
	type CreditCardOptions,
	type EmailOptions,
	escapeHtml,
	isAscii,
	isCoordinates,
	isCreditCard,
	isEmail,
	isHexCode,
	isIban,
	isIpAddress,
	isJwt,
	isMobile,
	isMobileForLocale,
	isPassport,
	isPostalCode,
	isUlid,
	isUrlWithOptions,
	isVat,
	type NormalizeEmailOptions,
	type NormalizeUrlOptions,
	normalizeEmail,
	normalizeUrl,
	SUPPORTED_CARD_PROVIDERS,
	SUPPORTED_MOBILE_LOCALES,
	SUPPORTED_PASSPORTS,
	SUPPORTED_POSTAL_CODES,
	SUPPORTED_VAT_COUNTRIES,
	toCamelCase,
	type UrlOptions,
	type VatOptions,
} from "./formats.js";
import {
	asBoolean,
	exists,
	getNestedValue,
	isCreditCard as isCardNumber,
	isDecimal,
	isMissing,
	isUUID,
} from "./helpers.js";
import type {
	MessageFieldContext,
	MessagesProviderContract,
} from "./MessagesProvider.js";
import { interpolate, toWildcardPath } from "./MessagesProvider.js";
import { detectFileType, extensionMatches, MAGIC_HEAD_BYTES } from "./magic.js";
import {
	assertNativeAvailable,
	compileNative,
	type NativeError,
	type NativeSchema,
	validateNative,
} from "./native.js";
import { ownEntry, ownValue } from "./own.js";

export type ValidationMessageParams = Record<string, string | number | boolean>;
export type ValidationTranslator = (
	key: string,
	params?: ValidationMessageParams,
) => string | undefined;

/**
 * One failure as the traversal collects it, before it is handed to a reporter
 * or put on `E_VALIDATION_ERROR.messages`. (`ValidationError` is the exception
 * class, as upstream names it.)
 */
export interface ValidationErrorNode {
	field: string;
	rule: string;
	message: string;
	/** Array index when the field is an array item (upstream parity). */
	index?: number;
	/** Rule metadata carried for reporters/i18n (e.g. `{ min: 3 }`). */
	meta?: Record<string, unknown>;
}

/**
 * Field context handed to `.use()` rules — mirrors upstream's field context. It
 * exposes the value plus the surrounding data so a rule can validate across
 * fields (e.g. `password === passwordConfirmation`), and a `report()` sink to
 * raise errors (upstream reports instead of returning a boolean).
 */
export interface FieldContext {
	/** The current field value (post-transform). */
	value: unknown;
	/** The root object being validated. Shared across fields — do NOT mutate. */
	data: Record<string, unknown>;
	/** The immediate parent container of this field (object or array). */
	parent: Record<string, unknown> | unknown[];
	/** Dotted path to the field, e.g. `address.city` or `tags.0`. */
	field: string;
	/** Runtime metadata passed to `validate(data, { meta })`. */
	meta: Record<string, unknown>;
	/** `true` while no error has been reported for this field yet. */
	isValid: boolean;
	/**
	 * Last path segment — `city` for `address.city` (upstream `name`).
	 *
	 * A NUMBER for an array item: `tags.0` has `name === 0`, not `"0"`. A rule
	 * that branches on `typeof field.name === "number"` to tell an item from a
	 * property needs that, and a string made the branch unreachable.
	 */
	name: string | number;
	/** Dotted path with numeric segments replaced by `*` (`tags.*.name`). */
	wildCardPath: string;
	/** `true` when this value sits inside an array. */
	isArrayMember: boolean;
	/** `true` when the value is neither `undefined` nor `null`. */
	isDefined: boolean;
	/** `true` when the value passed its type rule. */
	isValidDataType: boolean;
	/** The full dotted path — same value as {@link field}, upstream spelling. */
	getFieldPath(): string;
	/** Replace the value under validation (upstream `mutate`). */
	mutate(newValue: unknown): void;
	/**
	 * Report a validation failure. `field` and `args` are optional (upstream
	 * passes four arguments); omitting them reports against this field with no
	 * interpolation data.
	 */
	report(
		message: string,
		rule: string,
		field?: string | FieldContext,
		args?: Record<string, unknown>,
	): void;
}

/**
 * A `.use()` rule validator — upstream shape `(value, options, field)`. Report
 * failures via `field.report(...)`; the return value is ignored.
 */
export type RuleValidator<Options = undefined> = (
	value: unknown,
	options: Options,
	field: FieldContext,
) => void;

/** A compiled `.use()` rule produced by {@link createRule}. */
export interface CompiledRule {
	readonly __rune: "rule";
	/** Run even on `undefined`/`null` (upstream implicit rules). */
	readonly implicit?: boolean;
	readonly name?: string;
	/** Modifier applied to this field's JSON Schema node. */
	readonly toJSONSchema?: JsonSchemaModifier;
	/** The options the rule was built with, handed to {@link toJSONSchema}. */
	readonly ruleOptions?: unknown;
	run(value: unknown, field: FieldContext): void;
}

/**
 * Turn a validator function into a reusable `.use()` rule — upstream's
 * `createRule`. Returns a factory: call it with the rule's options to get a
 * `CompiledRule`, then attach it with `chain.use(rule(options))`.
 *
 *     const sameAs = createRule<string>((value, other, field) => {
 *       if (value !== field.data[other]) {
 *         field.report(`Must match ${other}`, 'sameAs')
 *       }
 *     })
 *     schema({
 *       password: rules.string().min(8),
 *       passwordConfirmation: rules.string().use(sameAs('password')),
 *     })
 */
/**
 * Options accepted by {@link createRule} / {@link createAsyncRule} — upstream
 * `createRule(fn, { implicit, isAsync })`.
 */
export interface CreateRuleOptions {
	/**
	 * Run the rule even when the value is `undefined` or `null`. Non-implicit
	 * rules are skipped on an absent value, which is why a `required`-style
	 * custom rule could not be written before.
	 */
	implicit?: boolean;
	/** Rule name reported in errors when the validator does not pass one. */
	name?: string;
	/**
	 * upstream `toJSONSchema?: JsonSchemaModifier` — a FUNCTION receiving the node
	 * built so far (plus the rule's options) and returning the modified node.
	 * A static fragment could only ever add keys; a modifier can also narrow or
	 * replace what the base rules produced.
	 */
	toJSONSchema?: JsonSchemaModifier;
	/**
	 * Declare the rule asynchronous (upstream `{ isAsync: true }`).
	 * {@link createAsyncRule} sets it; passing it to {@link createRule} routes
	 * the rule to the async builder instead of silently producing a sync rule
	 * whose Promise nobody awaits.
	 */
	isAsync?: boolean;
	/**
	 * The spelling upstream DOCUMENTS for the same thing (`{ async: true }`).
	 * Its implementation reads only `isAsync`, so a rule written from the
	 * documentation is built synchronous there and its Promise is dropped —
	 * the rule reports into nothing and the payload validates. rune honours
	 * both spellings so the documented form does what it says.
	 */
	async?: boolean;
}

/** Either spelling of "this rule is asynchronous". */
type AsyncRuleFlag = { isAsync: true } | { async: true };

// `isAsync: true` genuinely produces an AsyncCompiledRule — a different
// discriminant (`__rune: "asyncRule"`) that `.use()` routes to the awaited
// register. Saying otherwise, as a cast did, told the compiler the opposite of
/** Was the validator declared `async`? Same test upstream applies. */
function isAsyncFunction(fn: unknown): boolean {
	return typeof fn === "function" && fn.constructor.name === "AsyncFunction";
}

/** Did a supposedly synchronous validator hand back something awaitable? */
function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof Reflect.get(value, "then") === "function"
	);
}

// what runs.
export function createRule(
	validator: AsyncRuleValidator<undefined>,
	options: CreateRuleOptions & AsyncRuleFlag,
): () => AsyncCompiledRule;
export function createRule<Options>(
	validator: AsyncRuleValidator<Options>,
	options: CreateRuleOptions & AsyncRuleFlag,
): (options: Options) => AsyncCompiledRule;
export function createRule(
	validator: PromiseRuleValidator<undefined>,
	options?: CreateRuleOptions,
): () => AsyncCompiledRule;
export function createRule<Options>(
	validator: PromiseRuleValidator<Options>,
	options?: CreateRuleOptions,
): (options: Options) => AsyncCompiledRule;
export function createRule(
	validator: RuleValidator<undefined>,
	options?: CreateRuleOptions,
): () => CompiledRule;
export function createRule<Options>(
	validator: RuleValidator<Options>,
	options?: CreateRuleOptions,
): (options: Options) => CompiledRule;
export function createRule<Options>(
	validator: RuleValidator<Options> | AsyncRuleValidator<Options>,
	ruleOptions?: CreateRuleOptions,
): (options: Options) => CompiledRule | AsyncCompiledRule {
	if (
		ruleOptions?.isAsync ||
		ruleOptions?.async ||
		isAsyncFunction(validator)
	) {
		// upstream expresses "async" as an option on createRule, so honour it by
		// BUILDING the async rule rather than refusing: `.use()` routes an
		// async-marked rule to the awaited register.
		//
		// An `async` validator is routed there whether or not the option was
		// passed — upstream does the same (`metaData?.isAsync ||
		// validator.constructor.name === "AsyncFunction"`). Without it the
		// Promise was never awaited: the run reported `{ valid: true }` and the
		// rule refused the value afterwards, into nothing.
		const asyncBuilder = createAsyncRule(validator, {
			...ruleOptions,
			isAsync: undefined,
			async: undefined,
		});
		return asyncBuilder;
	}
	return (options: Options): CompiledRule => ({
		__rune: "rule",
		implicit: ruleOptions?.implicit ?? false,
		name: ruleOptions?.name,
		toJSONSchema: ruleOptions?.toJSONSchema,
		ruleOptions: options,
		run(value: unknown, field: FieldContext): void {
			const returned: unknown = validator(value, options, field);
			// A validator that is not declared `async` but returns a thenable
			// cannot be detected before it runs — and its verdict would land after
			// the run is over. Refuse loudly rather than report a pass nobody
			// checked.
			if (isThenable(returned)) {
				throw new E_RUNE_ASYNC_RULE_NOT_AWAITED(
					`rule '${ruleOptions?.name ?? (validator.name || "anonymous")}' returned a promise but is not declared async, so its verdict would arrive after validation ended.`,
					"Declare the validator `async`, or pass { async: true } (alias { isAsync: true }) to createRule().",
				);
			}
		},
	});
}

/**
 * An async `.useAsync()` rule validator — same shape as {@link RuleValidator}
 * but may return a Promise. Runs only under {@link ValidationSchema.validateResultAsync}.
 */
export type AsyncRuleValidator<Options = undefined> = (
	value: unknown,
	options: Options,
	field: FieldContext,
) => void | Promise<void>;

/**
 * A validator declared `async`, so it can only be a Promise.
 *
 * Distinct from {@link AsyncRuleValidator} — which also admits a sync function
 * — because {@link createRule} discriminates on this: a validator that can
 * ONLY return a Promise routes to the awaited builder without the caller
 * having to say `{ isAsync: true }`.
 */
export type PromiseRuleValidator<Options = undefined> = (
	value: unknown,
	options: Options,
	field: FieldContext,
) => Promise<void>;

/** A compiled async rule produced by {@link createAsyncRule}. */
export interface AsyncCompiledRule {
	readonly __rune: "asyncRule";
	/** Run even on `undefined`/`null` (upstream implicit rules). */
	readonly implicit?: boolean;
	readonly name?: string;
	/** Modifier applied to this field's JSON Schema node. */
	readonly toJSONSchema?: JsonSchemaModifier;
	/** The options the rule was built with, handed to {@link toJSONSchema}. */
	readonly ruleOptions?: unknown;
	run(value: unknown, field: FieldContext): Promise<void>;
}

/**
 * Async counterpart of {@link createRule} — for rules that must await (DB lookups
 * etc.). Attach with `chain.useAsync(rule(options))`; the schema must then be run
 * with `validateResultAsync`. This is how DB-backed `unique`/`exists` rules are built
 * (the validator does the query), keeping rune framework-agnostic.
 */
export function createAsyncRule(
	validator: AsyncRuleValidator<undefined>,
	options?: CreateRuleOptions,
): () => AsyncCompiledRule;
export function createAsyncRule<Options>(
	validator: AsyncRuleValidator<Options>,
	options?: CreateRuleOptions,
): (options: Options) => AsyncCompiledRule;
export function createAsyncRule<Options>(
	validator: AsyncRuleValidator<Options>,
	ruleOptions?: CreateRuleOptions,
): (options: Options) => AsyncCompiledRule {
	return (options: Options): AsyncCompiledRule => ({
		__rune: "asyncRule",
		implicit: ruleOptions?.implicit ?? false,
		name: ruleOptions?.name,
		toJSONSchema: ruleOptions?.toJSONSchema,
		ruleOptions: options,
		async run(value: unknown, field: FieldContext): Promise<void> {
			await validator(value, options, field);
		},
	});
}

/**
 * Validation result — discriminated union that narrows `data` to the schema's
 * `T` when `valid` is `true`, removing the need for callers to cast or guard
 * `data` separately.
 */
export type ValidationResult<T = Record<string, unknown>> =
	| { valid: true; errors: ValidationErrorNode[]; data: T }
	| { valid: false; errors: ValidationErrorNode[]; data?: undefined };

/** Options for {@link ValidationSchema.validate}. */
export interface ValidateOptions {
	/** Runtime metadata exposed to `.use()` rules via `field.meta` (upstream parity). */
	meta?: Record<string, unknown>;
	/**
	 * upstream-style messages provider. When supplied, default rule messages are
	 * resolved through it (custom `.message()` overrides still win, and the
	 * provider takes precedence over a globally bound translator).
	 */
	messagesProvider?: MessagesProviderContract;
	/**
	 * upstream `errorReporter: () => ErrorReporterContract` — a FACTORY returning a
	 * reporter, so a transcribed Adonis reporter works as-is. A plain
	 * `(error) => void` observer is also accepted.
	 *
	 * The two are told apart by ARITY (a factory takes no argument), never by
	 * calling one speculatively to see what comes back.
	 *
	 * Either way the reporter OBSERVES: the validation result is never changed by
	 * it, so a reporter cannot mask a failure.
	 */
	errorReporter?: ErrorReporterFactory | ((error: ValidationErrorNode) => void);
}

/**
 * upstream `JsonSchemaModifier`: receives the JSON Schema node assembled from the
 * declarative rules and returns the node to use instead.
 */
export type JsonSchemaModifier = (
	node: Record<string, unknown>,
	options?: unknown,
) => Record<string, unknown>;

/** upstream `ErrorReporterContract`. */
export interface ErrorReporterContract {
	/** `true` once at least one error has been reported. */
	hasErrors: boolean;
	/** Build the exception a caller may throw. */
	createError(): Error;
	/** Report one failure. */
	report(
		message: string,
		rule: string,
		field: FieldContext | string,
		args?: Record<string, unknown>,
	): unknown;
}

/** A zero-argument factory producing a fresh {@link ErrorReporterContract}. */
export type ErrorReporterFactory = () => ErrorReporterContract;

/** A factory takes no argument; an observer declares the error it receives. */
function isReporterFactory(
	reporter: ErrorReporterFactory | ((error: ValidationErrorNode) => void),
): reporter is ErrorReporterFactory {
	return reporter.length === 0;
}

/** Does `value` carry the reporter contract's two methods? */
function isReporterContract(value: unknown): value is ErrorReporterContract {
	return (
		typeof value === "object" &&
		value !== null &&
		"report" in value &&
		typeof value.report === "function" &&
		"createError" in value &&
		typeof value.createError === "function"
	);
}

/**
 * Normalise either accepted spelling into one "report this error" callback.
 * A factory is built ONCE per validation, so a stateful upstream reporter sees the
 * whole run and can assemble its own error shape.
 *
 * Arity tells them apart, and the factory's product is CHECKED: an observer
 * written `(error = …) => …` has arity 0, and it used to be called as a factory
 * and its return value used as a reporter, which crashed at the first report.
 */
function toReporter(
	reporter:
		| ErrorReporterFactory
		| ((error: ValidationErrorNode) => void)
		| undefined,
	data: unknown,
	meta: Record<string, unknown>,
):
	| {
			report(error: ValidationErrorNode): void;
			createError?: () => Error;
	  }
	| undefined {
	if (!reporter) return undefined;
	if (!isReporterFactory(reporter)) {
		// Plain observer: it consumes each error and never decides the outcome.
		return { report: reporter };
	}
	const built: unknown = reporter();
	if (!isReporterContract(built)) {
		throw new E_RUNE_INVALID_ERROR_REPORTER();
	}
	return {
		report(error) {
			// upstream hands the reporter a FieldContext, not a path string: a real
			// reporter reads `getFieldPath()` / `name` / `wildCardPath` off it.
			built.report(
				error.message,
				error.rule,
				reportedFieldContext(error, data, meta),
				error.meta,
			);
		},
		createError: () => built.createError(),
	};
}

/**
 * The last segment of a dotted path, as the value upstream puts on
 * `FieldContext.name` — a NUMBER for an array index, a string otherwise.
 */
function fieldNameOf(path: string): string | number {
	const segments = path.split(".");
	const last = segments[segments.length - 1];
	if (last === undefined) return path;
	return /^\d+$/.test(last) ? Number(last) : last;
}

/**
 * Rebuild the {@link FieldContext} a reporter expects from a collected error.
 *
 * The traversal reports post-hoc (it collects, then hands the batch over), so
 * the original context is gone by then — but everything a reporter actually
 * reads is derivable from the field path plus the root data.
 */
function reportedFieldContext(
	error: ValidationErrorNode,
	data: unknown,
	meta: Record<string, unknown>,
): FieldContext {
	const root = isPlainObject(data) ? data : {};
	return {
		value: undefined,
		data: root,
		parent: root,
		field: error.field,
		meta,
		isValid: false,
		name: fieldNameOf(error.field),
		wildCardPath: toWildcardPath(error.field),
		isArrayMember: /\.\d+$/.test(error.field),
		isDefined: false,
		isValidDataType: false,
		getFieldPath: () => error.field,
		mutate: (): void => {},
		report: (): void => {},
	};
}

/**
 * A JSON Schema dialect a caller may ask `~standard.jsonSchema` for. The three
 * named ones come from the Standard JSON Schema spec; the open end keeps the
 * literals in autocomplete while still admitting a future dialect.
 */
export type JsonSchemaTarget =
	| "draft-2020-12"
	| "draft-07"
	| "openapi-3.0"
	| (string & Record<never, never>);

/** Options accepted by `~standard.jsonSchema.input()` / `.output()`. */
export interface JsonSchemaOptions {
	/** Dialect to emit. Defaults to `"draft-2020-12"`, the only one rune emits. */
	target?: JsonSchemaTarget;
}

/**
 * The dialect rune's emitter actually produces. `prefixItems` (tuples) is
 * draft-2020-12 only, so claiming draft-07 would be a lie for any schema
 * carrying a tuple; `openapi-3.0` spells nullability `nullable: true` rather
 * than a `type` array. The spec's instruction for a dialect a library does not
 * support is to throw, which beats handing back a shape the caller will feed to
 * a validator that reads it differently.
 */
const SUPPORTED_JSON_SCHEMA_TARGET = "draft-2020-12";

/** Refuse a dialect rune does not emit, rather than hand back the wrong one. */
function assertJsonSchemaTarget(target?: JsonSchemaTarget): void {
	if (target === undefined || target === SUPPORTED_JSON_SCHEMA_TARGET) return;
	throw new E_RUNE_UNSUPPORTED_JSON_SCHEMA_TARGET(
		target,
		SUPPORTED_JSON_SCHEMA_TARGET,
	);
}

export interface ValidationSchema<T = Record<string, unknown>> {
	fields: Record<string, RuleChain>;
	/**
	 * The object schema the validator was built from — always a chain, so
	 * `validator.schema.partial()` / `.pick()` / `.omit()` work as in upstream
	 * whichever form `create()` received. The raw field map stays on
	 * {@link fields}.
	 */
	schema: RuleChain;
	/**
	 * Standard Schema v1 contract, so a consumer can validate through the
	 * vendor-neutral protocol instead of rune's own API.
	 */
	"~standard": {
		version: 1;
		vendor: string;
		/** Standard JSON Schema v1 props (upstream 4.3+). */
		jsonSchema: {
			input(options?: JsonSchemaOptions): Record<string, unknown>;
			output(options?: JsonSchemaOptions): Record<string, unknown>;
		};
		validate(
			value: unknown,
		): Promise<
			| { value: T }
			| { issues: ReadonlyArray<{ message: string; path: string[] }> }
		>;
	};
	/**
	 * Error reporter for this validator (upstream `validator.errorReporter`). A
	 * per-call option still wins; this wins over the process-wide one.
	 */
	errorReporter:
		| ErrorReporterFactory
		| ((error: ValidationErrorNode) => void)
		| null;
	/**
	 * Messages provider for this validator (upstream `validator.messagesProvider`).
	 * A per-call option still wins; this wins over the process-wide one.
	 */
	messagesProvider: MessagesProviderContract | null;
	/** Introspection of the compiled schema — upstream `{ schema, refs }` shape. */
	toJSON(): { schema: SchemaIntrospection; refs: string[] };
	/** JSON Schema for the compiled validator (upstream `toJSONSchema`). */
	toJSONSchema(): Record<string, unknown>;
	/**
	 * Validate and return the payload, throwing {@link E_VALIDATION_ERROR} on
	 * failure — the upstream contract (`validator.validate(data)`), async
	 * so a schema carrying `unique`/`exists` behaves like any other.
	 *
	 * The never-throwing, synchronous form rune also offers is
	 * {@link validateResult}.
	 */
	validate(data: unknown, options?: ValidateOptions): Promise<T>;
	/**
	 * Result-based validation (rune superset) — synchronous, and it reports a
	 * failure rather than throwing one.
	 *
	 * It DOES throw for one reason, and only one: a schema carrying `unique`,
	 * `exists` or `useAsync` cannot be decided synchronously, and answering
	 * "valid" without having run those rules would be the silent pass this
	 * package exists to prevent. Use {@link validateResultAsync} there.
	 */
	validateResult(data: unknown, options?: ValidateOptions): ValidationResult<T>;
	/** Result-based validation awaiting async rules — never throws. */
	validateResultAsync(
		data: unknown,
		options?: ValidateOptions,
	): Promise<ValidationResult<T>>;
	/**
	 * Throwing validation (upstream parity). Returns the validated data on
	 * success; throws {@link E_VALIDATION_ERROR} (`E_VALIDATION_ERROR`, HTTP 422)
	 * with a structured `.messages` array on failure.
	 */
	validateOrThrow(data: unknown, options?: ValidateOptions): T;
	/**
	 * Non-throwing validation returning `[error, null] | [null, data]`
	 * (upstream `tryValidate`).
	 */
	tryValidate(
		data: unknown,
		options?: ValidateOptions,
	): Promise<[E_VALIDATION_ERROR, null] | [null, T]>;
	/** Synchronous counterpart of {@link tryValidate} (rune superset). */
	tryValidateSync(
		data: unknown,
		options?: ValidateOptions,
	): [E_VALIDATION_ERROR, null] | [null, T];
	/** Throwing async validation (see {@link validateResultAsync} + {@link validateOrThrow}). */
	validateOrThrowAsync(data: unknown, options?: ValidateOptions): Promise<T>;
}

/** Context threaded through validation so field rules can reach root/parent/meta. */
interface RunContext {
	data: Record<string, unknown>;
	parent: Record<string, unknown> | unknown[];
	meta: Record<string, unknown>;
	messagesProvider?: MessagesProviderContract;
}

/**
 * One run's verdict together with the error its reporter built — returned
 * together so a throwing entry point raises the error of ITS run.
 */
interface RunOutcome {
	result: ValidationResult<unknown>;
	createError?: () => Error;
}

/**
 * An async rule run deferred by the (synchronous) traversal and awaited by
 * `validateResultAsync`. Collected at EVERY depth — top-level fields, nested object
 * fields and array items alike.
 */
interface PendingAsync {
	chain: RuleChain;
	field: string;
	value: unknown;
	ctx: RunContext;
}

/**
 * Where a chain's output sits in its parent. A `transform()` runs once the
 * whole payload is valid, so it reads the validated value from there and
 * writes its result back.
 */
interface OutputSlot {
	read(): unknown;
	write(value: unknown): void;
}

/** What one validation run collects besides its errors. */
interface Walk {
	/** Async rules to await; absent on a synchronous run. */
	pending?: PendingAsync[];
	/**
	 * The `transform()` callbacks of the chains that passed, children before
	 * parents. The run applies them last, and only to a valid payload.
	 */
	outputs: Array<() => void>;
}

/**
 * Append `source` to `target` one item at a time. `target.push(...source)`
 * passes every item as an argument, and past the engine's argument limit
 * (about 125 000) that throws a `RangeError` instead of reporting the errors.
 */
function appendAll<T>(target: T[], source: readonly T[]): void {
	for (const item of source) target.push(item);
}

/**
 * Global output mapper for `rules.date()` — upstream's date-transform seam.
 *
 * rune has zero runtime dependencies, so a validated date is a plain `Date`. A
 * consumer that wants its own type (e.g. a `@c9up/chronos` `DateTime`, which is
 * what atlas hands back on read) binds it here once at boot, exactly like
 * `bindRosetta` does for translations. Applied AFTER the comparison rules, so
 * `after`/`before` always compare real `Date`s.
 */
let dateOutputTransform: ((value: Date) => unknown) | null = null;

/**
 * Process-wide messages provider (upstream `messagesProvider`). A provider
 * passed per call still wins — global is the fallback, not an override.
 */
let globalMessagesProvider: MessagesProviderContract | null = null;

/**
 * Process-wide error reporter (upstream `errorReporter = …`). A per-call
 * option wins over a per-validator one, which wins over this.
 */
let globalErrorReporter:
	| ErrorReporterFactory
	| ((error: ValidationErrorNode) => void)
	| null = null;

/** Bind (or clear) the process-wide error reporter. */
export function setGlobalErrorReporter(
	reporter:
		| ErrorReporterFactory
		| ((error: ValidationErrorNode) => void)
		| null,
): void {
	globalErrorReporter = reporter;
}

/**
 * Copy an object's own keys, minus `__proto__`.
 *
 * Only the paths that keep keys the schema never declared need this —
 * `allowUnknownProperties()` and `record()`, whose keys are data. `JSON.parse`
 * is happy to produce a real own `__proto__` key, and while spreading it here
 * leaves rune's own object alone, it hands the consumer a payload that poisons
 * whatever it is assigned to: `Object.assign(model, validated)` writes through
 * the inherited setter and replaces the target's prototype. Dropping undeclared
 * keys is what makes a validated payload safe to hand to a mass assignment, so
 * this is that same rule applied to the one key name that is never data.
 *
 * NAMED DEVIATION (hardening): upstream keeps it — its compiler emits a
 * `for…in` copy that assigns straight into the output, which replaces that
 * output's prototype outright. Parity here would mean shipping the bug.
 *
 * `constructor` and `prototype` are left alone deliberately: they are only
 * reachable through a recursive third-party merge, and unlike `__proto__` they
 * are plausible dictionary keys that a `record()` has every right to carry.
 */
function copyWithoutProtoKey(
	source: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		if (key === "__proto__") continue;
		out[key] = source[key];
	}
	return out;
}

/** Read the process-wide error reporter. */
export function getGlobalErrorReporter():
	| ErrorReporterFactory
	| ((error: ValidationErrorNode) => void)
	| null {
	return globalErrorReporter;
}

/** Host lookup seam backing `activeUrl()` — see that rule's note on why. */
export interface HostResolver {
	/** Resolve `true` when the hostname resolves (DNS, or whatever you decide). */
	resolves(hostname: string): Promise<boolean>;
}

let hostResolver: HostResolver | null = null;

/** See `rune.convertEmptyStringsToNull`. */
let convertEmptyStringsToNull = false;

/** Toggle the global `"" -> null` conversion (upstream `convertEmptyStringsToNull`). */
export function setConvertEmptyStringsToNull(enabled: boolean): void {
	convertEmptyStringsToNull = enabled;
}

/** Read the global `"" -> null` conversion flag. */
export function getConvertEmptyStringsToNull(): boolean {
	return convertEmptyStringsToNull;
}

/**
 * The value a validated node starts from: a blank string (`""`, `"   "`)
 * reads as `null` once the global conversion is on, as upstream's compiler
 * tests `value.trim() === ''`.
 *
 * Applied per DECLARED node, as upstream does it, never to the payload as a
 * whole: walking the raw input recursed into every undeclared key, and a 10 KB
 * body nested 5000 deep overflowed the stack before a single rule ran.
 */
function emptyStringAsNull(value: unknown): unknown {
	return convertEmptyStringsToNull &&
		typeof value === "string" &&
		value.trim() === ""
		? null
		: value;
}

/** Bind (or clear, with `null`) the resolver backing `activeUrl()`. */
export function bindHostResolver(resolver: HostResolver | null): void {
	hostResolver = resolver;
}

/** Bind (or clear) the process-wide messages provider. */
export function setGlobalMessagesProvider(
	provider: MessagesProviderContract | null,
): void {
	globalMessagesProvider = provider;
}

/** Read the process-wide messages provider. */
export function getGlobalMessagesProvider(): MessagesProviderContract | null {
	return globalMessagesProvider;
}

/** Bind (or clear, with `null`) the global `rules.date()` output mapper. */
export function setDateTransform(fn: ((value: Date) => unknown) | null): void {
	dateOutputTransform = fn;
}

/**
 * A database lookup seam for the Lucid-style `unique` / `exists` rules.
 *
 * rune stays framework-agnostic, so it never imports a driver: the host binds
 * one resolver at boot (as `bindRosetta` does for translations) and the rules
 * then take Lucid's `{ table, column, where }` options instead of a hand-written
 * callback. The callback form is kept — it is what the resolver is built from.
 */
export interface DatabaseResolver {
	/** Resolve `true` when at least one row matches. */
	exists(query: DatabaseLookup): Promise<boolean>;
}

/** The lookup handed to a {@link DatabaseResolver} (Lucid `unique`/`exists`). */
export interface DatabaseLookup {
	table: string;
	column: string;
	value: unknown;
	/** Extra equality filters, e.g. `{ tenant_id: 3 }` (Lucid `where`). */
	where?: Record<string, unknown>;
	/** Rows to ignore, e.g. `{ id: 7 }` when updating (Lucid `whereNot`). */
	whereNot?: Record<string, unknown>;
}

let databaseResolver: DatabaseResolver | null = null;

/** Bind (or clear, with `null`) the resolver backing `unique()` / `exists()`. */
export function bindDatabase(resolver: DatabaseResolver | null): void {
	databaseResolver = resolver;
}

/** Options form of `unique()` / `exists()` — Lucid's shape. */
export interface DatabaseRuleOptions {
	table: string;
	column?: string;
	where?: Record<string, unknown>;
	whereNot?: Record<string, unknown>;
}

/**
 * Turn the options form of `unique`/`exists` into the callback the rule runs.
 * Fails loudly when no resolver is bound: a uniqueness check that cannot run
 * must never look like one that passed.
 */
function toDatabaseCheck(
	checkOrOptions:
		| ((value: unknown, field: FieldContext) => boolean | Promise<boolean>)
		| DatabaseRuleOptions,
	kind: "unique" | "exists",
): (value: unknown, field: FieldContext) => boolean | Promise<boolean> {
	if (typeof checkOrOptions === "function") return checkOrOptions;
	const options = checkOrOptions;
	return async (value, field) => {
		if (!databaseResolver) {
			throw new E_RUNE_NO_DATABASE_RESOLVER(kind);
		}
		const found = await databaseResolver.exists({
			table: options.table,
			// `name` is a NUMBER for an array item, and a column is never one:
			// the path's own last segment is what a DB rule means by "column".
			column: options.column ?? String(field.name),
			value,
			where: options.where,
			whereNot: options.whereNot,
		});
		return kind === "unique" ? !found : found;
	};
}

/**
 * upstream number coercion: a numeric string becomes a number, the rest is
 * untouched.
 *
 * NAMED DEVIATION — an empty (or blank) string is left as-is, so `number()`
 * refuses it. Upstream runs it through `Number("")`, which is `0`: an
 * untouched text input silently becomes a quantity of zero, and no rule after
 * it can tell that apart from someone typing "0". Use `.optional()` to accept
 * an absent value.
 *
 * NAMED DEVIATION — only a string is coerced. Upstream runs every value
 * through `Number()`, so `true` becomes `1`, `false` and `[]` become `0` and
 * `[5]` becomes `5`. A boolean or an array where a number is expected is a
 * client sending the wrong field (a checked box read as a quantity of one),
 * not a number spelled as text; refusing it is what the type rule is for.
 * The native engine coerces the same way, so both paths agree.
 */
function coerceNumber(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (trimmed === "") return value;
	const n = Number(trimmed);
	return Number.isFinite(n) ? n : value;
}

/**
 * upstream boolean coercion. It reads the SAME lists as `helpers.asBoolean`, so
 * a custom rule and `boolean()` can never disagree about what `"1"` means.
 *
 * Deliberately not trimmed and not lowercased: doing either accepted `"TRUE"`,
 * `" true "` and `"off"`, none of which upstream takes. A spelling that is not
 * on the list is left untouched for the type rule to refuse, rather than
 * guessed at.
 */
function coerceBoolean(value: unknown): unknown {
	return asBoolean(value) ?? value;
}

/** Options accepted by every date comparison (upstream `{ compare, format }`). */
export interface DateCompareOptions {
	/** Granularity of the comparison. Defaults to `"day"`, like upstream. */
	compare?: CompareUnit;
	/** Format used to parse the operand / sibling, when it is a string. */
	format?: string;
}

/**
 * The structural shape `file()` accepts. A bodyparser upload satisfies it
 * without rune having to know the type.
 *
 * Structural means a JSON body can produce one too, so nothing on it that names
 * a location is ever trusted: the bytes `verifyContent()` reads come from memory
 * the value carries (`content` / `buffer`, which `JSON.parse` cannot produce),
 * from a `Blob`, or from the reader the host bound with {@link bindFileReader}.
 * A path on the value is never opened.
 */
export interface FileLike {
	size: number;
	/**
	 * MIME type as REPORTED by the upload. Trust it only with
	 * `verifyContent()`, which checks it against the real bytes.
	 */
	type?: string;
	/** In-memory bytes, when the upload was buffered. */
	content?: Uint8Array;
	/** In-memory bytes, older spelling of {@link content}. */
	buffer?: Uint8Array;
	extname?: string | null;
	clientName?: string;
	name?: string;
}

/**
 * Hands `verifyContent()` the leading bytes of an upload the host recognises —
 * its own upload class, typically, read from wherever it stored the file.
 * Returns `null` for a value it does not own, which fails the check.
 */
export type FileContentReader = (
	file: FileLike,
) => Uint8Array | null | Promise<Uint8Array | null>;

let fileContentReader: FileContentReader | null = null;

/**
 * Bind (or clear, with `null`) the reader `verifyContent()` asks for an upload's
 * bytes. Bound by the host that created the upload, because only that host can
 * tell its own file objects from a request body shaped like one.
 *
 * NAMED DEVIATION (hardening): upstream has no content check at all — its file
 * rule reads `size` and `extname` off the object and never touches the bytes.
 * rune checks the bytes, and this seam is what keeps that check from becoming a
 * read of whatever path a payload names.
 *
 *     bindFileReader((file) =>
 *       file instanceof MyUpload ? readHead(file.tmpPath) : null,
 *     );
 */
export function bindFileReader(reader: FileContentReader | null): void {
	fileContentReader = reader;
}

/** Byte multipliers for the size spellings Adonis accepts. */
const BYTE_UNITS: Record<string, number> = {
	b: 1,
	kb: 1024,
	mb: 1024 ** 2,
	gb: 1024 ** 3,
	tb: 1024 ** 4,
};

/**
 * Parse a size limit — a byte count, or Adonis's `"2mb"` / `"512kb"` spelling.
 * Throws on an unreadable unit rather than falling back to "unlimited": a cap
 * that silently stops capping is worse than no cap at all.
 */
export function parseByteSize(size: number | string): number {
	if (typeof size === "number") return size;
	const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)\s*$/i.exec(size);
	if (!match) {
		throw new E_RUNE_INVALID_SIZE(size);
	}
	const [, amount, unit] = match;
	const multiplier =
		unit === undefined ? undefined : BYTE_UNITS[unit.toLowerCase()];
	if (amount === undefined || multiplier === undefined) {
		throw new E_RUNE_INVALID_SIZE(size);
	}
	return Math.round(Number(amount) * multiplier);
}

/**
 * Get the leading bytes of an upload from a source the request body cannot
 * forge: the host's bound reader, in-memory bytes, or a `Blob`.
 *
 * A path the value names is NOT a source. The value is whatever the request
 * body said, so opening `tmpPath` turned a JSON object into a read of any file
 * the process can open (and a FIFO into a request that never resolves).
 *
 * Returns `null` when there is no trusted source — the caller must treat that
 * as a FAILURE, not as "nothing to check".
 */
async function readFileHead(file: FileLike): Promise<Uint8Array | null> {
	if (fileContentReader) {
		try {
			const bytes = await fileContentReader(file);
			if (bytes instanceof Uint8Array) {
				return bytes.subarray(0, MAGIC_HEAD_BYTES);
			}
		} catch {
			return null;
		}
	}
	const memory = file.content ?? file.buffer;
	if (memory instanceof Uint8Array) {
		return memory.subarray(0, MAGIC_HEAD_BYTES);
	}
	if (file instanceof Blob) {
		try {
			return new Uint8Array(
				await file.slice(0, MAGIC_HEAD_BYTES).arrayBuffer(),
			);
		} catch {
			return null;
		}
	}
	return null;
}

/** Structural guard for {@link FileLike}. */
function isFileLike(value: unknown): value is FileLike {
	return (
		typeof value === "object" &&
		value !== null &&
		"size" in value &&
		typeof value.size === "number"
	);
}

/** Lowercase extension without the dot, from `extname` or a file name. */
function fileExtension(file: FileLike): string | null {
	if (typeof file.extname === "string" && file.extname.length > 0) {
		return file.extname.replace(/^\./, "").toLowerCase();
	}
	const name = file.clientName ?? file.name;
	if (typeof name !== "string") return null;
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : null;
}

/**
 * What a `parse()` callback receives besides the value — upstream's
 * `ParseFn = (value, ctx: Pick<FieldContext, 'data' | 'parent' | 'meta'>)`.
 */
export type ParseContext = Pick<FieldContext, "data" | "parent" | "meta">;

/**
 * A conditional set of properties merged into an object (upstream `group`).
 * The first branch whose predicate matches contributes its shape, else the
 * `group.else` branch. When no branch applies, the object is refused with
 * `unionGroup`, unless `otherwise()` set a callback that decides instead.
 */
export interface ConditionalGroup {
	readonly __rune: "group";
	branches: ReadonlyArray<{
		predicate: ((data: Record<string, unknown>) => boolean) | null;
		shape: Record<string, RuleChain>;
	}>;
	/** The callback `otherwise()` set, or `null` for the `unionGroup` error. */
	noMatch: UnionNoMatchCallback | null;
	/**
	 * What to do when no branch applies (upstream `group().otherwise()`). The
	 * callback receives the object and its field, and reports what it wants.
	 */
	otherwise(callback: UnionNoMatchCallback): ConditionalGroup;
}

/**
 * Called when no union or group branch applies (upstream
 * `UnionNoMatchCallback`). Report through the field context; reporting
 * nothing suppresses the generic error.
 */
export type UnionNoMatchCallback = (
	value: unknown,
	field: FieldContext,
) => void;

/**
 * Called with a record's keys (upstream `RecordKeysCallback`). Report through the
 * field context; reporting nothing accepts the key set.
 */
export type RecordKeysCallback = (keys: string[], field: FieldContext) => void;

/** Per-field introspection returned inside `toJSON().schema`. */
export type SchemaIntrospection = Record<
	string,
	{ rules: string[]; optional: boolean; nullable: boolean }
>;

/** Describe every field's rules — the `schema` half of `toJSON()`. */
function introspect(fields: Record<string, RuleChain>): SchemaIntrospection {
	return Object.fromEntries(
		Object.entries(fields).map(([field, chain]) => [
			field,
			{
				rules: chain.rules.map((rule) => rule.name),
				optional: chain.isOptionalField,
				nullable: chain.isNullable,
			},
		]),
	);
}

/** Rule name → the JSON Schema fragment it contributes. */
const JSON_SCHEMA_TYPES: Record<string, string> = {
	string: "string",
	number: "number",
	boolean: "boolean",
	date: "string",
	accepted: "boolean",
	object: "object",
	record: "object",
	array: "array",
	tuple: "array",
};

/** The values non-strict `boolean()` accepts, as an `enum` node. */
const BOOLEAN_JSON_SCHEMA_VALUES: readonly (string | number | boolean)[] = [
	"1",
	1,
	"true",
	true,
	"on",
	"0",
	0,
	"false",
	false,
];

/** Which container a chain describes, so a length constraint gets its spelling. */
function containerKindOf(chain: RuleChain): "array" | "object" | "scalar" {
	for (const rule of chain.rules) {
		const type = JSON_SCHEMA_TYPES[rule.name];
		if (type === "array") return "array";
		if (type === "object") return "object";
	}
	return "scalar";
}

/** The extra characters `alpha()` / `alphaNumeric()` options let through. */
function alphaExtraCharacters(args: Record<string, unknown>): string {
	let extra = "";
	if (args.allowSpaces === true) extra += "\\s";
	if (args.allowDashes === true) extra += "-";
	if (args.allowUnderscores === true) extra += "_";
	return extra;
}

/**
 * Translate a field map to JSON Schema.
 *
 * Only rules with a real JSON Schema equivalent are emitted; a rule without one
 * is OMITTED rather than approximated, because a schema that quietly drops a
 * constraint is worse than one that says less.
 */
function chainToJSONSchema(
	fields: Record<string, RuleChain>,
	allowUnknown = false,
): Record<string, unknown> {
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const [field, chain] of Object.entries(fields)) {
		const node: Record<string, unknown> = {};
		// A length constraint is spelled differently per container, and JSON
		// Schema IGNORES the wrong spelling: `minLength` on an array node reads
		// as no constraint at all. Resolve the container BEFORE walking the
		// rules, because the type rule is not always the one that comes first.
		const container = containerKindOf(chain);
		const lengthKeys =
			container === "array"
				? { min: "minItems", max: "maxItems" }
				: container === "object"
					? { min: "minProperties", max: "maxProperties" }
					: { min: "minLength", max: "maxLength" };
		for (const rule of chain.rules) {
			// A namespaced rule (`array.minLength`) means the same constraint as
			// the bare one; the container it applies to is already resolved
			// above. Match on the local half so namespacing a rule name never
			// silently drops its JSON Schema constraint.
			const localName = rule.name.slice(rule.name.lastIndexOf(".") + 1);
			const type = JSON_SCHEMA_TYPES[localName];
			if (type !== undefined) node.type = type;
			const args = rule.args ?? {};
			if (localName === "minLength") {
				node[lengthKeys.min] = args.min ?? rule.param;
			}
			if (localName === "maxLength") {
				node[lengthKeys.max] = args.max ?? rule.param;
			}
			if (localName === "fixedLength") {
				node[lengthKeys.min] = args.length ?? rule.param;
				node[lengthKeys.max] = args.length ?? rule.param;
			}
			if (localName === "min") node.minimum = args.min ?? rule.param;
			if (localName === "max") node.maximum = args.max ?? rule.param;
			if (localName === "range") {
				node.minimum = args.min;
				node.maximum = args.max;
			}
			if (localName === "email") node.format = "email";
			if (localName === "uuid") node.format = "uuid";
			if (localName === "url") node.format = "uri";
			if (localName === "date") node.format = "date-time";
			if (localName === "regex" && typeof args.pattern === "string") {
				node.pattern = args.pattern;
			}
			if (localName === "enum" && Array.isArray(args.values)) {
				node.enum = args.values;
			}
			if (localName === "literal" && "value" in args) {
				// `enum` with a single member, as upstream emits it: `const` says the
				// same thing but only from draft 6 on, and a consumer reading an
				// older dialect would drop the constraint silently.
				node.enum = [args.value];
				const literalType = JSON_SCHEMA_TYPES[typeof args.value];
				if (literalType !== undefined) node.type = literalType;
				// NAMED DEVIATION from upstream, which emits `type: "boolean"`
				// and the bare value: the schema describes what may be SENT, and
				// `literal(true)` reads `"on"`, `"1"` and `1` as `true` before
				// comparing, exactly as non-strict `boolean()` does. The enum
				// lists those spellings, so the schema no longer refuses input
				// the validator accepts. A number literal keeps `number()`'s
				// shape: the numeric strings it reads have no finite spelling.
				if (typeof args.value === "boolean") {
					const literal = args.value;
					node.enum = BOOLEAN_JSON_SCHEMA_VALUES.filter(
						(spelling) => asBoolean(spelling) === literal,
					);
					delete node.type;
				}
			}
			// A list of allowed values is an `enum`, whatever the value type.
			if (localName === "in" && Array.isArray(args.values)) {
				node.enum = args.values;
			}
			if (localName === "boolean" && args.strict !== true) {
				// Non-strict `boolean()` accepts the string and numeric spellings
				// too, so claiming `type: "boolean"` describes a validator that does
				// not exist. The list is upstream's: `"off"` is not on it.
				node.enum = BOOLEAN_JSON_SCHEMA_VALUES;
				delete node.type;
			}
			if (localName === "notEmpty") node.minItems = 1;
			if (localName === "distinct") node.uniqueItems = true;
			if (localName === "withoutDecimals") node.type = "integer";
			if (localName === "positive") node.exclusiveMinimum = 0;
			if (localName === "negative") node.exclusiveMaximum = 0;
			if (localName === "nonNegative") node.minimum = 0;
			if (localName === "nonPositive") node.maximum = 0;
			if (localName === "nullType") node.type = "null";
			if (localName === "ulid") node.pattern = "^[0-7][0-9A-HJKMNP-TV-Z]{25}$";
			if (localName === "alpha" || localName === "alphaNumeric") {
				// The options widen the character class, so a pattern that ignores
				// them refuses values the validator accepts.
				const base = localName === "alpha" ? "a-zA-Z" : "a-zA-Z0-9";
				node.pattern = `^[${base}${alphaExtraCharacters(args)}]+$`;
			}
			if (localName === "hexCode") {
				// `format: "color"` is not a JSON Schema format — no validator
				// enforces it, so the constraint was being dropped.
				node.pattern = "^#?([0-9a-f]{6}|[0-9a-f]{3}|[0-9a-f]{8})$";
			}
			if (localName === "ipAddress")
				node.format = args.version === 6 ? "ipv6" : "ipv4";
			if (localName === "file" || localName === "nativeFile") {
				node.type = "string";
				node.contentEncoding = "binary";
			}
			// A declarative rule may carry its own modifier too.
			if (typeof rule.toJSONSchema === "function") {
				Object.assign(node, rule.toJSONSchema(node, rule.args));
			}
		}
		// `.use()` and async rules live outside `chain.rules`, so reading only that
		// register left a declared modifier unreachable from the public API.
		let modified = node;
		for (const rule of [...chain.useRules, ...chain.asyncRules]) {
			if (typeof rule.toJSONSchema === "function") {
				modified = rule.toJSONSchema(modified, rule.ruleOptions);
			}
		}
		const nested = chain.getProperties();
		if (nested) {
			Object.assign(
				modified,
				chainToJSONSchema(nested, chain.allowsUnknown === true),
			);
		}

		// Containers: describe what they hold, not just that they are containers.
		const itemChain = chain.arrayItem;
		if (itemChain) {
			modified.items = chainToJSONSchema({ item: itemChain }).properties as
				| Record<string, unknown>
				| undefined;
			if (isRecordOfUnknown(modified.items))
				modified.items = modified.items.item;
		}
		const tupleChains = chain.tupleItems;
		if (tupleChains) {
			// Draft 2020-12 requires a non-empty `prefixItems`, so an empty tuple
			// leaves the keyword out (a deliberate deviation for validity): the
			// node is then a plain array that, like any tuple here, leaves items
			// past the last position open.
			if (tupleChains.length > 0) {
				modified.prefixItems = tupleChains.map((entry) => {
					const built = chainToJSONSchema({ item: entry });
					const props = built.properties;
					return isRecordOfUnknown(props) ? props.item : {};
				});
			}
			// NAMED DEVIATION from upstream, which emits `additionalItems: false`
			// with a fixed `minItems`/`maxItems`: items past the last position
			// are dropped from the output (or kept under
			// allowUnknownProperties()), never refused, so the input schema
			// leaves them open. A missing position is refused only by a chain
			// that is not optional, so the count required is up to the last
			// such position.
			let required = 0;
			tupleChains.forEach((entry, i) => {
				if (!entry.isOptionalField) required = i + 1;
			});
			const declared =
				typeof modified.minItems === "number" ? modified.minItems : 0;
			if (required > declared) modified.minItems = required;
		}
		const recordChain = chain.recordValue;
		if (recordChain) {
			const built = chainToJSONSchema({ item: recordChain });
			const props = built.properties;
			modified.additionalProperties = isRecordOfUnknown(props)
				? props.item
				: true;
		}
		// Nullability goes on last, once every rule, modifier and nested object
		// has written its keys: a nested object writes `type: "object"` and a
		// `.use()` modifier may return a fresh node, and either one used to
		// erase the `null` added before them.
		if (chain.isNullable) modified = allowNullInJSONSchema(modified);
		// Metadata stays on the outer node, so a description is still found on
		// the property when null forces an `anyOf` wrapper.
		if (chain.metadata) Object.assign(modified, chain.metadata);
		properties[field] = modified;
		if (!chain.isOptionalField) required.push(field);
	}
	return {
		type: "object",
		properties,
		// Always emitted, even empty: a consumer diffing two schemas reads a
		// missing `required` as "unknown", not as "nothing is required".
		required,
		// rune DROPS undeclared keys unless the object allows them, so the schema
		// has to say so — otherwise a consumer generating a form from it offers
		// fields the validator silently discards.
		additionalProperties: allowUnknown,
	};
}

/** Keywords that can refuse `null` on a node that declares no `type`. */
const NULL_REFUSING_KEYWORDS = [
	"enum",
	"const",
	"oneOf",
	"allOf",
	"not",
	"$ref",
];

/**
 * Widen a node so `null` validates against it, as `.nullable()` does for the
 * validator. A `type` alone is not enough: `enum` (from `enum()`, `in()`,
 * `literal()`, non-strict `boolean()`) refuses every value it does not list,
 * whatever the `type` says, so such a node is wrapped in
 * `anyOf: [node, { type: "null" }]` as upstream does. A node with neither a
 * `type` nor a refusing keyword already admits `null` and is left alone
 * (upstream narrows it to `type: "null"`, which refuses every non-null value
 * the validator accepts).
 */
function allowNullInJSONSchema(
	node: Record<string, unknown>,
): Record<string, unknown> {
	const nullNode = { type: "null" };
	const anyOf = node.anyOf;
	if (Array.isArray(anyOf)) {
		node.anyOf = [...anyOf, nullNode];
		return node;
	}
	if (NULL_REFUSING_KEYWORDS.some((keyword) => keyword in node)) {
		return { anyOf: [node, nullNode] };
	}
	const type = node.type;
	if (typeof type === "string" && type !== "null") {
		node.type = [type, "null"];
	} else if (Array.isArray(type) && !type.includes("null")) {
		node.type = [...type, "null"];
	}
	return node;
}

/** Narrow to a string-keyed record — used when threading nested JSON Schema. */
function isRecordOfUnknown(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `snake_case` / `kebab-case` / spaced key to `camelCase`. */
function toCamelCaseKey(key: string): string {
	return key
		.replace(/[-_\s]+(.)?/g, (_, c: string | undefined) =>
			c ? c.toUpperCase() : "",
		)
		.replace(/^(.)/, (c) => c.toLowerCase());
}

/** Structural guard telling a plain shape from a {@link ConditionalGroup}. */
function isConditionalGroup(
	value: Record<string, RuleChain> | ConditionalGroup,
): value is ConditionalGroup {
	return "__rune" in value && value.__rune === "group";
}

/** Build a conditional group (upstream `group([...])`). */
export function group(
	branches: ConditionalGroup["branches"],
): ConditionalGroup {
	return buildGroup(branches, null);
}

/** A group with its no-match callback already decided. */
function buildGroup(
	branches: ConditionalGroup["branches"],
	noMatch: UnionNoMatchCallback | null,
): ConditionalGroup {
	const built: ConditionalGroup = {
		__rune: "group",
		branches,
		noMatch,
		otherwise(callback) {
			built.noMatch = callback;
			return built;
		},
	};
	return built;
}

/** A predicate-guarded group branch (`group.if`). */
export function groupIf(
	predicate: (data: Record<string, unknown>) => boolean,
	shape: Record<string, RuleChain>,
): {
	predicate: (data: Record<string, unknown>) => boolean;
	shape: Record<string, RuleChain>;
} {
	return { predicate, shape };
}

/** The unconditional fallback branch (`group.else` / `.otherwise`). */
export function groupElse(shape: Record<string, RuleChain>): {
	predicate: null;
	shape: Record<string, RuleChain>;
} {
	return { predicate: null, shape };
}

/** A union branch guarded by a predicate — `union.if(...)`. */
export interface ConditionalBranch {
	/** `null` for an unconditional branch (`union.else`). */
	predicate: ((value: unknown, field: FieldContext) => boolean) | null;
	chain: RuleChain;
}

/** What `union()` accepts: a bare chain, or a guarded branch. */
export type UnionBranch = RuleChain | ConditionalBranch;

/** Normalise a bare chain into an unconditional branch. */
function toUnionBranch(branch: UnionBranch): ConditionalBranch {
	return branch instanceof RuleChain
		? { predicate: null, chain: branch }
		: branch;
}

/**
 * Guarded union branch (upstream `union.if`). The predicate picks the branch;
 * the chosen branch's OWN errors are reported, which is what makes a union
 * diagnosable — "matches nothing" tells the caller nothing about which shape it
 * nearly matched.
 */
export function unionIf(
	predicate: (value: unknown, field: FieldContext) => boolean,
	chain: RuleChain,
): ConditionalBranch {
	return { predicate, chain };
}

/** Fallback union branch (upstream `union.else`). */
export function unionElse(chain: RuleChain): ConditionalBranch {
	return { predicate: null, chain };
}

/** The checkbox-style truthies upstream `accepted` recognises. */
const ACCEPTED_VALUES: readonly unknown[] = ["on", "1", "yes", "true", true, 1];

/**
 * upstream `accepted`. The list is CASE-SENSITIVE upstream, so `"YES"` is not an
 * accepted value — lowercasing first silently widened what a consent checkbox
 * would take.
 */
function isAcceptedValue(value: unknown): boolean {
	return ACCEPTED_VALUES.includes(value);
}

/** Default context for internal callers that don't supply one (no root available). */
const EMPTY_RUN_CONTEXT: RunContext = { data: {}, parent: {}, meta: {} };

/**
 * The path of a child of `field`. The root payload's path is `""`, and its
 * children are `name`, not `.name`.
 */
function childPath(field: string, key: string | number): string {
	return field === "" ? String(key) : `${field}.${key}`;
}

/** A date operand given as a callback, resolved per validation. */
function isThunk(value: unknown): value is () => unknown {
	return typeof value === "function";
}

/** Type guard: narrows `unknown` to a plain object (non-null, non-array, typeof 'object'). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rules the Rust validation engine (`crates/rune-engine/src/engine.rs`)
 * ACTUALLY implements. A schema built from only these rules can be validated
 * natively; anything else routes to the TS path (`rule.validate`).
 *
 * CRITICAL: a rule name here that the Rust engine does not implement is a
 * SILENT VALIDATION BYPASS — the engine's `_ => {}` arm skips unknown rules, so
 * the constraint never runs. Every entry MUST have a matching arm in engine.rs.
 * The TS chain rules (minLength/uuid/alpha/in/enum/range/…) live only in the TS
 * validator, so they are deliberately absent here.
 */
/**
 * Rules whose default message is a TRANSLATABLE key (`validation.<rule>`).
 *
 * This set answers one question only: "does this rule have a canonical message?"
 * It used to answer a second one — "can the Rust engine run it?" — and that
 * conflation is why every divergence kept coming back: excluding a rule from the
 * native path silently un-translated it, and adding a TS-only option to a listed
 * rule silently made the option inert. {@link NATIVE_RULES} answers the routing
 * question now.
 */
const STANDARD_RULES: ReadonlySet<string> = new Set([
	"string",
	"number",
	"boolean",
	"min",
	"max",
	"email",
	"positive",
	"minLength",
	"maxLength",
	"fixedLength",
	"uuid",
	"alpha",
	"alphaNumeric",
	"startsWith",
	"endsWith",
	"in",
	"notIn",
	"enum",
	"negative",
	"nonNegative",
	"range",
]);

/**
 * Rules the Rust engine implements IDENTICALLY to the TS path.
 *
 * A rule belongs here only while both engines answer the same question for
 * every input. `email` is excluded on purpose: the TS check is structural
 * (quoted local parts, IP-literal domains, RFC length caps, validator.js-style
 * options) where Rust has one regex — routing there would give a different
 * answer for the same schema.
 */
const NATIVE_RULES: ReadonlySet<string> = new Set([
	"string",
	"number",
	"boolean",
	"min",
	"max",
	"positive",
	"minLength",
	"maxLength",
	"fixedLength",
	"uuid",
	"alpha",
	"alphaNumeric",
	"startsWith",
	"endsWith",
	"in",
	"notIn",
	"enum",
	"negative",
	"nonNegative",
	"range",
]);

/** Default messages for standard rules — used only for translator-key fallback. */
/**
 * Types that prefix a rule they share with another type. Upstream reports an
 * array's `minLength` as `array.minLength` — the name IS the key a messages
 * provider and a translator look up, so reporting the bare name silently made
 * every `array.minLength` message a caller wrote unreachable.
 */
const SIZED_OWNERS: ReadonlySet<string> = new Set(["array", "record"]);
/** File types, which prefix their size and mime rules the same way. */
const FILE_OWNERS: ReadonlySet<string> = new Set(["file", "nativeFile"]);
/** The date type prefixes every one of its comparison rules. */
const DATE_OWNER: ReadonlySet<string> = new Set(["date"]);
const NUMBER_OWNER: ReadonlySet<string> = new Set(["number"]);

const TYPE_RULE_NAMES: ReadonlySet<string> = new Set([
	"string",
	"number",
	"boolean",
	"object",
	"array",
	// `optional()` / `null()` are schema TYPES in upstream, not modifiers.
	"optionalType",
	"nullType",
]);
let validationTranslator: ValidationTranslator | undefined;

function hasCustomMessage(rule: RuleDef): boolean {
	return rule.hasCustomMessage === true;
}

function resolveValidationMessage(
	key: string,
	fallback: string,
	params?: ValidationMessageParams,
): string {
	const translated = validationTranslator?.(key, params);
	if (typeof translated === "string" && translated.length > 0) {
		return translated;
	}
	return fallback;
}

/** Args carried on a rule, exposed to i18n/providers via message interpolation. */
function ruleArgs(rule: RuleDef): Record<string, unknown> | undefined {
	return rule.args;
}

/**
 * The {@link FieldContext} of a validation run. A class rather than an object
 * literal: a context is built for almost every field of a payload, and a
 * literal allocated four closures and split the path twice each time, which
 * was most of the traversal's cost. Here the path-derived members are computed
 * on first read and the methods live on the prototype.
 */
class RunFieldContext implements FieldContext {
	readonly value: unknown;
	readonly data: Record<string, unknown>;
	readonly parent: Record<string, unknown> | unknown[];
	readonly field: string;
	readonly meta: Record<string, unknown>;
	readonly isValid: boolean;
	readonly isArrayMember: boolean;
	readonly isDefined: boolean;
	readonly isValidDataType: boolean;
	readonly #errors: ValidationErrorNode[];
	readonly #onMutate: (next: unknown) => void;

	constructor(
		field: string,
		value: unknown,
		ctx: RunContext,
		errors: ValidationErrorNode[],
		onMutate: (next: unknown) => void,
	) {
		this.value = value;
		this.data = ctx.data;
		this.parent = ctx.parent;
		this.field = field;
		this.meta = ctx.meta;
		this.isValid = errors.length === 0;
		this.isArrayMember = Array.isArray(ctx.parent);
		this.isDefined = value !== undefined && value !== null;
		this.isValidDataType = errors.length === 0;
		this.#errors = errors;
		this.#onMutate = onMutate;
	}

	get name(): string | number {
		return fieldNameOf(this.field);
	}

	get wildCardPath(): string {
		return toWildcardPath(this.field);
	}

	getFieldPath(): string {
		return this.field;
	}

	mutate(newValue: unknown): void {
		this.#onMutate(newValue);
	}

	report(
		message: string,
		rule: string,
		reportedField?: string | FieldContext,
		args?: Record<string, unknown>,
	): void {
		// upstream plugins pass the FIELD CONTEXT here, not a path. Accepting
		// only a string let the object through and produced a
		// `ValidationErrorNode.field` that was not a string at runtime.
		const target = reportedFieldPath(reportedField, this.field);
		this.#errors.push({
			field: target,
			rule,
			message,
			...(args ? { meta: args } : {}),
		});
	}
}

/** What a leaf check answers when the full traversal has to decide. */
const LEAF_MISS: unique symbol = Symbol("rune.leafMiss");
/**
 * What an accepter answers for a value that is absent and allowed to be: the
 * key stays out of the output, as the traversal leaves it. Only a parent's
 * generated function understands it; {@link RuleChain.#accepted} turns it back
 * into {@link LEAF_MISS}, so the traversal reports and writes it as before.
 */
const ABSENT: unique symbol = Symbol("rune.absent");

/** The fast check of a chain that is a plain value. */
type Accepter = (raw: unknown) => unknown;

/**
 * What a rule or mutator is handed when it declares no second parameter: it
 * cannot read a context, so building one per field would be wasted work.
 */
const NO_FIELD_CONTEXT: FieldContext = new RunFieldContext(
	"",
	undefined,
	EMPTY_RUN_CONTEXT,
	[],
	() => {},
);

/**
 * The field context a messages provider is handed.
 *
 * upstream passes the whole `FieldContext`, and a provider transcribed from there
 * reads `getFieldPath()`, `name` or `wildCardPath` off it. rune used to pass
 * the path string, so every one of those reads came back `undefined`.
 */
function messageFieldContext(field: string): MessageFieldContext {
	return {
		name: fieldNameOf(field),
		wildCardPath: toWildcardPath(field),
		getFieldPath: () => field,
	};
}

/**
 * Resolve the final message for a failing rule. Precedence:
 *   1. explicit `.message()` override (always wins),
 *   2. a per-call {@link MessagesProviderContract} (upstream parity),
 *   3. a globally bound translator (rune's rosetta superset),
 *   4. the rule's raw default message.
 */
function defaultTemplate(rule: RuleDef): string {
	// The catalogue owns the default text; `rule.message` is what a rule with
	// no catalogue entry (a `.use()` rule, anything a caller built) carries.
	return (
		ownEntry(defaultMessages, rule.messageKey ?? rule.name) ?? rule.message
	);
}

/** Interpolation data for a default template: the field label, then the args. */
function templateData(
	field: string,
	args?: Record<string, unknown>,
): Record<string, unknown> {
	// `field` is the LAST segment, not the whole path — upstream renders
	// `a.b` as "The b field ...", and a provider mapping labels reads the same
	// way. Args come after so a rule reporting against another field can put
	// its own `field` in and win.
	return { field: fieldLabel(field), ...args };
}

/**
 * The `{{ field }}` a default message renders: the catalogue's label for the
 * path when it has one — the root payload `""` reads as "data" — otherwise
 * the path's last segment.
 */
function fieldLabel(field: string): string | number {
	return ownEntry(defaultFieldLabels, field) ?? fieldNameOf(field);
}

/**
 * The rule's own args, narrowed to what a translator can interpolate.
 *
 * Passing only `min`/`max` for a handful of hard-coded rule names left every
 * other rule's translation with unfilled placeholders — and a translator that
 * validates its variables (rosetta's does) THROWS on one it was not given.
 */
function translatorParams(
	field: string,
	args?: Record<string, unknown>,
): ValidationMessageParams {
	const params: ValidationMessageParams = { field: fieldLabel(field) };
	for (const [key, value] of Object.entries(args ?? {})) {
		if (
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
		) {
			params[key] = value;
		}
	}
	return params;
}

function resolveRuleMessage(
	field: string,
	rule: RuleDef,
	ctx: RunContext,
): string {
	if (hasCustomMessage(rule)) {
		return rule.message;
	}

	const args = ruleArgs(rule);
	const template = defaultTemplate(rule);
	if (ctx.messagesProvider) {
		return ctx.messagesProvider.getMessage(
			template,
			rule.name,
			messageFieldContext(field),
			args,
		);
	}

	const rendered = interpolate(template, templateData(field, args));
	// A rule this package ships gets a translation key. The catalogue is the
	// definition of "ships": keying only off STANDARD_RULES left every
	// namespaced rule (`array.minLength`, `date.after`) unable to reach a
	// translator, because the set holds the bare names.
	if (
		!STANDARD_RULES.has(rule.name) &&
		ownEntry(defaultMessages, rule.name) === undefined
	) {
		return rendered;
	}

	return resolveValidationMessage(
		`validation.${rule.name}`,
		rendered,
		translatorParams(field, args),
	);
}

/** Resolve the "required" message through provider → translator → fallback. */
function resolveRequiredMessage(field: string, ctx: RunContext): string {
	const template = requiredMessage;
	if (ctx.messagesProvider) {
		return ctx.messagesProvider.getMessage(
			template,
			"required",
			messageFieldContext(field),
		);
	}
	return resolveValidationMessage(
		"validation.required",
		interpolate(template, templateData(field)),
		translatorParams(field),
	);
}

/** The path a `report()` blames — its third argument when it names another. */
function reportedFieldPath(
	reportedField: string | FieldContext | undefined,
	fallback: string,
): string {
	if (typeof reportedField === "string") return reportedField;
	return reportedField?.getFieldPath() ?? fallback;
}

/**
 * Resolve a message a rule reported through `field.report()`.
 *
 * A `.use()` rule carries its text inside `run`, so this is the only point a
 * messages provider or a translator can reach it. Without this step every
 * cross-field rule — `sameAs`, `notSameAs`, `confirmed`, the `*Field` date
 * comparisons — and every rule built with `createRule` answered in English no
 * matter which provider was installed, while a value rule declared two lines
 * away honoured it.
 */
function resolveReportedMessage(
	field: string,
	rawMessage: string,
	rule: string,
	args: Record<string, unknown> | undefined,
	ctx: RunContext,
): string {
	const template = ownEntry(defaultMessages, rule) ?? rawMessage;
	if (ctx.messagesProvider) {
		return ctx.messagesProvider.getMessage(
			template,
			rule,
			messageFieldContext(field),
			args,
		);
	}
	const rendered = interpolate(template, templateData(field, args));
	// Only a rule this package ships gets a translation key. A rule a caller
	// wrote has a name we did not choose, and inventing `validation.<name>` for
	// it would collide with their own keys.
	if (ownEntry(defaultMessages, rule) === undefined) {
		return rendered;
	}
	return resolveValidationMessage(
		`validation.${rule}`,
		rendered,
		translatorParams(field, args),
	);
}

/**
 * Re-render the messages the Rust engine produced from the catalogue the
 * TypeScript path uses.
 *
 * The engine carries its own copy of the default text — it must, it renders
 * without calling back into JavaScript. Leaving that copy user-visible meant
 * one schema answered differently depending on whether the native binary had
 * loaded, and changing a default message took an edit in two languages that
 * nothing checked had stayed in step. The engine's own string survives only
 * for a rule the catalogue does not name.
 */
function renderNativeMessages(
	fields: Record<string, RuleChain>,
	errors: readonly NativeError[],
): ValidationErrorNode[] {
	// The engine iterates its schema as a hash map; the TypeScript path reports
	// in declaration order, and both must answer alike. The sort is stable, so
	// a field's own errors keep the order its rules ran in.
	const order = Object.keys(fields);
	const position = (field: string): number => order.indexOf(field);
	return [...errors]
		.sort((a, b) => position(a.field) - position(b.field))
		.map(({ field, rule, message, ruleIndex }) => {
			// The rule the engine NAMES by position: `min(3).min(5)` failing
			// on the second bound renders 5, not the first `min` it finds.
			const rules = fields[field]?.rules;
			const def =
				ruleIndex === undefined
					? rules?.find((candidate) => candidate.name === rule)
					: rules?.[ruleIndex];
			const template = ownEntry(defaultMessages, def?.messageKey ?? rule);
			if (template === undefined) return { field, rule, message };
			return {
				field,
				rule,
				message: interpolate(template, templateData(field, def?.args)),
			};
		});
}

/** Compute once: does any field rule prevent dispatching to Rust? */
function detectHasCustomRules(fields: Record<string, RuleChain>): boolean {
	return Object.values(fields).some((chain) => {
		if (chain.useRules.length > 0) return true; // .use() rule — TS-only (Rust can't run JS)
		if (chain.asyncRules.length > 0) return true; // async rule — TS-only, needs validateResultAsync
		if (chain.hasConditionalRequired) return true; // requiredWhen — TS-only
		if (chain.preTransforms.length > 0) return true; // .parse() — TS-only
		if (chain.transforms.length > 0) return true; // trim() and the other mutators — Rust gets only the NAME, can't run a JS fn
		if (chain.outputTransforms.length > 0) return true; // .transform() — a JS callback
		if (chain.isNullable) return true; // .nullable() — the flag is not sent to the Rust engine
		return chain.rules.some((r) => {
			if (!NATIVE_RULES.has(r.name)) return true; // Rust cannot run it identically
			if (r.tsOnly === true) return true; // native-listed name, TS-only options
			if (hasCustomMessage(r)) return true; // custom message
			return false;
		});
	});
}

/** Extract the phantom output type of a chain. */
export type OutputOf<C> = C extends RuleChain<infer O> ? O : never;
/** Keys whose output includes `undefined` become optional in the inferred shape. */
type OptionalKeys<S> = {
	[K in keyof S]: undefined extends OutputOf<S[K]> ? K : never;
}[keyof S];
/** Flatten an intersection into a single readable object type. */
type Prettify<T> = { [K in keyof T]: T[K] } & unknown;

/**
 * Infer the validated data shape from a schema's field map — the type
 * `result.data` carries once `result.valid === true`. `rules.string()` →
 * `string`, `.optional()` → an optional key, `.nullable()` → `T | null`,
 * `.object(shape)`/`.array(item)` recurse.
 */
export type Infer<S> = Prettify<
	{
		[K in Exclude<keyof S, OptionalKeys<S>>]: OutputOf<S[K]>;
	} & {
		[K in OptionalKeys<S>]?: Exclude<OutputOf<S[K]>, undefined>;
	}
>;

/**
 * Create a validation schema.
 *
 * The field map's rule chains are phantom-typed, so `result.data` is inferred
 * automatically — `schema({ email: rules.string(), age: rules.number() })`
 * types `data` as `{ email: string; age: number }` with no manual generic.
 *
 *     const RegisterValidator = schema({
 *       email: rules.string().email(),
 *       age: rules.number().optional(),
 *     });
 *     // Infer<typeof RegisterValidator> not needed — result.data is typed.
 *
 * An explicit generic is still accepted for back-compat
 * (`schema<MyType>({ ... })`), overriding inference.
 */
export function schema<S extends Record<string, RuleChain>>(
	fields: S,
	rootChain?: RuleChain,
): ValidationSchema<Infer<S>>;
export function schema<T = Record<string, unknown>>(
	fields: Record<string, RuleChain>,
	rootChain?: RuleChain,
): ValidationSchema<T>;
export function schema(
	fields: Record<string, RuleChain>,
	rootChain?: RuleChain,
): ValidationSchema<unknown> {
	// Per-validator reporter (upstream `validator.errorReporter = …`), overridable
	// per call. Mutable on purpose: that is how upstream exposes it.
	let validatorErrorReporter:
		| ErrorReporterFactory
		| ((error: ValidationErrorNode) => void)
		| null = null;
	// Per-validator messages provider (upstream `validator.messagesProvider = …`).
	// Sits between the per-call provider and the global one, exactly as the
	// reporter does: the narrower scope wins.
	let validatorMessagesProvider: MessagesProviderContract | null = null;
	// Whatever the process had installed WHEN this validator was built. upstream
	// captures at compile() so a later `messagesProvider = …` cannot reach
	// back into a validator that already exists, and rune captures the same way.
	//
	// NAMED DEVIATION — the capture is only honoured when something WAS
	// installed. A validator built before the process had a provider keeps
	// deferring to whatever arrives later, because that is the normal order in
	// this framework: schemas are module-level constants evaluated at import,
	// while the i18n provider is installed in a service provider's boot(). A
	// strict capture would freeze `null` into every one of them and silently
	// drop translated messages.
	const createdWithMessagesProvider = globalMessagesProvider;
	const createdWithErrorReporter = globalErrorReporter;
	// The chain the payload is validated THROUGH. `create(rune.object(…))`
	// hands its own chain, and walking only its properties dropped everything
	// set on the object itself — `denyUnknownProperties()`, `merge(group)`,
	// `toCamelCase()` — exactly as a nested object would not have.
	const declared = rootChain ?? new RuleChain().object(fields);
	// The validator is fixed HERE, as upstream fixes it by compiling at
	// construction: `root` is a deep copy of the chain and of every chain
	// under it. Chains are shared between validators (one `email` chain in a
	// "register" and in an "update" schema) and their rule methods mutate, so
	// reading the caller's chains at each run let a later
	// `allowUnknownProperties()` or a rule added to a shared chain reach a
	// validator already built. It also let the two engines disagree, since
	// what picks the engine was computed once and the chains were read live.
	const root = declared.snapshot();
	const compiledFields = root.getProperties() ?? {};
	// Computed once at construction time, not per validate() call. The engine
	// validates a field map, so a root carrying anything of its own stays off it.
	const hasCustomRules =
		!root.isBareObjectShape || detectHasCustomRules(compiledFields);
	// Any chain carrying async rules (`unique`/`exists`/`useAsync`) forces callers
	// onto the async path — the sync path throws rather than silently skipping them.
	const hasAsyncRules = root.hasAsyncRulesDeep;

	/**
	 * Hand a run's errors to the bound reporter, and keep the error it builds
	 * WITH the run's verdict.
	 *
	 * upstream routes every failure through the reporter and lets it decide the
	 * error shape. The builder travels in the return value because a validator
	 * is a module-level constant shared by every request: a slot on it was
	 * overwritten by whichever overlapping run finished last, and the other run
	 * then threw that run's error.
	 */
	function concludeRun(
		result: ValidationResult<unknown>,
		data: unknown,
		options?: ValidateOptions,
	): RunOutcome {
		const reporter = toReporter(
			options?.errorReporter ??
				validatorErrorReporter ??
				createdWithErrorReporter ??
				globalErrorReporter ??
				undefined,
			data,
			options?.meta ?? {},
		);
		if (reporter) {
			for (const error of result.errors) reporter.report(error);
		}
		return { result, createError: reporter?.createError };
	}

	/**
	 * The context a root run starts from. A payload that is not an object
	 * still reaches the root chain, whose own type rule reports it — on field
	 * `""`, through the provider and translator like any other failure.
	 */
	function rootContext(
		data: unknown,
		provider: MessagesProviderContract | undefined,
		options?: ValidateOptions,
	): RunContext {
		const root = isPlainObject(data) ? data : {};
		return {
			data: root,
			parent: root,
			meta: options?.meta ?? {},
			messagesProvider: provider,
		};
	}

	function runSync(data: unknown, options?: ValidateOptions): RunOutcome {
		if (hasAsyncRules) {
			throw new E_RUNE_ASYNC_RULE_NOT_AWAITED(
				"rune: this schema has async rules (unique/exists/useAsync) — call validateResultAsync() (result-based) or validate() (throwing) instead of validateResult().",
			);
		}
		// The global provider counts exactly like a per-call one: the Rust engine
		// renders default messages, so routing there would silently ignore it.
		const provider =
			options?.messagesProvider ??
			validatorMessagesProvider ??
			createdWithMessagesProvider ??
			globalMessagesProvider ??
			undefined;
		const native = runNative(data, provider, options);
		if (native) return native;
		const run = traverse(data, rootContext(data, provider, options));
		return concludeRun(run.verdict(run.errors), data, options);
	}

	/**
	 * Walk the payload through the root chain. The `transform()` callbacks
	 * wait in `verdict`: they run last, and only once no rule — synchronous
	 * or awaited — refused anything.
	 *
	 * NAMED DEVIATION (stricter): upstream calls a field's transformer as soon
	 * as that field is valid, even when another field already failed, and
	 * throws the result away. Here a callback never runs for a payload that
	 * is refused.
	 */
	function traverse(
		data: unknown,
		ctx: RunContext,
		pending?: PendingAsync[],
	): {
		errors: ValidationErrorNode[];
		verdict(errors: ValidationErrorNode[]): ValidationResult<unknown>;
	} {
		const walk: Walk = { pending, outputs: [] };
		let output: unknown;
		const result = root._validateWithTransform("", data, ctx, walk, {
			read: () => output,
			write: (value) => {
				output = value;
			},
		});
		output = result.transformed;
		return {
			errors: result.errors,
			verdict(errors) {
				if (errors.length > 0) return { valid: false, errors };
				for (const applyTransform of walk.outputs) applyTransform();
				return { valid: true, errors, data: output };
			},
		};
	}

	/** The engine's handle on this schema, made on the first native run. */
	let nativeSchema: NativeSchema | undefined;

	/**
	 * Run the payload on the Rust engine when the schema is one it can run —
	 * from EVERY entry point, sync or async, so which one a caller picked never
	 * changes who decides. `null` when the TypeScript traversal must run it.
	 */
	function runNative(
		data: unknown,
		provider: MessagesProviderContract | undefined,
		options?: ValidateOptions,
	): RunOutcome | null {
		if (
			hasCustomRules ||
			validationTranslator ||
			provider ||
			!isPlainObject(data) ||
			!fitsNativeParser(compiledFields, data)
		) {
			return null;
		}
		// This schema carries nothing the engine cannot run, so the engine is
		// what must run it. Falling back to the TypeScript validator here made
		// the verdict depend on whether a binary loaded.
		assertNativeAvailable();
		let rust: ValidationResult<Record<string, unknown>>;
		try {
			nativeSchema ??= compileNative(describeSchema(compiledFields));
			rust = validateWithRust(nativeSchema, compiledFields, data);
		} catch (error) {
			// The engine is loaded and could not read THIS request. Its rules
			// are implemented identically in TypeScript, so the payload gets
			// its verdict there instead of a thrown error: what a client sends
			// must never turn a 422 into a 500. A missing engine still throws.
			if (error instanceof E_RUNE_NAPI_REQUEST_REFUSED) return null;
			throw error;
		}
		// Reported here too: the native path returns before the TS traversal,
		// and the reporter must not go silent on the fast path.
		return concludeRun(rust, data, options);
	}

	function validateResult(
		data: unknown,
		options?: ValidateOptions,
	): ValidationResult<unknown> {
		return runSync(data, options).result;
	}

	/**
	 * The failure `tryValidate` hands back — the reporter's own error when one is
	 * bound, because a reporter that decides the shape of a thrown failure has to
	 * decide the shape of a returned one too, or the two entry points disagree
	 * about the same run.
	 *
	 * A reporter error that is NOT a validation failure is THROWN rather than
	 * returned: `tryValidate` promises a tuple for a rejected payload, not for
	 * anything at all going wrong, and widening the tuple to carry an arbitrary
	 * Error is what would make it worthless. upstream draws the line in the same
	 * place — its `tryValidate` catches only its own ValidationError.
	 */
	function reportedFailure(outcome: RunOutcome): E_VALIDATION_ERROR {
		const reported = outcome.createError?.();
		if (reported === undefined) {
			return new E_VALIDATION_ERROR(outcome.result.errors.map(toErrorNode));
		}
		if (reported instanceof E_VALIDATION_ERROR) return reported;
		throw reported;
	}

	/** The error a throwing entry point raises: the reporter decides when bound. */
	function thrownFailure(outcome: RunOutcome): Error {
		return outcome.createError
			? outcome.createError()
			: new E_VALIDATION_ERROR(outcome.result.errors.map(toErrorNode));
	}

	function validateOrThrow(data: unknown, options?: ValidateOptions): unknown {
		const outcome = runSync(data, options);
		if (outcome.result.valid) return outcome.result.data;
		throw thrownFailure(outcome);
	}

	async function runAsync(
		data: unknown,
		options?: ValidateOptions,
	): Promise<RunOutcome> {
		const provider =
			options?.messagesProvider ??
			validatorMessagesProvider ??
			createdWithMessagesProvider ??
			globalMessagesProvider ??
			undefined;
		// A schema with async rules is never native, so the engine's answer is
		// the whole answer here too.
		const native = runNative(data, provider, options);
		if (native) return native;
		const rootCtx = rootContext(data, provider, options);
		const pending: PendingAsync[] = [];
		const run = traverse(data, rootCtx, pending);
		const errors = [...run.errors];
		// The collector already applied the gate at every depth: a chain records
		// itself only when its own subtree passed and its value is present —
		// mirrors Lucid skipping a DB rule on an already-invalid or absent field.
		for (const task of pending) {
			appendAll(
				errors,
				await task.chain._runAsyncRules(task.field, task.value, task.ctx),
			);
		}
		return concludeRun(run.verdict(errors), data, options);
	}

	async function validateResultAsync(
		data: unknown,
		options?: ValidateOptions,
	): Promise<ValidationResult<unknown>> {
		return (await runAsync(data, options)).result;
	}

	/**
	 * Non-throwing validation returning a `[error, null] | [null, data]` tuple
	 * (upstream `tryValidate`), for when a failure is an expected code path.
	 */
	function tryValidateSync(
		data: unknown,
		options?: ValidateOptions,
	): [E_VALIDATION_ERROR, null] | [null, unknown] {
		const outcome = runSync(data, options);
		if (outcome.result.valid) return [null, outcome.result.data];
		return [reportedFailure(outcome), null];
	}

	/** Async counterpart of {@link tryValidate}. */
	async function tryValidate(
		data: unknown,
		options?: ValidateOptions,
	): Promise<[E_VALIDATION_ERROR, null] | [null, unknown]> {
		const outcome = await runAsync(data, options);
		if (outcome.result.valid) return [null, outcome.result.data];
		return [reportedFailure(outcome), null];
	}

	async function validateOrThrowAsync(
		data: unknown,
		options?: ValidateOptions,
	): Promise<unknown> {
		const outcome = await runAsync(data, options);
		if (outcome.result.valid) return outcome.result.data;
		throw thrownFailure(outcome);
	}

	/**
	 * The upstream contract: async, returns the payload, throws on failure. A
	 * schema carrying async rules works here without the caller having to know,
	 * which is the whole point of upstream's single entry point.
	 */
	async function validate(
		data: unknown,
		options?: ValidateOptions,
	): Promise<unknown> {
		return validateOrThrowAsync(data, options);
	}

	/**
	 * Introspection of the compiled schema (upstream `toJSON`): field names and the
	 * rules attached to each, enough to render a form or diff two schemas.
	 */
	function toJSON(): { schema: SchemaIntrospection; refs: string[] } {
		// upstream shape: `{ schema, refs }`. The flat `{ field: { rules } }` map was
		// rune's own invention, so a consumer written against upstream read undefined.
		return {
			schema: introspect(compiledFields),
			refs: Object.keys(compiledFields),
		};
	}

	/**
	 * Emit a JSON Schema for the compiled validator (upstream `toJSONSchema`).
	 * Covers the rules that HAVE a JSON Schema equivalent; a custom rule
	 * contributes its `jsonSchema` metadata when it declares one, and is
	 * otherwise omitted rather than guessed at.
	 */
	function toJSONSchema(): Record<string, unknown> {
		if (root.getProperties() === null) {
			// A scalar or array root describes itself, not an object of fields.
			const node = chainToJSONSchema({ data: root }).properties;
			return isRecordOfUnknown(node) && isRecordOfUnknown(node.data)
				? node.data
				: {};
		}
		const built = chainToJSONSchema(compiledFields, root.allowsUnknown);
		// A nullable root object accepts `null`, so its schema has to as well.
		return root.isNullable ? allowNullInJSONSchema(built) : built;
	}

	/**
	 * Standard Schema v1 (`~standard`), the vendor-neutral contract upstream also
	 * implements — lets a consumer validate without knowing it holds a rune
	 * schema.
	 */
	const standard = {
		version: 1 as const,
		vendor: "rune",
		/**
		 * Standard JSON Schema v1 (`~standard.jsonSchema`), added by upstream 4.3.
		 * `input` describes what may be sent, `output` what validation returns.
		 */
		jsonSchema: {
			input: (options?: JsonSchemaOptions): Record<string, unknown> => {
				assertJsonSchemaTarget(options?.target);
				return toJSONSchema();
			},
			// The OUTPUT type is not derivable: `transform()` and `parse()` take
			// arbitrary callbacks, so a schema claiming to describe the result
			// would be a guess. upstream refuses here too, and returning the input
			// schema instead was the lie this replaces.
			output: (options?: JsonSchemaOptions): never => {
				assertJsonSchemaTarget(options?.target);
				throw new E_RUNE_NO_OUTPUT_SCHEMA();
			},
		},
		validate: (
			value: unknown,
		): Promise<
			| { value: unknown }
			| { issues: ReadonlyArray<{ message: string; path: string[] }> }
		> =>
			validateResultAsync(value).then((result) =>
				result.valid
					? { value: result.data }
					: {
							// `path` is an ARRAY of segments. The Standard Schema spec
							// types it `ReadonlyArray<PropertyKey | PathSegment>`, and
							// the array is what a spec-compliant consumer indexes into.
							// Upstream emits the dotted STRING instead, contradicting
							// the spec package it ships with — matching that would
							// break every consumer that follows the contract.
							issues: result.errors.map((error) => ({
								message: error.message,
								// The root payload's own failure has no segment.
								path: error.field === "" ? [] : error.field.split("."),
							})),
						},
			),
	};

	return {
		fields,
		/** Per-validator error reporter (upstream `validator.errorReporter`). */
		get errorReporter() {
			return validatorErrorReporter;
		},
		set errorReporter(reporter:
			| ErrorReporterFactory
			| ((error: ValidationErrorNode) => void)
			| null,) {
			validatorErrorReporter = reporter;
		},
		/** Per-validator messages provider (upstream `validator.messagesProvider`). */
		get messagesProvider() {
			return validatorMessagesProvider;
		},
		set messagesProvider(provider: MessagesProviderContract | null) {
			validatorMessagesProvider = provider;
		},
		// ALWAYS a chain, even when the validator was built from a bare field map:
		// upstream documents `createUserValidator.schema.partial()`, and returning
		// the map left that broken on the most common Adonis path. It is the
		// chain the validator was built FROM, as upstream: changing it later
		// does not change this validator.
		schema: declared,
		"~standard": standard,
		toJSON,
		toJSONSchema,
		validate,
		validateResult,
		validateResultAsync,
		validateOrThrow,
		validateOrThrowAsync,
		tryValidate,
		tryValidateSync,
	};
}

/**
 * upstream's `create(...)`. Accepts either a map of fields (rune's native
 * spelling) or any chain — `create(rune.object({...}))` is the documented
 * form, and a scalar or array root (`create(rune.string())`) is validated as
 * the single field `""`, as upstream does.
 */
export function create<S extends Record<string, RuleChain>>(
	fields: S,
): ValidationSchema<Infer<S>>;
export function create<C extends RuleChain>(
	chain: C,
): ValidationSchema<OutputOf<C>>;
export function create(
	input: Record<string, RuleChain> | RuleChain,
): ValidationSchema<unknown> {
	return input instanceof RuleChain
		? schema(input.getProperties() ?? {}, input)
		: schema(input);
}

/** Map an internal {@link ValidationErrorNode} to a {@link RuneErrorNode}. */
function toErrorNode(error: ValidationErrorNode): RuneErrorNode {
	const node: RuneErrorNode = {
		message: error.message,
		rule: error.rule,
		field: error.field,
	};
	if (error.index !== undefined) node.index = error.index;
	if (error.meta !== undefined) node.meta = error.meta;
	return node;
}

export function setValidationTranslator(
	translator?: ValidationTranslator,
): void {
	validationTranslator = translator;
}

export function bindRosetta(rosetta: {
	t(key: string, params?: ValidationMessageParams): string;
}): void {
	setValidationTranslator((key, params) => rosetta.t(key, params));
}

/** Rule definition stored on a chain. */
export interface RuleDef {
	name: string;
	param?: number;
	/** Interpolation args exposed to i18n/messages providers (e.g. `{ min: 3 }`). */
	args?: Record<string, unknown>;
	/**
	 * `field` is the context upstream hands a rule — a callback-valued rule
	 * (`in`, `notIn`, `enum`) reads `meta`/`parent` off it to compute its list
	 * per request. Rules that do not need it simply declare one parameter.
	 */
	validate: (value: unknown, field: FieldContext) => boolean;
	message: string;
	/**
	 * Catalogue key of the default text when it is not {@link name}: upstream's
	 * `number().in()` reports the rule `in` with the `number.in` text.
	 */
	messageKey?: string;
	/** Set when `.message()` overrode this rule's default text. */
	hasCustomMessage?: boolean;
	/**
	 * Keep this rule off the Rust path even though its NAME is in
	 * {@link NATIVE_RULES}. Set by options the native engine does not know about
	 * (`uuid({ version })`, a callback list for `in` / `notIn`): the engine would
	 * run the rule without them and silently answer a different question.
	 */
	tsOnly?: boolean;
	/** Modifier this rule applies to its field's JSON Schema node. */
	toJSONSchema?: JsonSchemaModifier;
}

/**
 * Whether `value` is a card number of one of `providers` (any issuer when the
 * list is empty). A provider without a pattern RAISES, as validator.js throws.
 */
function matchesCreditCard(
	value: string,
	providers: readonly string[],
): boolean {
	if (providers.length === 0) return isCardNumber(value);
	return providers.some((provider) => isCardNumber(value, { provider }));
}

/** Upstream's `creditCard` report args: `providersList` is "credit" for any issuer. */
function creditCardArgs(providers: readonly string[]): Record<string, unknown> {
	return providers.length === 0
		? { providersList: "credit" }
		: { providers, providersList: providers.join("/") };
}

/** The rule's own text, used only where the catalogue has no template. */
function creditCardMessage(providers: readonly string[]): string {
	return providers.length === 0
		? "Must be a valid credit card number"
		: `Must be a valid ${providers.join("/")} card number`;
}

/** The comparison operators of `requiredWhen(otherField, operator, value)`. */
export type RequiredWhenOperator =
	| "="
	| "!="
	| ">"
	| "<"
	| ">="
	| "<="
	| "in"
	| "notIn";

/**
 * A conditional-required condition (upstream `requiredWhen` family): true
 * when the field must be present.
 */
type RequiredCondition = (field: FieldContext) => boolean;

/** Phantom brand carrying the inferred output type (never assigned at runtime). */
declare const OUTPUT: unique symbol;

/** Rule chain — fluent, phantom-typed validation builder. */
/**
 * The value list accepted by `in` / `notIn` / `enum` — static, or computed at
 * validation time (upstream parity).
 */
export type AllowedValues =
	| ReadonlyArray<string | number | boolean>
	| ((field: FieldContext) => ReadonlyArray<string | number | boolean>);

/** Normalise a static list or a callback into a getter. */
function allowedValuesResolver(
	values: AllowedValues,
): (field: FieldContext) => ReadonlyArray<string | number | boolean> {
	if (typeof values === "function") return values;
	const snapshot = [...values];
	return () => snapshot;
}

/** The rule a chain's `message()` targets, in whichever register it lives. */
type LastRule =
	| { kind: "value"; ref: RuleDef }
	| { kind: "reporting"; ref: CompiledRule | AsyncCompiledRule }
	| null;

export class RuleChain<Output = unknown> {
	/** Phantom output type — drives {@link Infer}; never read at runtime. */
	declare readonly [OUTPUT]: Output;

	#rules: RuleDef[] = [];
	/** Set on a validator's private copy, which nothing edits afterwards. */
	#sealed = false;
	/** The fast check of a sealed leaf chain: `undefined` until first asked, `null` when it has none. */
	#accepter: Accepter | null | undefined;
	#isOptional = false;
	#isNullable = false;
	/**
	 * upstream validates a field in bail mode by DEFAULT — it stops at that field's
	 * first failing rule (`FieldOptions.bail: true`). rune defaulted to `false`
	 * and reported every failing rule, which silently produced a different error
	 * array for the same schema. `.bail(false)` restores the exhaustive mode.
	 */
	#bail = true;
	/**
	 * The built-in mutators (`trim`, `escape`, `normalizeEmail`, the date
	 * parse…). They run after the type rule and BEFORE the value rules, which
	 * judge the mutated value.
	 */
	#transforms: Array<{
		name: string;
		fn: (value: unknown, field: FieldContext) => unknown;
	}> = [];
	/**
	 * The `transform()` callbacks. They run LAST, on the validated value of a
	 * payload that passed every rule (upstream order): no rule ever judges
	 * their result, and they never receive a value a rule refused.
	 */
	#outputTransforms: Array<(value: unknown, field: FieldContext) => unknown> =
		[];
	#preTransforms: Array<(value: unknown, ctx: ParseContext) => unknown> = [];
	/**
	 * Type coercions (upstream accepts `"32"` for a number). Kept OUT of
	 * `#preTransforms` on purpose: a pre-transform forces the TS path, and the
	 * Rust engine implements the very same coercion from the rule's `strict`
	 * param, so both engines agree without giving up the native path.
	 */
	#coercions: Array<(value: unknown) => unknown> = [];
	/** Formats accepted by `date()` — also used to parse `afterField` siblings. */
	#dateFormats: DateFormat[] | null = null;
	#nestedSchema: Record<string, RuleChain> | null = null;
	/** `Object.entries` of the nested shape, taken once: a shape is replaced, never edited. */
	#nestedEntries: {
		shape: Record<string, RuleChain>;
		entries: Array<[string, RuleChain]>;
	} | null = null;
	#arrayItemChain: RuleChain | null = null;
	#allowUnknown = false;
	#denyUnknown = false;
	#metadata: Record<string, unknown> | null = null;
	/** Extensions / MIME types declared by `file()` / `mimeTypes()`. */
	#declaredExtnames: readonly string[] | null = null;
	#declaredMimeTypes: readonly string[] | null = null;
	/** The registered content check, so a copy of this chain can own its own. */
	#contentRule: AsyncCompiledRule | null = null;
	/** `true` once the content-verification rule has been registered. */
	#contentVerified = false;
	/** Set by `{ verifyContent: false }` — an explicit, auditable opt-out. */
	#contentVerificationOff = false;
	#camelCaseKeys = false;
	#groups: ConditionalGroup[] = [];
	#recordValueChain: RuleChain | null = null;
	#enumChoices:
		| ReadonlyArray<string | number | boolean>
		| ((field: FieldContext) => ReadonlyArray<string | number | boolean>)
		| null = null;
	#recordKeysCheck: RecordKeysCallback | null = null;
	#tupleChains: RuleChain[] | null = null;
	#unionChains: ConditionalBranch[] | null = null;
	#unionNoMatch: UnionNoMatchCallback | null = null;
	#useRules: CompiledRule[] = [];
	#asyncRules: AsyncCompiledRule[] = [];
	/** Last rule added, whichever register it landed in — the `message()` target. */
	#lastRule: LastRule = null;
	/** `.message()` overrides for rules that report their own text from `run`. */
	#ruleMessages = new Map<CompiledRule | AsyncCompiledRule, string>();
	#requiredConditions: RequiredCondition[] = [];

	/** Public read access to rules (for OpenAPI generation, Rust bridge). */
	get rules(): readonly RuleDef[] {
		return this.#rules;
	}
	get isOptionalField(): boolean {
		return this.#isOptional;
	}
	/** Public read access to the `.nullable()` flag (keeps such schemas off the native path). */
	get isNullable(): boolean {
		return this.#isNullable;
	}
	get transforms(): ReadonlyArray<{
		name: string;
		fn: (value: unknown, field: FieldContext) => unknown;
	}> {
		return this.#transforms;
	}
	/** Public read access to the `transform()` callbacks (kept off the native path). */
	get outputTransforms(): ReadonlyArray<
		(value: unknown, field: FieldContext) => unknown
	> {
		return this.#outputTransforms;
	}
	/** Public read access to `.use()` rules (used to keep such schemas off the native path). */
	get useRules(): readonly CompiledRule[] {
		return this.#useRules;
	}
	/** Public read access to async rules (`unique`/`exists`/`useAsync`) — run by `validateResultAsync`. */
	get asyncRules(): readonly AsyncCompiledRule[] {
		return this.#asyncRules;
	}
	/**
	 * Does this chain — or anything nested under it (object fields, array items) —
	 * carry async rules? The schema-level detection used to inspect only the
	 * top-level chains, so a nested `unique`/`exists` was invisible: `validate()`
	 * did not throw and the async pass never ran the rule, silently accepting
	 * an unchecked value.
	 */
	get hasAsyncRulesDeep(): boolean {
		if (this.#asyncRules.length > 0) return true;
		if (this.#nestedSchema) {
			for (const chain of Object.values(this.#nestedSchema)) {
				if (chain.hasAsyncRulesDeep) return true;
			}
		}
		if (this.#arrayItemChain?.hasAsyncRulesDeep) return true;
		if (this.#recordValueChain?.hasAsyncRulesDeep) return true;
		for (const chain of [
			...(this.#tupleChains ?? []),
			...(this.#unionChains ?? []).map((b) => b.chain),
			// A conditional group's branches are merged into the shape at
			// validation time exactly like the nested schema above, so a rule
			// declared in one is as real as any other. Leaving them out here left
			// the sync path seeing a schema with nothing to await: it did not
			// refuse, and the rule never ran — a `unique`/`exists`/`verifyContent`
			// inside a `group.if(...)` silently checked nothing.
			...this.#groups.flatMap((group) =>
				group.branches.flatMap((branch) => Object.values(branch.shape)),
			),
		]) {
			if (chain.hasAsyncRulesDeep) return true;
		}
		return false;
	}
	/** Does this object keep keys its shape does not declare? */
	get allowsUnknown(): boolean {
		return this.#allowUnknown;
	}

	/** Whether an undeclared key fails the payload rather than being dropped. */
	get deniesUnknown(): boolean {
		return this.#denyUnknown;
	}

	/**
	 * Is this chain anything more than a bare `object(shape)` — a flag on the
	 * object itself (unknown keys, groups, camelCase keys), a rule of its own, a
	 * transform, a modifier? Only a bare shape can be validated field by field
	 * without walking the chain, which is what the native engine does.
	 */
	get isBareObjectShape(): boolean {
		return (
			this.#nestedSchema !== null &&
			this.#rules.length === 1 &&
			this.#rules[0]?.name === "object" &&
			!this.#rules[0].hasCustomMessage &&
			!this.#allowUnknown &&
			!this.#denyUnknown &&
			!this.#camelCaseKeys &&
			this.#groups.length === 0 &&
			this.#useRules.length === 0 &&
			this.#asyncRules.length === 0 &&
			this.#transforms.length === 0 &&
			this.#outputTransforms.length === 0 &&
			this.#preTransforms.length === 0 &&
			this.#coercions.length === 0 &&
			!this.#isOptional &&
			!this.#isNullable &&
			this.#requiredConditions.length === 0
		);
	}
	/** Free-form JSON Schema metadata attached with `meta()`. */
	get metadata(): Record<string, unknown> | null {
		return this.#metadata;
	}
	/** The item chain of an `array()`, if declared. */
	get arrayItem(): RuleChain | null {
		return this.#arrayItemChain;
	}
	/** The positional chains of a `tuple()`, if declared. */
	get tupleItems(): RuleChain[] | null {
		return this.#tupleChains;
	}
	/** The value chain of a `record()`, if declared. */
	get recordValue(): RuleChain | null {
		return this.#recordValueChain;
	}
	/** Whether this chain stops at its first failing rule (upstream `bail`). */
	get bails(): boolean {
		return this.#bail;
	}
	/** Public read access to `.parse()` pre-transforms (kept off the native path). */
	get preTransforms(): ReadonlyArray<
		(value: unknown, ctx: ParseContext) => unknown
	> {
		return this.#preTransforms;
	}
	/** Whether this chain carries a `requiredWhen`-family condition. */
	get hasConditionalRequired(): boolean {
		return this.#requiredConditions.length > 0;
	}

	/**
	 * Re-type this chain to a new phantom output while carrying its runtime state
	 * forward. Cast-free: `new RuleChain<U>()` is genuinely `RuleChain<U>` because
	 * the brand is `declare`-only. State arrays are copied so the abandoned source
	 * chain can't be mutated through the new one.
	 */
	#retype<U>(): RuleChain<U> {
		const next = new RuleChain<U>();
		// Copy each rule, not just the list: `message()` writes onto the rule
		// it targets, so a shared object let `.message()` on a clone rewrite
		// the source chain's text — and flip it off the native path.
		next.#rules = this.#rules.map((rule) => ({ ...rule }));
		next.#isOptional = this.#isOptional;
		next.#isNullable = this.#isNullable;
		next.#bail = this.#bail;
		next.#transforms = [...this.#transforms];
		next.#outputTransforms = [...this.#outputTransforms];
		next.#dateFormats = this.#dateFormats;
		next.#coercions = [...this.#coercions];
		next.#allowUnknown = this.#allowUnknown;
		next.#denyUnknown = this.#denyUnknown;
		next.#metadata = this.#metadata ? { ...this.#metadata } : null;
		next.#declaredExtnames = this.#declaredExtnames;
		next.#declaredMimeTypes = this.#declaredMimeTypes;
		next.#contentVerified = this.#contentVerified;
		next.#contentVerificationOff = this.#contentVerificationOff;
		next.#camelCaseKeys = this.#camelCaseKeys;
		next.#groups = [...this.#groups];
		next.#recordValueChain = this.#recordValueChain;
		next.#enumChoices = this.#enumChoices;
		next.#recordKeysCheck = this.#recordKeysCheck;
		next.#tupleChains = this.#tupleChains;
		next.#unionChains = this.#unionChains;
		next.#unionNoMatch = this.#unionNoMatch;
		next.#ruleMessages = new Map(this.#ruleMessages);
		next.#lastRule = this.#lastRuleIn(next.#rules);
		next.#preTransforms = [...this.#preTransforms];
		next.#nestedSchema = this.#nestedSchema;
		next.#arrayItemChain = this.#arrayItemChain;
		next.#useRules = [...this.#useRules];
		next.#asyncRules = [...this.#asyncRules];
		next.#requiredConditions = [...this.#requiredConditions];
		// The content check reads the declarations of the chain that registered
		// it, so the copy re-registers its own: otherwise declaring a MIME list
		// on the copy updated a list the inherited rule never looked at.
		if (this.#contentRule) {
			const lastRule = next.#lastRule;
			const targetsContent =
				lastRule?.kind === "reporting" && lastRule.ref === this.#contentRule;
			next.#asyncRules = next.#asyncRules.filter(
				(rule) => rule !== this.#contentRule,
			);
			next.#registerContentVerification();
			if (!targetsContent) next.#lastRule = lastRule;
		}
		return next;
	}

	/**
	 * This chain's `message()` target, re-pointed at the copy of its rule in
	 * `copies` (same positions as `#rules`) when it is a value rule.
	 */
	#lastRuleIn(copies: RuleDef[]): LastRule {
		const last = this.#lastRule;
		if (last?.kind !== "value") return last;
		const copy = copies[this.#rules.indexOf(last.ref)];
		return copy === undefined ? last : { kind: "value", ref: copy };
	}

	/**
	 * A deep copy: this chain and every chain under it (object properties,
	 * array items, record values, tuple positions, union and group branches).
	 * A validator keeps one, so nothing done later to the chains it was built
	 * from reaches it. `seen` maps each chain to its copy, so a chain used in
	 * several places is copied once.
	 * @internal
	 */
	snapshot(seen: Map<RuleChain, RuleChain> = new Map()): RuleChain {
		const known = seen.get(this);
		if (known !== undefined) return known;
		const next = this.#retype<unknown>();
		seen.set(this, next);
		const copy = (chain: RuleChain): RuleChain => chain.snapshot(seen);
		const copyShape = (
			shape: Record<string, RuleChain>,
		): Record<string, RuleChain> =>
			Object.fromEntries(
				Object.entries(shape).map(([key, chain]) => [key, copy(chain)]),
			);
		if (this.#nestedSchema) next.#nestedSchema = copyShape(this.#nestedSchema);
		if (this.#arrayItemChain) {
			next.#arrayItemChain = copy(this.#arrayItemChain);
		}
		if (this.#recordValueChain) {
			next.#recordValueChain = copy(this.#recordValueChain);
		}
		if (this.#tupleChains) next.#tupleChains = this.#tupleChains.map(copy);
		if (this.#unionChains) {
			next.#unionChains = this.#unionChains.map((branch) => ({
				predicate: branch.predicate,
				chain: copy(branch.chain),
			}));
		}
		next.#groups = this.#groups.map((grp) =>
			buildGroup(
				grp.branches.map((branch) => ({
					predicate: branch.predicate,
					shape: copyShape(branch.shape),
				})),
				grp.noMatch,
			),
		);
		next.#sealed = true;
		return next;
	}

	/**
	 * A copy of this chain that also accepts an absent value (`undefined`).
	 *
	 * The three presence modifiers return a NEW chain and leave this one as it
	 * was, as upstream's do: `email.optional()` in an "update" schema must not
	 * make `email` optional in the "register" schema that shares the chain.
	 * The rule methods (`email()`, `minLength()`…) still add to the chain they
	 * are called on and return it, as upstream's do.
	 */
	optional(): RuleChain<Output | undefined> {
		const next = this.#retype<Output | undefined>();
		next.#isOptional = true;
		return next;
	}

	/** A copy of this chain that also accepts `null`, kept in the output. */
	nullable(): RuleChain<Output | null> {
		const next = this.#retype<Output | null>();
		next.#isNullable = true;
		return next;
	}

	/** A copy of this chain that is both optional and nullable. */
	nullish(): RuleChain<Output | null | undefined> {
		const next = this.#retype<Output | null | undefined>();
		next.#isOptional = true;
		next.#isNullable = true;
		return next;
	}

	/** Stop at the first failing rule for this field (upstream bail). */
	bail(enabled = true): this {
		this.#bail = enabled;
		return this;
	}

	/** Must be an object matching a nested schema. */
	object<Sh extends Record<string, RuleChain>>(
		shape: Sh,
	): RuleChain<Infer<Sh>> {
		this.#pushRule({
			name: "object",
			validate: (v) => isPlainObject(v),
			message: "Must be an object",
		});
		this.#nestedSchema = shape;
		return this.#retype<Infer<Sh>>();
	}

	/** Must be an array. Items validated by the provided chain. */
	array<Item extends RuleChain>(itemChain?: Item): RuleChain<OutputOf<Item>[]> {
		this.#pushRule({
			name: "array",
			validate: (v) => Array.isArray(v),
			message: "Must be an array",
		});
		this.#arrayItemChain = itemChain ?? null;
		return this.#retype<OutputOf<Item>[]>();
	}

	/** Must be a string. */
	string(): RuleChain<string> {
		this.#pushRule({
			name: "string",
			validate: (v) => typeof v === "string",
			message: "Must be a string",
		});
		return this.#retype<string>();
	}

	/**
	 * Must be a number. Like upstream, a numeric STRING is coerced (`"32"` → `32`)
	 * — HTML form bodies and query strings carry numbers as text, so requiring
	 * `typeof v === "number"` rejected the values Adonis accepts. Pass
	 * `{ strict: true }` to refuse anything that is not already a number.
	 */
	number(options?: { strict?: boolean }): RuleChain<number> {
		if (!options?.strict) this.#coercions.push(coerceNumber);
		this.#pushRule({
			name: "number",
			args: { strict: options?.strict === true },
			validate: (v) =>
				typeof v === "number" && !Number.isNaN(v) && Number.isFinite(v),
			message: "Must be a number",
		});
		return this.#retype<number>();
	}

	/**
	 * Must be a boolean. Like upstream, `"true"`, `"on"`, `"1"` and `1` are
	 * coerced to `true`, `"false"`, `"0"` and `0` to `false`; any other
	 * spelling (`"off"`, `"TRUE"`, `" true "`) is refused. `{ strict: true }`
	 * refuses all but `true` and `false`.
	 */
	boolean(options?: { strict?: boolean }): RuleChain<boolean> {
		if (!options?.strict) this.#coercions.push(coerceBoolean);
		this.#pushRule({
			name: "boolean",
			args: { strict: options?.strict === true },
			validate: (v) => typeof v === "boolean",
			message: "Must be a boolean",
		});
		return this.#retype<boolean>();
	}

	/**
	 * Must be a date (upstream `date()`). `YYYY-MM-DD` or `YYYY-MM-DD HH:mm:ss`
	 * by default, as upstream; pass `formats` for ISO 8601 (`iso8601`), unix
	 * timestamps (`x` = ms, `X` = seconds) or a token format such as
	 * `DD/MM/YYYY`. Parsing is calendar-strict — `2026-02-31` is rejected.
	 *
	 * The validated output is a `Date`; bind {@link setDateTransform} to map it
	 * to your own type once at boot.
	 */
	date(options?: { formats?: DateFormat[] }): RuleChain<Date> {
		const formats = options?.formats ?? [...DEFAULT_DATE_FORMATS];
		this.#dateFormats = formats;
		this.#pushRule({
			name: "date",
			args: { formats },
			validate: (v) => parseDateValue(v, formats) !== null,
			message: "Must be a valid date",
		});
		// Parse to a real `Date` BEFORE the comparison rules run, so `after`/
		// `before` never re-parse and never compare strings lexicographically.
		this.#transforms.push({
			name: "date",
			fn: (value) => parseDateValue(value, formats) ?? value,
		});
		return this.#retype<Date>();
	}

	/** Must be strictly after `operand` (`'today'`, an ISO string, or a `Date`). */
	after(operand: unknown, options?: DateCompareOptions): this {
		return this.#compareDate("after", operand, (a, b) => a > b, options);
	}

	/** Must be strictly before `operand`. */
	before(operand: unknown, options?: DateCompareOptions): this {
		return this.#compareDate("before", operand, (a, b) => a < b, options);
	}

	/** Must be after `operand`, or equal to it. */
	afterOrEqual(operand: unknown, options?: DateCompareOptions): this {
		return this.#compareDate(
			"afterOrEqual",
			operand,
			(a, b) => a >= b,
			options,
		);
	}

	/** Must be before `operand`, or equal to it. */
	beforeOrEqual(operand: unknown, options?: DateCompareOptions): this {
		return this.#compareDate(
			"beforeOrEqual",
			operand,
			(a, b) => a <= b,
			options,
		);
	}

	/** Must be after the date held by a sibling field (upstream `afterField`). */
	afterField(otherField: string, options?: DateCompareOptions): this {
		return this.#compareDateField(
			"afterField",
			otherField,
			options,
			(a, b) => a > b,
		);
	}

	/** Must be before the date held by a sibling field. */
	beforeField(otherField: string, options?: DateCompareOptions): this {
		return this.#compareDateField(
			"beforeField",
			otherField,
			options,
			(a, b) => a < b,
		);
	}

	/** Must be the same instant as `operand` (upstream `equals`). */
	equals(operand: unknown, options?: DateCompareOptions): this {
		return this.#compareDate("equals", operand, (a, b) => a === b, options);
	}

	/** Must be after the sibling's date, or the same instant (upstream `afterOrSameAs`). */
	afterOrSameAs(otherField: string, options?: DateCompareOptions): this {
		return this.#compareDateField(
			"afterOrSameAs",
			otherField,
			options,
			(a, b) => a >= b,
		);
	}

	/** Must be before the sibling's date, or the same instant. */
	beforeOrSameAs(otherField: string, options?: DateCompareOptions): this {
		return this.#compareDateField(
			"beforeOrSameAs",
			otherField,
			options,
			(a, b) => a <= b,
		);
	}

	/** Must fall on a Saturday or Sunday (upstream `weekend`). */
	weekend(): this {
		this.#pushRule({
			name: "date.weekend",
			validate: (v) =>
				v instanceof Date && (v.getDay() === 0 || v.getDay() === 6),
			message: "Must be a weekend date",
		});
		return this;
	}

	/** Must fall on a Monday-to-Friday day (upstream `weekday`). */
	weekday(): this {
		this.#pushRule({
			name: "date.weekday",
			validate: (v) => v instanceof Date && v.getDay() > 0 && v.getDay() < 6,
			message: "Must be a weekday date",
		});
		return this;
	}

	/** Shared body of the `after`/`before`/`*OrEqual` literal comparisons. */
	#compareDate(
		name: string,
		operand: unknown,
		cmp: (a: number, b: number) => boolean,
		options?: DateCompareOptions,
	): this {
		// upstream: `options.compare || "day"`. A bare `after('today')` is about the
		// calendar date, not the clock — comparing exact timestamps made every
		// same-day value fail a rule the caller read as "today or later".
		const unit: CompareUnit = options?.compare ?? "day";
		const formats = options?.format ? [options.format] : null;
		this.#pushRule({
			name: `date.${name}`,
			// A callable operand is resolved per validation, not once at build
			// time — otherwise `after(() => Date.now())` would freeze the boundary
			// at the moment the schema was declared (upstream allows the callback).
			// `expectedValue` is the token the default template reads; `operand`
			// stays for anything already written against it.
			args:
				typeof operand === "function"
					? undefined
					: { operand, expectedValue: operand },
			validate: (v) => {
				const raw = isThunk(operand) ? operand() : operand;
				const other =
					formats && typeof raw === "string"
						? parseDateValue(raw, formats)
						: resolveOperand(raw);
				if (!(v instanceof Date) || other === null) return false;
				return cmp(truncateTo(v, unit), truncateTo(other, unit));
			},
			message: `Must be ${name.replace(/([A-Z])/g, " $1").toLowerCase()} ${String(operand)}`,
		});
		return this;
	}

	/** Shared body of the `afterField`/`beforeField` sibling comparisons. */
	#compareDateField(
		name: string,
		otherField: string,
		options: DateCompareOptions | undefined,
		cmp: (a: number, b: number) => boolean,
	): this {
		const formats = options?.format
			? [options.format]
			: (this.#dateFormats ?? [...DEFAULT_DATE_FORMATS]);
		const unit: CompareUnit = options?.compare ?? "day";
		this.#pushUse({
			__rune: "rule",
			run: (value, field) => {
				const other = parseDateValue(
					getNestedValue(otherField, field),
					formats,
				);
				if (!(value instanceof Date) || other === null) {
					field.report(
						`Cannot compare with ${otherField}`,
						`date.${name}`,
						undefined,
						{ otherField },
					);
					return;
				}
				if (!cmp(truncateTo(value, unit), truncateTo(other, unit))) {
					field.report(
						`Must be ${name.replace("Field", "")} ${otherField}`,
						`date.${name}`,
						undefined,
						{ otherField },
					);
				}
			},
		});
		return this;
	}

	/**
	 * Keep keys the object shape does not declare (upstream
	 * `allowUnknownProperties`). Off by default: dropping undeclared keys is what
	 * makes a validated payload safe to hand to a mass assignment.
	 *
	 * Only undeclared keys are kept, unchanged (not camelCased by
	 * `toCamelCase()`); a declared field appears once, under its output name,
	 * with its validated value.
	 */
	allowUnknownProperties(): this {
		this.#allowUnknown = true;
		this.#denyUnknown = false;
		return this;
	}

	/**
	 * Fail the payload on a key the shape does not declare, instead of dropping
	 * it.
	 *
	 * A deliberate addition: upstream offers keep-or-drop and nothing else, and
	 * dropping stays the default so a migrated schema behaves the same. This is
	 * for an API whose contract is that it refuses what it does not understand
	 * — where a client sending `emial` should be told, not silently ignored and
	 * left wondering why the address never changed.
	 */
	denyUnknownProperties(): this {
		this.#denyUnknown = true;
		this.#allowUnknown = false;
		return this;
	}

	/**
	 * Convert the object's KEYS to camelCase in the output (upstream
	 * `object.toCamelCase()`), so a snake_case payload hydrates camelCase
	 * properties. Distinct from the string `toCamelCase()`, which rewrites a
	 * VALUE — that one was never a substitute for this.
	 */
	toCamelCaseKeys(): this {
		return this.toCamelCase();
	}

	/**
	 * Merge extra properties into this object's shape (upstream `merge`). Accepts a
	 * plain shape or a {@link ConditionalGroup} whose branch is chosen per
	 * payload — `group` in upstream.
	 */
	merge(extra: Record<string, RuleChain> | ConditionalGroup): this {
		if (!this.#nestedSchema) {
			throw new E_RUNE_NOT_AN_OBJECT(
				"merge() needs an object() shape to merge into.",
				"rules.any().object({ … }).merge({ … })",
			);
		}
		if (isConditionalGroup(extra)) {
			this.#groups.push(extra);
			return this;
		}
		this.#nestedSchema = { ...this.#nestedSchema, ...extra };
		return this;
	}

	/** The nested shape declared by `object()`, if any (upstream `getProperties`). */
	getProperties(): Record<string, RuleChain> | null {
		// CLONE each chain, not just the map. A shallow copy shares the chain
		// instances, so mutating one through the copy relaxes the source schema —
		// the same trap that made `partial()` mutate its origin.
		if (!this.#nestedSchema) return null;
		return Object.fromEntries(
			Object.entries(this.#nestedSchema).map(([key, chain]) => [
				key,
				chain.clone(),
			]),
		);
	}

	/** Independent copy of this chain (upstream `clone`). */
	clone(): RuleChain<Output> {
		return this.#retype<Output>();
	}

	/**
	 * A CLONED subset of the object's properties (upstream `pick`).
	 *
	 * Returns a properties record, not a schema — upstream types it
	 * `Pick<Properties, Keys>` precisely so it composes by spread:
	 * `rules.any().object({ ...userShape.pick(["id"]) })`. Returning a chain here
	 * broke that idiom.
	 */
	pick<K extends string>(keys: readonly K[]): Record<string, RuleChain> {
		return this.#subsetOfProperties((key) => keys.some((k) => k === key));
	}

	/** A cloned copy of the properties EXCLUDING `keys` (upstream `omit`). */
	omit<K extends string>(keys: readonly K[]): Record<string, RuleChain> {
		return this.#subsetOfProperties((key) => !keys.some((k) => k === key));
	}

	/** Shared body of `pick`/`omit` — clones so the source stays untouched. */
	#subsetOfProperties(
		keep: (key: string) => boolean,
	): Record<string, RuleChain> {
		const shape = this.getProperties();
		if (!shape) {
			throw new E_RUNE_NOT_AN_OBJECT(
				"pick()/omit() need an object() shape to work on.",
				"rules.any().object({ … }).pick([…])",
			);
		}
		return Object.fromEntries(
			Object.entries(shape).filter(([key]) => keep(key)),
		);
	}

	/**
	 * Make every property of an object shape optional (upstream `partial`).
	 *
	 * Refuses a shape carrying groups or `allowUnknownProperties()`, as upstream
	 * does: a group is a conditional set of properties that cannot stand alone
	 * as optional, and relaxing one silently would produce a schema that accepts
	 * a half-filled group.
	 */
	partial(keys?: readonly string[]): RuleChain<Output> {
		if (this.#groups.length > 0 || this.#allowUnknown) {
			throw new E_RUNE_PARTIAL_NOT_APPLICABLE();
		}
		// `optional()` returns a copy, so the source shape keeps its presence
		// rules: `base.partial()` does not relax `base`.
		return this.#reshape((shape) =>
			Object.fromEntries(
				Object.entries(shape).map(([key, chain]) => [
					key,
					keys === undefined || keys.includes(key) ? chain.optional() : chain,
				]),
			),
		);
	}

	/** Shared body of `pick`/`omit`/`partial` — rebuilds the nested shape on a clone. */
	#reshape(
		transform: (shape: Record<string, RuleChain>) => Record<string, RuleChain>,
	): RuleChain<Output> {
		if (!this.#nestedSchema) {
			throw new E_RUNE_NOT_AN_OBJECT(
				"pick()/omit()/partial() need an object() shape to work on.",
				"Declare the shape first: rules.any().object({ … }).pick([…])",
			);
		}
		const next = this.#retype<Output>();
		next.#nestedSchema = transform(this.#nestedSchema);
		return next;
	}

	/**
	 * Must be an "accepted" value — `true`, `1`, `"1"`, `"on"`, `"yes"`,
	 * `"true"` (upstream `accepted`, for checkbox-style consent fields).
	 */
	accepted(): RuleChain<true> {
		this.#pushRule({
			name: "accepted",
			validate: isAcceptedValue,
			message: "Must be accepted",
		});
		// Normalise ONLY an accepted value: a blanket `() => true` would rewrite a
		// refused value into an accepted one before the rule ever saw it.
		//
		// NAMED DEVIATION — upstream declares this field's OUTPUT type as `true`
		// and then hands back the raw `"on"` / `"yes"` at runtime, so its own
		// annotation is wrong. rune returns what the type promises.
		this.#transforms.push({
			name: "accepted",
			fn: (value) => (isAcceptedValue(value) ? true : value),
		});
		return this.#retype<true>();
	}

	/**
	 * Object with arbitrary keys, every value validated by `valueChain`
	 * (upstream `record`).
	 */
	record<Item extends RuleChain>(
		valueChain: Item,
	): RuleChain<Record<string, OutputOf<Item>>> {
		this.#pushRule({
			name: "record",
			validate: (v) => isPlainObject(v),
			message: "Must be an object",
		});
		this.#recordValueChain = valueChain;
		return this.#retype<Record<string, OutputOf<Item>>>();
	}

	/**
	 * Check the record's KEYS, not its values (upstream `record().validateKeys()`).
	 *
	 * The callback receives every key at once and reports through the field
	 * context — the set is what matters when keys must be exclusive, exhaustive,
	 * or drawn from a list only known at runtime.
	 */
	validateKeys(callback: RecordKeysCallback): this {
		this.#recordKeysCheck = callback;
		return this;
	}

	/**
	 * Array with a schema per position (upstream `tuple`). As upstream, a
	 * missing position is reported by its own chain (`required`, unless it is
	 * optional), and items past the last position are dropped from the output;
	 * `allowUnknownProperties()` keeps them, unvalidated.
	 */
	tuple<const Items extends readonly RuleChain[]>(
		items: Items,
	): RuleChain<{ [K in keyof Items]: OutputOf<Items[K]> }> {
		this.#pushRule({
			name: "tuple",
			args: { length: items.length },
			validate: (v) => Array.isArray(v),
			message: "Must be an array",
		});
		this.#tupleChains = [...items];
		return this.#retype<{ [K in keyof Items]: OutputOf<Items[K]> }>();
	}

	/**
	 * Value must satisfy at least one of `chains`.
	 *
	 * Two forms, both supported:
	 *
	 * - guarded (upstream parity): `union([rules.union.if(pred, chain), …,
	 *   rules.union.else(fallback)])` — the predicate SELECTS the branch and
	 *   that branch's own errors are reported, so a failure says which shape was
	 *   meant and why it did not fit.
	 * - bare chains: tried in order, first match wins, and a total miss reports a
	 *   single `union` error rather than every losing branch's noise.
	 */
	/**
	 * What to do when NO union branch matched (upstream `union().otherwise()`).
	 *
	 * The callback receives the value and the field, and reports the error it
	 * wants — the point being that "matches nothing" is a useless message when
	 * the caller knows which shapes were on offer. Reporting nothing from the
	 * callback suppresses the generic error entirely, which is how a union
	 * folded into a larger check stays quiet.
	 */
	otherwise(callback: UnionNoMatchCallback): this {
		this.#unionNoMatch = callback;
		return this;
	}

	union(chains: readonly UnionBranch[]): this {
		this.#unionChains = chains.map(toUnionBranch);
		// Marker rule: its name is not in NATIVE_RULES, which is what keeps a
		// union off the native path. The Rust engine knows nothing about branches
		// and would silently accept anything.
		this.#pushRule({
			name: "union",
			validate: () => true,
			message: "Does not match any allowed shape",
		});
		return this;
	}

	/**
	 * Must be an uploaded file (upstream `file()`).
	 *
	 * Named deviation: Adonis validates a bodyparser `MultipartFile`, which rune
	 * cannot import and stay agnostic. It checks the STRUCTURE instead — any
	 * object exposing `size` and a name/extension — so a bodyparser upload
	 * satisfies it, and so does any other upload representation. A JSON body
	 * can satisfy it too, which is why the content check never trusts a path
	 * the value carries (see {@link FileLike}).
	 *
	 * `size` is a byte count; `extnames` are compared lowercase, without the dot.
	 */
	file(options?: {
		size?: number | string;
		extnames?: readonly string[];
		/**
		 * Skip the magic-number check. Default `true` — Adonis derives `extname`
		 * from the real bytes before validation, so trusting the declaration is
		 * NOT the safe default: a `.exe` renamed `.png` satisfies every
		 * declarative check, since all of them come from the uploader.
		 */
		verifyContent?: boolean;
	}): RuleChain<FileLike> {
		// Adonis documents `size: '2mb'`; a numeric-only option meant a
		// transcribed validator either failed the typecheck or, in JS, silently
		// stopped capping.
		const maxBytes =
			options?.size === undefined ? undefined : parseByteSize(options.size);
		if (options?.extnames) this.#declaredExtnames = options.extnames;
		if (options?.verifyContent === false) this.#contentVerificationOff = true;
		this.#pushRule({
			name: "file",
			args: options ? { ...options } : undefined,
			validate: (v) => {
				if (!isFileLike(v)) return false;
				if (maxBytes !== undefined && v.size > maxBytes) return false;
				if (options?.extnames) {
					const ext = fileExtension(v);
					if (ext === null) return false;
					if (!options.extnames.map((e) => e.toLowerCase()).includes(ext)) {
						return false;
					}
				}
				return true;
			},
			message: "Must be a valid file",
		});
		// Declaring an allowed extension list is a SECURITY statement, so the
		// bytes are checked by default. `{ verifyContent: false }` opts out
		// explicitly and leaves a trace in the schema.
		if (options?.extnames) this.#ensureContentVerification();
		return this.#retype<FileLike>();
	}

	/**
	 * Platform `File` with upstream `nativeFile` options — `minSize`, `maxSize`,
	 * `mimeTypes`. Unlike {@link file}, which is structural (a host's upload
	 * object), the value must be a real `File`, as upstream. Same
	 * guarantee: declaring `mimeTypes` is a SECURITY statement, so the leading
	 * bytes are read and confronted with the declaration. The reported type is
	 * checked too, but it is the uploader's word and never the last one.
	 */
	nativeFile(options?: {
		minSize?: number | string;
		maxSize?: number | string;
		mimeTypes?: readonly string[];
	}): RuleChain<FileLike> {
		const min =
			options?.minSize === undefined
				? undefined
				: parseByteSize(options.minSize);
		const max =
			options?.maxSize === undefined
				? undefined
				: parseByteSize(options.maxSize);
		this.#pushRule({
			name: "nativeFile",
			args: options ? { ...options } : undefined,
			validate: (v) => {
				// The platform `File`, as upstream (`value instanceof File`): a
				// structural check let a JSON body with a numeric `size` through,
				// typed as a file the handler then calls `arrayBuffer()` on.
				if (typeof File === "undefined" || !(v instanceof File)) return false;
				if (min !== undefined && v.size < min) return false;
				if (max !== undefined && v.size > max) return false;
				if (options?.mimeTypes) {
					const type = typeof v.type === "string" ? v.type.toLowerCase() : null;
					if (type === null) return false;
					if (!options.mimeTypes.map((m) => m.toLowerCase()).includes(type)) {
						return false;
					}
				}
				return true;
			},
			message: "Must be a valid file",
		});
		// Declaring allowed MIME types is a SECURITY statement, so the bytes are
		// checked by default — and the list has to be RECORDED, or the content
		// check runs with nothing to confront the detected type against and a PNG
		// announcing `application/pdf` sails through.
		if (options?.mimeTypes) {
			this.#declaredMimeTypes = options.mimeTypes.map((m) => m.toLowerCase());
			this.#ensureContentVerification();
		}
		return this.#retype<FileLike>();
	}

	/** Minimum upload size (upstream `nativeFile().minSize()`). */
	minSize(size: number | string): this {
		const min = parseByteSize(size);
		const name = this.#namespaced("minSize", FILE_OWNERS);
		this.#pushRule({
			name,
			// upstream's `nativeFile.minSize` text reads `{{ min }}` bytes; rune's
			// own `file.minSize` reads the size as written (`"2mb"`).
			args: name === "nativeFile.minSize" ? { min } : { size },
			validate: (v) => isFileLike(v) && v.size >= min,
			message: `Must be at least ${size} in size`,
		});
		return this;
	}

	/** Maximum upload size (upstream `nativeFile().maxSize()`). */
	maxSize(size: number | string): this {
		const max = parseByteSize(size);
		const name = this.#namespaced("maxSize", FILE_OWNERS);
		this.#pushRule({
			name,
			// As minSize: `{{ max }}` bytes for upstream's text.
			args: name === "nativeFile.maxSize" ? { max } : { size },
			validate: (v) => isFileLike(v) && v.size <= max,
			message: `Must be at most ${size} in size`,
		});
		return this;
	}

	/**
	 * Allowed MIME types (upstream `nativeFile().mimeTypes()`).
	 *
	 * This rule checks the type the upload REPORTS. Declaring the list also arms
	 * the magic-number check, so the bytes have to agree — see
	 * {@link verifyContent}.
	 */
	mimeTypes(types: readonly string[]): this {
		const allowed = types.map((t) => t.toLowerCase());
		this.#declaredMimeTypes = allowed;
		this.#ensureContentVerification();
		this.#pushRule({
			name: this.#namespaced("mimeTypes", FILE_OWNERS),
			args: { types: allowed },
			validate: (v) =>
				isFileLike(v) &&
				typeof v.type === "string" &&
				allowed.includes(v.type.toLowerCase()),
			message: `Must be one of ${allowed.join(", ")}`,
		});
		return this;
	}

	/**
	 * Verify the file's REAL type against its magic number (Adonis parity).
	 *
	 * A `.exe` renamed `.jpg` passes every declarative check — size, extension,
	 * reported MIME — because all three come from the uploader. This reads the
	 * leading bytes and refuses a mismatch.
	 *
	 * Async by nature (it touches the filesystem), so the schema must run with
	 * `validateResultAsync` / `validate`. Needs a byte source the request body
	 * cannot forge: in-memory `content` / `buffer`, a `Blob`, or the reader the
	 * host bound with {@link bindFileReader}. A path on the value is never
	 * opened. With NO source it FAILS: a content check that cannot run must
	 * never look like one that passed.
	 */
	verifyContent(): this {
		this.#contentVerificationOff = false;
		return this.#ensureContentVerification();
	}

	/** Register the content check once, honouring an explicit opt-out. */
	#ensureContentVerification(): this {
		if (this.#contentVerified || this.#contentVerificationOff) return this;
		this.#contentVerified = true;
		return this.#registerContentVerification();
	}

	/**
	 * The async rule itself — reads the bytes and confronts the declaration.
	 *
	 * The declarations are read WHEN THE RULE RUNS, not when it is registered:
	 * `.verifyContent().mimeTypes([…])` and `.file({ extnames }).mimeTypes([…])`
	 * both declare after the check is already in place, and a snapshot left
	 * those lists unchecked.
	 */
	#registerContentVerification(): this {
		const rule: AsyncCompiledRule = {
			__rune: "asyncRule",
			run: async (value: unknown, field: FieldContext): Promise<void> => {
				const extnames = this.#declaredExtnames;
				const mimeTypes = this.#declaredMimeTypes;
				if (!isFileLike(value)) {
					field.report("Must be a valid file", "verifyContent");
					return;
				}
				const head = await readFileHead(value);
				if (head === null) {
					field.report(
						"Cannot read the file's content to verify its type",
						"verifyContent",
					);
					return;
				}
				const detected = detectFileType(head);
				if (detected === null) {
					field.report("File type could not be recognised", "verifyContent");
					return;
				}
				// The declared extension must agree with the bytes.
				const declaredExt =
					typeof value.extname === "string" && value.extname.length > 0
						? value.extname
						: null;
				if (declaredExt && !extensionMatches(detected.ext, declaredExt)) {
					field.report(
						`Content is ${detected.ext}, not ${declaredExt.replace(/^\./, "")}`,
						"verifyContent",
					);
					return;
				}
				if (
					extnames &&
					!extnames.some((allowed) => extensionMatches(detected.ext, allowed))
				) {
					field.report(
						`Content is ${detected.ext}, which is not allowed`,
						"verifyContent",
					);
					return;
				}
				if (mimeTypes && !mimeTypes.includes(detected.mime)) {
					field.report(
						`Content is ${detected.mime}, which is not allowed`,
						"verifyContent",
					);
				}
			},
		};
		this.#contentRule = rule;
		this.#pushAsync(rule);
		return this;
	}

	/**
	 * Must equal one of `values` (enum). Narrows the output to the union.
	 *
	 * `values` may be a callback receiving the field, which is how a list that
	 * depends on the request — the roles this tenant allows, the statuses this
	 * user may set — is computed per validation instead of frozen at import.
	 */
	enum<const V extends readonly (string | number | boolean)[]>(
		values: V | ((field: FieldContext) => V),
	): RuleChain<V[number]>;
	enum<E extends Record<string, string | number>>(
		nativeEnum: E,
	): RuleChain<E[keyof E]>;
	/** Either shape, for a caller that only knows which one at runtime. */
	enum(
		values:
			| readonly (string | number | boolean)[]
			| ((field: FieldContext) => readonly (string | number | boolean)[])
			| Record<string, string | number>,
	): RuleChain;
	enum(
		values:
			| readonly (string | number | boolean)[]
			| ((field: FieldContext) => readonly (string | number | boolean)[])
			| Record<string, string | number>,
	): RuleChain {
		// A TypeScript `enum` compiles to a plain object, so `enum(MyEnum)`
		// hands one over instead of a list. Iterating it as an array produced a
		// TypeError; taking its VALUES is what upstream does.
		//
		// For a NUMERIC enum those values include TypeScript's reverse mapping
		// (`{ 0: "A", A: 0 }` yields `["A", 0]`), so the member NAMES are
		// accepted too. That is upstream's behaviour, kept deliberately.
		const resolved =
			Array.isArray(values) || typeof values === "function"
				? values
				: Object.values(values);
		return this.#enumOfValues(resolved);
	}

	/** Shared body of the {@link enum} overloads. */
	#enumOfValues(
		values:
			| readonly (string | number | boolean)[]
			| ((field: FieldContext) => readonly (string | number | boolean)[]),
	): RuleChain {
		const lazy = typeof values === "function";
		const resolve = allowedValuesResolver(values);
		this.#enumChoices = lazy ? values : [...values];
		this.#pushRule({
			name: "enum",
			args: lazy ? {} : { values: [...values] },
			// A computed list is per-call; the native engine only ever sees a
			// static array, so it must not run this rule.
			tsOnly: lazy,
			validate: (v, field) => resolve(field).includes(asPrimitive(v)),
			message: "Invalid value",
		});
		return this.#retype();
	}

	/**
	 * The choices this enum was declared with (upstream `getChoices()`) — the list
	 * itself, or the callback when it is computed per request.
	 *
	 * Reading them back is what lets a form render the same options the
	 * validator will accept, from one declaration instead of two.
	 */
	getChoices():
		| ReadonlyArray<string | number | boolean>
		| ((field: FieldContext) => ReadonlyArray<string | number | boolean>)
		| undefined {
		return this.#enumChoices ?? undefined;
	}

	/**
	 * Must equal a literal value. As upstream (`helpers.compareValues`), the
	 * input is first read as the literal's type: `literal(1)` takes `"1"` and
	 * `literal(true)` takes `"on"`, and the output is the literal itself.
	 *
	 * NAMED DEVIATION — the reading is `number()`'s and `boolean()`'s, not
	 * upstream's `Number()`: a blank string or a boolean is not read as a
	 * number, so `literal(0)` refuses `""` and `literal(1)` refuses `true`
	 * (see `coerceNumber`).
	 */
	literal<V extends string | number | boolean>(value: V): RuleChain<V> {
		if (typeof value === "number") this.#coercions.push(coerceNumber);
		if (typeof value === "boolean") this.#coercions.push(coerceBoolean);
		this.#pushRule({
			name: "literal",
			args: { value, expectedValue: value },
			validate: (v) => v === value,
			message: `Must be ${String(value)}`,
		});
		return this.#retype<V>();
	}

	/**
	 * Minimum length (string) or minimum value (number). On an array or a
	 * record it is {@link minLength}: the item count is the only size those
	 * have, and a rule that refused every array was what `.min(1)` gave.
	 */
	min(n: number): this {
		if (this.#sizedOwner() !== undefined) return this.minLength(n);
		this.#pushRule({
			name: "min",
			param: n,
			args: { min: n },
			validate: (v) =>
				typeof v === "string"
					? sizedLength(v) >= n
					: typeof v === "number"
						? v >= n
						: false,
			message: `Minimum ${n}`,
		});
		return this;
	}

	/** Maximum length (string) or maximum value (number); {@link maxLength} on an array or a record. */
	max(n: number): this {
		if (this.#sizedOwner() !== undefined) return this.maxLength(n);
		this.#pushRule({
			name: "max",
			param: n,
			args: { max: n },
			validate: (v) =>
				typeof v === "string"
					? sizedLength(v) <= n
					: typeof v === "number"
						? v <= n
						: false,
			message: `Maximum ${n}`,
		});
		return this;
	}

	/** Minimum length for a string or array (upstream `minLength`). */
	minLength(n: number): this {
		this.#pushRule({
			name: this.#namespaced("minLength", SIZED_OWNERS),
			param: n,
			args: { min: n },
			validate: (v) => this.#sizeOf(v) >= n,
			message: `Must have at least ${n} characters`,
		});
		return this;
	}

	/** Maximum length for a string or array (upstream `maxLength`). */
	maxLength(n: number): this {
		this.#pushRule({
			name: this.#namespaced("maxLength", SIZED_OWNERS),
			param: n,
			args: { max: n },
			validate: (v) => {
				const len = this.#sizeOf(v);
				return len >= 0 && len <= n;
			},
			message: `Must not exceed ${n} characters`,
		});
		return this;
	}

	/** Exact length for a string or array (upstream `fixedLength`). */
	fixedLength(n: number): this {
		this.#pushRule({
			name: this.#namespaced("fixedLength", SIZED_OWNERS),
			param: n,
			args: { size: n },
			validate: (v) => this.#sizeOf(v) === n,
			message: `Must be exactly ${n} characters`,
		});
		return this;
	}

	/** Must be a valid email. */
	email(options?: EmailOptions): this {
		return this.#stringRule(
			"email",
			(v) => isEmail(v, options),
			"Must be a valid email address",
			options ? { ...options } : undefined,
		);
	}

	/**
	 * Must match a regular expression (TS-only — never dispatched to Rust).
	 *
	 * `toJSONSchema()` emits the expression's SOURCE. JSON Schema's `pattern`
	 * has nowhere to carry flags, so `i`, `m` and `s` do not survive into the
	 * emitted schema even though they are honoured here — a `/abc/i` validates
	 * case-insensitively and exports as case-sensitive. Keep that in mind when
	 * the emitted schema is handed to another validator.
	 */
	regex(pattern: RegExp): this {
		// `test()` advances `lastIndex` on a global or sticky expression, so the
		// SAME value alternates between valid and invalid across calls. Reset it
		// before each test rather than stripping the flags: `y` anchors the
		// match at `lastIndex`, and dropping it would let the pattern match
		// anywhere instead.
		const matches = (value: string): boolean => {
			pattern.lastIndex = 0;
			return pattern.test(value);
		};
		this.#pushRule({
			name: "regex",
			// The source is carried so `toJSONSchema()` can emit the constraint;
			// without it the emitted schema silently accepts anything.
			args: { pattern: pattern.source },
			validate: (v) => typeof v === "string" && matches(v),
			message: "Invalid format",
		});
		return this;
	}

	/**
	 * Must be a valid URL (TS-only) — validator.js's `isURL`, with its options
	 * and its defaults: http/https/ftp, a host with a TLD, no `_` in it, the
	 * scheme optional. The scheme is read from the value as written, so a
	 * `javascript:` URL is refused whatever follows it.
	 */
	url(options?: UrlOptions): this {
		this.#pushRule({
			name: "url",
			args: options ? { ...options } : undefined,
			validate: (v) => typeof v === "string" && isUrlWithOptions(v, options),
			message: "Must be a valid URL",
		});
		return this;
	}

	/**
	 * The host must actually resolve (upstream `activeUrl`).
	 *
	 * The only rule needing the network, which rune cannot do and stay agnostic
	 * and zero-dependency — so it runs through a resolver bound once at boot,
	 * exactly like `unique()`. Async by nature: run the schema with
	 * `validateResultAsync`. Unbound it THROWS, rather than passing a host nobody
	 * checked.
	 */
	activeUrl(): this {
		this.#pushAsync({
			__rune: "asyncRule",
			async run(value: unknown, field: FieldContext): Promise<void> {
				if (!hostResolver) {
					throw new E_RUNE_NO_HOST_RESOLVER();
				}
				let host: string;
				try {
					host = new URL(String(value)).hostname;
				} catch {
					field.report("Must be a valid URL", "activeUrl");
					return;
				}
				if (!(await hostResolver.resolves(host))) {
					field.report("Must be an active URL", "activeUrl");
				}
			},
		});
		return this;
	}

	/**
	 * Must be a valid UUID, optionally restricted to given versions
	 * (upstream `uuid({ version: [4] })`, versions 1 through 8). Without a
	 * version this is validator.js `isUUID` "all": version 1-8, RFC variant,
	 * or the nil / max UUID. The Rust engine carries the same pattern.
	 */
	uuid(options?: { version?: number | number[] }): this {
		const versions =
			options?.version === undefined ? undefined : [options.version].flat();
		this.#pushRule({
			name: "uuid",
			args: versions === undefined ? {} : { version: versions },
			// The Rust engine checks the "all" pattern only; a version constraint
			// would be dropped there.
			tsOnly: versions !== undefined,
			validate: (v) => {
				if (typeof v !== "string") return false;
				if (versions === undefined) return isUUID(v);
				return versions.some((version) => isUUID(v, version));
			},
			message:
				versions === undefined
					? "Must be a valid UUID"
					: `Must be a UUID v${versions.join("/")}`,
		});
		return this;
	}

	/** Must be a ULID (upstream `ulid`). */
	ulid(): this {
		return this.#stringRule("ulid", isUlid, "Must be a valid ULID");
	}

	/** Must be a JSON Web Token — three dot-separated base64url segments. */
	jwt(): this {
		return this.#stringRule("jwt", isJwt, "Must be a valid JWT");
	}

	/** Must contain only ASCII characters (upstream `ascii`). */
	ascii(): this {
		return this.#stringRule(
			"ascii",
			isAscii,
			"Must contain only ASCII characters",
		);
	}

	/** Must be a CSS hex colour code with its leading `#` (upstream `isHexColor`). */
	hexCode(): this {
		return this.#stringRule("hexCode", isHexCode, "Must be a valid hex code");
	}

	/** Must be an IP address. Pass `version` to require v4 or v6 specifically. */
	ipAddress(options?: 4 | 6 | { version?: 4 | 6 }): this {
		// upstream spells this `ipAddress(6)`. The object form is rune's own and is
		// kept, because a schema written against it must keep working.
		const version = typeof options === "number" ? options : options?.version;
		return this.#stringRule(
			"ipAddress",
			(v) => isIpAddress(v, version),
			`Must be a valid IP address${version ? ` (v${version})` : ""}`,
			{ version },
		);
	}

	/**
	 * Must be a card number (upstream `creditCard`): an issuer pattern and the
	 * Luhn checksum. `provider` narrows the issuers; a callback resolves it per
	 * payload. An unknown provider RAISES rather than accepting the value.
	 */
	creditCard(
		options?:
			| CreditCardOptions
			| ((field: FieldContext) => CreditCardOptions | undefined),
	): this {
		if (typeof options === "function") {
			this.#pushUse({
				__rune: "rule",
				run: (value, field) => {
					if (typeof value !== "string") return;
					const providers = options(field)?.provider ?? [];
					if (!matchesCreditCard(value, providers)) {
						field.report(
							creditCardMessage(providers),
							"creditCard",
							field,
							creditCardArgs(providers),
						);
					}
				},
			});
			return this;
		}
		const providers = options?.provider ?? [];
		for (const provider of providers) {
			if (isCreditCard("", provider) === null) {
				throw new E_RUNE_UNSUPPORTED_CARD_PROVIDER(
					provider,
					SUPPORTED_CARD_PROVIDERS,
				);
			}
		}
		return this.#stringRule(
			"creditCard",
			(v) => matchesCreditCard(v, providers),
			creditCardMessage(providers),
			creditCardArgs(providers),
		);
	}

	/** Must be an IBAN: its country's pattern, then the ISO 13616 mod-97 check. */
	iban(): this {
		return this.#stringRule("iban", isIban, "Must be a valid IBAN");
	}

	/** Must be a `"lat,lng"` pair within the valid ranges. */
	coordinates(): this {
		return this.#stringRule(
			"coordinates",
			isCoordinates,
			"Must be valid coordinates",
		);
	}

	/**
	 * Must be a mobile number (upstream `mobile()`).
	 *
	 * With no `locale`, the number must be in E.164 form. With one or more,
	 * it must match one of their numbering plans, as in upstream. rune carries
	 * its own plans rather than validator.js', so it knows fewer locales — an
	 * unknown one raises `UNSUPPORTED_LOCALE` at schema build, naming the ones
	 * it does know, rather than silently accepting anything at request time.
	 */
	mobile(options?: { locale?: string | string[]; strictMode?: boolean }): this {
		const locales = options?.locale ? [options.locale].flat() : null;
		for (const locale of locales ?? []) {
			if (isMobileForLocale("", locale) === null) {
				throw new E_RUNE_UNSUPPORTED_LOCALE(locale, SUPPORTED_MOBILE_LOCALES);
			}
		}
		return this.#stringRule(
			"mobile",
			(v) => {
				// strictMode (validator.js): the number must carry its `+` country
				// prefix, so a national-format string is not silently accepted.
				if (options?.strictMode && !v.trim().startsWith("+")) return false;
				return locales
					? locales.some((locale) => isMobileForLocale(v, locale) === true)
					: isMobile(v);
			},
			"Must be a valid mobile number",
			(locales ?? options?.strictMode)
				? { locale: locales, strictMode: options?.strictMode }
				: undefined,
		);
	}

	/**
	 * Must be a postal code for `countryCode`. Throws for a country rune has no
	 * pattern for, rather than accepting the value unchecked.
	 */
	postalCode(
		options:
			| { countryCode: string | string[] }
			| ((field: FieldContext) => {
					countryCode: string | string[];
			  }),
	): this {
		// The callback form resolves per validation (upstream lets the country come
		// from a sibling field), so its countries cannot be checked up front.
		if (typeof options === "function") {
			this.#pushUse({
				__rune: "rule",
				run: (value, field) => {
					if (typeof value !== "string") return;
					const countries = [options(field).countryCode].flat();
					if (!countries.some((c) => isPostalCode(value, c) === true)) {
						field.report(
							`Must be a valid ${countries.join("/")} postal code`,
							"postalCode",
						);
					}
				},
			});
			return this;
		}
		const countries = [options.countryCode].flat();
		for (const country of countries) {
			if (isPostalCode("", country) === null) {
				throw new E_RUNE_UNSUPPORTED_COUNTRY(
					"postalCode",
					"pattern",
					country,
					SUPPORTED_POSTAL_CODES,
				);
			}
		}
		return this.#stringRule(
			"postalCode",
			(v) => countries.some((c) => isPostalCode(v, c) === true),
			`Must be a valid ${countries.join("/").toUpperCase()} postal code`,
			{ countryCode: countries },
		);
	}

	/**
	 * Must be a valid VAT number (upstream 4.2 `vat`). Accepts a country list or a
	 * callback resolving it per payload.
	 *
	 * Checksums are run where the country defines a short, well-defined one
	 * (BE, DE, NL, IT, PT, LU, CH); the others are FORMAT-only, which is stated
	 * rather than implied. An unknown country RAISES rather than accepting the
	 * value unchecked.
	 */
	vat(options: VatOptions | ((field: FieldContext) => VatOptions)): this {
		if (typeof options === "function") {
			this.#pushUse({
				__rune: "rule",
				run: (value, field) => {
					if (typeof value !== "string") return;
					const countries = [options(field).countryCode].flat();
					if (!countries.some((c) => isVat(value, c) === true)) {
						field.report(
							`Must be a valid ${countries.join("/")} VAT number`,
							"vat",
						);
					}
				},
			});
			return this;
		}
		const countries = [options.countryCode].flat();
		for (const country of countries) {
			if (isVat("", country) === null) {
				throw new E_RUNE_UNSUPPORTED_COUNTRY(
					"vat",
					"rule",
					country,
					SUPPORTED_VAT_COUNTRIES,
				);
			}
		}
		return this.#stringRule(
			"vat",
			(v) => countries.some((c) => isVat(v, c) === true),
			`Must be a valid ${countries.join("/").toUpperCase()} VAT number`,
			{ countryCode: countries },
		);
	}

	/**
	 * Must differ from another field (upstream `notSameAs`); a dotted name is
	 * read from the root of the payload. On a `number()`
	 * or `boolean()` chain the sibling is coerced like the field before the
	 * two are compared.
	 */
	notSameAs(otherField: string): this {
		const formats = this.#dateFormats;
		const ruleName = this.#namespaced("notSameAs", DATE_OWNER);
		this.#pushUse({
			__rune: "rule",
			run: (value, field) => {
				const other = this.#coerced(getNestedValue(otherField, field));
				if (formats !== null && value instanceof Date) {
					const parsed = parseDateValue(other, formats);
					if (parsed !== null && parsed.getTime() === value.getTime()) {
						field.report(
							`Must be different from ${otherField}`,
							ruleName,
							undefined,
							{ otherField },
						);
					}
					return;
				}
				if (value === other) {
					field.report(
						`Must be different from ${otherField}`,
						ruleName,
						undefined,
						{ otherField },
					);
				}
			},
		});
		return this;
	}

	/**
	 * Array items must be unique — optionally compared on `fields` (upstream
	 * `distinct`). Items are compared as the item chain will read them: under
	 * `array(number())`, `"7"` and `7` are one value. Compared on `fields`, a
	 * number or a boolean and its text spelling are one value, as upstream.
	 */
	distinct(field?: string | string[]): this {
		this.#pushRule({
			name: "distinct",
			// Keyed `fields`, not `field`: a message template interpolates
			// `{{ field }}` as the FAILING FIELD's label, so an arg by that name
			// would overwrite it with the property this rule compares on.
			args: { fields: field },
			validate: (v) => {
				if (!Array.isArray(v)) return false;
				const fieldList = field === undefined ? null : [field].flat();
				const items = this.#arrayItemChain;
				const keys: string[] = [];
				for (const item of v) {
					// upstream ignores null/undefined items entirely: `[1, null, 2, null]`
					// is distinct. Serialising them would make the second one a
					// duplicate of the first.
					if (item === null || item === undefined) continue;
					if (fieldList === null) {
						// The raw items are judged here, before the item chain coerces
						// them: without this, `["7", 7]` was distinct and came out `[7, 7]`.
						keys.push(JSON.stringify(items ? items.#coerced(item) : item));
						continue;
					}
					if (!isPlainObject(item)) continue;
					// upstream skips an item missing the key(s): two absent values are
					// not a duplicate of each other.
					const values = fieldList.map((k) => ownValue(item, k));
					if (values.some((v) => v === undefined || v === null)) continue;
					keys.push(JSON.stringify(values.map(distinctKey)));
				}
				return new Set(keys).size === keys.length;
			},
			message: field
				? `Items must have a unique ${field}`
				: "Items must be unique",
		});
		return this;
	}

	/** Must be less than or equal to zero (upstream `nonPositive`). */
	nonPositive(): this {
		this.#pushRule({
			name: "nonPositive",
			validate: (v) => typeof v === "number" && v <= 0,
			message: "Must be zero or negative",
		});
		return this;
	}

	/** Array must hold at least one item (upstream `notEmpty`). */
	notEmpty(): this {
		this.#pushRule({
			name: "notEmpty",
			validate: (v) => Array.isArray(v) && v.length > 0,
			message: "Must not be empty",
		});
		return this;
	}

	/** Drop `null`, `undefined` and `""` items before the item rules run. */
	compact(): this {
		this.#transforms.push({
			name: "compact",
			fn: (value) =>
				Array.isArray(value)
					? value.filter(
							(item) => item !== null && item !== undefined && item !== "",
						)
					: value,
		});
		return this;
	}

	/** Number must have no fractional part (upstream `withoutDecimals`). */
	withoutDecimals(): this {
		this.#pushRule({
			name: "withoutDecimals",
			validate: (v) => typeof v === "number" && Number.isInteger(v),
			message: "Must not have decimals",
		});
		return this;
	}

	/** Shared body of the string-format rules: reject non-strings, then check. */
	#stringRule(
		name: string,
		check: (value: string) => boolean,
		message: string,
		args?: Record<string, unknown>,
	): this {
		this.#pushRule({
			name,
			args,
			validate: (v) => typeof v === "string" && check(v),
			message,
		});
		return this;
	}

	/** Must be a passport number for `countryCode`. Throws for an uncovered country. */
	passport(options: { countryCode: string | string[] }): this {
		const countries = [options.countryCode].flat();
		for (const country of countries) {
			if (isPassport("", country) === null) {
				throw new E_RUNE_UNSUPPORTED_COUNTRY(
					"passport",
					"pattern",
					country,
					SUPPORTED_PASSPORTS,
				);
			}
		}
		return this.#stringRule(
			"passport",
			(v) => countries.some((c) => isPassport(v, c) === true),
			`Must be a valid ${countries.join("/").toUpperCase()} passport number`,
			{ countryCode: countries },
		);
	}

	/** Lowercase the value (upstream `toLowerCase`). */
	toLowerCase(): this {
		return this.#stringMutation("toLowerCase", (v) => v.toLowerCase());
	}

	/** Uppercase the value (upstream `toUpperCase`). */
	toUpperCase(): this {
		return this.#stringMutation("toUpperCase", (v) => v.toUpperCase());
	}

	/**
	 * `toCamelCase()`, on both shapes it exists for:
	 *
	 * - on an `object()` chain it camelCases the object's KEYS;
	 * - on any other chain it camelCases the string VALUE.
	 *
	 * One name, because upstream has one name. Dispatching on whether a nested
	 * shape was declared is what keeps a transcribed validator behaving the same.
	 */
	toCamelCase(): this {
		if (this.#nestedSchema) {
			this.#camelCaseKeys = true;
			return this;
		}
		return this.#stringMutation("toCamelCase", toCamelCase);
	}

	/** HTML-escape the eight characters upstream `escape` does. */
	escape(): this {
		return this.#stringMutation("escape", escapeHtml);
	}

	/** Normalise an email address (upstream `normalizeEmail`). */
	normalizeEmail(options?: NormalizeEmailOptions): this {
		return this.#stringMutation("normalizeEmail", (v) =>
			normalizeEmail(v, options),
		);
	}

	/** Normalise a URL (upstream `normalizeUrl`). */
	normalizeUrl(options?: NormalizeUrlOptions): this {
		return this.#stringMutation("normalizeUrl", (v) =>
			normalizeUrl(v, options),
		);
	}

	/** Shared body of the string mutations — non-strings pass through untouched. */
	#stringMutation(name: string, fn: (value: string) => string): this {
		this.#transforms.push({
			name,
			fn: (value) => (typeof value === "string" ? fn(value) : value),
		});
		return this;
	}

	/** Must contain only ASCII letters. */
	alpha(options?: AlphaOptions): this {
		const pattern = alphaPattern("a-zA-Z", options);
		this.#pushRule({
			name: "alpha",
			args: options ? { ...options } : undefined,
			validate: (v) => typeof v === "string" && v.length > 0 && pattern.test(v),
			message: "Must contain only letters",
		});
		return this;
	}

	/** Must contain only ASCII letters and digits. */
	alphaNumeric(options?: AlphaOptions): this {
		const pattern = alphaPattern("a-zA-Z0-9", options);
		this.#pushRule({
			name: "alphaNumeric",
			args: options ? { ...options } : undefined,
			validate: (v) => typeof v === "string" && v.length > 0 && pattern.test(v),
			message: "Must contain only letters and numbers",
		});
		return this;
	}

	/** String must start with `substring`. */
	startsWith(substring: string): this {
		this.#pushRule({
			name: "startsWith",
			args: { substring },
			validate: (v) => typeof v === "string" && v.startsWith(substring),
			message: `Must start with ${substring}`,
		});
		return this;
	}

	/** String must end with `substring`. */
	endsWith(substring: string): this {
		this.#pushRule({
			name: "endsWith",
			args: { substring },
			validate: (v) => typeof v === "string" && v.endsWith(substring),
			message: `Must end with ${substring}`,
		});
		return this;
	}

	/**
	 * Value must be one of `values`.
	 *
	 * upstream also accepts a callback so the list can be computed at validation
	 * time (tenant-scoped roles, values read from config…). A static array is
	 * snapshotted; a callback is invoked on every check.
	 */
	in(values: AllowedValues): this {
		const resolve = allowedValuesResolver(values);
		this.#pushRule({
			name: "in",
			messageKey: this.#namespaced("in", NUMBER_OWNER),
			args: typeof values === "function" ? {} : { values: [...values] },
			// A callback list is computed per call — the native engine only ever
			// sees a static array, so it must not run this rule.
			tsOnly: typeof values === "function",
			validate: (v, field) => resolve(field).includes(asPrimitive(v)),
			message: "Invalid value",
		});
		return this;
	}

	/** Value must NOT be one of `values`. */
	notIn(values: AllowedValues): this {
		const resolve = allowedValuesResolver(values);
		this.#pushRule({
			name: "notIn",
			args: typeof values === "function" ? {} : { values: [...values] },
			tsOnly: typeof values === "function",
			validate: (v, field) => !resolve(field).includes(asPrimitive(v)),
			message: "Invalid value",
		});
		return this;
	}

	/** Number must be positive (> 0) and finite. */
	positive(): this {
		this.#pushRule({
			name: "positive",
			validate: (v) => typeof v === "number" && Number.isFinite(v) && v > 0,
			message: "Must be positive",
		});
		return this;
	}

	/** Number must be negative (< 0) and finite. */
	negative(): this {
		this.#pushRule({
			name: "negative",
			validate: (v) => typeof v === "number" && Number.isFinite(v) && v < 0,
			message: "Must be negative",
		});
		return this;
	}

	/** Number must be >= 0 and finite. */
	nonNegative(): this {
		this.#pushRule({
			name: "nonNegative",
			validate: (v) => typeof v === "number" && Number.isFinite(v) && v >= 0,
			message: "Must be positive or zero",
		});
		return this;
	}

	/** Number must fall within `[min, max]` (inclusive). */
	range(bounds: [min: number, max: number]): this {
		// upstream signature is a TUPLE (`range([18, 60])`); the two-argument form
		// silently dropped `max` when an Adonis validator was transcribed as-is.
		const [min, max] = bounds;
		this.#pushRule({
			name: "range",
			args: { min, max },
			validate: (v) => typeof v === "number" && v >= min && v <= max,
			message: `Must be between ${min} and ${max}`,
		});
		return this;
	}

	/**
	 * Number of decimal places (upstream `decimal`): `decimal(2)` wants exactly
	 * two, `decimal([0, 2])` zero to two. The value is read as JavaScript
	 * prints it, through validator.js `isDecimal` as upstream calls it, so a
	 * number printed with an exponent (`1e-7`, `1e21`) has no plain decimal
	 * places to count and is refused. TS-only.
	 */
	decimal(digits: number | [number, number]): this {
		const range = Array.isArray(digits) ? digits : [digits];
		const options = {
			force_decimal: range[0] !== 0,
			decimal_digits: range.join(","),
		};
		this.#pushRule({
			name: "decimal",
			args: { digits: range.join("-") },
			validate: (v) => typeof v === "number" && isDecimal(String(v), options),
			message: `Must have ${range.join("-")} decimal places`,
		});
		return this;
	}

	/**
	 * Must equal another field (upstream `sameAs`); a dotted name is read from
	 * the root of the payload. Cross-field → TS-only. On
	 * a `number()` or `boolean()` chain the sibling is coerced like the field
	 * before the two are compared.
	 */
	sameAs(otherField: string): this {
		const formats = this.#dateFormats;
		const ruleName = this.#namespaced("sameAs", DATE_OWNER);
		this.#pushUse({
			__rune: "rule",
			run: (value, field) => {
				const other = this.#coerced(getNestedValue(otherField, field));
				// On a date chain the value is a parsed `Date` and the sibling is
				// still raw, so `!==` would compare a Date to a string and always
				// fail. Compare instants instead.
				if (formats !== null && value instanceof Date) {
					const parsed = parseDateValue(other, formats);
					if (parsed === null || parsed.getTime() !== value.getTime()) {
						field.report(`Must match ${otherField}`, ruleName, undefined, {
							otherField,
						});
					}
					return;
				}
				if (value !== other) {
					field.report(`Must match ${otherField}`, ruleName, undefined, {
						otherField,
					});
				}
			},
		});
		return this;
	}

	/** Must equal its `<field>_confirmation` sibling (upstream `confirmed`). */
	confirmed(options?: { as?: string; confirmationField?: string }): this {
		this.#pushUse({
			__rune: "rule",
			run: (value, field) => {
				const leaf = field.field.split(".").pop() ?? field.field;
				// `as` is the current upstream spelling; `confirmationField` is its
				// deprecated alias, kept so existing callers keep working.
				const other =
					options?.as ?? options?.confirmationField ?? `${leaf}_confirmation`;
				if (value !== this.#coerced(readSibling(field, other))) {
					// upstream reports on the CONFIRMATION field: that is the input the
					// user has to fix, and where a form renders the message.
					const prefix = field.field.slice(0, -leaf.length);
					field.report(
						"Confirmation does not match",
						"confirmed",
						`${prefix}${other}`,
						{ originalField: leaf, otherField: other },
					);
				}
			},
		});
		return this;
	}

	/**
	 * A sibling's raw value, coerced the way this chain coerces its own.
	 *
	 * The cross-field rules compare the field AFTER coercion with a sibling
	 * read off the raw parent. On a `number()` chain that set `7` against
	 * `"7"`: `notSameAs` passed for two equal fields as soon as one arrived as
	 * a string, which is how a form sends both. A sibling the coercion cannot
	 * read is left as it is, and so compares as different.
	 */
	#coerced(sibling: unknown): unknown {
		let value = sibling;
		for (const coerce of this.#coercions) value = coerce(value);
		return value;
	}

	/**
	 * Required when every one of `fields` is present (not `undefined`, not
	 * `null`), else optional (upstream `requiredIfExists`). A dotted name
	 * (`'address.city'`) is read from the root of the payload, a bare name
	 * from the parent, as upstream's `helpers.getNestedValue`.
	 */
	requiredIfExists(fields: string | readonly string[]): this {
		const names = typeof fields === "string" ? [fields] : [...fields];
		this.#requiredConditions.push((field) =>
			names.every((name) => exists(getNestedValue(name, field))),
		);
		return this;
	}

	/** Required when any one of `fields` is present (upstream `requiredIfAnyExists`). */
	requiredIfAnyExists(fields: readonly string[]): this {
		const names = [...fields];
		this.#requiredConditions.push((field) =>
			names.some((name) => exists(getNestedValue(name, field))),
		);
		return this;
	}

	/**
	 * Required when every one of `fields` is absent or `null`, else optional
	 * (upstream `requiredIfMissing`).
	 */
	requiredIfMissing(fields: string | readonly string[]): this {
		const names = typeof fields === "string" ? [fields] : [...fields];
		this.#requiredConditions.push((field) =>
			names.every((name) => isMissing(getNestedValue(name, field))),
		);
		return this;
	}

	/** Required when any one of `fields` is absent or `null` (upstream `requiredIfAnyMissing`). */
	requiredIfAnyMissing(fields: readonly string[]): this {
		const names = [...fields];
		this.#requiredConditions.push((field) =>
			names.some((name) => isMissing(getNestedValue(name, field))),
		);
		return this;
	}

	/**
	 * Required when `otherField <operator> value` holds, or when `checker`
	 * returns true, else optional (upstream `requiredWhen`).
	 */
	requiredWhen(checker: (field: FieldContext) => boolean): this;
	requiredWhen(
		otherField: string,
		operator: RequiredWhenOperator,
		value: unknown,
	): this;
	requiredWhen(
		otherField: string | ((field: FieldContext) => boolean),
		operator?: RequiredWhenOperator,
		value?: unknown,
	): this {
		if (typeof otherField === "function") {
			this.#requiredConditions.push(otherField);
			return this;
		}
		this.#requiredConditions.push((field) =>
			compareRequiredWhen(getNestedValue(otherField, field), operator, value),
		);
		return this;
	}

	/** Trim whitespace (transform). */
	trim(): this {
		this.#transforms.push({
			name: "trim",
			fn: (v) => (typeof v === "string" ? v.trim() : v),
		});
		return this;
	}

	/**
	 * Change the validated value into the output (upstream `transform`).
	 *
	 * The callback runs LAST: after the type rule, the mutators, every value
	 * rule, the `use()` rules, the async rules and the children of a
	 * container, and only when the whole payload is valid. So a rule never
	 * judges what the callback returns — `number().max(100).transform((n) =>
	 * n / 100)` refuses 5000 — and the callback never receives a value a rule
	 * refused. A rule added after `transform()` still judges the value before
	 * it. To change a value BEFORE it is validated, use {@link parse}.
	 *
	 * `value` is `unknown` — narrow it in the callback (the no-cast rule forbids
	 * lying about a dynamically-produced value's static type).
	 *
	 * NAMED DEVIATION — the callback is not called for `null` on a
	 * `nullable()` chain: the output is `null`. Upstream calls it with `null`
	 * there, which a callback written for the declared type does not expect.
	 */
	transform<U>(fn: (value: unknown, field: FieldContext) => U): RuleChain<U> {
		const next = this.#retype<U>();
		next.#outputTransforms.push((value, field) => fn(value, field));
		return next;
	}

	/**
	 * Change the raw input before anything is checked (upstream `parse`): the
	 * callback runs first, before the presence check and the type rule, so it
	 * must test what it receives. Every rule then judges what it returns.
	 */
	parse(fn: (value: unknown, ctx: ParseContext) => unknown): this {
		this.#preTransforms.push(fn);
		return this;
	}

	/** Custom validation rule. */
	custom(
		name: string,
		validate: (value: unknown) => boolean,
		message?: string,
	): this {
		this.#pushRule({
			name,
			validate,
			message: message ?? `Failed custom rule: ${name}`,
		});
		return this;
	}

	/**
	 * Attach a `.use()` rule (from {@link createRule}). Unlike `custom`, the rule
	 * receives a {@link FieldContext} with the root `data` and `parent`, so it can
	 * validate across fields. Runs after this field's type/value rules.
	 */
	use(rule: CompiledRule | AsyncCompiledRule): this {
		// A rule built with `{ isAsync: true }` arrives here (upstream has one
		// `use`); routing it to the sync register would drop the await.
		if (rule.__rune === "asyncRule") {
			return this.useAsync(rule);
		}
		if (rule?.__rune !== "rule" || typeof rule.run !== "function") {
			throw new E_RUNE_INVALID_RULE(
				"use() expects a compiled rule — call the factory first",
				"use(myRule()) or use(myRule(options)), not use(myRule)",
			);
		}
		this.#pushUse(rule);
		return this;
	}

	/**
	 * Attach an async rule (from {@link createAsyncRule}). The schema must then be
	 * run with `validateResultAsync` — sync `validate()` throws for such a schema.
	 */
	useAsync(rule: AsyncCompiledRule): this {
		if (rule?.__rune !== "asyncRule" || typeof rule.run !== "function") {
			throw new E_RUNE_INVALID_RULE(
				"useAsync() expects a compiled async rule — call the factory first",
				"useAsync(myRule()) or useAsync(myRule(options))",
			);
		}
		this.#pushAsync(rule);
		return this;
	}

	/**
	 * DB-backed uniqueness rule (Adonis Lucid `unique`). `check(value, field)`
	 * resolves `true` when the value is unique (valid). rune stays agnostic — the
	 * check does the query (e.g. against atlas). Requires the async path (`validateResultAsync` / `validate`).
	 *
	 *     rules.string().email().unique(async (value) => {
	 *       const row = await db.from('users').where('email', value).first()
	 *       return !row
	 *     })
	 */
	unique(
		check: (value: unknown, field: FieldContext) => boolean | Promise<boolean>,
		message?: string,
	): this;
	unique(options: DatabaseRuleOptions, message?: string): this;
	unique(
		checkOrOptions:
			| ((value: unknown, field: FieldContext) => boolean | Promise<boolean>)
			| DatabaseRuleOptions,
		message?: string,
	): this {
		const check = toDatabaseCheck(checkOrOptions, "unique");
		this.#pushAsync({
			__rune: "asyncRule",
			async run(value: unknown, field: FieldContext): Promise<void> {
				const ok = await check(value, field);
				if (!ok) {
					field.report(
						message ?? `The ${field.field} has already been taken`,
						"database.unique",
					);
				}
			},
		});
		return this;
	}

	/**
	 * DB-backed existence rule (Adonis Lucid `exists`). `check(value, field)`
	 * resolves `true` when a matching row exists (valid). Requires the async path (`validateResultAsync` / `validate`).
	 */
	exists(
		check: (value: unknown, field: FieldContext) => boolean | Promise<boolean>,
		message?: string,
	): this;
	exists(options: DatabaseRuleOptions, message?: string): this;
	exists(
		checkOrOptions:
			| ((value: unknown, field: FieldContext) => boolean | Promise<boolean>)
			| DatabaseRuleOptions,
		message?: string,
	): this {
		const check = toDatabaseCheck(checkOrOptions, "exists");
		this.#pushAsync({
			__rune: "asyncRule",
			async run(value: unknown, field: FieldContext): Promise<void> {
				const ok = await check(value, field);
				if (!ok) {
					field.report(
						message ?? `The selected ${field.field} is invalid`,
						"database.exists",
					);
				}
			},
		});
		return this;
	}

	/**
	 * Attach free-form JSON Schema metadata (upstream `meta()`) — `title`,
	 * `description`, `examples`, `deprecated`… Merged verbatim into the field's
	 * node by `toJSONSchema()`.
	 */
	meta(metadata: Record<string, unknown>): this {
		this.#metadata = { ...this.#metadata, ...metadata };
		return this;
	}

	/**
	 * Set a custom error message for the rule that was just added.
	 *
	 * "The last rule" spans all three registers: value rules (`#rules`),
	 * cross-field `.use()` rules (`sameAs`, `confirmed`, `afterField`,
	 * `notSameAs`) and async rules (`unique`, `exists`, `useAsync`). Targeting
	 * `#rules` alone silently retargeted the PREVIOUS value rule — or threw
	 * `NO_RULE` — whenever the preceding call was a cross-field or async rule.
	 */
	message(msg: string): this {
		const target = this.#lastRule;
		if (!target) {
			throw new E_RUNE_NO_RULE();
		}
		if (target.kind === "value") {
			target.ref.message = msg;
			target.ref.hasCustomMessage = true;
		} else {
			// `.use()` / async rules report their own text from inside `run`, so the
			// override is applied when the rule reports rather than stored on it.
			this.#ruleMessages.set(target.ref, msg);
		}
		return this;
	}

	/**
	 * Build the {@link FieldContext} handed to `.use()` / async rules. Shared so
	 * the sync and async paths cannot drift on what a rule can see.
	 */
	#makeFieldContext(
		field: string,
		value: unknown,
		ctx: RunContext,
		errors: ValidationErrorNode[],
		onMutate: (next: unknown) => void,
	): FieldContext {
		return new RunFieldContext(field, value, ctx, errors, onMutate);
	}

	/**
	 * Run only the implicit `.use()` rules against an absent value. A rule
	 * declared `{ implicit: true }` exists to police `undefined`/`null`, so the
	 * early return for optional fields must not skip it.
	 */
	#runImplicitRules(
		field: string,
		value: unknown,
		ctx: RunContext,
		pending?: PendingAsync[],
	): ValidationErrorNode[] {
		// An implicit ASYNC rule polices an absent value too, so it has to be
		// queued here as well — filtering `#useRules` alone dropped it silently.
		if (pending && this.#asyncRules.some((rule) => rule.implicit)) {
			pending.push({ chain: this, field, value, ctx });
		}
		const implicitRules = this.#useRules.filter((rule) => rule.implicit);
		if (implicitRules.length === 0) return [];
		const errors: ValidationErrorNode[] = [];
		const fieldCtx = this.#makeFieldContext(
			field,
			value,
			ctx,
			errors,
			() => {},
		);
		for (const rule of implicitRules) {
			fieldCtx.isValid = errors.length === 0;
			rule.run(value, fieldCtx);
		}
		return errors;
	}

	/**
	 * Register a TYPE rule from outside the chain — used by the `optional()` and
	 * `null()` factories, which are types in their own right.
	 * @internal
	 */
	pushTypeRule(rule: RuleDef): void {
		this.#pushRule(rule);
	}

	/** Re-type this chain in place, without cloning. @internal */
	retypeTo<U>(): RuleChain<U> {
		return this.#retype<U>();
	}

	/** Add a value rule and remember it as the `message()` target. */
	/**
	 * Prefix `name` with the type that owns this chain, when that type is one
	 * that namespaces the rule. The type rule is always pushed first, so it is
	 * already there to be read.
	 */
	#namespaced(name: string, owners: ReadonlySet<string>): string {
		const owner = this.#rules.find((rule) => owners.has(rule.name));
		return owner === undefined ? name : `${owner.name}.${name}`;
	}

	/** The array or record type this chain sizes, if it is one. */
	#sizedOwner(): string | undefined {
		return this.#rules.find((rule) => SIZED_OWNERS.has(rule.name))?.name;
	}

	/**
	 * The size a length rule measures: a record's key count (upstream counts
	 * `Object.keys`), otherwise {@link sizedLength}. Counting keys only under a
	 * record keeps the bare rule identical to the native engine, which a
	 * record chain never reaches.
	 */
	#sizeOf(value: unknown): number {
		if (this.#sizedOwner() === "record") {
			return isPlainObject(value) ? Object.keys(value).length : -1;
		}
		return sizedLength(value);
	}

	#pushRule(rule: RuleDef): void {
		this.#rules.push(rule);
		this.#lastRule = { kind: "value", ref: rule };
	}

	/** Add a cross-field `.use()` rule and remember it as the `message()` target. */
	#pushUse(rule: CompiledRule): void {
		this.#useRules.push(rule);
		this.#lastRule = { kind: "reporting", ref: rule };
	}

	/** Add an async rule and remember it as the `message()` target. */
	#pushAsync(rule: AsyncCompiledRule): void {
		this.#asyncRules.push(rule);
		this.#lastRule = { kind: "reporting", ref: rule };
	}

	/**
	 * Whether an absent value (`undefined` or `null`) is reported `required`.
	 *
	 * With a `requiredIf*`/`requiredWhen` condition, the condition alone
	 * decides: upstream registers each one as an implicit rule that reports
	 * `required` when `!field.isDefined` and the condition holds, whatever
	 * `optional()` or `nullable()` say. Its documented idiom is
	 * `.optional().requiredIfExists('x')`, so letting `optional()` win made
	 * that schema never require the field. When no condition holds, the
	 * absent value is accepted (a condition means "required only when").
	 */
	#isAbsenceRefused(
		field: string,
		value: null | undefined,
		ctx: RunContext,
	): boolean {
		if (this.#requiredConditions.length > 0) {
			const fieldCtx = this.#makeFieldContext(field, value, ctx, [], () => {});
			return this.#requiredConditions.some((cond) => cond(fieldCtx));
		}
		if (this.#isOptional) return false;
		return !(value === null && this.#isNullable);
	}

	/**
	 * Internal: validate a field value and return errors + transformed value.
	 *
	 * The order: `parse()` → presence (`optional`/`nullable`) → coercion and
	 * type rule → mutators → value rules and `use()` rules (bail) → children,
	 * only when the container itself is valid → async rules → `transform()` at
	 * output.
	 *
	 * NAMED DEVIATION — every mutator (`trim`, `toLowerCase`, `escape`,
	 * `compact`...) runs before every value rule. Upstream registers a mutator
	 * as one more rule, run where it was declared: `minLength(3).trim()` there
	 * accepts `" ab "` and outputs `"ab"`, and `in(["a"]).toLowerCase()`
	 * refuses `"A"`. Here the rules always check the value the handler
	 * receives, so a validated output can never break its own rules, wherever
	 * the mutator sits in the chain.
	 *
	 * `walk.pending` is the async-rule collector. The traversal itself stays
	 * sync (it is shared with `validateResult()`); when a collector is
	 * supplied, every chain in the tree that carries async rules and passed its
	 * sync rules records itself for the async path to await. `walk.outputs`
	 * collects the `transform()` callbacks the same way, and `slot` is where
	 * this chain's output sits in its parent, for its callback to replace.
	 */
	_validateWithTransform(
		field: string,
		rawValue: unknown,
		ctx: RunContext = EMPTY_RUN_CONTEXT,
		walk: Walk = { outputs: [] },
		slot?: OutputSlot,
	): { errors: ValidationErrorNode[]; transformed: unknown } {
		const accepted = this.#accepted(rawValue);
		if (accepted !== LEAF_MISS) return { errors: [], transformed: accepted };
		return this.#traverse(field, rawValue, ctx, walk, slot);
	}

	/**
	 * {@link _validateWithTransform} once the accepter has been tried: a parent
	 * that already asked it calls this directly, so a value an object or an
	 * array refuses is not scanned again by every level above its children.
	 */
	#traverse(
		field: string,
		rawValue: unknown,
		ctx: RunContext,
		walk: Walk,
		slot: OutputSlot | undefined,
	): { errors: ValidationErrorNode[]; transformed: unknown } {
		const pending = walk.pending;
		// 0. Pre-validation parse() transforms run on the raw value first. upstream
		//    hands them `(value, { data, parent, meta })` — without the context a
		//    parser cannot look at a sibling, which is half its purpose.
		let value = rawValue;
		if (this.#preTransforms.length > 0) {
			const parseCtx: ParseContext = {
				data: ctx.data,
				parent: ctx.parent,
				meta: ctx.meta,
			};
			for (const pre of this.#preTransforms) {
				value = pre(value, parseCtx);
			}
		}
		// After `parse()`, before the optional/nullable decision — upstream's order.
		value = emptyStringAsNull(value);

		if (value === undefined || value === null) {
			if (this.#isAbsenceRefused(field, value, ctx)) {
				return {
					errors: [this.#requiredError(field, ctx)],
					transformed: value,
				};
			}
			// upstream split, matched exactly: `nullable()` accepts null AND keeps
			// it in the output; `optional()` accepts null but DROPS the key.
			// Implicit rules are precisely the ones that must see an absent value.
			return {
				errors: this.#runImplicitRules(field, value, ctx, pending),
				transformed: value === null && this.#isNullable ? null : undefined,
			};
		}

		// 0b. Coerce before the type rules — a coerced value is the validated value.
		for (const coerce of this.#coercions) {
			value = coerce(value);
		}

		// 1. Type rules first on the raw value — bail on type mismatch.
		const typeError = this.#runTypeRules(field, value, ctx);
		if (typeError) return { errors: [typeError], transformed: value };

		// 2. Apply the mutators (trim, etc.), then run value rules on the result.
		//    `transform()` callbacks are NOT among them: they run at output.
		let transformed = this.#applyTransformsTo(value, field, ctx);
		const errors = this.#runValueRules(field, transformed, ctx);

		// 3. upstream-style .use() rules — run with a FieldContext exposing the root
		//    `data` and `parent`, so a rule can validate across fields.
		if (this.#useRules.length > 0 && !(this.#bail && errors.length > 0)) {
			// `.use()` rules may call `field.mutate()`, so the value can change here.
			transformed = this.#runUseRules(field, transformed, ctx, errors);
		}

		// 3b. Date output mapping (upstream's date transform). Deliberately AFTER
		//     the comparison rules so `after`/`before`/`afterField` always see a
		//     real `Date`, whatever type the consumer maps it to.
		if (
			this.#dateFormats !== null &&
			dateOutputTransform !== null &&
			transformed instanceof Date
		) {
			transformed = dateOutputTransform(transformed);
		}

		// 3c. A record's key check is a rule of the record itself (upstream
		//     `validateKeys`), so it runs before the values are looked at.
		if (
			this.#recordKeysCheck &&
			isPlainObject(transformed) &&
			!(this.#bail && errors.length > 0)
		) {
			this.#recordKeysCheck(
				Object.keys(transformed),
				this.#makeFieldContext(field, transformed, ctx, errors, () => {}),
			);
		}

		// 4. Children — properties, record values, tuple positions, union
		//    branches, array items — are walked only under a container that
		//    passed its own rules, as upstream's compiled code does
		//    (`if (field.isValid) { … }` around the children, in bail mode). An
		//    array over its `maxLength` is already refused: validating each of
		//    its items, and queueing one database lookup per item, would let
		//    the client decide how much work a refused request costs.
		//    `bail(false)` walks them anyway, as upstream.
		if (!(this.#bail && errors.length > 0)) {
			transformed = this.#walkChildren(
				field,
				transformed,
				ctx,
				walk,
				errors,
				slot,
			);
		}

		// 5. Record this chain's async rules for the async path to await. Mirrors
		//    Lucid skipping a DB rule on an already-invalid or absent field: only a
		//    clean, present value is worth a round-trip.
		if (
			pending &&
			this.#asyncRules.length > 0 &&
			errors.length === 0 &&
			transformed !== undefined &&
			transformed !== null
		) {
			pending.push({ chain: this, field, value: transformed, ctx });
		}

		// 6. `transform()` — at output. Queued after this chain's children, so
		//    a container's callback sees its children's final values, and run
		//    by the caller once the sync AND async rules of the payload passed.
		if (
			slot &&
			this.#outputTransforms.length > 0 &&
			errors.length === 0 &&
			transformed !== undefined &&
			transformed !== null
		) {
			walk.outputs.push(() => {
				slot.write(this.#applyOutputTransforms(slot.read(), field, ctx));
			});
		}

		return { errors, transformed };
	}

	/**
	 * Validate what a container holds and build its output. Returns the
	 * output; the children's errors are added to `errors`. `slot` is this
	 * chain's own: a union branch validates the same field and writes there.
	 */
	/** The output when this chain accepts `raw` on the fast path, else {@link LEAF_MISS}. */
	#accepted(raw: unknown): unknown {
		const accept = this.#accepterOf();
		if (accept === null) return LEAF_MISS;
		const accepted = accept(raw);
		return accepted === ABSENT ? LEAF_MISS : accepted;
	}

	/** The compiled accepter of a sealed chain, built on first use; `null` when there is none. */
	#accepterOf(): Accepter | null {
		if (!this.#sealed) return null;
		if (this.#accepter === undefined) this.#accepter = this.#compileAccepter();
		return this.#accepter;
	}

	/**
	 * A check for a chain whose rules read nothing but the value: no hook of
	 * its own, and, for an object or an array, every child compiled the same
	 * way. It accepts the payloads the full traversal would accept, with the
	 * same output, and answers {@link LEAF_MISS} for everything else (a
	 * rejected value, an absent one, an unknown key to refuse), so the
	 * traversal runs and reports it exactly as before.
	 *
	 * An object or an array is one function over its children's accepters:
	 * the valid path allocates the output and nothing else, where the
	 * traversal allocated a result, a path and a slot per child.
	 */
	#compileAccepter(): Accepter | null {
		const plain =
			this.#preTransforms.length === 0 &&
			this.#useRules.length === 0 &&
			this.#asyncRules.length === 0 &&
			this.#outputTransforms.length === 0 &&
			this.#dateFormats === null &&
			this.#groups.length === 0 &&
			this.#recordValueChain === null &&
			this.#recordKeysCheck === null &&
			this.#tupleChains === null &&
			this.#unionChains === null &&
			this.#contentRule === null &&
			this.#rules.every((rule) => rule.validate.length < 2) &&
			this.#transforms.every((transform) => transform.fn.length < 2);
		if (!plain) return null;
		const typeRules = this.#rules.filter((rule) =>
			TYPE_RULE_NAMES.has(rule.name),
		);
		const valueRules = this.#rules.filter(
			(rule) => !TYPE_RULE_NAMES.has(rule.name),
		);
		const coercions = [...this.#coercions];
		const mutators = this.#transforms.map((transform) => transform.fn);
		// The chain's verdict on a value that is absent (`undefined`, `null`, or
		// an empty string read as `null`), as the traversal gives it: `null` is
		// kept by `nullable()` and dropped by `optional()`, and a `requiredIf*`
		// condition may refuse either, so it is left to the traversal.
		const undefinedOk =
			this.#isOptional && this.#requiredConditions.length === 0;
		const nullOk =
			(this.#isOptional || this.#isNullable) &&
			this.#requiredConditions.length === 0;
		const nullOutput = this.#isNullable ? null : ABSENT;
		const own: Accepter = (raw) => {
			let value = emptyStringAsNull(raw);
			if (value === undefined) return undefinedOk ? ABSENT : LEAF_MISS;
			if (value === null) return nullOk ? nullOutput : LEAF_MISS;
			for (const coerce of coercions) value = coerce(value);
			for (const rule of typeRules) {
				if (!rule.validate(value, NO_FIELD_CONTEXT)) return LEAF_MISS;
			}
			for (const mutate of mutators) value = mutate(value, NO_FIELD_CONTEXT);
			if (value === undefined) return LEAF_MISS;
			for (const rule of valueRules) {
				if (!rule.validate(value, NO_FIELD_CONTEXT)) return LEAF_MISS;
			}
			return value;
		};
		if (this.#nestedSchema !== null) {
			// Unknown keys are dropped, kept or refused by the traversal: only the
			// default (dropped) is compiled.
			if (this.#allowUnknown || this.#denyUnknown) return null;
			const fields: Array<{ name: string; key: string; accept: Accepter }> = [];
			for (const [name, chain] of this.#entriesOf(this.#nestedSchema)) {
				const accept = chain.#accepterOf();
				if (accept === null) return null;
				fields.push({
					name,
					key: this.#camelCaseKeys ? toCamelCaseKey(name) : name,
					accept,
				});
			}
			return (raw) => {
				const value = own(raw);
				if (value === ABSENT) return ABSENT;
				if (value === LEAF_MISS || !isPlainObject(value)) return LEAF_MISS;
				const out: Record<string, unknown> = {};
				for (const field of fields) {
					// `ownValue`, never `value[name]`: a key inherited from
					// `Object.prototype` is not the payload's.
					const accepted = field.accept(ownValue(value, field.name));
					if (accepted === LEAF_MISS) return LEAF_MISS;
					if (accepted !== ABSENT) out[field.key] = accepted;
				}
				return out;
			};
		}
		if (this.#arrayItemChain !== null) {
			const accept = this.#arrayItemChain.#accepterOf();
			if (accept === null) return null;
			return (raw) => {
				const value = own(raw);
				if (value === ABSENT) return ABSENT;
				if (value === LEAF_MISS || !Array.isArray(value)) return LEAF_MISS;
				const out: unknown[] = [];
				for (let i = 0; i < value.length; i++) {
					const accepted = accept(value[i]);
					// An absent item is the traversal's to place in the array.
					if (accepted === LEAF_MISS || accepted === ABSENT) return LEAF_MISS;
					out.push(accepted);
				}
				return out;
			};
		}
		return own;
	}

	/** Whether this chain holds an object shape or an array of items. */
	get #isShape(): boolean {
		return this.#nestedSchema !== null || this.#arrayItemChain !== null;
	}

	#entriesOf(shape: Record<string, RuleChain>): Array<[string, RuleChain]> {
		if (this.#nestedEntries?.shape !== shape) {
			this.#nestedEntries = { shape, entries: Object.entries(shape) };
		}
		return this.#nestedEntries.entries;
	}

	#walkChildren(
		field: string,
		value: unknown,
		ctx: RunContext,
		walk: Walk,
		errors: ValidationErrorNode[],
		slot: OutputSlot | undefined,
	): unknown {
		let transformed = value;

		// Nested object validation (only if type check passed — not arrays)
		if (this.#nestedSchema && isPlainObject(transformed)) {
			// Start from the DECLARED keys only. Spreading the input kept every
			// undeclared key, so the mass-assignment guarantee that holds at the
			// top level silently stopped holding one level down:
			// `object({ name })` let an `isAdmin` through. `allowUnknownProperties()`
			// is the opt-in, as in upstream.
			const source: Record<string, unknown> = transformed;
			const obj: Record<string, unknown> = {};
			transformed = obj;
			// A conditional group contributes its branch's properties for THIS
			// payload, so the shape is resolved per validation, not at build time.
			let shape = this.#nestedSchema;
			// A group none of whose branches applies REFUSES the object
			// (upstream `unionGroup`). Adding nothing and reporting nothing let
			// a payload through without any of the fields every branch requires.
			const unmatched: ConditionalGroup[] = [];
			for (const grp of this.#groups) {
				const branch =
					grp.branches.find((candidate) => candidate.predicate?.(source)) ??
					grp.branches.find((candidate) => candidate.predicate === null);
				if (branch) shape = { ...shape, ...branch.shape };
				else unmatched.push(grp);
			}
			if (this.#denyUnknown) {
				const declared = new Set(Object.keys(shape));
				const undeclared = Object.keys(source).filter(
					(key) => !declared.has(key),
				);
				if (undeclared.length > 0) {
					// Named one by one, and the shape listed: a typo is the common
					// case, and "unknown field" without the alternatives leaves the
					// caller to guess which spelling was expected.
					for (const key of undeclared) {
						errors.push({
							field: childPath(field, key),
							rule: "unknownField",
							message: `unknown field \`${key}\`, expected one of ${[...declared].join(", ")}`,
						});
					}
				}
			}
			const childCtx: RunContext = { ...ctx, parent: source };
			for (const [nestedField, chain] of this.#entriesOf(shape)) {
				const outputKey = this.#camelCaseKeys
					? toCamelCaseKey(nestedField)
					: nestedField;
				// NAMED DEVIATION (NAPI constraint): a declared field the payload
				// does not carry is `undefined`, even when its name is an
				// `Object.prototype` member (`constructor`, `toString`). Upstream's
				// compiler reads `value[name]` and finds the inherited function;
				// the Rust engine reads JSON, which inherits nothing, so reading it
				// here gave the two paths opposite verdicts.
				const nestedValue = ownValue(source, nestedField);
				// The object just refused was scanned through this child already: a
				// nested shape goes to its own children, which are tried one by one.
				const nestedAccepted = chain.#isShape
					? LEAF_MISS
					: chain.#accepted(nestedValue);
				if (nestedAccepted !== LEAF_MISS) {
					obj[outputKey] = nestedAccepted;
					continue;
				}
				const nestedResult = chain.#traverse(
					childPath(field, nestedField),
					nestedValue,
					childCtx,
					walk,
					{
						read: () => ownValue(obj, outputKey),
						write: (output) => {
							obj[outputKey] = output;
						},
					},
				);
				appendAll(errors, nestedResult.errors);
				if (nestedResult.transformed !== undefined) {
					obj[outputKey] = nestedResult.transformed;
				}
			}
			// After the properties, as upstream orders its errors.
			for (const grp of unmatched) {
				this.#reportNoMatch(
					grp.noMatch,
					"unionGroup",
					field,
					source,
					ctx,
					errors,
				);
			}
			if (this.#allowUnknown) {
				// Only the UNDECLARED keys move, as they are (upstream's
				// `moveProperties` with the declared names as `fieldsToIgnore`).
				// Copying every input key let a declared field's RAW value survive
				// beside its validated one whenever the output name differed
				// (`toCamelCase()`) or the validated value was `undefined`, so
				// `escape()`/`trim()` were bypassed by whoever persisted the payload.
				// Every branch of every group counts as declared, matched or not.
				const declared = new Set(Object.keys(this.#nestedSchema));
				for (const grp of this.#groups) {
					for (const branch of grp.branches) {
						for (const key of Object.keys(branch.shape)) declared.add(key);
					}
				}
				for (const key of Object.keys(source)) {
					if (key === "__proto__" || declared.has(key)) continue;
					// NAMED DEVIATION (hardening): upstream lets an unknown key
					// overwrite a declared field's output (`userBio` sent beside a
					// declared `user_bio` under `toCamelCase()`), replacing the
					// validated value with raw input. The validated value wins here.
					if (Object.hasOwn(obj, key)) continue;
					obj[key] = source[key];
				}
			}
		}

		// Record values — same shape as the nested-object walk, arbitrary keys.
		if (this.#recordValueChain && isPlainObject(transformed)) {
			const obj: Record<string, unknown> = copyWithoutProtoKey(transformed);
			transformed = obj;
			for (const key of Object.keys(obj)) {
				const res = this.#recordValueChain._validateWithTransform(
					childPath(field, key),
					obj[key],
					{ ...ctx, parent: obj },
					walk,
					{
						read: () => obj[key],
						write: (output) => {
							obj[key] = output;
						},
					},
				);
				appendAll(errors, res.errors);
				if (res.transformed !== undefined) obj[key] = res.transformed;
			}
		}

		// Tuple positions. Items past the last position are dropped, or kept
		// as sent under `allowUnknownProperties()` (upstream's compiler starts
		// the output from `[]` or from a copy of the input).
		if (this.#tupleChains && Array.isArray(transformed)) {
			const arr: unknown[] = this.#allowUnknown
				? [...transformed]
				: transformed.slice(0, this.#tupleChains.length);
			transformed = arr;
			this.#tupleChains.forEach((chain, i) => {
				const res = chain._validateWithTransform(
					childPath(field, i),
					arr[i],
					{ ...ctx, parent: arr },
					walk,
					{
						read: () => arr[i],
						write: (output) => {
							arr[i] = output;
						},
					},
				);
				for (const e of res.errors) if (e.index === undefined) e.index = i;
				appendAll(errors, res.errors);
				if (res.transformed !== undefined) arr[i] = res.transformed;
			});
		}

		// Union — the branch's output is this chain's output.
		if (this.#unionChains) {
			transformed = this.#walkUnion(
				this.#unionChains,
				field,
				transformed,
				ctx,
				walk,
				errors,
				slot,
			);
		}

		// Array item validation
		if (this.#arrayItemChain && Array.isArray(transformed)) {
			const arr: unknown[] = [...transformed];
			transformed = arr;
			const itemCtx: RunContext = { ...ctx, parent: arr };
			for (let i = 0; i < arr.length; i++) {
				const itemAccepted = this.#arrayItemChain.#accepted(arr[i]);
				if (itemAccepted !== LEAF_MISS) {
					arr[i] = itemAccepted;
					continue;
				}
				const itemResult = this.#arrayItemChain.#traverse(
					childPath(field, i),
					arr[i],
					itemCtx,
					walk,
					{
						read: () => arr[i],
						write: (output) => {
							arr[i] = output;
						},
					},
				);
				for (const e of itemResult.errors) {
					if (e.index === undefined) e.index = i;
				}
				appendAll(errors, itemResult.errors);
				if (itemResult.transformed !== undefined) {
					arr[i] = itemResult.transformed;
				}
			}
		}

		return transformed;
	}

	/**
	 * Validate a value against a union and return its output.
	 *
	 * A union with at least one guarded branch (`union.if`) is DECIDED by its
	 * predicates, as upstream compiles it (`if / else if / else`): the first
	 * branch whose predicate answers true validates the value, else the
	 * `union.else` branch, else the value is refused. A branch whose predicate
	 * answered false is never run — the predicate is what keeps that shape
	 * away from this caller. A union made only of bare chains has no
	 * predicate to obey: the first chain that validates wins.
	 *
	 * The branch validates the same field as the union, so it is handed the
	 * union's own `slot`: its `transform()` replaces the union's output.
	 */
	#walkUnion(
		branches: readonly ConditionalBranch[],
		field: string,
		value: unknown,
		ctx: RunContext,
		walk: Walk,
		errors: ValidationErrorNode[],
		slot: OutputSlot | undefined,
	): unknown {
		const guarded = branches.some((branch) => branch.predicate !== null);
		if (guarded) {
			const probe = this.#makeFieldContext(field, value, ctx, [], () => {});
			const chosen =
				branches.find((branch) => branch.predicate?.(value, probe)) ??
				branches.find((branch) => branch.predicate === null);
			if (chosen === undefined) {
				this.#reportNoMatch(
					this.#unionNoMatch,
					"union",
					field,
					value,
					ctx,
					errors,
				);
				return value;
			}
			// The chosen branch's own errors are reported — that is the
			// diagnosable half of upstream's union.
			const res = chosen.chain._validateWithTransform(
				field,
				value,
				ctx,
				walk,
				slot,
			);
			appendAll(errors, res.errors);
			return res.transformed;
		}
		for (const branch of branches) {
			// Each branch collects into its OWN buffers: a losing branch must not
			// leave async work or a transform queued, and the winning one must not
			// lose them — without this, a `unique()` inside the matching branch
			// was never awaited, which reads exactly like a check that passed.
			const attempt: Walk = {
				pending: walk.pending ? [] : undefined,
				outputs: [],
			};
			const res = branch.chain._validateWithTransform(
				field,
				value,
				ctx,
				attempt,
				slot,
			);
			if (res.errors.length === 0) {
				if (walk.pending && attempt.pending) {
					appendAll(walk.pending, attempt.pending);
				}
				appendAll(walk.outputs, attempt.outputs);
				return res.transformed;
			}
		}
		this.#reportNoMatch(this.#unionNoMatch, "union", field, value, ctx, errors);
		return value;
	}

	/**
	 * Report that no branch of a union or of a group applies: through the
	 * `otherwise()` callback when there is one, else with the generic error.
	 */
	#reportNoMatch(
		callback: UnionNoMatchCallback | null,
		rule: "union" | "unionGroup",
		field: string,
		value: unknown,
		ctx: RunContext,
		errors: ValidationErrorNode[],
	): void {
		if (callback) {
			// The callback owns the reporting: whatever it pushes is the
			// error, and pushing nothing means it handled the case itself.
			const reported: ValidationErrorNode[] = [];
			callback(
				value,
				this.#makeFieldContext(field, value, ctx, reported, () => {}),
			);
			appendAll(errors, reported);
			return;
		}
		errors.push({
			field,
			rule,
			message: resolveRuleMessage(
				field,
				{
					name: rule,
					validate: () => false,
					message: "Does not match any allowed shape",
				},
				ctx,
			),
		});
	}

	/** Run `.use()` rules on the transformed value with a fresh FieldContext. */
	#runUseRules(
		field: string,
		transformed: unknown,
		ctx: RunContext,
		errors: ValidationErrorNode[],
	): unknown {
		// Set per iteration so `report` can substitute the `.message()` override of
		// the rule currently running — these rules carry their text inside `run`.
		let override: string | undefined;
		let current = transformed;
		const fieldCtx = this.#makeFieldContext(
			field,
			transformed,
			ctx,
			errors,
			(next) => {
				current = next;
				fieldCtx.value = next;
			},
		);
		const report = fieldCtx.report.bind(fieldCtx);
		// An explicit `.message()` override still wins; everything else is
		// resolved here so a provider and a translator reach `.use()` rules.
		fieldCtx.report = (message, rule, reportedField, args) =>
			report(
				override ??
					resolveReportedMessage(
						reportedFieldPath(reportedField, field),
						message,
						rule,
						args,
						ctx,
					),
				rule,
				reportedField,
				args,
			);
		for (const rule of this.#useRules) {
			// A non-implicit rule is skipped on an absent value (upstream semantics);
			// `implicit: true` is what lets a custom rule police undefined/null.
			if (!rule.implicit && (current === undefined || current === null))
				continue;
			fieldCtx.isValid = errors.length === 0;
			fieldCtx.isDefined = current !== undefined && current !== null;
			override = this.#ruleMessages.get(rule);
			rule.run(current, fieldCtx);
		}
		return current;
	}

	/**
	 * Run this chain's async rules on the (already sync-validated) value, awaiting
	 * each in order. Returns the errors they reported. Used by `validateResultAsync`.
	 * @internal
	 */
	async _runAsyncRules(
		field: string,
		transformed: unknown,
		ctx: RunContext,
	): Promise<ValidationErrorNode[]> {
		const errors: ValidationErrorNode[] = [];
		let override: string | undefined;
		let current = transformed;
		const fieldCtx = this.#makeFieldContext(
			field,
			transformed,
			ctx,
			errors,
			(next) => {
				current = next;
				fieldCtx.value = next;
			},
		);
		const report = fieldCtx.report.bind(fieldCtx);
		// An explicit `.message()` override still wins; everything else is
		// resolved here so a provider and a translator reach `.use()` rules.
		fieldCtx.report = (message, rule, reportedField, args) =>
			report(
				override ??
					resolveReportedMessage(
						reportedFieldPath(reportedField, field),
						message,
						rule,
						args,
						ctx,
					),
				rule,
				reportedField,
				args,
			);
		for (const rule of this.#asyncRules) {
			if (!rule.implicit && (current === undefined || current === null))
				continue;
			fieldCtx.isValid = errors.length === 0;
			fieldCtx.isDefined = current !== undefined && current !== null;
			override = this.#ruleMessages.get(rule);
			await rule.run(current, fieldCtx);
		}
		return errors;
	}

	#requiredError(field: string, ctx: RunContext): ValidationErrorNode {
		return {
			field,
			rule: "required",
			message: resolveRequiredMessage(field, ctx),
		};
	}

	/** Run the type rules (string/number/…) on the raw value; first failure bails. */
	#runTypeRules(
		field: string,
		value: unknown,
		ctx: RunContext,
	): ValidationErrorNode | null {
		let context: FieldContext | undefined;
		for (const rule of this.#rules) {
			if (!TYPE_RULE_NAMES.has(rule.name)) continue;
			let given = NO_FIELD_CONTEXT;
			if (rule.validate.length >= 2) {
				context ??= this.#makeFieldContext(field, value, ctx, [], () => {});
				given = context;
			}
			if (!rule.validate(value, given)) {
				return {
					field,
					rule: rule.name,
					message: resolveRuleMessage(field, rule, ctx),
					...(ruleArgs(rule) ? { meta: ruleArgs(rule) } : {}),
				};
			}
		}
		return null;
	}

	/** Run the non-type rules (min/max/email/…) on the transformed value. */
	#runValueRules(
		field: string,
		transformed: unknown,
		ctx: RunContext,
	): ValidationErrorNode[] {
		const errors: ValidationErrorNode[] = [];
		// Built once and only if a rule actually reads it: most rules take the
		// value alone, and a context per rule per field is pure waste.
		let context: FieldContext | undefined;
		for (const rule of this.#rules) {
			if (TYPE_RULE_NAMES.has(rule.name)) continue;
			if (this.#bail && errors.length > 0) break;
			let given = NO_FIELD_CONTEXT;
			if (rule.validate.length >= 2) {
				context ??= this.#makeFieldContext(
					field,
					transformed,
					ctx,
					[],
					() => {},
				);
				given = context;
			}
			if (!rule.validate(transformed, given)) {
				errors.push({
					field,
					rule: rule.name,
					message: resolveRuleMessage(field, rule, ctx),
					...(ruleArgs(rule) ? { meta: ruleArgs(rule) } : {}),
				});
			}
		}
		return errors;
	}

	/** Internal: validate a field value against all rules. */
	_validate(field: string, value: unknown): ValidationErrorNode[] {
		return this._validateWithTransform(field, value).errors;
	}

	/** Internal: apply the mutators (not the `transform()` callbacks). */
	_transform(value: unknown): unknown {
		return this.#applyTransformsTo(value, "", EMPTY_RUN_CONTEXT);
	}

	/** Run the `transform()` callbacks, in the order they were declared. */
	#applyOutputTransforms(
		value: unknown,
		field: string,
		ctx: RunContext,
	): unknown {
		let result = value;
		for (const transform of this.#outputTransforms) {
			result = transform(
				result,
				this.#makeFieldContext(field, result, ctx, [], () => {}),
			);
		}
		return result;
	}

	#applyTransformsTo(value: unknown, field: string, ctx: RunContext): unknown {
		let result = value;
		for (const transform of this.#transforms) {
			// A context of its own per call: a module-wide scratch object left
			// `name`/`wildCardPath`/`getFieldPath()` blank, and a callback that
			// kept it read whatever the next transform wrote.
			result = transform.fn(
				result,
				transform.fn.length < 2
					? NO_FIELD_CONTEXT
					: this.#makeFieldContext(field, result, ctx, [], () => {}),
			);
		}
		return result;
	}
}

/** Coerce a value to a comparable primitive for `in`/`enum` membership. */
function asPrimitive(value: unknown): string | number | boolean {
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value;
	}
	// Non-primitive values can never be a member of a primitive set; return a
	// sentinel that no allowed entry equals.
	return Symbol.iterator.toString();
}

/**
 * Code-point length for a string, element count for an array, else -1.
 *
 * NAMED DEVIATION (better): upstream measures a string with `value.length`,
 * i.e. in UTF-16 code units, so `maxLength(1)` refuses `"😀"`. rune counts
 * code points — the unit JSON Schema defines `minLength`/`maxLength` in (so
 * `toJSONSchema()` describes the validator that runs) and the one a
 * `varchar(n)` column counts in. Every string length rule (`minLength`,
 * `maxLength`, `fixedLength`, string `min`/`max`) and the native engine use it.
 */
function codePointCount(text: string): number {
	let count = text.length;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		// A high surrogate followed by a low one is a single code point.
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				count--;
				i++;
			}
		}
	}
	return count;
}

function sizedLength(value: unknown): number {
	if (typeof value === "string") return codePointCount(value);
	if (Array.isArray(value)) return value.length;
	return -1;
}

/**
 * What `distinct` compares a property on. Upstream joins the values as text,
 * so a number or a boolean and its text spelling (`7` and `"7"`) are one
 * value: an item sent twice under two wire types is still a duplicate.
 */
function distinctKey(value: unknown): unknown {
	return typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "bigint"
		? String(value)
		: value;
}

/**
 * Read a sibling field's value from the immediate parent (object only).
 * Only `confirmed()` uses it: upstream's `confirmed` reads
 * `field.parent[otherField]`, where `sameAs`, `notSameAs`, the date field
 * comparisons and the `requiredIf*` family read a dotted name from the root
 * through `getNestedValue`.
 */
function readSibling(field: FieldContext, name: string): unknown {
	const parent = field.parent;
	if (Array.isArray(parent)) return undefined;
	// Own keys only, as getNestedValue reads them.
	return ownValue(parent, name);
}

/**
 * Compare the other field's value with `requiredWhen`'s operand, as
 * upstream's checker does.
 */
function compareRequiredWhen(
	other: unknown,
	operator: RequiredWhenOperator | undefined,
	expected: unknown,
): boolean {
	switch (operator) {
		case "=":
			return other === expected;
		case "!=":
			return other !== expected;
		case ">":
			return relational(other, expected, (a, b) => a > b);
		case "<":
			return relational(other, expected, (a, b) => a < b);
		case ">=":
			return relational(other, expected, (a, b) => a >= b);
		case "<=":
			return relational(other, expected, (a, b) => a <= b);
		case "in":
			return Array.isArray(expected) && expected.includes(other);
		case "notIn":
			return Array.isArray(expected) && !expected.includes(other);
		default:
			return false;
	}
}

/**
 * JavaScript's ordering of two values of any type — what upstream's
 * `requiredWhen` gets from the bare operator (`value < expectedValue`).
 *
 * Two strings compare as strings; anything else compares as numbers, so the
 * `"17"` a form, a multipart body or a query string carries is below `18`.
 * Requiring both sides to be numbers answered "not required" for every such
 * body. A side with no numeric reading is `NaN`, for which every ordering is
 * false, as in JavaScript.
 */
function relational(
	left: unknown,
	right: unknown,
	compare: (a: number | string, b: number | string) => boolean,
): boolean {
	if (typeof left === "string" && typeof right === "string") {
		return compare(left, right);
	}
	return compare(numericValue(left), numericValue(right));
}

/**
 * `Number(value)`, for any value. An object that has no primitive form (one
 * with no prototype) is `NaN` here; `Number()` throws on it.
 */
function numericValue(value: unknown): number {
	if (typeof value === "number") return value;
	if (typeof value === "symbol") return Number.NaN;
	try {
		return Number(value);
	} catch {
		return Number.NaN;
	}
}

/** No-op alias of {@link schema} — upstream `compile()` API parity. */
export function compile<T extends ValidationSchema<unknown>>(s: T): T;
export function compile<C extends RuleChain>(
	chain: C,
): ValidationSchema<OutputOf<C>>;
export function compile(
	input: ValidationSchema<unknown> | RuleChain,
): ValidationSchema<unknown> {
	// A rune schema is already compiled, so this is identity for that form; the
	// `RuleChain` form exists because `compile(rune.object({…}))` is the
	// documented shape.
	return input instanceof RuleChain ? create(input) : input;
}

/** Entry point for building rules. */
export const rules = {
	string: (): RuleChain<string> => new RuleChain().string(),
	number: (options?: { strict?: boolean }): RuleChain<number> =>
		new RuleChain().number(options),
	boolean: (options?: { strict?: boolean }): RuleChain<boolean> =>
		new RuleChain().boolean(options),
	any: (): RuleChain<unknown> => new RuleChain(),
	date: (options?: { formats?: DateFormat[] }): RuleChain<Date> =>
		new RuleChain().date(options),
	accepted: (): RuleChain<true> => new RuleChain().accepted(),
	file: (options?: {
		size?: number | string;
		extnames?: readonly string[];
		verifyContent?: boolean;
	}): RuleChain<FileLike> => new RuleChain().file(options),
	nativeFile: (options?: {
		minSize?: number | string;
		maxSize?: number | string;
		mimeTypes?: readonly string[];
	}): RuleChain<FileLike> => new RuleChain().nativeFile(options),
	record: <Item extends RuleChain>(
		valueChain: Item,
	): RuleChain<Record<string, OutputOf<Item>>> =>
		new RuleChain().record(valueChain),
	tuple: <const Items extends readonly RuleChain[]>(
		items: Items,
	): RuleChain<{ [K in keyof Items]: OutputOf<Items[K]> }> =>
		new RuleChain().tuple(items),
	union: Object.assign(
		(chains: readonly UnionBranch[]): RuleChain =>
			new RuleChain().union(chains),
		// `otherwise` is upstream's spelling of the fallback branch; `else` stays
		// because it reads better in some call styles.
		{ if: unionIf, else: unionElse, otherwise: unionElse },
	),
	/**
	 * Union discriminated by the value's TYPE (upstream `unionOfTypes`): the first
	 * branch whose own type rule accepts the value wins.
	 */
	/**
	 * Make every property of a shape optional (upstream `helpers.optional`).
	 * A properties TRANSFORMER, like `pick`/`omit` — it returns a record to
	 * spread, not a schema.
	 */
	/**
	 * A field that must be ABSENT (upstream `optional()`,
	 * `builder.d.ts:135`). Mostly a `unionOfTypes` branch. Distinct from
	 * `.optional()` on a chain, which relaxes an existing type — this one IS the
	 * type. The properties transformer that used to squat this name moved to
	 * `helpers.optional`, where upstream keeps it.
	 */
	optional: (): RuleChain<undefined> => {
		const chain = new RuleChain();
		chain.pushTypeRule({
			name: "optionalType",
			validate: (v) => v === undefined,
			message: "Must not be provided",
		});
		return chain.optional().retypeTo<undefined>();
	},
	/** A field that must be `null` (upstream `null()`). */
	null: (): RuleChain<null> => {
		const chain = new RuleChain();
		chain.pushTypeRule({
			name: "nullType",
			validate: (v) => v === null,
			message: "Must be null",
		});
		return chain.nullable().retypeTo<null>();
	},
	unionOfTypes: (chains: readonly RuleChain[]): RuleChain => {
		// upstream requires DISTINCT types: two branches claiming the same type make
		// the discrimination meaningless, and the second would be dead code.
		const seen = new Set<string>();
		for (const chain of chains) {
			const typeRule = chain.rules.find((rule) =>
				TYPE_RULE_NAMES.has(rule.name),
			);
			const name = typeRule?.name;
			if (name === undefined) {
				throw new E_RUNE_NO_TYPE_RULE();
			}
			if (seen.has(name)) {
				throw new E_RUNE_DUPLICATE_UNION_TYPE(name);
			}
			seen.add(name);
		}
		return new RuleChain().union(
			chains.map((chain) => {
				const typeRule = chain.rules.find((rule) =>
					TYPE_RULE_NAMES.has(rule.name),
				);
				return unionIf(
					(value, field) => typeRule?.validate(value, field) === true,
					chain,
				);
			}),
		);
	},
	object: <Sh extends Record<string, RuleChain>>(
		shape: Sh,
	): RuleChain<Infer<Sh>> => new RuleChain().object(shape),
	array: <Item extends RuleChain>(item?: Item): RuleChain<OutputOf<Item>[]> =>
		new RuleChain().array(item),
	enum: enumChain,
	literal: <V extends string | number | boolean>(value: V): RuleChain<V> =>
		new RuleChain().literal(value),
};

/** `rules.enum()` — the chain method's overloads, as a standalone factory. */
function enumChain<const V extends readonly (string | number | boolean)[]>(
	values: V | ((field: FieldContext) => V),
): RuleChain<V[number]>;
function enumChain<E extends Record<string, string | number>>(
	nativeEnum: E,
): RuleChain<E[keyof E]>;
function enumChain(
	values:
		| readonly (string | number | boolean)[]
		| ((field: FieldContext) => readonly (string | number | boolean)[])
		| Record<string, string | number>,
): RuleChain {
	return new RuleChain().enum(values);
}

/** Serialize schema + data and validate via Rust NAPI. */
/**
 * How deep a declared value may nest and still go to the engine. Its JSON
 * parser stops at 128 levels and the request wraps the payload in two of its
 * own; this leaves a wide margin.
 */
const NATIVE_MAX_DEPTH = 64;

/**
 * A lone UTF-16 surrogate. With the `u` flag a paired surrogate is read as
 * one code point and does not match, so this only finds unpaired ones.
 */
const LONE_SURROGATE_RE = /\p{Surrogate}/u;

/**
 * Can the engine's parser take every declared value of this payload?
 *
 * Two things it cannot: a value nested deeper than its limit, and a string or
 * an object key holding a lone surrogate (`"\ud800"` is valid JSON, and
 * `JSON.stringify` writes it back as an escape the engine's parser refuses).
 * Such a payload is validated on the TypeScript path instead — the rules a
 * native-eligible schema carries are implemented identically there, so the
 * verdict is the same, and the caller gets a verdict rather than a parse
 * error from inside the engine. Iterative, so the check itself cannot
 * overflow the stack on the value it is measuring.
 */
function fitsNativeParser(
	fields: Record<string, RuleChain>,
	data: Record<string, unknown>,
): boolean {
	const stack: Array<{ value: unknown; depth: number }> = Object.keys(fields)
		.filter((field) => Object.hasOwn(data, field))
		.map((field) => ({ value: data[field], depth: 1 }));
	for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
		const { value, depth } = next;
		if (typeof value === "string") {
			if (LONE_SURROGATE_RE.test(value)) return false;
			continue;
		}
		if (typeof value !== "object" || value === null) continue;
		if (depth > NATIVE_MAX_DEPTH) return false;
		if (Array.isArray(value)) {
			for (const child of value) stack.push({ value: child, depth: depth + 1 });
			continue;
		}
		for (const [key, child] of Object.entries(value)) {
			if (LONE_SURROGATE_RE.test(key)) return false;
			stack.push({ value: child, depth: depth + 1 });
		}
	}
	return true;
}

/**
 * The schema as the engine reads it, serialised. Done once per schema, when
 * its engine handle is made: the payload is the only thing sent per call.
 */
function describeSchema(fields: Record<string, RuleChain>): string {
	const schemaDesc: Record<
		string,
		{
			rules: Array<{ name: string; params: unknown }>;
			optional: boolean;
			bail: boolean;
		}
	> = {};

	for (const [field, chain] of Object.entries(fields)) {
		const ruleDescs = chain.rules.map((r) => ({
			name: r.name,
			// Serialize THIS rule's own args (per-rule, so min(3).min(5) keeps both
			// bounds — a find-first lookup previously collapsed them).
			params: r.args ?? null,
		}));
		schemaDesc[field] = {
			rules: ruleDescs,
			optional: chain.isOptionalField,
			// Sent explicitly so the Rust engine and the TS path agree on bail.
			bail: chain.bails,
		};
	}
	return JSON.stringify(schemaDesc);
}

function validateWithRust(
	compiled: NativeSchema,
	fields: Record<string, RuleChain>,
	data: Record<string, unknown>,
): ValidationResult<Record<string, unknown>> {
	// Only the declared fields cross the boundary: the engine never looks at
	// anything else, and serialising the whole body handed it undeclared junk
	// nested past what its parser accepts. `fromEntries` defines own keys, so a
	// field named `__proto__` stays data.
	const declared = Object.fromEntries(
		Object.keys(fields)
			.filter((field) => Object.hasOwn(data, field))
			.map((field) => [field, emptyStringAsNull(data[field])]),
	);
	const native = validateNative(compiled, JSON.stringify(declared));
	if (native.valid && native.data !== undefined) {
		return { valid: true, errors: [], data: native.data };
	}
	return { valid: false, errors: renderNativeMessages(fields, native.errors) };
}
