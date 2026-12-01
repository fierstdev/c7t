// @fierst/c7t/server — Zero-Dependency Web-Crypto Signed Cookie Sessions (`createSession`)
// Works identically in Cloudflare Workers (`workerd`), Node 24, Deno, and Bun via `crypto.subtle`.

import type { CookieOptions } from "hono/utils/cookie";

export interface SessionConfig {
  /** Cookie name (default: `'c7t_session'`) */
  name?: string;
  /**
   * Signing secret (at least 16 chars recommended) or `[currentSecret, ...olderSecrets]`
   * for zero-downtime secret rotation.
   */
  secret: string | readonly string[];
  /** Session lifetime in seconds (default: 7 days = 604800) */
  maxAge?: number;
  /** Cookie path (default: `'/'`) */
  path?: string;
  /** HTTP-only flag (default: `true`) */
  httpOnly?: boolean;
  /** SameSite policy (default: `'Lax'`) */
  sameSite?: "Lax" | "Strict" | "None";
  /** Secure flag (defaults to `true` on `https://` requests, `false` on `http://localhost`) */
  secure?: boolean;
}

export interface SessionManager<TData extends Record<string, any>> {
  /** Read and cryptographically verify the current request's session cookie (`null` if absent or tampered). */
  get(): Promise<TData | null>;
  /** Sign `data` with HMAC-SHA256 and attach `Set-Cookie` to the active response. */
  set(data: TData): Promise<void>;
  /** Clear the session cookie on the active response. */
  clear(): void;
  /** Low-level token signer (useful in tests or custom bearer tokens). */
  sign(data: TData): Promise<string>;
  /** Low-level token verifier (returns `null` if tampered or expired). */
  verify(token: string): Promise<TData | null>;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = keyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keyCache.set(secret, cached);
  }
  return cached;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

interface SignedEnvelope<T> {
  d: T;
  exp?: number;
}

export interface CookieBridge {
  get(name: string): string | undefined;
  set(name: string, value: string, options?: CookieOptions): void;
  delete(name: string, options?: CookieOptions): void;
  isHttps?: () => boolean;
}

export function createSessionWithCookies<TData extends Record<string, any>>(
  config: SessionConfig,
  cookieBridge: CookieBridge,
): SessionManager<TData> {
  const secrets = Array.isArray(config.secret) ? config.secret : [config.secret];
  if (secrets.length === 0 || !secrets[0]) {
    throw new Error("[c7t session] `createSession` requires at least one non-empty `secret`.");
  }

  const cookieName = config.name ?? "c7t_session";
  const maxAge = config.maxAge ?? 60 * 60 * 24 * 7;
  const path = config.path ?? "/";
  const httpOnly = config.httpOnly ?? true;
  const sameSite = config.sameSite ?? "Lax";

  async function sign(data: TData): Promise<string> {
    const envelope: SignedEnvelope<TData> = {
      d: data,
      exp: Number.isFinite(maxAge) ? Math.floor(Date.now() / 1000) + maxAge : undefined,
    };
    const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(envelope)));
    const key = await getHmacKey(secrets[0]);
    const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64));
    const sigB64 = toBase64Url(new Uint8Array(sigBuf));
    return `${payloadB64}.${sigB64}`;
  }

  async function verify(token: string): Promise<TData | null> {
    const dotIdx = token.indexOf(".");
    if (dotIdx <= 0 || dotIdx === token.length - 1) return null;
    const payloadB64 = token.slice(0, dotIdx);
    const sigBytes = fromBase64Url(token.slice(dotIdx + 1));
    if (!sigBytes) return null;

    const dataBytes = encoder.encode(payloadB64);
    let matched = false;
    for (const secret of secrets) {
      const key = await getHmacKey(secret);
      const valid = await crypto.subtle.verify(
        "HMAC",
        key,
        sigBytes as BufferSource,
        dataBytes as BufferSource,
      );
      if (valid) {
        matched = true;
        break;
      }
    }
    if (!matched) return null;

    const payloadBytes = fromBase64Url(payloadB64);
    if (!payloadBytes) return null;
    try {
      const parsed = JSON.parse(decoder.decode(payloadBytes)) as SignedEnvelope<TData>;
      if (!parsed || typeof parsed !== "object" || !("d" in parsed)) {
        return null;
      }
      if (
        parsed.exp !== undefined &&
        (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp))
      ) {
        return null;
      }
      if (parsed.exp !== undefined && Math.floor(Date.now() / 1000) > parsed.exp) {
        return null;
      }
      return parsed.d;
    } catch {
      return null;
    }
  }

  return {
    sign,
    verify,
    async get(): Promise<TData | null> {
      const raw = cookieBridge.get(cookieName);
      if (!raw) return null;
      return verify(raw);
    },
    async set(data: TData): Promise<void> {
      const signed = await sign(data);
      const isSecure =
        config.secure ?? (sameSite === "None" ? true : (cookieBridge.isHttps?.() ?? false));
      cookieBridge.set(cookieName, signed, {
        path,
        maxAge,
        httpOnly,
        sameSite,
        secure: isSecure,
      });
    },
    clear(): void {
      cookieBridge.delete(cookieName, { path });
    },
  };
}
