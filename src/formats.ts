/**
 * Format validators backing the upstream string/number/array rules.
 *
 * upstream delegates these to `validator.js`. rune has zero runtime dependencies,
 * so each check is implemented here. The per-locale tables (mobile numbers,
 * postal codes, passports, VAT) are transcribed in `tables.ts`, and an unknown
 * locale **fails closed** rather than waving the value through — an unchecked
 * value that reports "valid" is the failure mode this package exists to
 * prevent.
 */

import {
	CARD_ISSUERS,
	IBAN_PATTERNS,
	MOBILE_LOCALES,
	PASSPORTS,
	POSTAL_CODES,
	VAT_RULES,
} from "./tables.js";

/** The `#` is required, as upstream's `helpers.isHexColor` requires it. */
const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const ULID_RE = /^[0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}$/i;
/**
 * Three dot-separated base64url segments, as validator.js's `isJWT` reads
 * them.
 *
 * NAMED DEVIATION (stricter): the header and the payload must not be empty.
 * validator.js accepts an empty segment anywhere, so `".."` passes there; a
 * token with no header or no claims is not a token. The signature may be
 * empty, as an unsecured (`alg: none`) token has none.
 */
const JWT_RE = /^[\w-]+\.[\w-]+\.[\w-]*$/;
const IPV4_RE =
	/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const E164_RE = /^\+?[1-9]\d{6,14}$/;

/**
 * Code-point scan rather than a control-character regex, which lints as
 * suspicious. The length guard is not decoration: `every` is vacuously true on
 * an empty string, so `ascii()` accepted `""` — the reference pattern
 * (`/^[\x00-\x7F]+$/`) requires at least one character.
 */
export const isAscii = (v: string): boolean =>
	v.length > 0 && [...v].every((c) => (c.codePointAt(0) ?? 0) <= 0x7f);
export const isHexCode = (v: string): boolean => HEX_RE.test(v);
export const isUlid = (v: string): boolean => ULID_RE.test(v);
export const isJwt = (v: string): boolean => JWT_RE.test(v);

/** IPv6, including the `::` compressed form and IPv4-mapped tails. */
function isIpV6(v: string): boolean {
	if (!v.includes(":")) return false;
	const halves = v.split("::");
	if (halves.length > 2) return false;
	const expand = (part: string): string[] =>
		part === "" ? [] : part.split(":");
	const [headPart = "", tailPart] = halves;
	const head = expand(headPart);
	const tail = tailPart === undefined ? [] : expand(tailPart);
	const groups = [...head, ...tail];
	// A trailing IPv4 literal occupies two groups.
	const last = groups.at(-1);
	const ipv4Tail = last?.includes(".") ?? false;
	if (ipv4Tail && last !== undefined && !IPV4_RE.test(last)) return false;
	const count = groups.length + (ipv4Tail ? 1 : 0);
	if (halves.length === 1 ? count !== 8 : count >= 8) return false;
	return groups
		.slice(0, ipv4Tail ? -1 : undefined)
		.every((g) => /^[0-9a-f]{1,4}$/i.test(g));
}

/**
 * An IPv4 or IPv6 address, as validator.js's `isIP` reads it.
 *
 * NAMED DEVIATION (stricter): an IPv6 zone id (`fe80::1%eth0`) is refused;
 * validator.js accepts one. A zone id names an interface of the machine that
 * wrote the address, so it means nothing to the server that receives it, and
 * the `%` it carries is the percent-encoding sign everywhere the address is
 * put in a URL. `url()` refuses it in a host for the same reason.
 */
export function isIpAddress(v: string, version?: 4 | 6): boolean {
	if (version === 4) return IPV4_RE.test(v);
	if (version === 6) return isIpV6(v);
	return IPV4_RE.test(v) || isIpV6(v);
}

/** Card issuers {@link isCreditCard} accepts as a `provider`. */
export const SUPPORTED_CARD_PROVIDERS = Object.keys(CARD_ISSUERS);

/** A card issuer `creditCard({ provider })` knows (upstream's list). */
export type CreditCardProvider =
	| "amex"
	| "dinersclub"
	| "discover"
	| "jcb"
	| "mastercard"
	| "unionpay"
	| "visa";

/** Options accepted by `creditCard()` (upstream `CreditCardOptions`). */
export interface CreditCardOptions {
	/** The issuers accepted; empty means any issuer. */
	provider: CreditCardProvider[];
}

/** validator.js `isLuhnNumber`, on a digits-only string. */
function passesLuhn(digits: string): boolean {
	let sum = 0;
	let double = false;
	for (let i = digits.length - 1; i >= 0; i--) {
		let d = digits.charCodeAt(i) - 48;
		if (double) {
			d *= 2;
			if (d > 9) d -= 9;
		}
		sum += d;
		double = !double;
	}
	return sum % 10 === 0;
}

/**
 * validator.js `isCreditCard`: the number, spaces and hyphens removed, must
 * match an issuer pattern (the given `provider`, or any issuer) and pass Luhn.
 * `null` for a provider rune has no pattern for, so the caller can fail loudly.
 */
export function isCreditCard(v: string, provider?: string): boolean | null {
	const digits = v.replace(/[- ]+/g, "");
	if (provider !== undefined) {
		const pattern = CARD_ISSUERS[provider.toLowerCase()];
		if (pattern === undefined) return null;
		if (!pattern.test(digits)) return false;
	} else if (!Object.values(CARD_ISSUERS).some((p) => p.test(digits))) {
		return false;
	}
	return passesLuhn(digits);
}

/**
 * validator.js `isIBAN`: spaces and hyphens removed, the number must match its
 * country's pattern (a country missing from the table is refused), then pass
 * the ISO 13616 mod-97 check, computed digit by digit to avoid BigInt.
 */
export function isIban(v: string): boolean {
	const s = v.replace(/[\s-]+/g, "").toUpperCase();
	const pattern = IBAN_PATTERNS[s.slice(0, 2)];
	if (pattern === undefined || !pattern.test(s)) return false;
	const rearranged = s.slice(4) + s.slice(0, 4);
	let remainder = 0;
	for (const ch of rearranged) {
		const chunk = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55); // A=10 .. Z=35
		for (const digit of chunk) {
			remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
		}
	}
	return remainder === 1;
}

/** validator.js `isLatLong` latitude: decimal only, with an optional `(`. */
const LATITUDE_RE = /^\(?[+-]?(90(\.0+)?|[1-8]?\d(\.\d+)?)$/;
/** validator.js `isLatLong` longitude: one optional leading space, optional `)`. */
const LONGITUDE_RE =
	/^\s?[+-]?(180(\.0+)?|1[0-7]\d(\.\d+)?|\d{1,2}(\.\d+)?)\)?$/;

/**
 * validator.js `isLatLong` (no DMS): `"lat,long"`, decimal numbers in range,
 * and a `(` only together with its `)`.
 *
 * NAMED DEVIATION: exactly one comma. validator.js splits on `,` and reads the
 * first two parts only, so `"1,2,anything"` passes there; a coordinates field
 * that carries trailing text past the pair is refused here.
 */
export function isCoordinates(v: string): boolean {
	const parts = v.split(",");
	if (parts.length !== 2) return false;
	const [lat = "", lng = ""] = parts;
	if (lat.startsWith("(") !== lng.endsWith(")")) return false;
	return LATITUDE_RE.test(lat) && LONGITUDE_RE.test(lng);
}

/** Country codes rune can check postal codes for. */
export const SUPPORTED_POSTAL_CODES = Object.keys(POSTAL_CODES);

/**
 * Validate a postal code for one country. `null` for a country rune has no
 * pattern for, so the caller can fail LOUDLY instead of accepting the value.
 *
 * The code is matched AS WRITTEN, like validator.js — every pattern already
 * states the separators and spacing its country allows.
 */
export function isPostalCode(v: string, countryCode: string): boolean | null {
	const re = POSTAL_CODES[countryCode.toUpperCase()];
	return re === undefined ? null : re.test(v);
}

/**
 * The locale-less check behind `mobile()` with no `locale` — upstream's `"any"`:
 * the number matches SOME numbering plan.
 *
 * Named addition: a well-formed E.164 number is also accepted, so a number for
 * a country no table covers is not refused for want of a plan.
 */
export const isMobile = (v: string): boolean =>
	Object.values(MOBILE_LOCALES).some((re) => re.test(v)) ||
	E164_RE.test(v.replace(/[ .-]/g, ""));

/** HTML-escape the five characters that break out of markup (upstream `escape`). */
export function escapeHtml(v: string): string {
	return v
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#x27;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\//g, "&#x2F;")
		.replace(/\\/g, "&#x5C;")
		.replace(/`/g, "&#96;");
}

/**
 * Options accepted by `normalizeEmail`, in validator.js's spelling — the names
 * upstream forwards. Every one defaults to `true`, as it does there: normalising
 * is what the caller asked for, so the provider-specific rules are ON and an
 * option is how you turn one OFF.
 */
export interface NormalizeEmailOptions {
	/** Lowercase the local part of every address. */
	all_lowercase?: boolean;
	/** Lowercase the local part of a Gmail address. */
	gmail_lowercase?: boolean;
	/** Strip dots from a Gmail local part (`a.b@gmail.com` → `ab@gmail.com`). */
	gmail_remove_dots?: boolean;
	/** Drop a `+tag` suffix from a Gmail local part. */
	gmail_remove_subaddress?: boolean;
	/** Rewrite the `googlemail.com` domain to `gmail.com`. */
	gmail_convert_googlemaildotcom?: boolean;
	/** Lowercase the local part of an Outlook.com address. */
	outlookdotcom_lowercase?: boolean;
	/** Drop a `+tag` suffix from an Outlook.com local part. */
	outlookdotcom_remove_subaddress?: boolean;
	/** Lowercase the local part of a Yahoo address. */
	yahoo_lowercase?: boolean;
	/** Drop a `-tag` suffix from a Yahoo local part. */
	yahoo_remove_subaddress?: boolean;
	/** Lowercase the local part of a Yandex address. */
	yandex_lowercase?: boolean;
	/** Rewrite every Yandex domain to `yandex.ru`. */
	yandex_convert_yandexru?: boolean;
	/** Lowercase the local part of an iCloud address. */
	icloud_lowercase?: boolean;
	/** Drop a `+tag` suffix from an iCloud local part. */
	icloud_remove_subaddress?: boolean;
	/** camelCase alias for {@link NormalizeEmailOptions.all_lowercase}. */
	allLowercase?: boolean;
	/** camelCase alias for {@link NormalizeEmailOptions.gmail_remove_dots}. */
	gmailRemoveDots?: boolean;
	/** camelCase alias for {@link NormalizeEmailOptions.gmail_remove_subaddress}. */
	gmailRemoveSubaddress?: boolean;
}

const GMAIL_DOMAINS = ["gmail.com", "googlemail.com"];
const ICLOUD_DOMAINS = ["icloud.com", "me.com"];
const YAHOO_DOMAINS = [
	"rocketmail.com",
	"yahoo.ca",
	"yahoo.co.uk",
	"yahoo.com",
	"yahoo.de",
	"yahoo.fr",
	"yahoo.in",
	"yahoo.it",
	"ymail.com",
];
const YANDEX_DOMAINS = [
	"yandex.ru",
	"yandex.ua",
	"yandex.kz",
	"yandex.com",
	"yandex.by",
	"ya.ru",
];
/** Outlook.com and its predecessors. Incomplete upstream, and kept verbatim. */
const OUTLOOK_DOMAINS = [
	"hotmail.at",
	"hotmail.be",
	"hotmail.ca",
	"hotmail.cl",
	"hotmail.co.il",
	"hotmail.co.nz",
	"hotmail.co.th",
	"hotmail.co.uk",
	"hotmail.com",
	"hotmail.com.ar",
	"hotmail.com.au",
	"hotmail.com.br",
	"hotmail.com.gr",
	"hotmail.com.mx",
	"hotmail.com.pe",
	"hotmail.com.tr",
	"hotmail.com.vn",
	"hotmail.cz",
	"hotmail.de",
	"hotmail.dk",
	"hotmail.es",
	"hotmail.fr",
	"hotmail.hu",
	"hotmail.id",
	"hotmail.ie",
	"hotmail.in",
	"hotmail.it",
	"hotmail.jp",
	"hotmail.kr",
	"hotmail.lv",
	"hotmail.my",
	"hotmail.ph",
	"hotmail.pt",
	"hotmail.sa",
	"hotmail.sg",
	"hotmail.sk",
	"live.be",
	"live.co.uk",
	"live.com",
	"live.com.ar",
	"live.com.mx",
	"live.de",
	"live.es",
	"live.eu",
	"live.fr",
	"live.it",
	"live.nl",
	"msn.com",
	"outlook.at",
	"outlook.be",
	"outlook.cl",
	"outlook.co.il",
	"outlook.co.nz",
	"outlook.co.th",
	"outlook.com",
	"outlook.com.ar",
	"outlook.com.au",
	"outlook.com.br",
	"outlook.com.gr",
	"outlook.com.pe",
	"outlook.com.tr",
	"outlook.com.vn",
	"outlook.cz",
	"outlook.de",
	"outlook.dk",
	"outlook.es",
	"outlook.fr",
	"outlook.hu",
	"outlook.id",
	"outlook.ie",
	"outlook.in",
	"outlook.it",
	"outlook.jp",
	"outlook.kr",
	"outlook.lv",
	"outlook.my",
	"outlook.ph",
	"outlook.pt",
	"outlook.sa",
	"outlook.sg",
	"outlook.sk",
	"passport.com",
];

/**
 * Normalise an address to the form its provider actually delivers to
 * (upstream `normalizeEmail`, which delegates to validator.js).
 *
 * Named deviation: validator.js returns `false` when the rules empty the local
 * part. That can only happen for an address `email()` would already have
 * refused, and putting a boolean where a string was is worse than doing
 * nothing, so rune hands the value back untouched instead.
 */
export function normalizeEmail(
	value: string,
	options: NormalizeEmailOptions = {},
): string {
	const on = (
		key: keyof NormalizeEmailOptions,
		alias?: keyof NormalizeEmailOptions,
	): boolean =>
		(options[key] ?? (alias ? options[alias] : undefined)) !== false;
	const allLowercase = on("all_lowercase", "allLowercase");

	const parts = value.split("@");
	const rawDomain = parts.pop();
	if (rawDomain === undefined || parts.length === 0) return value;
	let local = parts.join("@");
	// The domain is case-insensitive per RFC 1035, so it is always lowercased.
	let domain = rawDomain.toLowerCase();

	/** Strip a subaddress introduced by `separator`, keeping what precedes it. */
	const withoutSubaddress = (separator: string): string => {
		const components = local.split(separator);
		return components.length > 1
			? components.slice(0, -1).join(separator)
			: (components[0] ?? local);
	};

	if (GMAIL_DOMAINS.includes(domain)) {
		if (on("gmail_remove_subaddress", "gmailRemoveSubaddress")) {
			local = local.split("+")[0] ?? local;
		}
		if (on("gmail_remove_dots", "gmailRemoveDots")) {
			// Consecutive dots are NOT collapsed: Gmail treats `a..b` as its own
			// address, so removing them would normalise to a different mailbox.
			local = local.replace(/\.+/g, (run) => (run.length > 1 ? run : ""));
		}
		if (local.length === 0) return value;
		if (allLowercase || on("gmail_lowercase")) local = local.toLowerCase();
		if (on("gmail_convert_googlemaildotcom")) domain = "gmail.com";
	} else if (ICLOUD_DOMAINS.includes(domain)) {
		if (on("icloud_remove_subaddress")) local = local.split("+")[0] ?? local;
		if (local.length === 0) return value;
		if (allLowercase || on("icloud_lowercase")) local = local.toLowerCase();
	} else if (OUTLOOK_DOMAINS.includes(domain)) {
		if (on("outlookdotcom_remove_subaddress")) {
			local = local.split("+")[0] ?? local;
		}
		if (local.length === 0) return value;
		if (allLowercase || on("outlookdotcom_lowercase")) {
			local = local.toLowerCase();
		}
	} else if (YAHOO_DOMAINS.includes(domain)) {
		// Yahoo's subaddress separator is `-`, and it is the LAST one that counts.
		if (on("yahoo_remove_subaddress")) local = withoutSubaddress("-");
		if (local.length === 0) return value;
		if (allLowercase || on("yahoo_lowercase")) local = local.toLowerCase();
	} else if (YANDEX_DOMAINS.includes(domain)) {
		if (allLowercase || on("yandex_lowercase")) local = local.toLowerCase();
		if (on("yandex_convert_yandexru")) domain = "yandex.ru";
	} else if (allLowercase) {
		local = local.toLowerCase();
	}
	return `${local}@${domain}`;
}

export {
	type EmptyQueryValue,
	type NormalizeUrlOptions,
	normalizeUrl,
	type ParameterFilter,
} from "./normalize-url.js";

/** `dash-case`, `snake_case` and spaced words to `camelCase`. */
export function toCamelCase(v: string): string {
	return v
		.trim()
		.replace(/[-_\s]+(.)?/g, (_, c: string | undefined) =>
			c ? c.toUpperCase() : "",
		)
		.replace(/^(.)/, (c) => c.toLowerCase());
}

/** Countries `passport()` can check. */
export const SUPPORTED_PASSPORTS = Object.keys(PASSPORTS);

/**
 * Validate a passport number for one country. Whitespace is removed and the
 * value uppercased first, as validator.js does.
 */
export function isPassport(v: string, countryCode: string): boolean | null {
	const re = PASSPORTS[countryCode.toUpperCase()];
	if (re === undefined) return null;
	return re.test(v.replace(/\s/g, "").toUpperCase());
}

/** Options accepted by `alpha()` / `alphaNumeric()` (upstream spelling). */
export interface AlphaOptions {
	allowSpaces?: boolean;
	allowUnderscores?: boolean;
	allowDashes?: boolean;
}

/** Build the character class for `alpha`/`alphaNumeric` from its options. */
export function alphaPattern(base: string, options: AlphaOptions = {}): RegExp {
	let extra = "";
	if (options.allowSpaces) extra += " ";
	if (options.allowUnderscores) extra += "_";
	if (options.allowDashes) extra += "\\-";
	return new RegExp(`^[${base}${extra}]+$`);
}

/**
 * Options accepted by `url()` — validator.js's `isURL` options, which
 * upstream forwards as they are. Same names, same defaults.
 */
export interface UrlOptions {
	/** Allowed schemes, lowercase, without the colon. Defaults to http/https/ftp. */
	protocols?: string[];
	/** Require a dotted host with a TLD (refuses `http://localhost`). Defaults to `true`. */
	require_tld?: boolean;
	/** Require an explicit scheme. Defaults to `false`: `example.com` is a URL. */
	require_protocol?: boolean;
	/** Require a host. Defaults to `true`. */
	require_host?: boolean;
	/** Require a port. Defaults to `false`. */
	require_port?: boolean;
	/**
	 * Refuse a scheme that is not in {@link protocols}. Defaults to `true`;
	 * `false` accepts any scheme, `javascript:` included.
	 */
	require_valid_protocol?: boolean;
	/** Allow `_` in the host. Defaults to `false`. */
	allow_underscores?: boolean;
	/** Allow the host to end with a `.`. Defaults to `false`. */
	allow_trailing_dot?: boolean;
	/** Allow a protocol-relative `//host`. Defaults to `false`. */
	allow_protocol_relative_urls?: boolean;
	/** Allow a `#fragment`. Defaults to `true`. */
	allow_fragments?: boolean;
	/** Allow a `?query`. Defaults to `true`. */
	allow_query_components?: boolean;
	/** Refuse `user:password@host`. Defaults to `false`. */
	disallow_auth?: boolean;
	/** Check the length against {@link max_allowed_length}. Defaults to `true`. */
	validate_length?: boolean;
	/** Longest URL accepted. Defaults to 2084. */
	max_allowed_length?: number;
	/** When set, the host must be one of these, and nothing else is checked on it. */
	host_whitelist?: ReadonlyArray<string | RegExp>;
	/** Hosts refused. */
	host_blacklist?: ReadonlyArray<string | RegExp>;
	/** camelCase alias of {@link require_protocol}, which wins when both are set. */
	requireProtocol?: boolean;
	/** camelCase alias of {@link require_tld}, which wins when both are set. */
	requireTld?: boolean;
	/** camelCase alias of {@link allow_underscores}, which wins when both are set. */
	allowUnderscores?: boolean;
}

/** validator.js's default scheme list. */
const DEFAULT_URL_PROTOCOLS: readonly string[] = ["http", "https", "ftp"];
/** validator.js's default for `max_allowed_length`. */
const DEFAULT_URL_MAX_LENGTH = 2084;
/** A leading `<scheme>:`, whether or not `//` follows. */
const URL_SCHEME_RE = /^([a-z][a-z0-9+\-.]*):/i;
/** What may stand before the `@` of plain credentials. */
const URL_CREDENTIALS_RE = /^[a-zA-Z0-9\-_.%:]*$/;
/** A percent-escape: credentials that carry one may hide a script. */
const URL_PERCENT_ESCAPE_RE = /%[0-9a-fA-F]{2}/;
/** `[ipv6]` or `[ipv6]:port`. */
const URL_BRACKETED_IPV6_RE = /^\[([^\]]+)\](?::([0-9]+))?$/;

/**
 * Is the `<word>:` that opens a URL its scheme?
 *
 * `afterColon` is what follows the colon. `//` settles it. Without it, the
 * word is a host or a user name in exactly two cases: a port follows
 * (`host:8080`), or plain credentials do (`user:password@host`). Anything
 * else is a scheme — `javascript:alert();'@host'` included, whose script
 * would otherwise be read as the password of a URL to `host`.
 */
function opensWithScheme(afterColon: string): boolean {
	if (afterColon.startsWith("//")) return true;
	const slash = afterColon.indexOf("/");
	const beforeSlash = slash === -1 ? afterColon : afterColon.slice(0, slash);
	const at = beforeSlash.indexOf("@");
	if (at === -1) return !/^[0-9]/.test(afterColon);
	const credentials = beforeSlash.slice(0, at);
	return (
		!URL_CREDENTIALS_RE.test(credentials) ||
		URL_PERCENT_ESCAPE_RE.test(credentials)
	);
}

/** Is `host` one of `list` — an exact string, or a pattern that matches? */
function hostListed(
	host: string,
	list: ReadonlyArray<string | RegExp>,
): boolean {
	return list.some((entry) =>
		typeof entry === "string" ? entry === host : entry.test(host),
	);
}

/**
 * A fully qualified domain name, as validator.js's `isFQDN` reads it for a
 * URL host: dot-separated labels, and by default a TLD of two letters or more
 * (or a punycode `xn--…` one). A numeric last label is never a domain.
 */
function isFqdn(
	host: string,
	options: {
		requireTld: boolean;
		allowUnderscores: boolean;
		allowTrailingDot: boolean;
	},
): boolean {
	const name =
		options.allowTrailingDot && host.endsWith(".") ? host.slice(0, -1) : host;
	const labels = name.split(".");
	const tld = labels.at(-1) ?? "";
	if (options.requireTld && (labels.length < 2 || !TLD_RE.test(tld))) {
		return false;
	}
	if (/^\d+$/.test(tld)) return false;
	return labels.every((label) => isDnsLabel(label, options.allowUnderscores));
}

/**
 * Validate a URL — a port of validator.js 13's `isURL`, the function upstream
 * calls, step for step.
 *
 * The value is never rebuilt and never handed to the WHATWG parser: that
 * parser reads `javascript:x;'@host'` prefixed with `https://` as a URL to
 * `host` with credentials, which is how a script URL once passed. The scheme
 * of the value as written decides.
 *
 * NAMED DEVIATION (stricter): an IPv6 host with a zone id (`[fe80::1%eth0]`)
 * is refused; validator.js accepts it. {@link isIpAddress} is the one IP
 * check of this package and does not read zone ids.
 */
export function isUrlWithOptions(
	value: string,
	options: UrlOptions = {},
): boolean {
	if (value === "" || /[\s<>]/.test(value)) return false;
	// A `mailto:` address would otherwise read as `user:password@host`.
	if (value.startsWith("mailto:")) return false;
	// Upstream forwards validator.js options verbatim, so a transcribed
	// validator arrives in snake_case. The camelCase aliases stay; snake_case
	// wins when both are given.
	const requireProtocol =
		(options.require_protocol ?? options.requireProtocol) === true;
	const requireTld = (options.require_tld ?? options.requireTld) !== false;
	const allowUnderscores =
		(options.allow_underscores ?? options.allowUnderscores) === true;
	const requireHost = options.require_host !== false;
	const protocols = options.protocols ?? DEFAULT_URL_PROTOCOLS;

	if (
		options.validate_length !== false &&
		value.length > (options.max_allowed_length ?? DEFAULT_URL_MAX_LENGTH)
	) {
		return false;
	}
	if (options.allow_fragments === false && value.includes("#")) return false;
	if (
		options.allow_query_components === false &&
		(value.includes("?") || value.includes("&"))
	) {
		return false;
	}

	// Only the scheme and the authority are judged; path, query and fragment
	// are free.
	let rest = value.split("#")[0] ?? "";
	rest = rest.split("?")[0] ?? "";

	let explicitScheme = false;
	const scheme = URL_SCHEME_RE.exec(rest);
	if (scheme !== null && opensWithScheme(rest.slice(scheme[0].length))) {
		explicitScheme = true;
		const protocol = (scheme[1] ?? "").toLowerCase();
		if (
			options.require_valid_protocol !== false &&
			!protocols.includes(protocol)
		) {
			return false;
		}
		rest = rest.slice(scheme[0].length);
	} else if (requireProtocol) {
		return false;
	}

	// After a scheme `//` is the separator; without one it makes the value
	// protocol-relative.
	if (rest.startsWith("//")) {
		if (!explicitScheme && options.allow_protocol_relative_urls !== true) {
			return false;
		}
		rest = rest.slice(2);
	}
	if (rest === "") return false;

	const authority = rest.split("/")[0] ?? "";
	if (authority === "" && !requireHost) return true;

	const atParts = authority.split("@");
	if (atParts.length > 1) {
		if (options.disallow_auth === true) return false;
		const credentials = atParts.shift() ?? "";
		if (credentials === "") return false;
		const [user, password, ...extra] = credentials.split(":");
		if (extra.length > 0) return false;
		if (user === "" && password === "") return false;
	}
	const hostAndPort = atParts.join("@");

	let host: string;
	let ipv6: string | null = null;
	let port: string | null = null;
	const bracketed = URL_BRACKETED_IPV6_RE.exec(hostAndPort);
	if (bracketed !== null) {
		host = "";
		ipv6 = bracketed[1] ?? null;
		port = bracketed[2] ?? null;
	} else {
		const [name = "", ...portParts] = hostAndPort.split(":");
		host = name;
		if (portParts.length > 0) port = portParts.join(":");
	}

	if (port !== null && port.length > 0) {
		const number = Number.parseInt(port, 10);
		if (!/^[0-9]+$/.test(port) || number <= 0 || number > 65535) return false;
	} else if (options.require_port === true) {
		return false;
	}

	if (options.host_whitelist) return hostListed(host, options.host_whitelist);
	if (host === "" && !requireHost) return true;
	const validHost =
		isIpAddress(host) ||
		isFqdn(host, {
			requireTld,
			allowUnderscores,
			allowTrailingDot: options.allow_trailing_dot === true,
		}) ||
		(ipv6 !== null && isIpAddress(ipv6, 6));
	if (!validHost) return false;
	return !(
		options.host_blacklist &&
		hostListed(host || (ipv6 ?? ""), options.host_blacklist)
	);
}

/** Locales `mobile()` can check a numbering plan for. */
export const SUPPORTED_MOBILE_LOCALES = Object.keys(MOBILE_LOCALES);

/**
 * Match one locale's numbering plan. `null` for a locale rune has no plan for,
 * so the caller can fail LOUDLY instead of accepting the value.
 *
 * The number is matched AS WRITTEN, like validator.js: every plan already
 * states the separators it allows.
 */
export function isMobileForLocale(v: string, locale: string): boolean | null {
	const re = MOBILE_LOCALES[locale];
	if (re === undefined) return null;
	return re.test(v);
}

/**
 * Options accepted by `email()` — the validator.js names upstream forwards.
 * Implemented here rather than delegated: rune carries no runtime dependency,
 * so every check it claims to do, it does itself.
 */
export interface EmailOptions {
	/** Accept `Name <a@b.io>`. Off by default. */
	allow_display_name?: boolean;
	/** Require a dotted domain. On by default. */
	require_tld?: boolean;
	/**
	 * Accept non-ASCII letters in the local part (`josé@…`, RFC 6531). On by
	 * default, as in validator.js; `false` restricts it to ASCII atext.
	 */
	allow_utf8_local_part?: boolean;
	/** Accept `user@[192.168.0.1]` / `user@[IPv6:…]`. Off by default. */
	allow_ip_domain?: boolean;
	/** Skip the RFC length caps (64 local / 254 total). Off by default. */
	ignore_max_length?: boolean;
	/** Characters refused anywhere in the local part. */
	blacklisted_chars?: string;
	/** Apply Gmail's own extra restrictions when the domain is Gmail. */
	domain_specific_validation?: boolean;
}

/** Hard bound on anything handed to the email parser (RFC 5322 line limit). */
const MAX_EMAIL_INPUT = 998;

/** Unquoted local part: dot-separated atoms of RFC 5322 atext. */
const ATEXT = "[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM_RE = new RegExp(`^${ATEXT}(?:\\.${ATEXT})*$`);
/**
 * The same atoms with the RFC 6531 UTF-8 letters validator.js accepts: the
 * Basic Multilingual Plane above Latin-1 punctuation, minus surrogates and
 * the non-characters it excludes.
 */
const UTF8_ATEXT =
	"[a-zA-Z0-9!#$%&'*+/=?^_`{|}~\\u00A1-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFEF-]+";
const UTF8_DOT_ATOM_RE = new RegExp(`^${UTF8_ATEXT}(?:\\.${UTF8_ATEXT})*$`);
/**
 * A TLD as validator.js's `isFQDN` takes it: two or more letters, Unicode
 * letters included, or a punycode `xn--…` label.
 */
const TLD_RE =
	/^([a-z\u00A1-\u00A8\u00AA-\uD7FF\uF900-\uFDCF\uFDF0-\uFFEF]{2,}|xn[a-z0-9-]{2,})$/i;
/** Quoted local part: `"anything but bare quote/backslash, or escaped"`. */
const QUOTED_LOCAL_RE = /^"(?:[^"\\]|\\.)*"$/;
/**
 * Split `Display Name <address@host>` into its address.
 *
 * Parsed rather than matched: the obvious pattern —
 * `^\s*(?:"..."|[^<>@]*?)\s*<(.+)>\s*$` — lets `\s*` and `[^<>@]*?` both
 * claim a space, so an input of N spaces has N ways to be split and the engine
 * tries them all. Measured at O(n³): 8 KB of spaces blocked the event loop for
 * 67 seconds, which turns any route validating an email into a denial of
 * service. This walk is linear and answers the same question.
 *
 * Returns the address, or null when the input is not in display-name form.
 */
function displayNameAddress(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed.endsWith(">")) return null;

	let open: number;
	if (trimmed.startsWith('"')) {
		// A quoted display name may contain anything, `<` included, so the
		// address opens at the first `<` AFTER the closing quote.
		const closingQuote = closingQuoteIndex(trimmed);
		if (closingQuote === -1) return null;
		open = trimmed.indexOf("<", closingQuote + 1);
		if (open === -1) return null;
		if (trimmed.slice(closingQuote + 1, open).trim() !== "") return null;
	} else {
		open = trimmed.indexOf("<");
		if (open === -1) return null;
		// An unquoted display name carries none of `<`, `>` or `@` — the same
		// restriction the pattern expressed.
		if (/[<>@]/.test(trimmed.slice(0, open))) return null;
	}

	const address = trimmed.slice(open + 1, -1);
	return address.length > 0 ? address : null;
}

/** Index of the quote closing the one at position 0, or -1. */
function closingQuoteIndex(input: string): number {
	for (let i = 1; i < input.length; i++) {
		if (input[i] === "\\") {
			i++;
			continue;
		}
		if (input[i] === '"') return i;
	}
	return -1;
}

/**
 * A single domain label as validator.js's `isFQDN` takes it: letters (an
 * internationalised domain's included), digits and inner hyphens, 1..63
 * characters, no full-width forms, and no underscore unless a URL host
 * allows it.
 */
function isDnsLabel(label: string, allowUnderscores = false): boolean {
	if (label.length === 0 || label.length > 63) return false;
	if (label.startsWith("-") || label.endsWith("-")) return false;
	if (/[\uff01-\uff5e]/.test(label)) return false;
	if (!allowUnderscores && label.includes("_")) return false;
	return /^[a-z_\u00a1-\uffff0-9-]+$/i.test(label);
}

/** UTF-8 byte length — the unit RFC 5321's 64/254 caps are written in. */
function byteLength(value: string): number {
	return new TextEncoder().encode(value).length;
}

/** Bracketed IP domain literal — `[192.168.0.1]` or `[IPv6:::1]`. */
function isIpDomainLiteral(domain: string): boolean {
	if (!domain.startsWith("[") || !domain.endsWith("]")) return false;
	const inner = domain.slice(1, -1);
	if (inner.toLowerCase().startsWith("ipv6:")) {
		return isIpAddress(inner.slice(5), 6);
	}
	return isIpAddress(inner, 4);
}

/**
 * Validate an email address.
 *
 * Deliberately structural rather than one giant regex: the length caps, the
 * quoted local part and the IP-literal domain are separate rules in RFC 5321,
 * and a single pattern that tries to express all of them is the classic source
 * of both false accepts and false rejects.
 */
export function isEmail(value: string, options: EmailOptions = {}): boolean {
	let candidate = value;

	// Bound the input BEFORE any parsing. A caller may opt out of the 254-char
	// address cap, but never out of a bound: an unbounded string reaching the
	// parser is how a validator becomes an outage. RFC 5322 caps a whole line
	// at 998 octets, so a display-name form has no business being longer.
	if (value.length > MAX_EMAIL_INPUT) return false;

	if (options.allow_display_name) {
		const address = displayNameAddress(candidate);
		if (address !== null) candidate = address;
	} else if (/[<>]/.test(candidate)) {
		return false;
	}

	if (!options.ignore_max_length && candidate.length > 254) return false;

	const at = candidate.lastIndexOf("@");
	if (at < 1 || at === candidate.length - 1) return false;
	const local = candidate.slice(0, at);
	const domain = candidate.slice(at + 1);

	if (options.blacklisted_chars) {
		for (const char of options.blacklisted_chars) {
			if (local.includes(char)) return false;
		}
	}

	const quoted = QUOTED_LOCAL_RE.test(local);
	const dotAtom =
		options.allow_utf8_local_part === false ? DOT_ATOM_RE : UTF8_DOT_ATOM_RE;
	if (!quoted && !dotAtom.test(local)) return false;
	if (
		!options.ignore_max_length &&
		(byteLength(local) > 64 || byteLength(domain) > 254)
	) {
		return false;
	}

	if (domain.startsWith("[")) {
		return options.allow_ip_domain === true && isIpDomainLiteral(domain);
	}

	const labels = domain.split(".");
	if (options.require_tld !== false) {
		if (labels.length < 2) return false;
		if (!TLD_RE.test(labels.at(-1) ?? "")) return false;
	}
	if (!labels.every((label) => isDnsLabel(label))) return false;

	if (
		options.domain_specific_validation &&
		GMAIL_DOMAINS.includes(domain.toLowerCase())
	) {
		// Gmail: 6..30 chars, letters/digits/dots only, no leading/trailing dot,
		// no doubled dot — and dots are ignored for the length check.
		const username = local.split("+")[0] ?? local;
		if (!/^[a-zA-Z0-9.]+$/.test(username)) return false;
		if (username.startsWith(".") || username.endsWith(".")) return false;
		if (username.includes("..")) return false;
		const bare = username.replace(/\./g, "");
		if (bare.length < 6 || bare.length > 30) return false;
	}

	return true;
}

/** Options accepted by `vat()` (upstream 4.2 `vatRule`). */
export interface VatOptions {
	countryCode: string | string[];
}

/** Countries `vat()` can check. */
export const SUPPORTED_VAT_COUNTRIES = Object.keys(VAT_RULES);

/**
 * Validate a VAT number for one country. Returns `null` when the country has no
 * rule, so the caller can fail LOUDLY instead of accepting the value.
 *
 * Four attempts, and the value is accepted if any lands: each pattern is tried
 * against the value AS WRITTEN and against a form stripped of separators and
 * uppercased.
 *
 * `pattern` is the country's shape as upstream validates it. `legacy` is the
 * shape rune validated before those were transcribed — kept because the two
 * disagree in both directions (upstream's `GB` demands the spaces, rune's `IE`
 * knows the old-style number) and dropping either would refuse numbers one of
 * them accepts today. Matching as written is what upstream does; the stripped
 * retry is rune's own tolerance, and it is why `BY` still works — its prefix
 * carries a space no register writes twice.
 */
export function isVat(value: string, countryCode: string): boolean | null {
	const rule = VAT_RULES[countryCode.toUpperCase()];
	if (rule === undefined) return null;
	const stripped = value.replace(/[\s.-]/g, "").toUpperCase();
	const matches = [value, stripped].some(
		(candidate) =>
			rule.pattern.test(candidate) || (rule.legacy?.test(candidate) ?? false),
	);
	if (!matches) return false;
	if (!rule.check) return true;
	return rule.check(value.replace(/\D/g, ""));
}
