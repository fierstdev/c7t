# c7t ("Construct" — `@fierst/c7t`)

**c7t** is the full-stack generator meta-framework built on **`@fierst/blokd`**, **Hono**, and **Vite+ (`vp`)**.

It unifies dynamic Streaming SSR, Static Site Generation (SSG), hybrid prerendering, typed RPCs, file uploads, and bidirectional streaming into standard TypeScript generators (`function*` / `async function*`)—with zero `'use client'` / `'use server'` directives, zero `$` runes, zero React hook rules, and a ~2.5 kB gzipped client runtime.

## Highlights

- **Dual-Protocol `server()` Callables (Single-File or `*.server.ts`):**
  - `yield* getTasks(params.id)` in route/component generators executes on the server during SSR/SSG, records a deterministic `$ref`-deduplicated **State Receipt**, and revives synchronously in **0 microtasks** on the client.
  - `await createTask(input)` inside event handlers (`onSubmit`, `onClick`) calls `POST /_c7t/rpc/:id` with built-in CSRF protection and Standard Schema v1 (`Valibot`, `Zod`, `ArkType`) HTTP `400` validation (`err.fields`).
  - Passing `File` or `Blob` arguments automatically switches wire transport to `multipart/form-data`.
  - `@fierst/c7t/vite` (`oxc-parser`) replaces server bodies with client stubs and strips dead server-only imports (`db`, `node:fs`, schemas) automatically.
- **Bidirectional NDJSON Streaming (`async function*`):**
  - Pass an `async function*` to `server(...)` and consume with `for await (const step of streamFn())`—compiled DOM slots flush automatically on every chunk, and unmounting/navigating aborts the HTTP stream so backend `finally` blocks run deterministically.
- **Nested & Pathless `(group)` Layouts + File-System HTTP Endpoints:**
  - Persistent `layout.tsx`, nested subdirectory layouts, pathless `(marketing)/layout.tsx` + `(app)/layout.tsx` groups, `[param]` & `[...catchall]` routes, inline `head({ title, description, meta })`, bindable `searchParam('q', '')` signals, hover preloading, and raw `GET`/`POST`/`DELETE` webhook handlers.
- **Full SSG & Hybrid Prerendering (`@fierst/c7t/ssg`):**
  - `export const prerender = true` (or `async () => [{ slug: 'hello' }]`), automatic `<a href>` link crawling, broken-link detection, static XML/text endpoints, `export const csr = false` 0-KB JS pages, and `__c7t.json` static receipt sidecars so client `<a href>` navigation works on 100% serverless static CDNs.
- **Batteries Included, Zero Bloat:**
  - `req` & `cookies` via `AsyncLocalStorage`, zero-dep Web-Crypto `createSession()` (`HMAC-SHA256` + secret rotation), unified `defineEnv()` across Node & Cloudflare Workers, `@fierst/c7t/node` & `@fierst/c7t/cloudflare` adapters, `npx @fierst/c7t` scaffolder, and [`llms.txt`](./llms.txt).
