// @fierst/c7t/server — Hono Edge/Node Runtime, AsyncLocalStorage `req` Proxy, Cookies, & NDJSON RPCs

import { AsyncLocalStorage } from "node:async_hooks";
import { Hono, type Context as HonoContext, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { CookieOptions } from "hono/utils/cookie";
import {
  renderToStream,
  renderToStringAsync,
  type DocumentOptions,
  type RevivalManifest,
} from "@fierst/blokd/ssr";
import { _comp, type ComponentFn, type View } from "@fierst/blokd";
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
  buildMatchedRouteView,
  buildRoutes,
  matchNestedRoutes,
  type CompiledRoute,
  type RouteModuleEntry,
} from "./router.ts";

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
}

const requestAls = new AsyncLocalStorage<AlsStore>();

function requireStore(caller: string): AlsStore {
  const store = requestAls.getStore();
  if (!store) {
    throw new Error(`[c7t] \`${caller}\` was accessed outside an active HTTP/SSR request context.`);
  }
  return store;
}

export function runWithRequestContext<R>(c: HonoContext, fn: () => R, signal?: AbortSignal): R {
  return requestAls.run({ c, signal: signal ?? c.req.raw.signal }, fn);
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
    const { c } = requireStore("cookies.get");
    return getCookie(c, name);
  },
  set(name: string, value: string, options?: CookieOptions): void {
    const { c } = requireStore("cookies.set");
    setCookie(c, name, value, { path: "/", ...options });
  },
  delete(name: string, options?: CookieOptions): void {
    const { c } = requireStore("cookies.delete");
    deleteCookie(c, name, { path: "/", ...options });
  },
};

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
// 3. CSRF Protection + RPC / NDJSON Streaming Execution
// =============================================================================
function verifySameOriginCsrf(c: HonoContext): Response | null {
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
  if (origin && origin !== "null") {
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
  } else if (origin === "null") {
    return c.json(
      {
        ok: false,
        error: { name: "ForbiddenError", message: "Null Origin RPC blocked", status: 403 },
      } satisfies RpcWireResponse,
      403,
    );
  }

  return null;
}

function serializeErrorToEnvelope(err: unknown): {
  status: number;
  body: RpcWireResponse;
} {
  if (err instanceof RedirectSignal) {
    return {
      status: 200,
      body: { ok: false, redirect: { location: err.location, status: err.status } },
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

async function handleRpcRequest(c: HonoContext, fnId: string): Promise<Response> {
  const csrfBlocked = verifySameOriginCsrf(c);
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
  try {
    const body = (await c.req.json()) as { args?: unknown[] };
    if (Array.isArray(body?.args)) args = body.args;
  } catch {
    return c.json(
      {
        ok: false,
        error: { name: "BadRequestError", message: "Invalid JSON RPC body", status: 400 },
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
      const { status, body } = serializeErrorToEnvelope(validationErr);
      return c.json(body, status as 400);
    }
  }

  // Bidirectional NDJSON Streaming for `async function*` server generators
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
              sendFrame({
                type: "error",
                name: err instanceof Error ? err.name : "StreamError",
                message: err instanceof Error ? err.message : String(err),
                status: 500,
              });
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
      },
    });
  }

  // Standard Request-Response RPC
  try {
    const value = await runWithRequestContext(c, () => entry.handler(...args));
    return c.json({ ok: true, value } satisfies RpcWireResponse, 200);
  } catch (err) {
    const { status, body } = serializeErrorToEnvelope(err);
    return c.json(body, status as 200);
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
  /** Custom 404 component when no route matches */
  notFoundComponent?: ComponentFn<{ pathname: string }>;
  /** Base RPC endpoint prefix (default: '/_c7t/rpc') */
  rpcBase?: string;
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

export function createServer(options: CreateServerOptions = {}): Hono<any> {
  const app = new Hono();
  const rpcBase = (options.rpcBase ?? "/_c7t/rpc").replace(/\/$/, "");
  const ssrMode = options.ssrMode ?? "stream";

  const compiledRoutes: readonly CompiledRoute[] = options.routes
    ? isCompiledRouteArray(options.routes)
      ? options.routes
      : buildRoutes(options.routes)
    : [];

  // 1. Wrap every request in AsyncLocalStorage so `req` & `cookies` work in middleware, SSR, & RPCs
  app.use("*", (c, next) => runWithRequestContext(c, () => next()));

  // 2. Apply user middleware identically across SSR routes and `/_c7t/rpc/*`
  if (options.middleware) {
    const list = Array.isArray(options.middleware) ? options.middleware : [options.middleware];
    for (const mw of list) {
      app.use("*", mw);
    }
  }

  // 3. Mount RPC & NDJSON Streaming Endpoint
  app.post(`${rpcBase}/:fnId`, (c) => {
    const fnId = decodeURIComponent(c.req.param("fnId"));
    return handleRpcRequest(c, fnId);
  });

  // 4. Allow user escape-hatch routes (Stripe webhooks, custom APIs, health checks)
  options.configure?.(app);

  // 5. Mount Nested SSR Route Handler
  if (compiledRoutes.length > 0) {
    app.get("*", async (c) => {
      const match = matchNestedRoutes(compiledRoutes, c.req.url);
      if (!match) {
        if (options.notFoundComponent) {
          const parsed = new URL(c.req.url, "http://c7t.local");
          const html = await renderToStringAsync(
            _comp(options.notFoundComponent, { pathname: parsed.pathname }),
            { revive: false },
          );
          return c.html(html, 404);
        }
        return c.text("Not Found", 404);
      }

      const receipts = createReceiptCollector();
      const docOpts: DocumentOptions = {
        ...options.document,
        manifest: options.manifest ?? options.document?.manifest ?? DEFAULT_DEV_MANIFEST,
        receipts,
      };
      if (options.document?.clientEntryUrl) {
        const extraModule = `<script type="module" src="${options.document.clientEntryUrl}"></script>`;
        docOpts.head = (docOpts.head ?? "") + extraModule;
        docOpts.revive = true;
      }

      const rootView: View = buildMatchedRouteView(match);

      if (ssrMode === "string") {
        try {
          const bodyHtml = await runWithRequestContext(c, () =>
            renderToStringAsync(rootView, {
              revive: docOpts.revive ?? true,
              manifest: docOpts.manifest,
              base: docOpts.base,
              receipts,
            }),
          );
          const receiptScript = receipts.emitInitialScript?.(docOpts.nonce) ?? "";
          const title = docOpts.title ?? "c7t";
          const lang = docOpts.lang ?? "en";
          const fullHtml =
            `<!doctype html><html lang="${lang}"><head><meta charset="utf-8" />` +
            `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
            `<title>${title}</title>${docOpts.head ?? ""}</head>` +
            `<body><div id="app">${bodyHtml}</div>${receiptScript}</body></html>`;
          return c.html(fullHtml, 200);
        } catch (err) {
          if (err instanceof RedirectSignal) {
            return c.redirect(err.location, err.status);
          }
          if (err instanceof HttpStatusError) {
            return c.text(err.message, err.status as 404);
          }
          throw err;
        }
      }

      // Streaming SSR mode: pull first chunk before returning HTTP 200 so pre-shell `redirect()` / `notFound()`
      // produce genuine HTTP 302 / 404 status codes!
      try {
        const stream = runWithRequestContext(c, () => renderToStream(rootView, docOpts));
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
          return c.text(err.message, err.status as 404);
        }
        throw err;
      }
    });
  }

  return app;
}
