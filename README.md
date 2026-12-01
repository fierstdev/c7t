# c7t ("Construct" — `@fierst/c7t`)

**Full-stack generator meta-framework built on [`@fierst/blokd`](https://blokd.dev), [Hono](https://hono.dev), and [Vite+ (`vp`)](https://viteplus.dev).**

Write plain `let` state, `return () => (<JSX />)`, `yield*` server queries, `await` mutations, and `for await` real-time streams in cohesive `.tsx` route modules—with **zero VDOM**, **zero hydration waterfall**, **zero-FOUC CSS**, **hybrid SSG sidecars**, and **~2.5 kB gzip** of client runtime overhead.

---

## Highlights

- **Dual-Protocol `server()` Callables:** Call `yield* getTasks()` in component setup (runs in-process on SSR, emits a `$ref`-deduplicated State Receipt, and revives synchronously in **0 microtasks** with **0 client refetches**) and `await addTask(text)` in event handlers (posts to `/_c7t/rpc/:hash` with Standard Schema validation & CSRF protection).
- **Cancellable NDJSON Server Streams:** Export `server(async function* ...)` and consume with `for await (const chunk of stream())`. Breaking out of the loop or unmounting aborts the HTTP stream and runs your backend `finally` cleanup immediately.
- **Persistent Nested & Pathless Group Layouts:** File-system routing (`src/routes/**`) with `<c7t-outlet>` boundaries that preserve parent layout `let` state across View Transition navigations, plus `404.tsx`, `error.tsx`, `head()`, bindable `searchParam()`, and raw HTTP webhook routes (`GET`, `POST`, etc.).
- **Automatic Zero-JS Static Pages & Hybrid SSG:** Defaults to `csr: "auto"` (pages with 0 interactive islands automatically emit **0 `<script>` tags**; pages with `function*` islands wake lazily on interaction), cascading `prerender` & `csr` inheritance across `c7t()` config, `layout.tsx`, and routes, `<a href>` link crawling, and `__c7t.json` static receipt sidecars.
- **Built-In Auth, Databases, Multipart Uploads, & Validated Env:** Zero-dep Web-Crypto (`HMAC-SHA256`) `createSession()` with key rotation, ORM-agnostic `defineDb()` + `--db=sqlite|postgres|d1` Drizzle scaffolding, automatic `File`/`Blob` multipart RPC uploads, and `defineEnv()` across Cloudflare Workers, Node, and Vite.
- **5 Official Production Adapters:** Deploy to **Node.js** (`@fierst/c7t/node`), **Bun** (`@fierst/c7t/bun`), and **Static CDNs** (`@fierst/c7t/static`), or emit **Cloudflare Workers** (`@fierst/c7t/cloudflare`) and **Vercel Build Output v3** (`@fierst/c7t/vercel`) bundles ready for staging verification.

---

## Quick Start

```bash
# Scaffold a new Construct project (add --db=sqlite, --db=postgres, or --db=d1 for Drizzle ORM!)
npx @fierst/c7t my-app
cd my-app
npm install

# Start Vite+ SSR + HMR dev server
npm run dev

# Build 3-stage production output (Client -> SSR -> SSG + Adapter) & start server
npm run build
npm start
```

---

## Documentation

Browse the [documentation index](./docs/README.md), jump straight into a guide, or look up signatures in the [API Reference](./docs/reference.md). The [single-file handbook (`llms.txt`)](./llms.txt) ships in every scaffolded project for AI coding assistants.

1. [01. Getting Started](./docs/guides/01-getting-started.md)
2. [02. Data Fetching, Validation, Optimistic UI, and File Uploads](./docs/guides/02-data-fetching-and-mutations.md)
3. [03. Streaming SSR, NDJSON Server Streams, and `yield*` Workflows](./docs/guides/03-streaming-and-workflows.md)
4. [04. Routing, Nested Layouts, URL State, and Webhooks](./docs/guides/04-routing-layouts-and-state.md)
5. [05. Authentication, Sessions, Environment Variables, and Security](./docs/guides/05-auth-sessions-and-security.md)
6. [06. Static Site Generation (SSG) and Deployment Adapters](./docs/guides/06-ssg-and-deployment.md)
7. [07. Databases, `defineDb()`, and Drizzle ORM](./docs/guides/07-databases-and-drizzle.md)

- [Complete API Reference & Troubleshooting](./docs/reference.md)
- [Changelog (`v1.0.3`)](./CHANGELOG.md)

---

## Repository Commands

```bash
npm run check         # Oxfmt + Oxlint + TypeScript type-check (0 warnings, 0 errors)
npm run test:node     # Vitest Node suite (RPCs, Receipts, Router, Compiler, SSG, Sessions, Adapters)
npm run test:browser  # Vitest Playwright Chromium suite (Lazy Revival, Streaming, SearchParams, SSG Sidecars)
npm run pack          # Build dist/ ESM + .d.mts outputs
npm run test:smoke    # End-to-end production scaffold -> c7t build -> Node server -> Chromium verification
```
