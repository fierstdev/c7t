// @fierst/c7t/server — Hono Edge/Node Runtime, AsyncLocalStorage `req` Proxy, Cookies, & NDJSON RPCs

import { AsyncLocalStorage } from "node:async_hooks";
import { Hono, type Context as HonoContext, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import {
  renderToStream,
  renderToStringAsync,
  resolveIslandSrc,
  type DocumentOptions,
  type RevivalManifest,
} from "@fierst/blokd/ssr";
import { _comp, type ComponentFn, type View } from "@fierst/blokd";
import { _setDbContextReader, defineDb, type DbInstance, type DefineDbOptions } from "./db.ts";
import { _setRequestEnvReader } from "./env.ts";
import {
  _setServerHeadHook,
  applyHeadToState,
  renderCollectedHeadTags,
  type CollectedHeadState,
} from "./head.ts";
import { decodeMultipartRpcArgs } from "./multipart.ts";
import {
  HttpStatusError,
  RedirectSignal,
  ValidationError,
  createServerCall,
  isStandardSchema,
  validateSchema,
  type RpcWireResponse,
  type ServerCall,
  type StandardSchemaV1,
  type StreamWireFrame,
} from "./protocol.ts";
import { createReceiptCollector } from "./receipts.ts";
import {
  Outlet,
  buildApiRoutes,
  buildMatchedRouteView,
  buildRoutes,
  extractSpecialRoutes,
  matchNestedRoutes,
  type BuildRoutesOptions,
  type CompiledApiRoute,
  type CompiledRoute,
  type CsrMode,
  type RouteModuleEntry,
  type SpecialRoutes,
} from "./router.ts";
import { createSessionWithCookies, type SessionConfig, type SessionManager } from "./session.ts";

// =============================================================================
// 1. Augmentable Typed Request Context (`req` & `cookies` via AsyncLocalStorage)
// =============================================================================
// Augment `RequestContext` in user apps to type `req.user`, `req.session`, etc.!
export interface RequestContext {
  [key: string]: any;
}

export interface C7tRequest extends RequestContext {
  /** Underlying Hono Context (`c`) */
  readonly c: HonoContext;
  /** Web-Standard Request (`c.req.raw`) */
  readonly raw: Request;
  /** Request URL string */
  readonly url: string;
  /** HTTP method */
  readonly method: string;
  /** Request Headers */
  readonly headers: Headers;
  /** Platform bindings (e.g. Cloudflare Workers `c.env`) */
  readonly env: Record<string, unknown>;
  /** AbortSignal tied to client disconnect / stream cancellation */
  readonly signal: AbortSignal;
}

interface AlsStore {
  c: HonoContext;
  signal: AbortSignal;
  isPrerender: boolean;
  headState: CollectedHeadState;
  onHeadUpdate?: () => void;
}

const requestAls = new AsyncLocalStorage<AlsStore>();

_setServerHeadHook((config) => {
  const store = requestAls.getStore();
  if (!store) return false;
  applyHeadToState(store.headState, config);
  store.onHeadUpdate?.();
  return true;
});

_setRequestEnvReader(() => {
  const store = requestAls.getStore();
  return (store?.c.env as Record<string, unknown> | undefined) ?? undefined;
});

_setDbContextReader(() => {
  const store = requestAls.getStore();
  if (!store) return null;
  return {
    requestKey: store,
    requestEnv: (store.c.env as Record<string, unknown> | undefined) ?? undefined,
  };
});

export { defineDb, type DbInstance, type DefineDbOptions };

function requireStore(caller: string): AlsStore {
  const store = requestAls.getStore();
  if (!store) {
    throw new Error(`[c7t] \`${caller}\` was accessed outside an active HTTP/SSR request context.`);
  }
  return store;
}

function guardPrerenderDynamicAccess(store: AlsStore, apiName: string): void {
  if (store.isPrerender) {
    const pathname = new URL(store.c.req.url, "http://prerender.local").pathname;
    throw new Error(
      `[c7t SSG] Cannot call \`${apiName}\` while prerendering static route "${pathname}". ` +
        `Keep dynamic cookie/session access inside non-prerendered routes or RPC handlers.`,
    );
  }
}

export function runWithRequestContext<R>(
  c: HonoContext,
  fn: () => R,
  signal?: AbortSignal,
  onHeadUpdate?: () => void,
): R {
  const existing = requestAls.getStore();
  const isPrerender = existing?.isPrerender ?? c.req.header("x-c7t-prerender") === "1";
  const store: AlsStore = {
    c,
    signal: signal ?? existing?.signal ?? c.req.raw.signal,
    isPrerender,
    headState: existing?.headState ?? { meta: new Map() },
    onHeadUpdate: onHeadUpdate ?? existing?.onHeadUpdate,
  };
  return requestAls.run(store, fn);
}

/**
 * Ambient typed request proxy backed by `AsyncLocalStorage`.
 * Exposes `req.url`, `req.headers`, `req.method`, `req.env`, `req.c`, and any
 * middleware variables set via `c.set('user', ...)` directly as `req.user`!
 */
export const req: C7tRequest = new Proxy({} as C7tRequest, {
  get(_target, prop: string | symbol) {
    if (typeof prop === "symbol") return undefined;
    const { c, signal } = requireStore(`req.${prop}`);
    switch (prop) {
      case "c":
        return c;
      case "raw":
        return c.req.raw;
      case "url":
        return c.req.url;
      case "method":
        return c.req.method;
      case "headers":
        return c.req.raw.headers;
      case "env":
        return c.env ?? {};
      case "signal":
        return signal;
      default:
        return c.get(prop as never);
    }
  },
  set(_target, prop: string | symbol, value: unknown) {
    if (typeof prop === "symbol") return false;
    const { c } = requireStore(`req.${prop}`);
    c.set(prop as never, value as never);
    return true;
  },
});

export const cookies = {
  get(name: string): string | undefined {
    const store = requireStore("cookies.get");
    guardPrerenderDynamicAccess(store, "cookies.get");
    return getCookie(store.c, name);
  },
  set(name: string, value: string, options?: CookieOptions): void {
    const store = requireStore("cookies.set");
    guardPrerenderDynamicAccess(store, "cookies.set");
    setCookie(store.c, name, value, { path: "/", ...options });
  },
  delete(name: string, options?: CookieOptions): void {
    const store = requireStore("cookies.delete");
    guardPrerenderDynamicAccess(store, "cookies.delete");
    deleteCookie(store.c, name, { path: "/", ...options });
  },
};

export type { SessionConfig, SessionManager };

/**
 * Create a Web-Crypto (`HMAC-SHA256`) signed cookie session manager backed automatically
 * by `c7t`'s request-scoped `cookies` store. Supports zero-downtime key rotation via `secret: [current, old]`.
 */
export function createSession<TData extends Record<string, any> = Record<string, any>>(
  config: SessionConfig,
): SessionManager<TData> {
  return createSessionWithCookies<TData>(config, {
    get: (name) => cookies.get(name),
    set: (name, val, opts) => cookies.set(name, val, opts),
    delete: (name, opts) => cookies.delete(name, opts),
    isHttps: () => {
      const store = requestAls.getStore();
      return Boolean(store && store.c.req.url.startsWith("https://"));
    },
  });
}

// =============================================================================
// 2. Server RPC & Streaming Generator Registry
// =============================================================================
export interface RegisteredRpcEntry {
  readonly id: string;
  readonly isStream: boolean;
  readonly schema?: StandardSchemaV1;
  readonly handler: (...args: any[]) => any;
}

const rpcRegistry = new Map<string, RegisteredRpcEntry>();

export function getRegisteredRpc(id: string): RegisteredRpcEntry | undefined {
  return rpcRegistry.get(id);
}

export function clearRegisteredRpcs(): void {
  rpcRegistry.clear();
}

function isAsyncGeneratorFn(fn: (...args: any[]) => any): boolean {
  return fn?.constructor?.name === "AsyncGeneratorFunction";
}

function isAsyncIterable(val: unknown): val is AsyncGenerator<unknown, unknown, unknown> {
  return Boolean(
    val &&
    typeof val === "object" &&
    Symbol.asyncIterator in (val as object) &&
    typeof (val as any)[Symbol.asyncIterator] === "function",
  );
}

/**
 * Register a server function or `async function*` stream under a canonical ID
 * (invoked automatically by `@fierst/c7t/vite` on server builds, or manually in tests).
 */
export function registerServerFn(
  id: string,
  schemaOrFn: StandardSchemaV1 | ((...args: any[]) => any),
  maybeFn?: (...args: any[]) => any,
): (...args: any[]) => any {
  const hasSchema = isStandardSchema(schemaOrFn);
  const schema = hasSchema ? schemaOrFn : undefined;
  const rawFn = (hasSchema ? maybeFn : schemaOrFn) as (...args: any[]) => any;
  if (typeof rawFn !== "function") {
    throw new TypeError(`[c7t] Invalid server handler registered for "${id}".`);
  }

  const streamMode = isAsyncGeneratorFn(rawFn);

  rpcRegistry.set(id, {
    id,
    isStream: streamMode,
    schema,
    handler: rawFn,
  });

  if (streamMode) {
    return async function* (...args: any[]) {
      const finalArgs = schema ? [await validateSchema(schema, args[0])] : args;
      return yield* rawFn(...finalArgs);
    };
  }

  return (...args: any[]): ServerCall<any> =>
    createServerCall(id, args, async () => {
      const finalArgs = schema ? [await validateSchema(schema, args[0])] : args;
      return rawFn(...finalArgs);
    });
}

// =============================================================================
// 3. CSRF Protection + RPC / Cancellable NDJSON Streaming Execution
// =============================================================================
class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`RPC request body exceeded limit (${limit} bytes)`);
    this.name = "PayloadTooLargeError";
  }
}

class RpcTimeoutError extends Error {
  constructor(ms: number) {
    super(`RPC request timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

const DEFAULT_MAX_JSON_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_MULTIPART_BODY_BYTES = 10_485_760;

async function readBoundedBytes(reqRaw: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = reqRaw.headers.get("content-length");
  if (declaredLen !== null) {
    const num = Number(declaredLen);
    if (Number.isFinite(num) && num > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }
  const body = reqRaw.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function resolveRequestId(c: HonoContext): string {
  const raw = (c.req.header("x-request-id") ?? "").replace(/[^\w.-]/g, "").slice(0, 64);
  return raw || crypto.randomUUID();
}

function verifySameOriginCsrf(c: HonoContext, opts?: { requireOrigin?: boolean }): Response | null {
  const secFetchSite = c.req.header("sec-fetch-site");
  if (secFetchSite === "cross-site") {
    return c.json(
      {
        ok: false,
        error: { name: "ForbiddenError", message: "Cross-site RPC request blocked", status: 403 },
      } satisfies RpcWireResponse,
      403,
    );
  }

  const origin = c.req.header("origin");
  if (origin === "null") {
    return c.json(
      {
        ok: false,
        error: { name: "ForbiddenError", message: "Null Origin RPC blocked", status: 403 },
      } satisfies RpcWireResponse,
      403,
    );
  }
  if (origin) {
    const reqOrigin = new URL(c.req.url).origin;
    if (origin !== reqOrigin) {
      return c.json(
        {
          ok: false,
          error: {
            name: "ForbiddenError",
            message: `CSRF Origin mismatch: expected ${reqOrigin}, got ${origin}`,
            status: 403,
          },
        } satisfies RpcWireResponse,
        403,
      );
    }
  } else if (opts?.requireOrigin) {
    return c.json(
      {
        ok: false,
        error: {
          name: "ForbiddenError",
          message: "Missing Origin header on RPC request",
          status: 403,
        },
      } satisfies RpcWireResponse,
      403,
    );
  }

  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("text/plain")
  ) {
    return c.json(
      {
        ok: false,
        error: {
          name: "ForbiddenError",
          message: "Form Content-Type is not permitted on RPC endpoints",
          status: 403,
        },
      } satisfies RpcWireResponse,
      403,
    );
  }
  if (contentType.includes("multipart/form-data") && !origin && !c.req.header("x-c7t-rpc")) {
    return c.json(
      {
        ok: false,
        error: {
          name: "ForbiddenError",
          message: "Multipart RPC requires Origin or X-C7T-RPC header",
          status: 403,
        },
      } satisfies RpcWireResponse,
      403,
    );
  }

  return null;
}

function isProductionMode(): boolean {
  return typeof process !== "undefined" && process.env?.NODE_ENV === "production";
}

function serializeErrorToEnvelope(
  err: unknown,
  reqId?: string,
): {
  status: number;
  body: RpcWireResponse;
} {
  if (err instanceof RedirectSignal) {
    return {
      status: 200,
      body: { ok: false, redirect: { location: err.location, status: err.status } },
    };
  }
  if (err instanceof BodyTooLargeError) {
    return {
      status: 413,
      body: {
        ok: false,
        error: { name: "PayloadTooLargeError", message: err.message, status: 413 },
      },
    };
  }
  if (err instanceof RpcTimeoutError) {
    return {
      status: 504,
      body: {
        ok: false,
        error: { name: "TimeoutError", message: err.message, status: 504 },
      },
    };
  }
  if (err instanceof ValidationError) {
    return {
      status: 400,
      body: {
        ok: false,
        error: {
          name: "ValidationError",
          message: err.message,
          status: 400,
          issues: err.issues,
        },
      },
    };
  }
  if (err instanceof HttpStatusError) {
    return {
      status: err.status,
      body: {
        ok: false,
        error: {
          name: err.name,
          message: err.message,
          status: err.status,
          data: err.data,
        },
      },
    };
  }
  if (isProductionMode()) {
    console.error(`[c7t RPC error]${reqId ? ` [reqId=${reqId}]` : ""}`, err);
    return {
      status: 500,
      body: {
        ok: false,
        error: { name: "InternalServerError", message: "Internal Server Error", status: 500 },
      },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "ServerError";
  return {
    status: 500,
    body: {
      ok: false,
      error: { name, message, status: 500 },
    },
  };
}

interface RpcHandlerRuntimeOptions {
  maxJsonBodyBytes: number;
  maxMultipartBodyBytes: number;
  rpcTimeoutMs?: number;
  requireOrigin?: boolean;
}

async function handleRpcRequest(
  c: HonoContext,
  fnId: string,
  rpcOpts: RpcHandlerRuntimeOptions,
): Promise<Response> {
  const reqId = resolveRequestId(c);
  c.header("X-Request-Id", reqId);

  const csrfBlocked = verifySameOriginCsrf(c, { requireOrigin: rpcOpts.requireOrigin });
  if (csrfBlocked) return csrfBlocked;

  const entry = rpcRegistry.get(fnId);
  if (!entry) {
    return c.json(
      {
        ok: false,
        error: { name: "NotFoundError", message: `Unknown server RPC "${fnId}"`, status: 404 },
      } satisfies RpcWireResponse,
      404,
    );
  }

  let args: unknown[] = [];
  const contentType = c.req.header("content-type") ?? "";
  try {
    if (contentType.includes("multipart/form-data")) {
      const rawBytes = await readBoundedBytes(c.req.raw, rpcOpts.maxMultipartBodyBytes);
      const boundedReq = new Request(c.req.url, {
        method: "POST",
        headers: c.req.raw.headers,
        body: rawBytes as BodyInit,
      });
      const formData = await boundedReq.formData();
      args = decodeMultipartRpcArgs(formData);
    } else {
      const rawBytes = await readBoundedBytes(c.req.raw, rpcOpts.maxJsonBodyBytes);
      const text = new TextDecoder().decode(rawBytes);
      const body = JSON.parse(text) as { args?: unknown[] };
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("Invalid JSON RPC envelope");
      }
      if (Array.isArray(body.args)) args = body.args;
    }
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      const { status, body } = serializeErrorToEnvelope(err, reqId);
      return c.json(body, status as 413);
    }
    return c.json(
      {
        ok: false,
        error: { name: "BadRequestError", message: "Invalid RPC request body", status: 400 },
      } satisfies RpcWireResponse,
      400,
    );
  }

  // Validate input schema upfront so both normal & streaming RPCs return HTTP 400 cleanly
  if (entry.schema) {
    try {
      const validated = await validateSchema(entry.schema, args[0]);
      args = [validated];
    } catch (validationErr) {
      const { status, body } = serializeErrorToEnvelope(validationErr, reqId);
      return c.json(body, status as 400);
    }
  }

  // Cancellable NDJSON Server Streaming for `async function*` server generators
  if (entry.isStream) {
    const streamAbort = new AbortController();
    const onReqAbort = () => streamAbort.abort();
    if (c.req.raw.signal.aborted) {
      streamAbort.abort();
    } else {
      c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });
    }

    const encoder = new TextEncoder();
    let gen: AsyncGenerator<unknown, unknown, unknown> | null = null;
    let closed = false;

    const cleanupGenerator = async () => {
      if (closed) return;
      closed = true;
      streamAbort.abort();
      c.req.raw.signal.removeEventListener("abort", onReqAbort);
      if (gen && typeof gen.return === "function") {
        try {
          await runWithRequestContext(c, () => gen!.return(undefined), streamAbort.signal);
        } catch {
          // Ignore cleanup errors after client disconnect
        }
      }
    };

    const bodyStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const sendFrame = (frame: StreamWireFrame) => {
          if (closed || streamAbort.signal.aborted) return;
          controller.enqueue(encoder.encode(JSON.stringify(frame) + "\n"));
        };

        try {
          gen = runWithRequestContext(
            c,
            () => entry.handler(...args),
            streamAbort.signal,
          ) as AsyncGenerator<unknown, unknown, unknown>;

          if (!isAsyncIterable(gen)) {
            sendFrame({ type: "return", value: await Promise.resolve(gen as unknown) });
            closed = true;
            controller.close();
            return;
          }

          while (!streamAbort.signal.aborted) {
            const step = await runWithRequestContext(c, () => gen!.next(), streamAbort.signal);
            if (streamAbort.signal.aborted) break;
            if (step.done) {
              sendFrame({ type: "return", value: step.value });
              break;
            }
            sendFrame({ type: "yield", value: step.value });
          }

          if (!closed && !streamAbort.signal.aborted) {
            closed = true;
            c.req.raw.signal.removeEventListener("abort", onReqAbort);
            controller.close();
          }
        } catch (err) {
          if (!closed && !streamAbort.signal.aborted) {
            if (err instanceof RedirectSignal) {
              sendFrame({
                type: "error",
                name: "RedirectSignal",
                message: err.message,
                redirect: { location: err.location, status: err.status },
              });
            } else if (err instanceof ValidationError) {
              sendFrame({
                type: "error",
                name: "ValidationError",
                message: err.message,
                status: 400,
                issues: err.issues,
              });
            } else if (err instanceof HttpStatusError) {
              sendFrame({
                type: "error",
                name: err.name,
                message: err.message,
                status: err.status,
              });
            } else {
              if (isProductionMode()) {
                console.error(`[c7t stream error] [reqId=${reqId}]`, err);
                sendFrame({
                  type: "error",
                  name: "InternalServerError",
                  message: "Internal Server Error",
                  status: 500,
                });
              } else {
                sendFrame({
                  type: "error",
                  name: err instanceof Error ? err.name : "StreamError",
                  message: err instanceof Error ? err.message : String(err),
                  status: 500,
                });
              }
            }
            closed = true;
            c.req.raw.signal.removeEventListener("abort", onReqAbort);
            controller.close();
          }
        } finally {
          await cleanupGenerator();
        }
      },
      async cancel() {
        await cleanupGenerator();
      },
    });

    return new Response(bodyStream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Request-Id": reqId,
      },
    });
  }

  // Standard Request-Response RPC
  const timeoutMs = rpcOpts.rpcTimeoutMs;
  const timeoutAc = timeoutMs && timeoutMs > 0 ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const execSignal = timeoutAc
    ? AbortSignal.any([c.req.raw.signal, timeoutAc.signal])
    : c.req.raw.signal;

  try {
    const execPromise = Promise.resolve(
      runWithRequestContext(c, () => entry.handler(...args), execSignal),
    );
    const value =
      timeoutAc && timeoutMs
        ? await Promise.race([
            execPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                timeoutAc.abort();
                reject(new RpcTimeoutError(timeoutMs));
              }, timeoutMs);
            }),
          ])
        : await execPromise;
    if (value instanceof RedirectSignal || value instanceof HttpStatusError) {
      const { status, body } = serializeErrorToEnvelope(value, reqId);
      return c.json(body, status as 200, { "Cache-Control": "no-store" });
    }
    return c.json({ ok: true, value } satisfies RpcWireResponse, 200, {
      "Cache-Control": "no-store",
    });
  } catch (err) {
    const { status, body } = serializeErrorToEnvelope(err, reqId);
    return c.json(body, status as 200, { "Cache-Control": "no-store" });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// =============================================================================
// 4. `createServer()` — Full-Stack Hono Application Factory
// =============================================================================
export interface CreateServerOptions {
  /** Route module entries (`src/routes/**`) or precompiled routes */
  routes?: readonly RouteModuleEntry[] | readonly CompiledRoute[];
  /** Global middleware executed on BOTH SSR page requests and `/_c7t/rpc/:id` calls */
  middleware?: MiddlewareHandler | readonly MiddlewareHandler[];
  /** Direct escape hatch to register custom Hono webhooks, REST routes, or WebSockets */
  configure?: (app: Hono<any>) => void;
  /** Custom 404 component when no route matches (auto-populated from `src/routes/404.tsx` if present) */
  notFoundComponent?: ComponentFn<{ pathname: string }>;
  /** Root error boundary fallback component (auto-populated from `src/routes/error.tsx` if present) */
  errorComponent?: ComponentFn<{ error: unknown; reset: () => void }>;
  /** Stylesheet URLs injected as `<link rel="stylesheet">` in `<head>` for zero-FOUC SSR/SSG */
  styles?: readonly string[];
  /** Default `prerender` flag inherited by routes that don't specify `prerender` (default: `false`) */
  prerender?: boolean;
  /** Default `csr` mode inherited by routes that don't specify `csr` (default: `'auto'`) */
  csr?: CsrMode;
  /** Base RPC endpoint prefix (default: '/_c7t/rpc') */
  rpcBase?: string;
  /** Maximum JSON RPC body size in bytes (default: `1048576` = 1 MiB) */
  maxJsonBodyBytes?: number;
  /** Maximum multipart/form-data RPC body size in bytes (default: `10485760` = 10 MiB) */
  maxMultipartBodyBytes?: number;
  /** Maximum State Receipt payload size in bytes (default: `2097152` = 2 MiB) */
  maxReceiptBytes?: number;
  /** Optional per-RPC timeout in milliseconds (returns HTTP `504` on expiry) */
  rpcTimeoutMs?: number;
  /** CSRF policy options */
  csrf?: {
    /** Require a matching `Origin` header on all `POST /_c7t/rpc/*` requests */
    requireOrigin?: boolean;
  };
  /** Render mode: `'stream'` (default, fast TTFB) or `'string'` (buffered) */
  ssrMode?: "stream" | "string";
  /** Document shell options (title, head, manifest, importmap, CSP nonce, clientBootstrap) */
  document?: Omit<DocumentOptions, "receipts"> & {
    /** Client entry script URL to load `installC7t` (optional override) */
    clientEntryUrl?: string;
  };
  /** Production asset manifest */
  manifest?: RevivalManifest;
}

function isCompiledRouteArray(
  routes: readonly RouteModuleEntry[] | readonly CompiledRoute[],
): routes is readonly CompiledRoute[] {
  return routes.length === 0 || "regex" in routes[0];
}

const DEFAULT_DEV_MANIFEST: RevivalManifest = {
  "@fierst/blokd": "/@id/@fierst/blokd",
  "@fierst/blokd/revive": "/@id/@fierst/blokd/revive",
  "@fierst/c7t": "/@id/@fierst/c7t",
  "@fierst/c7t/client": "/@id/@fierst/c7t/client",
  "@fierst/c7t/router": "/@id/@fierst/c7t/router",
};

const API_SENTINEL = "x-c7t-api-miss";

function buildHonoApiSubApp(apiRoutes: readonly CompiledApiRoute[]): Hono<any> | null {
  if (apiRoutes.length === 0) return null;
  const sub = new Hono();
  for (const apiRoute of apiRoutes) {
    for (const [method, handler] of Object.entries(apiRoute.handlers)) {
      if (typeof handler !== "function") continue;
      sub.on(method, apiRoute.honoPath, (c) => handler(c));
    }
  }
  sub.notFound((c) => c.text("", 404, { [API_SENTINEL]: "1" }));
  return sub;
}

let defaultRegisteredRoutes: readonly CompiledRoute[] | null = null;
let defaultRegisteredApiApp: Hono<any> | null = null;
let defaultSpecialRoutes: SpecialRoutes | null = null;
let defaultClientRevivalUrl: string | null = null;
let defaultIslandsRevivalUrl: string | null = null;
let defaultProdManifest: RevivalManifest | null = null;
let defaultProdStyles: readonly string[] = [];
let defaultRouteDefaults: BuildRoutesOptions = {};

/** @internal Auto-populated by `@fierst/c7t/vite` from `virtual:c7t/routes` when `routes` is omitted in `createServer()`. */
export function _setDefaultRoutes(
  routes: readonly RouteModuleEntry[] | readonly CompiledRoute[] | null,
  clientRevivalUrl?: string | null,
  prodManifest?: RevivalManifest | null,
  prodStyles?: readonly string[] | null,
  routeDefaults?: BuildRoutesOptions | null,
  islandsRevivalUrl?: string | null,
): void {
  if (routeDefaults !== undefined) {
    defaultRouteDefaults = routeDefaults ?? {};
  }
  if (!routes) {
    defaultRegisteredRoutes = null;
    defaultRegisteredApiApp = null;
    defaultSpecialRoutes = null;
  } else if (isCompiledRouteArray(routes)) {
    defaultRegisteredRoutes = routes;
    defaultRegisteredApiApp = null;
    defaultSpecialRoutes = null;
  } else {
    defaultRegisteredRoutes = buildRoutes(routes, defaultRouteDefaults);
    defaultRegisteredApiApp = buildHonoApiSubApp(buildApiRoutes(routes));
    defaultSpecialRoutes = extractSpecialRoutes(routes);
  }
  if (clientRevivalUrl !== undefined) {
    defaultClientRevivalUrl = clientRevivalUrl;
  }
  if (islandsRevivalUrl !== undefined) {
    defaultIslandsRevivalUrl = islandsRevivalUrl;
  }
  if (prodManifest !== undefined) {
    defaultProdManifest = prodManifest;
  }
  if (prodStyles !== undefined) {
    defaultProdStyles = prodStyles ?? [];
  }
}

function escapeTitleHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderStylesheetLinks(styles: readonly string[]): string {
  if (styles.length === 0) return "";
  const seen = new Set<string>();
  let out = "";
  for (const href of styles) {
    if (!href || seen.has(href)) continue;
    seen.add(href);
    out += `<link rel="stylesheet" href="${escapeTitleHtml(href)}" />`;
  }
  return out;
}

export function createServer(options: CreateServerOptions = {}): Hono<any> {
  const app = new Hono();
  const rpcBase = (options.rpcBase ?? "/_c7t/rpc").replace(/\/$/, "");
  const ssrMode = options.ssrMode ?? "stream";

  const mergedDefaults: BuildRoutesOptions = {
    prerender: options.prerender ?? defaultRouteDefaults.prerender,
    csr: options.csr ?? defaultRouteDefaults.csr,
  };

  const explicitRoutes: readonly CompiledRoute[] | null = options.routes
    ? isCompiledRouteArray(options.routes)
      ? options.routes
      : buildRoutes(options.routes, mergedDefaults)
    : null;

  const explicitApiApp: Hono<any> | null =
    options.routes && !isCompiledRouteArray(options.routes)
      ? buildHonoApiSubApp(buildApiRoutes(options.routes))
      : null;

  const explicitSpecialRoutes: SpecialRoutes | null =
    options.routes && !isCompiledRouteArray(options.routes)
      ? extractSpecialRoutes(options.routes)
      : null;

  // 1. Wrap every request in AsyncLocalStorage so `req`, `cookies`, `createSession()`, & `head()` work everywhere
  app.use("*", (c, next) => runWithRequestContext(c, () => next()));

  // 2. Apply user middleware identically across SSR routes, file-system API routes, and `/_c7t/rpc/*`
  if (options.middleware) {
    const list = Array.isArray(options.middleware) ? options.middleware : [options.middleware];
    for (const mw of list) {
      app.use("*", mw);
    }
  }

  const rpcRuntimeOpts: RpcHandlerRuntimeOptions = {
    maxJsonBodyBytes: options.maxJsonBodyBytes ?? DEFAULT_MAX_JSON_BODY_BYTES,
    maxMultipartBodyBytes: options.maxMultipartBodyBytes ?? DEFAULT_MAX_MULTIPART_BODY_BYTES,
    rpcTimeoutMs: options.rpcTimeoutMs,
    requireOrigin: options.csrf?.requireOrigin,
  };

  // 3. Mount RPC & Cancellable NDJSON Streaming Endpoint (POST only -> 405 on other methods)
  app.all(`${rpcBase}/:fnId`, (c) => {
    if (c.req.method !== "POST") {
      return c.json(
        {
          ok: false,
          error: {
            name: "MethodNotAllowedError",
            message: "RPC endpoints require HTTP POST",
            status: 405,
          },
        } satisfies RpcWireResponse,
        405,
        { Allow: "POST" },
      );
    }
    const fnId = decodeURIComponent(c.req.param("fnId"));
    return handleRpcRequest(c, fnId, rpcRuntimeOpts);
  });

  // 4. Allow user escape-hatch routes (Stripe webhooks, custom APIs, health checks)
  options.configure?.(app);

  // 5. Dispatch File-System HTTP Endpoints (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`)
  app.all("*", async (c, next) => {
    const apiApp = explicitRoutes !== null ? explicitApiApp : defaultRegisteredApiApp;
    if (!apiApp) return next();
    const res = await runWithRequestContext(c, () => apiApp.fetch(c.req.raw, c.env));
    if (res.headers.get(API_SENTINEL) === "1") {
      return next();
    }
    // Forward any cookies/headers attached via `cookies.set()` / `session.set()` on the outer Hono context
    if (c.res) {
      const mergedHeaders = new Headers(res.headers);
      c.res.headers.forEach((val, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        if (!mergedHeaders.has(key)) mergedHeaders.set(key, val);
      });
      const setCookies =
        typeof c.res.headers.getSetCookie === "function" ? c.res.headers.getSetCookie() : [];
      for (const sc of setCookies) {
        mergedHeaders.append("Set-Cookie", sc);
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: mergedHeaders,
      });
    }
    return res;
  });

  // 6. Mount Nested SSR Route Handler (supports both explicit `options.routes` and Vite auto-discovered routes)
  app.get("*", async (c) => {
    const compiledRoutes = explicitRoutes ?? defaultRegisteredRoutes ?? [];
    const specialRoutes = explicitRoutes !== null ? explicitSpecialRoutes : defaultSpecialRoutes;
    const notFoundComp = options.notFoundComponent ?? specialRoutes?.notFound;
    const errorComp = options.errorComponent ?? specialRoutes?.error;

    // Collect production + dev stylesheet `<link>` tags for zero-FOUC first paint
    let devStyles: string[] = [];
    let devViteClientScript = "";
    if (!isProductionMode()) {
      const devStyleHeader = c.req.header("x-c7t-dev-styles");
      if (devStyleHeader) {
        try {
          const parsedStyles = JSON.parse(devStyleHeader);
          if (Array.isArray(parsedStyles)) devStyles = parsedStyles;
        } catch {
          // Ignore malformed dev header
        }
      }
      const devViteClientHref = c.req.header("x-c7t-dev-vite-client");
      if (devViteClientHref) {
        devViteClientScript = `<script type="module" src="${escapeTitleHtml(devViteClientHref)}"></script>`;
      }
    }
    const styleLinks = renderStylesheetLinks([
      ...(options.styles ?? defaultProdStyles),
      ...devStyles,
    ]);
    const baseHead = devViteClientScript + styleLinks + (options.document?.head ?? "");

    const renderCustom404 = async (): Promise<Response> => {
      const parsed = new URL(c.req.url, "http://c7t.local");
      const leaf = _comp(notFoundComp!, { pathname: parsed.pathname });
      const view404 =
        !options.notFoundComponent && specialRoutes?.rootLayout
          ? _comp(specialRoutes.rootLayout, {
              pathname: parsed.pathname,
              params: {},
              search: parsed.searchParams,
              children: _comp(Outlet, { depth: 0, children: leaf }),
            })
          : leaf;
      let customTitle = options.document?.title ?? "404 — Not Found";
      let renderedMeta = "";
      const sync404Head = () => {
        const store = requestAls.getStore();
        if (!store) return;
        if (store.headState.title !== undefined) customTitle = store.headState.title;
        renderedMeta = renderCollectedHeadTags(store.headState);
      };
      const bodyHtml = await runWithRequestContext(
        c,
        () => renderToStringAsync(view404, { revive: false }),
        undefined,
        sync404Head,
      );
      sync404Head();
      const lang = options.document?.lang ?? "en";
      const doc404 =
        `<!doctype html><html lang="${lang}"><head><meta charset="utf-8" />` +
        `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
        `<title>${escapeTitleHtml(customTitle)}</title>${baseHead}${renderedMeta}</head>` +
        `<body><div id="app">${bodyHtml}</div></body></html>`;
      return c.html(doc404, 404);
    };

    if (compiledRoutes.length === 0 && !notFoundComp) {
      return c.text("Not Found", 404);
    }

    const match = matchNestedRoutes(compiledRoutes, c.req.url);
    if (!match) {
      if (notFoundComp) {
        return renderCustom404();
      }
      return c.text("Not Found", 404);
    }

    const receipts = createReceiptCollector({ maxBytes: options.maxReceiptBytes });
    const devManifest: RevivalManifest = {
      ...DEFAULT_DEV_MANIFEST,
      ...(defaultClientRevivalUrl ? { "@fierst/c7t/client-entry": defaultClientRevivalUrl } : {}),
      ...(defaultIslandsRevivalUrl
        ? { "@fierst/c7t/islands-entry": defaultIslandsRevivalUrl }
        : {}),
    };

    const activeManifest =
      options.manifest ?? options.document?.manifest ?? defaultProdManifest ?? devManifest;

    const extraClientScript =
      match.csr !== false && options.document?.clientEntryUrl
        ? `<script type="module" src="${options.document.clientEntryUrl}"></script>`
        : "";

    const resolvedRevive: boolean | "auto" =
      match.csr === false
        ? false
        : options.document?.revive !== undefined
          ? options.document.revive
          : match.csr === true || Boolean(options.document?.clientEntryUrl)
            ? true
            : "auto";

    const preferredLoaderKey =
      match.csr === "islands" ? "@fierst/c7t/islands-entry" : "@fierst/c7t/client-entry";
    const resolvedRevivalUrl =
      options.document?.revivalUrl ??
      (preferredLoaderKey in activeManifest
        ? resolveIslandSrc(preferredLoaderKey, activeManifest, options.document?.base)
        : resolveIslandSrc("@fierst/blokd/revive", activeManifest, options.document?.base));

    const docOpts: DocumentOptions = {
      ...options.document,
      revive: resolvedRevive,
      revivalUrl: resolvedRevivalUrl,
      head: baseHead + extraClientScript,
      manifest: activeManifest,
      receipts,
    };

    const syncCollectedHead = () => {
      const store = requestAls.getStore();
      if (!store) return;
      if (store.headState.title !== undefined) {
        docOpts.title = store.headState.title;
      }
      const renderedMeta = renderCollectedHeadTags(store.headState);
      docOpts.head = baseHead + renderedMeta + extraClientScript;
    };

    const rootView: View = buildMatchedRouteView(match, 0, errorComp);

    if (ssrMode === "string") {
      try {
        const bodyHtml = await runWithRequestContext(
          c,
          () =>
            renderToStringAsync(rootView, {
              revive: docOpts.revive !== false,
              manifest: docOpts.manifest,
              base: docOpts.base,
              receipts,
            }),
          undefined,
          syncCollectedHead,
        );
        syncCollectedHead();
        const receiptScript = receipts.emitInitialScript?.(docOpts.nonce) ?? "";
        const shouldEmitLoader =
          docOpts.revive === true ||
          (docOpts.revive === "auto" && bodyHtml.includes("<blokd-island"));
        let loaderScript = "";
        if (shouldEmitLoader) {
          const runtimeTarget =
            docOpts.runtimeUrl ?? resolveIslandSrc("@fierst/blokd", activeManifest, docOpts.base);
          const nonceAttr = docOpts.nonce ? ` nonce="${escapeTitleHtml(docOpts.nonce)}"` : "";
          const safeLoader = JSON.stringify(resolvedRevivalUrl).replace(/</g, "\\u003c");
          const safeRuntime = JSON.stringify(runtimeTarget).replace(/</g, "\\u003c");
          loaderScript = `<script type="module"${nonceAttr}>import{installRevival}from${safeLoader};installRevival(${safeRuntime});</script>`;
        }
        const title = escapeTitleHtml(docOpts.title ?? "c7t");
        const lang = docOpts.lang ?? "en";
        const fullHtml =
          `<!doctype html><html lang="${lang}"><head><meta charset="utf-8" />` +
          `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
          `<title>${title}</title>${docOpts.head ?? ""}</head>` +
          `<body><div id="app">${bodyHtml}</div>${receiptScript}${loaderScript}</body></html>`;
        return c.html(fullHtml, 200);
      } catch (err) {
        if (err instanceof RedirectSignal) {
          return c.redirect(err.location, err.status);
        }
        if (err instanceof HttpStatusError) {
          if (err.status === 404 && notFoundComp) return renderCustom404();
          return c.text(err.message, err.status as 404);
        }
        throw err;
      }
    }

    // Streaming SSR mode: pull first chunk before returning HTTP 200 so pre-shell `redirect()` / `notFound()`
    // produce genuine HTTP 302 / 404 status codes and inline `head()` tags flush inside `<head>`!
    try {
      const stream = runWithRequestContext(
        c,
        () => renderToStream(rootView, docOpts),
        undefined,
        syncCollectedHead,
      );
      const reader = stream.getReader();
      const firstChunk = await reader.read();
      const passthrough = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (!firstChunk.done && firstChunk.value) {
            controller.enqueue(firstChunk.value);
          }
          if (firstChunk.done) {
            controller.close();
            return;
          }
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) {
                controller.close();
                break;
              }
              if (next.value) controller.enqueue(next.value);
            }
          } catch (streamErr) {
            controller.error(streamErr);
          }
        },
        cancel() {
          void reader.cancel();
        },
      });

      c.header("Content-Type", "text/html; charset=utf-8");
      return c.body(passthrough, 200);
    } catch (err) {
      if (err instanceof RedirectSignal) {
        return c.redirect(err.location, err.status);
      }
      if (err instanceof HttpStatusError) {
        if (err.status === 404 && notFoundComp) return renderCustom404();
        return c.text(err.message, err.status as 404);
      }
      throw err;
    }
  });

  return app;
}
