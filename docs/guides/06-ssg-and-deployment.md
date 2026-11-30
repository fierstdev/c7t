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

## 2. Pure 0-KB JS Pages (`export const csr = false`)

For legal pages, changelogs, or documentation pages that require zero client-side JavaScript or router scripts, export `csr = false`:

```tsx
// src/routes/terms.tsx
export const prerender = true;
export const csr = false;

export default function TermsOfService() {
  return (
    <main>
      <h1>Terms of Service</h1>
      <p>100% pure HTML & CSS — zero script tags emitted.</p>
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

Builds a standalone, zero-dependency Node HTTP server (`dist/server/start.mjs`) that serves `dist/client` with `Cache-Control: public, max-age=31536000, immutable` on `/assets/*` and streams SSR + NDJSON RPCs:

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { nodeAdapter } from "@fierst/c7t/node";

export default defineConfig({
  plugins: [c7t({ adapter: nodeAdapter({ port: 3000 }) })],
});
```

Run in production (even in a minimal Docker image without `node_modules`—`dist/` is self-contained!):

```bash
c7t build
PORT=8080 node dist/server/start.mjs
```

### B. Cloudflare Workers (`@fierst/c7t/cloudflare`)

Emits `dist/worker.mjs` + `dist/client` static assets wired through Cloudflare Workers Static Assets (`env.ASSETS`) before falling through to edge SSR and streaming RPCs:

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

Emits a ready-to-deploy `.vercel/output` directory (`config.json` v3 + `static/` CDN assets/SSG sidecars + `functions/index.func` Web `fetch` handler):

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

Prerenders every route (`mode: "all"`), crawls internal links, writes `__c7t.json` SPA sidecars, generates `dist/client/404.html` from `src/routes/404.tsx`, and removes `dist/server`—ready for GitHub Pages, Cloudflare Pages, Netlify, or S3:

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
