/**
 * Sol ID-token verification (Sign in with ChatGPT OSS plan flow).
 *
 * The authorization-code exchange returns an ID token. Control verifies its
 * signature against the trusted OpenAI JWKS, then checks issuer, issued-client
 * audience, expiry, nonce, and a nonempty subject. No claim value, token, or
 * provider body is ever echoed in an error message or log line.
 */

type SolIdTokenFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class SolIdTokenError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SolIdTokenError";
    this.code = code;
  }
}

const MAX_JWKS_BYTES = 1_048_576;
const JWKS_TIMEOUT_MS = 10_000;

interface AlgSpec {
  kty: string;
  crv?: string;
  importAlgo: RsaHashedImportParams | EcKeyImportParams;
  verifyAlgo: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
  saltLength?: number;
}

const ALGS: Record<string, AlgSpec> = {
  RS256: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS384: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  RS512: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
  },
  PS256: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-256" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 32 },
    saltLength: 32,
  },
  PS384: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-384" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 48 },
    saltLength: 48,
  },
  PS512: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-512" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 64 },
    saltLength: 64,
  },
  ES256: {
    kty: "EC",
    crv: "P-256",
    importAlgo: { name: "ECDSA", namedCurve: "P-256" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-256" },
  },
  ES384: {
    kty: "EC",
    crv: "P-384",
    importAlgo: { name: "ECDSA", namedCurve: "P-384" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-384" },
  },
};

interface ParsedJwt {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Uint8Array;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function decodeSegment(segment: string): unknown {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new SolIdTokenError("malformed", "Malformed ID token segment");
  }
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new SolIdTokenError("malformed", "Malformed ID token JSON");
  }
}

function parseSolIdToken(token: string): ParsedJwt {
  const parts = token.trim().split(".");
  if (parts.length !== 3) throw new SolIdTokenError("malformed", "Malformed ID token");
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    throw new SolIdTokenError("malformed", "Malformed ID token");
  }
  const header = decodeSegment(headerPart);
  const payload = decodeSegment(payloadPart);
  if (!isObject(header) || !isObject(payload)) {
    throw new SolIdTokenError("malformed", "Malformed ID token JSON");
  }
  if (typeof header.alg !== "string" || !ALGS[header.alg]) {
    throw new SolIdTokenError("unsupported_alg", "Unsupported ID token algorithm");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(signaturePart)) {
    throw new SolIdTokenError("malformed", "Malformed ID token signature");
  }
  return {
    header,
    payload,
    signingInput: `${headerPart}.${payloadPart}`,
    signature: new Uint8Array(Buffer.from(signaturePart, "base64url")),
  };
}

async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers?.get("content-length");
  if (declared != null) {
    const n = Number.parseInt(declared, 10);
    if (Number.isFinite(n) && n > maxBytes) throw new SolIdTokenError("jwks_invalid", "JWKS response too large");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new SolIdTokenError("jwks_invalid", "JWKS response too large");
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    seen += value.byteLength;
    if (seen > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new SolIdTokenError("jwks_invalid", "JWKS response too large");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function fetchJwks(url: string, fetchImpl: SolIdTokenFetch, timeoutMs: number): Promise<JsonWebKey[]> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new SolIdTokenError("jwks_unavailable", "OpenAI JWKS is unreachable");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new SolIdTokenError("jwks_unavailable", "OpenAI JWKS redirect refused");
  }
  if (!response.ok) {
    throw new SolIdTokenError("jwks_unavailable", `OpenAI JWKS failed (${response.status})`);
  }
  const text = await readCappedText(response, MAX_JWKS_BYTES).catch((err) => {
    if (err instanceof SolIdTokenError) throw err;
    throw new SolIdTokenError("jwks_unavailable", "OpenAI JWKS is unreadable");
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SolIdTokenError("jwks_invalid", "OpenAI JWKS is not JSON");
  }
  if (!isObject(parsed) || !Array.isArray(parsed.keys)) {
    throw new SolIdTokenError("jwks_invalid", "OpenAI JWKS has no keys");
  }
  const keys: JsonWebKey[] = [];
  for (const entry of parsed.keys) {
    if (isObject(entry)) keys.push(entry as JsonWebKey);
  }
  if (keys.length === 0) throw new SolIdTokenError("jwks_invalid", "OpenAI JWKS has no keys");
  return keys;
}

function candidateKeys(keys: JsonWebKey[], header: Record<string, unknown>, spec: AlgSpec): JsonWebKey[] {
  const kid = typeof header.kid === "string" && header.kid.trim() ? header.kid.trim() : undefined;
  return keys.filter((key) => {
    const rec = key as JsonWebKey & { kid?: string };
    if (key.kty !== spec.kty) return false;
    if (spec.crv && key.crv !== spec.crv) return false;
    if (key.use !== undefined && key.use !== "sig") return false;
    if (key.alg !== undefined && typeof key.alg === "string" && key.alg !== header.alg) return false;
    if (kid !== undefined && rec.kid !== kid) return false;
    return !!key.kty;
  });
}

async function verifySignature(parsed: ParsedJwt, keys: JsonWebKey[]): Promise<void> {
  const alg = parsed.header.alg as string;
  const spec = ALGS[alg];
  if (!spec) throw new SolIdTokenError("unsupported_alg", "Unsupported ID token algorithm");
  const candidates = candidateKeys(keys, parsed.header, spec);
  if (candidates.length === 0) throw new SolIdTokenError("key_not_found", "No trusted OpenAI key matches the ID token");
  const data = new TextEncoder().encode(parsed.signingInput);
  const signature = parsed.signature.buffer.slice(
    parsed.signature.byteOffset,
    parsed.signature.byteOffset + parsed.signature.byteLength
  ) as ArrayBuffer;
  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey("jwk", jwk, spec.importAlgo, false, ["verify"]);
      const ok = await crypto.subtle.verify(spec.verifyAlgo, key, signature, data);
      if (ok) return;
    } catch {
      // Try the next trusted key; an unusable JWK is not a verification pass.
    }
  }
  throw new SolIdTokenError("signature_invalid", "ID token signature did not verify");
}

export interface VerifySolIdTokenOptions {
  idToken: string;
  issuer: string;
  audience: string;
  nonce: string;
  nowMs: number;
  jwksUrl: string;
  fetchImpl?: SolIdTokenFetch;
  timeoutMs?: number;
}

export interface VerifiedSolIdToken {
  subject: string;
  email?: string;
  claims: Record<string, unknown>;
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.some((value) => value === expected);
  return false;
}

export async function verifySolIdToken(opts: VerifySolIdTokenOptions): Promise<VerifiedSolIdToken> {
  if (typeof opts.idToken !== "string" || !opts.idToken.trim()) {
    throw new SolIdTokenError("missing", "ID token is missing");
  }
  if (typeof opts.nonce !== "string" || !opts.nonce.trim()) {
    throw new SolIdTokenError("claim_invalid", "ID token nonce check has no expected nonce");
  }
  if (typeof opts.audience !== "string" || !opts.audience.trim()) {
    throw new SolIdTokenError("claim_invalid", "ID token audience check has no issued client");
  }
  const parsed = parseSolIdToken(opts.idToken);
  const keys = await fetchJwks(
    opts.jwksUrl,
    opts.fetchImpl ?? ((input, init) => fetch(input, init)),
    opts.timeoutMs ?? JWKS_TIMEOUT_MS
  );
  await verifySignature(parsed, keys);
  const claims = parsed.payload;
  if (typeof claims.iss !== "string" || claims.iss !== opts.issuer) {
    throw new SolIdTokenError("claim_invalid", "ID token issuer is not trusted");
  }
  if (!audienceMatches(claims.aud, opts.audience)) {
    throw new SolIdTokenError("claim_invalid", "ID token audience does not match the issued client");
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || opts.nowMs >= claims.exp * 1000) {
    throw new SolIdTokenError("claim_invalid", "ID token is expired");
  }
  if (typeof claims.nonce !== "string" || claims.nonce !== opts.nonce) {
    throw new SolIdTokenError("claim_invalid", "ID token nonce does not match");
  }
  const subject = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!subject) throw new SolIdTokenError("claim_invalid", "ID token has no subject");
  const email = typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : undefined;
  return { subject, ...(email ? { email } : {}), claims };
}
