# `@fierst/c7t` API Reference

`@fierst/c7t` is an ESM-first TypeScript package requiring **Node.js >= 20.19.0** (or Bun / Cloudflare `workerd` with `nodejs_als`) and `@fierst/blokd >= 1.3.0`.

---

## 1. Isomorphic Core (`@fierst/c7t`)

Safe to import in any `.tsx` or `.ts` module (SSR, SSG, and Browser):

| Export                                                                                       | Signature & Behavior                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server(fn)` / `server(Schema, fn)`                                                          | Wrap an `async (...args) => T` function into a dual-protocol `ServerCall<T>` (`yield*` + `await`), or wrap an `async function* (...args)` into an NDJSON streaming generator (`for await`). Optional first argument validates `args[0]` via Standard Schema v1 (Valibot, Zod, ArkType). |
| `all([...calls])`                                                                            | Execute a tuple or array of `ServerCall` / `STEP` generators concurrently (`Promise.all` on SSR/client mount, 0-tick replay on revival) and return their typed tuple `[A, B, ...]`.                                                                                                     |
| `head(config)`                                                                               | `{ title?, description?, canonical?, meta?: Record<string, string \| null \| undefined> \| HeadMetaTag[] }`. Merges outer-to-inner into `<head>` on SSR and updates `document` head tags uniquely in-place on client navigation.                                                        |
| `searchParam(key, defaultValue, opts?)`                                                      | Returns a Blokd `Signal<T>` (`string \| number \| boolean`) synced with URL query parameter `key` and automatically cleaned up when its owning component unmounts. Options: `{ replace?: boolean }` (default `true`).                                                                   |
| `defineEnv({ server, public, runtimeEnv? })`                                                 | Validate environment variables via Standard Schema v1 across Cloudflare `req.env`, `process.env`, and `import.meta.env`. Accessing a `server` key in the browser throws immediately.                                                                                                    |
| `redirect(location, status?)`                                                                | Construct a `RedirectSignal` (`301 \| 302 \| 303 \| 307 \| 308`, default `302`). Throw inside SSR routes or `server()` handlers (`throw redirect("/login")`).                                                                                                                           |
| `notFound(msg?)`, `unauthorized(msg?)`, `forbidden(msg?)`, `httpError(status, msg?, data?)`  | Construct an `HttpStatusError` (`404`, `401`, `403`, or custom HTTP status). `throw notFound()` on SSR renders `src/routes/404.tsx` with HTTP `404`.                                                                                                                                    |
| `ValidationError`                                                                            | Thrown when Standard Schema validation fails (`status = 400`, `issues`, and lazy `err.fields: Record<string, string>` dot-path map).                                                                                                                                                    |
| `RouteProps<Path>`                                                                           | `{ params: ExtractRouteParams<Path>, search: URLSearchParams, pathname: string, children?: View }`. Infers `[id]` and `[...slug]` params from template-literal route paths.                                                                                                             |
| `useRoute()`, `navigate(to, opts?)`                                                          | Read `{ pathname, search, params }` in any descendant component, or trigger client-side navigation programmatically (`{ replace?, transition? }`).                                                                                                                                      |
| `buildRoutes(entries)`, `buildApiRoutes(entries)`, `extractSpecialRoutes(entries)`, `Outlet` | Low-level route compilation helpers used by `virtual:c7t/routes` and custom programmatic servers.                                                                                                                                                                                       |

---

## 2. Server Runtime (`@fierst/c7t/server`)

Server-only module (importing runtime bindings outside `server(...)` in client code is blocked at build time):

| Export                                       | Signature & Behavior                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createServer(options?)`                     | Returns a `Hono` app configured with `AsyncLocalStorage` request scoping, user `middleware`, `POST /_c7t/rpc/:fnId` (CSRF + validation + NDJSON stream cancellation), file-system API routes, zero-FOUC CSS `<link>` injection, `404.tsx` / `error.tsx`, and streaming SSR (`ssrMode: "stream" \| "string"`). |
| `req`                                        | Ambient `C7tRequest` proxy (`req.url`, `req.method`, `req.headers`, `req.raw`, `req.env`, `req.signal`, `req.c`, plus augmented `RequestContext` fields).                                                                                                                                                     |
| `cookies`                                    | `{ get(name), set(name, value, options?), delete(name, options?) }`. Throws a build-time guardrail error if accessed while prerendering a static SSG route.                                                                                                                                                   |
| `createSession<T>(config)`                   | Web-Crypto (`HMAC-SHA256`) signed `httpOnly` cookie session manager: `{ get(), set(data), clear() }`. Supports secret rotation via `secret: [currentKey, oldKey]`.                                                                                                                                            |
| `defineDb(factory, options?)`                | Lazy, ORM-agnostic database proxy (`scope?: "auto" \| "singleton" \| "request"`). Reuses singletons on Node/Bun (`process.env`) and isolates per-request bindings on Cloudflare Workers (`req.env.DB`). Exposes `db.$client` for raw instance access.                                                         |
| `runWithRequestContext(c, fn, signal?)`      | Run arbitrary async work inside `c7t`'s Hono `AsyncLocalStorage` context.                                                                                                                                                                                                                                     |
| `registerServerFn(id, schemaOrFn, maybeFn?)` | Low-level RPC registration helper emitted by `@fierst/c7t/vite`.                                                                                                                                                                                                                                              |

### `CreateServerOptions`

- `routes?: readonly RouteModuleEntry[] | readonly CompiledRoute[]` — Defaults to auto-discovered `src/routes/**` when built with `@fierst/c7t/vite`.
- `middleware?: MiddlewareHandler | readonly MiddlewareHandler[]` — Runs identically on SSR page loads, file-system API routes, and `/_c7t/rpc/*`.
- `configure?: (app: Hono) => void` — Escape hatch to mount custom Hono routes or sub-apps.
- `notFoundComponent?: ComponentFn<{ pathname: string }>` — Overrides `src/routes/404.tsx`.
- `errorComponent?: ComponentFn<{ error: unknown; reset: () => void }>` — Overrides `src/routes/error.tsx`.
- `styles?: readonly string[]` — Additional stylesheet hrefs injected into `<head>`.
- `ssrMode?: "stream" | "string"` — Defaults to `"stream"`.
- `rpcBase?: string` — Defaults to `"/_c7t/rpc"` (accepts `POST` only; returns `405` on other methods).
- `maxJsonBodyBytes?: number` / `maxMultipartBodyBytes?: number` — RPC body caps returning `413` (`1 MiB` / `10 MiB` defaults).
- `maxReceiptBytes?: number` — Maximum State Receipt payload size (`2 MiB` default).
- `rpcTimeoutMs?: number` — Optional per-RPC timeout returning `504`.
- `csrf?: { requireOrigin?: boolean }` — Require a matching `Origin` header on all RPC requests.
- `document?: Omit<DocumentOptions, "receipts"> & { clientEntryUrl?: string }` — Customize `lang`, `title`, `head`, `nonce` (CSP), `importmap`, or `revive` (`true | false | "auto"`).
- `manifest?: RevivalManifest` — Explicit production asset manifest override.

---

## 3. Client Runtime (`@fierst/c7t/client`)

| Export                    | Signature & Behavior                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installC7t(options?)`    | Installs the `$ref` State Receipt decoder, Blokd lazy island revival, and persistent nested `<c7t-outlet>` client router. Called automatically by `virtual:c7t/client-entry`. |
| `configureClient(config)` | Configure `{ rpcBase?, fetch? }` on the client.                                                                                                                               |
| `createRpcStub(fnId)`     | Low-level dual-protocol RPC stub factory emitted by `@fierst/c7t/vite`. Automatically switches to `multipart/form-data` when arguments contain `File`, `Blob`, or `FormData`. |
| `createStreamStub(fnId)`  | Low-level NDJSON `AsyncGenerator` stub factory with owner auto-refresh and `AbortController` teardown.                                                                        |

---

## 4. Vite+ Compiler, Build Pipeline, & CLI (`@fierst/c7t/vite` & `c7t`)

| Export / Command                                                         | Description                                                                                                                                                                   |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `c7t(options?)`                                                          | Default & named Vite+ plugin (`routesDir`, `serverEntry`, `hashIds`, `adapter`, `prerender?: boolean \| "marked" \| "all"`, `csr?: "auto" \| "islands" \| boolean`, `blokd`). |
| `buildApp(options?)`                                                     | Programmatic 3-stage production builder (`{ root?, adapter?, prerender?, logLevel? }`) returning `BuildAppResult`.                                                            |
| `compileC7tModule(code, opts)`                                           | Low-level Oxc AST transform for `*.server.ts` and colocated `server()` / `prerender` stripping.                                                                               |
| `c7t <dir> [--db=sqlite\|postgres\|d1] [--install]` / `c7t create <dir>` | Scaffold a new `c7t` starter project (with optional `--install` dependency install and Drizzle + `drizzle-valibot` database setup). Supports `--version` and `--help`.        |
| `c7t build [--adapter=<t>] [--prerender=all\|marked\|false]`             | Run Client -> SSR -> SSG + Adapter build pipeline.                                                                                                                            |
| `c7t start [--port=3000]`                                                | Boot `dist/server/start.mjs` in production mode.                                                                                                                              |

---

## 5. Static Site Generation & Deployment Adapters

| Subpath                  | Exports                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `@fierst/c7t/ssg`        | `prerenderApp(options)` (`mode: "marked" \| "all"`, `crawl`, `entries`, `onBrokenLink`), `getSidecarPathname(path)` |
| `@fierst/c7t/node`       | `serveNode(app, opts?)`, `createNodeHandler(app, opts?)`, `nodeAdapter(opts?)`                                      |
| `@fierst/c7t/cloudflare` | `cloudflareAdapter(app, opts?)`, `cloudflarePreset(opts?)`                                                          |
| `@fierst/c7t/vercel`     | `buildVercelOutput(opts?)`, `vercelAdapter(opts?)` (Vercel Build Output API v3)                                     |
| `@fierst/c7t/bun`        | `serveBun(app, opts?)`, `createBunFetchHandler(app, opts?)`, `bunAdapter(opts?)`                                    |
| `@fierst/c7t/static`     | `buildStaticSite(opts)`, `staticAdapter(opts?)`                                                                     |

---

## 6. Route Module Exports Reference (`src/routes/**`)

| Export in Route File                                                                 | Purpose                                                                                                                                        |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `export default function* Page(props)`                                               | UI page or layout component (`function`, `function*`, or `async function*`).                                                                   |
| `export const prerender = true \| false \| (() => [...])`                            | Prerender route (or layout subtree) to static HTML + `__c7t.json` sidecar, or pass `false` to opt a route out of global `prerender: true`.     |
| `export const csr = "auto" \| "islands" \| true \| false`                            | Client JS mode (cascades from `c7t()` config -> `layout.tsx` -> page; defaults to `"auto"`, emitting 0 `<script>` tags when 0 islands render). |
| `export async function GET(c)` (`POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) | Raw Hono HTTP endpoint handler at the route's URL pattern.                                                                                     |

---

## 7. Troubleshooting & Diagnostics

| Symptom                                                                                           | Cause & Resolution                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[c7t] "..." references server-only import(s) (cookies) from "@fierst/c7t/server" in client code` | `cookies` or `req` was referenced in JSX or component setup outside a `server(...)` block. Move the access inside `server(async () => { ... })` and call `yield* fn()`.                                                |
| `[c7t SSG] Cannot call cookies.get while prerendering static route`                               | A route marked `prerender = true` (or crawled under `prerender: "all"`) read request cookies/sessions at build time. Remove `prerender` from personalized routes or move user state to a client RPC after interaction. |
| `[Blokd] Receipt step mismatch` warning in dev console                                            | Conditional logic (`typeof window`, `Math.random()`) changed the order of `yield*` `server()` calls between SSR and client revival. Keep `yield*` calls deterministic across server and client.                        |
| Cross-origin `POST /_c7t/rpc/*` returns `403 Forbidden`                                           | `c7t`'s CSRF guard blocks cross-site RPCs when `Origin` mismatches. For third-party webhooks or public CORS APIs, export a file-system `POST(c)` handler (`src/routes/api/webhook.ts`) instead of an internal RPC.     |
| Unexpected server error shows `"Internal Server Error"` in prod                                   | `NODE_ENV="production"` masks unhandled `500` errors on the wire for security. Inspect server logs (`[c7t RPC error]`) or throw `httpError(422, "Safe user-facing message")` when the message is intended for the UI.  |
