export const DEVIN_SESSION_TOKEN_PREFIX = "devin-session-token$";
const UNRECOGNIZED_TOKEN = "Devin did not return a recognized session token";
const CLIENT_AUDIENCE = /^(?:devin|windsurf)[-_ ](?:cli|desktop)$/i;

/** Decode metadata for expiry and binding checks only; Devin verifies the credential. */
export function parseDevinSessionToken(value: unknown): { token: string; expires: number } {
	if (typeof value !== "string") throw new Error(UNRECOGNIZED_TOKEN);
	const jwt = value.startsWith(DEVIN_SESSION_TOKEN_PREFIX) ? value.slice(DEVIN_SESSION_TOKEN_PREFIX.length) : value;
	const payload = jwt.length <= 16_384 ? /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(jwt)?.[1] : undefined;
	if (!payload) throw new Error(UNRECOGNIZED_TOKEN);

	let decoded: unknown;
	try {
		const bytes = Uint8Array.from(atob(payload.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
		decoded = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
	} catch {
		throw new Error(UNRECOGNIZED_TOKEN);
	}
	if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error(UNRECOGNIZED_TOKEN);
	const { exp, aud } = decoded as { exp?: unknown; aud?: unknown };
	const audiences = aud === undefined ? [] : Array.isArray(aud) ? aud : [aud];
	if (
		Object.hasOwn(decoded, "azp") ||
		Object.hasOwn(decoded, "client_id") ||
		audiences.some((entry) => typeof entry !== "string" || CLIENT_AUDIENCE.test(entry))
	) {
		throw new Error("Devin issued a client-bound credential that nanopi cannot use");
	}
	const expires = exp === undefined ? Number.MAX_SAFE_INTEGER : typeof exp === "number" ? exp * 1000 : Number.NaN;
	if (!Number.isSafeInteger(expires)) throw new Error(UNRECOGNIZED_TOKEN);
	return { token: DEVIN_SESSION_TOKEN_PREFIX + jwt, expires };
}
