# 06. Static Site Generation (SSG) and Deployment Adapters

`c7t` unifies dynamic SSR, hybrid per-route prerendering, 0-KB JS static content pages, and 100% serverless static sites under one architecture—with zero code rewrites when moving between hosting providers.

---

## 1. Hybrid Per-Route Prerendering (`export const prerender`)

In any dynamic SSR application (`node`, `cloudflare`, `vercel`, `bun`), mark marketing pages, documentation, or blog posts with `export const prerender` to render them once during `c7t build`:

### Static Route (`prerender = true`)

```tsx
// src/routes/pricing.tsx
import { head, server } from "@fierst/c7t";

export const prerender = true;

const loadPricingTiers = server(async () => [
  { name: "Starter", price: "\$0" },
  { name: "Pro", price: "\$29" },
]);

export default function* PricingPage() {
  const tiers = yield* loadPricingTiers();
  head({ title: "Pricing" });

  return () => (
    <section>
      <h1>Pricing</h1>
      <ul>
        {tiers.map((t) => (
          <li key={t.name}>
            {t.name}: {t.price}
          </li>
        ))}
      </ul>
    </section>
  );
}
```

### Dynamic Parameterized Route (`prerender = async () => [...]`)

Export an async `prerender` function returning parameter records (or full URL strings). `@fierst/c7t/vite` runs `prerender()` at build time and strips its body + server imports (`node:fs`, CMS SDKs) from the browser bundle automatically!

```tsx
// src/routes/blog/[slug].tsx
import { readdir, readFile } from "node:fs/promises";
import { head, server, type RouteProps } from "@fierst/c7t";

export async function prerender() {
  const files = await readdir("./content/blog");
  return files.filter((f) => f.endsWith(".md")).map((f) => ({ slug: f.replace(/\.md$/, "") }));
}

const getPost = server(async (slug: string) => {
  const body = await readFile(`./content/blog/${slug}.md`, "utf-8");
  return { slug, body };
});

export default function* BlogPost(props: RouteProps<"/blog/[slug]">) {
  const post = yield* getPost(props.params.slug);
  head({ title: post.slug });
  return () => <article>{post.body}</article>;
}
```

### How `__c7t.json` Static Receipt Sidecars Work

For every prerendered route (e.g. `/blog/hello`), `c7t build` writes **two** static files into `dist/client/`:

1. `dist/client/blog/hello/index.html` — Served directly from CDN/disk on initial page visits with embedded State Receipts.
2. `dist/client/blog/hello/__c7t.json` — A tiny JSON State Receipt sidecar. When a user navigates from `/` to `/blog/hello` via `<a href="/blog/hello">`, the client router fetches `/blog/hello/__c7t.json` from the static CDN and resolves `yield* getPost("hello")` synchronously in **0 server RPCs**!

---

## 2. Automatic Zero-JS Pages (`csr: "auto"`) & Cascading Route Defaults

Out of the box, `c7t` defaults to **`csr: "auto"`** across every route—meaning **you almost never need to write `export const csr = false`!**

### How `csr` Modes Work

| `csr` Value                              | Behavior                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`"auto"`** _(Universal Default)_       | Inspects what actually rendered on SSR: if **0 `<blokd-island>`s** rendered (plain stateless `function` layout + page), `c7t` automatically emits **0 `<script>` tags (0.00 kB JS)**. If **1+ `<blokd-island>`s** rendered (`function*`, `onClick`, `bind:*`), `c7t` automatically attaches the lazy-revival + nested router bootstrap. |
| **`"islands"`** _(Astro-style MPA Mode)_ | Emits **0.00 kB JS** when 0 islands render, and loads **only** the ~1.3 kB island + State Receipt loader (no SPA router bundle) when 1+ islands render—using native browser MPA navigation on `<a href>`.                                                                                                                               |
| **`true`**                               | Always include the client SPA router + lazy revival bootstrap, even on purely stateless pages.                                                                                                                                                                                                                                          |
| **`false`**                              | Strict 0-JS lock — omit all island markers and `<script>` tags even if a stateful component rendered.                                                                                                                                                                                                                                   |

### Cascading `prerender` & `csr` Inheritance (`vite.config.ts` -> `layout.tsx` -> `route.tsx`)

Both `prerender` and `csr` cascade cleanly from **project config -> ancestor `layout.tsx` -> leaf `route.tsx`**, so you never repeat flags across dozens of files:

1. **Pure Static Marketing / Docs Site (`staticAdapter()`):**
   - `staticAdapter()` automatically sets the site-wide default to `prerender: true`, while `csr: "auto"` emits **0 KB JS** on every static page and wakes `function*` islands automatically—**zero flags needed in any route file!**
2. **Marketing-Heavy Hybrid Site (`c7t({ prerender: true, csr: "islands" })`):**
   - Every static route prerenders with 0-JS-by-default MPA islands, and your 1–2 live dynamic routes simply opt out with one line:
     ```tsx
     // src/routes/portal.tsx — stays live SSR while the rest of the site prerenders!
     export const prerender = false;
     export const csr = true;
     ```
3. **Mixed SaaS + Marketing Monolith via Pathless Group Layouts:**
   - Set `export const prerender = true; export const csr = "islands";` once inside `src/routes/(marketing)/layout.tsx`, and every page inside `(marketing)/` becomes static + 0-JS-unless-interactive, while `src/routes/(app)/layout.tsx` stays live dynamic SSR + SPA!

```tsx
// src/routes/terms.tsx — 0 flags needed!
// Plain `function` + stateless layout => 0 <blokd-island>s => 0 <script> tags emitted automatically!
export default function TermsOfService() {
  return (
    <main>
      <h1>Terms of Service</h1>
      <p>100% pure HTML & CSS — zero script tags emitted automatically.</p>
    </main>
  );
}
```

---

## 3. Prerendering `sitemap.xml`, `rss.xml`, & Broken-Link Detection

- **Static Non-HTML Endpoints:** Add `export const prerender = true` to any file-system `GET` route (such as `src/routes/sitemap.xml.ts` or `src/routes/rss.xml.ts`) to emit raw static `.xml` / `.txt` / `.json` files into `dist/client/` during `c7t build`!
- **Automatic `<a href>` Crawler:** `prerenderApp()` crawls internal `<a href="/...">` links in rendered HTML automatically and fails the build (`onBrokenLink: "error"` by default) if an internal link points to a broken `404` URL.
- **Build-Time Cookie Guardrail:** Calling `cookies.get()`, `cookies.set()`, or `session.get()` while prerendering a static route throws an immediate, descriptive build-time error so per-user data can never be accidentally baked into shared static HTML.

---

## 4. Official Deployment Adapters

Configure your target adapter in `vite.config.ts` (or override on the CLI via `c7t build --adapter=<name>`):

### A. Node.js (`@fierst/c7t/node` — Default)

Builds a standalone, zero-dependency Node HTTP server (`dist/server/start.mjs`) with graceful `SIGTERM`/`SIGINT` shutdown that serves `dist/client` with `Cache-Control: public, max-age=31536000, immutable` on `/assets/*` and streams SSR + NDJSON RPCs (pass `trustProxy: true` or set `TRUST_PROXY=1` when deployed behind a TLS-terminating reverse proxy):

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { nodeAdapter } from "@fierst/c7t/node";

export default defineConfig({
  plugins: [c7t({ adapter: nodeAdapter({ port: 3000, trustProxy: true }) })],
});
```

Run in production (even in a minimal Docker image without `node_modules`—`dist/` is self-contained!):

```bash
c7t build
PORT=8080 node dist/server/start.mjs
```

### B. Cloudflare Workers (`@fierst/c7t/cloudflare`)

Emits `dist/worker.mjs` + `dist/client` static assets wired through Cloudflare Workers Static Assets (`env.ASSETS`) before falling through to edge SSR and streaming RPCs (verified locally against `dist/worker.mjs` + mock `ASSETS`/D1 bindings; validate on a staging Worker with your target Wrangler bindings before production cutover):

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { cloudflarePreset } from "@fierst/c7t/cloudflare";

export default defineConfig({
  plugins: [c7t({ adapter: cloudflarePreset({ assetsBinding: "ASSETS" }) })],
});
```

Minimal `wrangler.jsonc`:

```jsonc
{
  "name": "my-c7t-app",
  "main": "dist/worker.mjs",
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_als"],
  "assets": {
    "directory": "dist/client",
    "binding": "ASSETS",
  },
}
```

### C. Vercel (`@fierst/c7t/vercel` — Build Output API v3)

Emits a `.vercel/output` directory (`config.json` v3 + `static/` CDN assets/SSG sidecars + `functions/index.func` Web `fetch` handler; verified locally via Build Output v3 execution — validate with a staging `vercel deploy --prebuilt` preview before production cutover):

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { vercelAdapter } from "@fierst/c7t/vercel";

export default defineConfig({
  plugins: [
    c7t({
      adapter: vercelAdapter({
        runtime: "nodejs22.x",
        regions: ["iad1"],
      }),
    }),
  ],
});
```

Deploy with `c7t build && vercel deploy --prebuilt`.

### D. Bun (`@fierst/c7t/bun`)

Emits `dist/server/start.bun.mjs` powered by `Bun.serve()` and zero-copy `Bun.file()` static/SSG serving:

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { bunAdapter } from "@fierst/c7t/bun";

export default defineConfig({
  plugins: [c7t({ adapter: bunAdapter({ port: 3000 }) })],
});
```

Run with `c7t build && bun dist/server/start.bun.mjs`.

### E. Pure Static Site Hosting (`@fierst/c7t/static`)

Prerenders every route (`mode: "all"`), crawls internal links, writes `__c7t.json` SPA sidecars, generates `dist/client/404.html` from `src/routes/404.tsx`, and removes `dist/server`—ready for GitHub Pages, Cloudflare Pages, Netlify, or S3. `buildStaticSite()` fails the build immediately if any route sets `prerender = false`, exports mutating HTTP handlers (`POST`/`PUT`/`PATCH`/`DELETE`), or defines un-prerendered dynamic `[param]` routes that match zero crawled URLs:

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { staticAdapter } from "@fierst/c7t/static";

export default defineConfig({
  plugins: [
    c7t({
      adapter: staticAdapter({
        fallback: "404.html",
        onBrokenLink: "error",
      }),
    }),
  ],
});
```
