// @fierst/c7t/static — Pure Static Site Generation (SSG) Adapter & 404 Fallback Emitter

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
