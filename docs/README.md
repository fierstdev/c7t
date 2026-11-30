# c7t ("Construct") Documentation

**`@fierst/c7t`** (_Construct_) is Fierst LLC's full-stack generator meta-framework built on **[`@fierst/blokd`](https://blokd.dev)**, **[Hono](https://hono.dev)**, and **[Vite+ (`vp`)](https://viteplus.dev)**.

It pairs Blokd's zero-VDOM generator components (`function*`), slot-compiled templates, and event-delegated lazy revival with:

- **Dual-Protocol `server()` Callables:** Use `yield* getTasks()` during component setup (runs directly on the server during SSR, emits a `$ref`-deduplicated State Receipt, and revives synchronously in **0 microtasks** with **0 client refetches**) and `await createTask(input)` inside event handlers (calls `POST /_c7t/rpc/:id` with automatic SHA-256 ID hashing in production).
- **Bidirectional NDJSON Streaming (`server(async function* ...)`):** Stream real-time progress or AI tokens with `for await (const chunk of runJob())`. Breaking out of the loop or unmounting aborts the HTTP stream and runs the server generator's `finally` block immediately.
- **Persistent Nested & Pathless Group Layouts:** File-system routing (`src/routes/**`) with `<c7t-outlet>` boundaries that preserve parent layout `let` & `signal()` state across navigations, plus `404.tsx`, `error.tsx`, `head()`, and bindable `searchParam()`.
- **First-Class Hybrid & Full Static Site Generation (SSG):** Automatic `csr: "auto"` (0 `<script>` tags when 0 islands render; automatic lazy revival when 1+ islands render), cascading `prerender` & `csr` inheritance (`c7t()` config -> `layout.tsx` -> route), `<a href>` link crawling, `__c7t.json` static receipt sidecars for serverless SPA navigation, and static `sitemap.xml` / `rss.xml` endpoints.
- **Deploy Everywhere:** Official zero-bloat adapters for **Node.js**, **Cloudflare Workers**, **Vercel (Build Output v3)**, **Bun**, and **Static CDNs**.

## Guides

1. [Getting Started](./guides/01-getting-started.md) — Scaffolding with `c7t`, project structure, zero-boilerplate single-file apps, `vp dev`, `c7t build`, and `c7t start`.
2. [Data Fetching, Validation, and File Uploads](./guides/02-data-fetching-and-mutations.md) — Dual-protocol `server()`, `*.server.ts` vs colocated RPCs, `all()`, State Receipts, Standard Schema validation (`err.fields`), optimistic UI, and `File`/`Blob` multipart uploads.
3. [Streaming SSR, NDJSON Server Streams, and `yield*` Workflows](./guides/03-streaming-and-workflows.md) — Out-of-order streaming SSR skeletons, `server(async function* ...)` live streams, cancellation teardown, and multi-step UI wizards.
4. [Routing, Nested Layouts, URL State, and Webhooks](./guides/04-routing-layouts-and-state.md) — `layout.tsx`, `(group)/layout.tsx`, `[param]` & `[...catchall]`, `RouteProps<Path>`, `404.tsx` & `error.tsx`, `head()`, `searchParam()`, hover preloading, and HTTP API routes.
5. [Authentication, Sessions, Environment Variables, and Security](./guides/05-auth-sessions-and-security.md) — `req` & `cookies` (`AsyncLocalStorage`), Hono middleware, `createSession()` (HMAC-SHA256 + key rotation), `defineEnv()`, CSRF guards, and production error masking.
6. [Static Site Generation (SSG) and Deployment Adapters](./guides/06-ssg-and-deployment.md) — Hybrid prerendering, pure SSG (`mode: 'all'`), `__c7t.json` sidecars, `csr = false`, and deploying to Node, Cloudflare Workers, Vercel, Bun, and Static hosts.
7. [Databases, `defineDb()`, and Drizzle ORM](./guides/07-databases-and-drizzle.md) — Scaffolding with `--db=sqlite|postgres|d1`, bridging Node pools and Cloudflare D1 bindings via `defineDb()`, and single-source-of-truth validation with `drizzle-valibot`.

## Reference

- [API Reference](./reference.md) — Complete signatures across `@fierst/c7t`, `/server`, `/client`, `/router`, `/ssg`, `/vite`, `/node`, `/cloudflare`, `/vercel`, `/bun`, and `/static`, plus CLI flags and troubleshooting.
- [Single-File LLM Handbook](../llms.txt) — Concatenated guides and API reference optimized for AI coding assistants.
