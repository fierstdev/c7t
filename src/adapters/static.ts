// @fierst/c7t/static — Pure Static Site Generation (SSG) Adapter & 404 Fallback Emitter

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildRoutes, type RouteModuleEntry } from "../router.ts";
import { prerenderApp, type PrerenderOptions, type PrerenderResult } from "../ssg.ts";

export interface StaticAdapterOptions {
  /** Output directory for static files (default: `'dist/client'`) */
  outDir?: string;
  /** Filename for static 404 fallback page when a custom 404 route exists, or `false` to skip (default: `'404.html'`) */
  fallback?: string | false;
  /** Additional seed paths to crawl/prerender (default: `['/']`) */
  entries?: readonly string[];
  /** Crawl internal `<a href="/...">` links in rendered HTML (default: `true`) */
  crawl?: boolean;
  /** Action when a crawled internal link returns HTTP 404 (default: `'error'`) */
  onBrokenLink?: "error" | "warn" | "ignore";
  /** Synthetic origin used for build-time Request URLs (default: `'http://prerender.local'`) */
  origin?: string;
}

export interface StaticBuildResult extends PrerenderResult {
  /** Path to emitted 404 fallback file (e.g. `'404.html'`), or `null` if none was emitted */
  readonly fallbackFile: string | null;
}

export interface C7tAdapterConfig {
  readonly name: "node" | "cloudflare" | "vercel" | "bun" | "static";
  readonly options?: Record<string, any>;
}

/**
 * Declarative adapter preset for `c7t({ adapter: staticAdapter() })` in `vite.config.ts`.
 * Prerenders all routes (`mode: 'all'`), emits `__c7t.json` receipt sidecars, and writes `404.html`.
 */
export function staticAdapter(options: StaticAdapterOptions = {}): C7tAdapterConfig {
  return { name: "static", options };
}

/**
 * Build a 100% static site (`index.html` + `__c7t.json` sidecars + static `GET` endpoints + `404.html`)
 * ready for Cloudflare Pages, GitHub Pages, Netlify, S3, or any static CDN.
 */
export async function buildStaticSite(
  params: Pick<PrerenderOptions, "app" | "routes"> & StaticAdapterOptions,
): Promise<StaticBuildResult> {
  const outDir = params.outDir ?? "dist/client";
  const fallback = params.fallback ?? "404.html";
  const origin = (params.origin ?? "http://prerender.local").replace(/\/$/, "");

  const compiledAll = buildRoutes(params.routes, { prerender: true });
  for (const entry of params.routes) {
    if (entry.prerender === false) {
      throw new Error(
        `[c7t static] Route "${entry.file}" sets \`prerender = false\`, which requires a live server adapter. Remove \`prerender = false\` or switch from \`staticAdapter()\` to a server adapter.`,
      );
    }
    if (entry.handlers) {
      const mutatingMethods = Object.entries(entry.handlers)
        .filter(([m, fn]) => m !== "GET" && m !== "HEAD" && typeof fn === "function")
        .map(([m]) => m);
      if (mutatingMethods.length > 0) {
        throw new Error(
          `[c7t static] Route "${entry.file}" exports server HTTP handler(s) (${mutatingMethods.join(", ")}), which cannot run on static hosting.`,
        );
      }
    }
  }

  const result = await prerenderApp({
    app: params.app,
    routes: params.routes,
    outDir,
    mode: "all",
    crawl: params.crawl ?? true,
    entries: params.entries ?? ["/"],
    onBrokenLink: params.onBrokenLink ?? "error",
    origin,
  });

  const entryMap = new Map<string, RouteModuleEntry>(params.routes.map((r) => [r.file, r]));
  for (const route of compiledAll) {
    if (route.paramNames.length === 0) continue;
    const matchedAny = result.pages.some((p) => route.regex.test(p));
    if (!matchedAny) {
      const rawFile = route.id.replace(/^page:/, "");
      const sourceEntry = entryMap.get(rawFile) ?? entryMap.get(`${rawFile}.tsx`);
      if (typeof sourceEntry?.prerender !== "function") {
        throw new Error(
          `[c7t static] Dynamic route "${route.id}" ("${route.pattern}") produced 0 prerendered pages. Export \`prerender = () => [...]\` or link to concrete paths.`,
        );
      }
    }
  }

  let fallbackFile: string | null = null;
  if (fallback) {
    const res = await params.app.request(`${origin}/__c7t_static_404_probe__`, {
      method: "GET",
      headers: { "X-C7T-Prerender": "1" },
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (res.status === 404 && contentType.includes("text/html")) {
      const html = await res.text();
      const target = join(outDir, fallback.replace(/^[/\\]+/, ""));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, html, "utf-8");
      fallbackFile = fallback;
    }
  }

  return {
    ...result,
    fallbackFile,
  };
}

export default staticAdapter;
