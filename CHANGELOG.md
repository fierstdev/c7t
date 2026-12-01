# Changelog

All notable changes to **`@fierst/c7t` ("Construct")** are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.1.0] - 2026-12-01

### Added & Hardened (`G4`)

- **Compiler SourceMaps & Server Boundaries (`C7T-001`):** Emits V3 sourcemaps across compiled client/SSR modules, preserves `*.server.ts` runtime re-exports while rejecting `export *` / secret value leaks, and sorts manifest/style keys for deterministic double builds.
- **State Receipt Bounds & Safety (`C7T-002`):** Enforces receipt byte budgets (`maxBytes`, `2 MiB` default), rejects cyclic or non-plain class instances, escapes `<`, `>`, `&`, `\u2028`, `\u2029` in inline `<script>` payloads, and degrades safely on skewed store schemas or corrupt `$ref` graphs.
- **RPC, Session & Stream Hardening (`C7T-003`, `C7T-004`):** Enforces `POST`-only RPCs (`405`), origin/header CSRF protection blocking HTML `<form>` simple requests, bounded streaming body readers (`413`), `rpcTimeoutMs` (`504`), `X-Request-Id` logging, strict `session.ts` cookie/expiry semantics, and cancellable NDJSON stream cleanup.
- **Router, Head, SSG & Adapters (`C7T-005`–`C7T-008`):** Adds monotonic `navSeq` race cancellation, `#hash` preservation/scrolling, `searchParam()` `{ replace }` + owner abort cleanup, fail-fast SSG guardrails, Node `trustProxy` + `SIGTERM`/`SIGINT` shutdown hooks, updated handbook/reference docs (`llms.txt`), and `@fierst/blokd@^1.4.0` peer alignment.

## [1.0.3] - 2026-11-30

### Fixed

- **SSG Static Asset Link Crawling (`@fierst/c7t/ssg`):** Recognize static files already emitted into `outDir` (`public/*` -> `dist/client/*`, such as `/llms.txt`) during internal `<a href>` link crawling instead of reporting false `404` broken-route errors.

---

## [1.0.2] - 2026-11-30

### Fixed

- **CSS Side-Effect & Module Type Declarations:** Export ambient `*.css` and `*.module.css` module declarations directly from `@fierst/c7t` and include `src/env.d.ts` + `"vite-plus/client"` types in the `c7t create` starter template so TypeScript 6 `noUncheckedSideEffectImports` checks (`import "../styles.css"`) pass out of the box.

---

## [1.0.1] - 2026-11-30

### Fixed

- **Vite+ Dev Server Routing (`npm run dev` / `vp dev`):** Configure `appType: "custom"` automatically when no root `index.html` is present and resolve dev SSR requests from `req.originalUrl` so Vite's SPA fallback middleware never rewrites `/` or nested routes to `/index.html`.
- **Dev HMR & Live Route Discovery:** Inject `/@vite/client` in `vp dev` HTML heads for live CSS hot-reloading and error overlays, collect SSR environment styles across Vite 8 module graphs, and automatically invalidate `virtual:c7t/routes` when files are added or removed under `src/routes/**`.

---

## [1.0.0] - 2026-11-30

Initial release of **`c7t` ("Construct" — `@fierst/c7t`)** — Fierst LLC's full-stack generator meta-framework built on `@fierst/blokd` (`>=1.3.0`), Hono, and Vite+ (`vp`).

### Added

- **Dual-Protocol `server()` Callables & Parallel `all()` (`@fierst/c7t`):**
  - `server(fn)` and `server(Schema, fn)` return `ServerCall<T>`, implementing both `Generator<StepEffect<T>, T, any>` (`yield*` in generator setup for direct SSR execution + 0-microtask State Receipt revival) and `PromiseLike<T>` (`await` in event handlers for live `POST /_c7t/rpc/:id` calls).
  - Supports both colocated `server(...)` calls inside `.tsx` routes (with automatic Oxc dead server-import pruning) and dedicated `*.server.ts` module boundaries.
  - `all([...calls])` parallel checkpoint combinator for waterfall-free concurrent queries.
  - Standard Schema v1 input validation (Valibot, Zod, ArkType) returning HTTP `400` and reconstructing `ValidationError` with lazy dot-path `err.fields` on the client.
  - Automatic `multipart/form-data` wire transport and `File` reconstruction whenever RPC arguments contain `File`, `Blob`, or `FormData`.
- **Bidirectional NDJSON Streaming (`server(async function* ...)`):**
  - Streams `application/x-ndjson` frames over standard `fetch()`, automatically scheduling compiled DOM slot updates on each yielded chunk.
  - Full cancellation propagation: breaking out of `for await` or unmounting aborts the HTTP request, triggers `req.signal`, and runs `gen.return()` (`finally` cleanup) on the server generator.
- **Hierarchical `$ref` State Receipts (`@fierst/c7t` & `@fierst/c7t/client`):**
  - Per-request `(id, args)` SSR memoization, shared object pool `$ref` deduplication preserving reference identity (`a === b`), lossless `Date` / `URLSearchParams` encoding, and out-of-order streaming `<script>` receipt chunks.
- **Nested File-System Router, Layouts, & URL State (`@fierst/c7t/router`):**
  - Automatic discovery of `src/routes/**` (`index.tsx`, `[param].tsx`, `[...catchall].tsx`, `layout.tsx`, pathless `(group)/layout.tsx` with duplicate-route collision detection, `404.tsx`, `error.tsx`, and HTTP verb endpoints `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`/`OPTIONS`).
  - Persistent `<c7t-outlet>` boundaries preserving parent layout `let` and `Context` state across client navigations with View Transitions and `pointerenter`/`focusin` preloading.
  - Zero-codegen `RouteProps<Path>` template-literal param inference, `useRoute()`, isomorphic `head()` SEO metadata, and bindable `searchParam()` `Signal`s (`bind:value` / `bind:checked`).
- **Hono Server Runtime, Sessions, Env, & Security (`@fierst/c7t/server`):**
  - `AsyncLocalStorage`-backed `req` and `cookies` proxies, augmentable `RequestContext`, and `createServer()` factory with zero-FOUC `<link rel="stylesheet">` injection in both `vp dev` and production.
  - Zero-dependency Web-Crypto (`HMAC-SHA256`) `createSession()` with `httpOnly` cookies and `[currentSecret, oldSecret]` key rotation.
  - ORM-agnostic lazy `defineDb()` proxy bridging Node/Bun connection pools and Cloudflare Workers per-request `req.env.DB` / Hyperdrive bindings, paired with opt-in `c7t create --db=sqlite|postgres|d1` Drizzle + `drizzle-valibot` starter presets.
  - `defineEnv({ server, public })` Standard Schema environment validator across Cloudflare `req.env`, `process.env`, and `import.meta.env`.
  - Built-in `Origin` / `Sec-Fetch-Site` CSRF guard, SHA-256 production RPC ID hashing, and `NODE_ENV="production"` `500` error masking.
- **Complete SSG Engine, 3-Stage `c7t build` CLI, & 5 Official Adapters:**
  - `@fierst/c7t/ssg` (`prerenderApp`) supporting hybrid `export const prerender = true | false | (() => [...])` and full static `mode: "all"`, cascading `prerender` & `csr` inheritance (`c7t()` config -> `layout.tsx` -> leaf route), automatic `csr: "auto"` default (0 `<script>` tags when 0 islands render; automatic lazy revival when 1+ islands render) plus `csr: "islands"` MPA mode, `<a href>` link crawling, broken-link detection, `__c7t.json` static receipt sidecars, static XML/RSS endpoints, and build-time dynamic cookie guardrails.
  - Unified `c7t` CLI (`c7t create`, `c7t build`, `c7t start`) and programmatic `buildApp()` pipeline.
  - Official adapters: `@fierst/c7t/node`, `@fierst/c7t/cloudflare`, `@fierst/c7t/vercel` (Build Output API v3), `@fierst/c7t/bun`, and `@fierst/c7t/static`.
  - Complete documentation suite (`docs/guides/01–07`, `docs/reference.md`, and generated `llms.txt` handbook) plus end-to-end Chromium production smoke test (`npm run test:smoke`).
