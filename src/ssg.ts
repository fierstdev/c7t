// @fierst/c7t/ssg — Static Site Generation (SSG), Hybrid Prerendering, Link Crawler, & `__c7t.json` Sidecars

import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EncodedReceiptStore } from "./receipts.ts";
import {
  buildRoutes,
  matchNestedRoutes,
  type CompiledRoute,
  type RouteModuleEntry,
} from "./router.ts";

export type PrerenderParamRecord = Record<string, string>;
export type PrerenderEntry = string | PrerenderParamRecord;

export interface PrerenderOptions {
  /** Hono server instance returned by `createServer()` */
  app: {
    request(input: RequestInfo | URL, requestInit?: RequestInit): Response | Promise<Response>;
  };
  /** Route entries (supports pages, layouts, and HTTP `GET` API endpoints) */
  routes: readonly RouteModuleEntry[];
  /** Target output directory (e.g. `'dist/client'`) */
  outDir: string;
  /**
   * `'marked'` (default): prerenders routes exporting `prerender = true` or `prerender = () => [...]`.
   * `'all'`: prerenders every static & crawled route in the application for 100% serverless static hosting!
   */
  mode?: "marked" | "all";
  /** Automatically crawl internal `<a href="/...">` links in rendered HTML (default: `true`) */
  crawl?: boolean;
  /** Additional seed URL paths to prerender (e.g. `['/']`) */
  entries?: readonly string[];
  /** Action when a crawled internal link returns HTTP 404 (default: `'error'`) */
  onBrokenLink?: "error" | "warn" | "ignore";
  /** Synthetic origin used for build-time Request URLs (default: `'http://prerender.local'`) */
  origin?: string;
}

export interface PrerenderResult {
  /** URL paths written as static HTML pages */
  readonly pages: readonly string[];
  /** URL paths written as `__c7t.json` static receipt sidecars */
  readonly sidecars: readonly string[];
  /** Non-HTML static assets written (e.g. `/sitemap.xml`, `/rss.xml`) */
  readonly assets: readonly string[];
}

export function getSidecarPathname(routePath: string): string {
  const clean = routePath.split("?")[0].split("#")[0] || "/";
  if (clean === "/") return "/__c7t.json";
  return `${clean.replace(/\/+$/, "")}/__c7t.json`;
}

function interpolateRoutePattern(pattern: string, params: PrerenderParamRecord): string {
  if (pattern === "/") return "/";
  const parts = pattern
    .split("/")
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith(":")) {
        const key = seg.slice(1);
        const val = params[key];
        if (val === undefined) {
          throw new Error(
            `[c7t SSG] Missing param "${key}" when prerendering pattern "${pattern}".`,
          );
        }
        return encodeURIComponent(val);
      }
      if (seg === "*") {
        const restVal = Object.values(params)[0] ?? "";
        return restVal
          .split("/")
          .map((p) => encodeURIComponent(p))
          .join("/");
      }
      return seg;
    });
  return "/" + parts.join("/");
}

function extractInternalLinks(html: string, origin: string): string[] {
  const links: string[] = [];
  const tagRegex = /<a\b([^>]*?)>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    const attrs = tagMatch[1];
    if (/\bdownload\b/i.test(attrs) || /\bdata-c7t-reload\b/i.test(attrs)) continue;
    if (/\btarget\s*=\s*["']?_blank/i.test(attrs)) continue;

    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (!hrefMatch) continue;
    const rawHref = (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("//")) continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref)) {
      try {
        const parsed = new URL(rawHref);
        if (parsed.origin !== origin) continue;
        links.push(parsed.pathname || "/");
      } catch {
        continue;
      }
      continue;
    }
    if (rawHref.startsWith("/")) {
      const cleanPath = rawHref.split("?")[0].split("#")[0] || "/";
      links.push(cleanPath);
    }
  }
  return links;
}

function extractEmbeddedReceiptJson(html: string): EncodedReceiptStore {
  const match = /<script\b[^>]*\bid="__C7T_RECEIPTS__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) {
    return { p: [], r: {} };
  }
  const scriptBody = match[1].trim();
  const prefix = "window.__C7T_R=";
  if (!scriptBody.startsWith(prefix)) {
    return { p: [], r: {} };
  }
  const rawJson = scriptBody.slice(prefix.length).replace(/;$/, "");
  try {
    return JSON.parse(rawJson) as EncodedReceiptStore;
  } catch {
    return { p: [], r: {} };
  }
}

function routeFileToUrlPattern(file: string): { pattern: string; isDynamic: boolean } {
  const clean = file
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^src\/routes\//, "")
    .replace(/^routes\//, "")
    .replace(/\.(tsx|ts|jsx|js)$/, "");
  const parts = clean.split("/").filter((seg) => Boolean(seg) && !/^\([^/]+\)$/.test(seg));
  if (parts.at(-1) === "index") parts.pop();
  const isDynamic = parts.some((p) => p.startsWith("[") || p.startsWith(":"));
  const urlSegs = parts.map((p) => {
    const catchAll = /^\[\.\.\.([A-Za-z_]\w*)\]$/.exec(p);
    if (catchAll) return "*";
    const dyn = /^\[([A-Za-z_]\w*)\]$/.exec(p);
    if (dyn) return `:${dyn[1]}`;
    return p;
  });
  return {
    pattern: urlSegs.length === 0 ? "/" : "/" + urlSegs.join("/"),
    isDynamic,
  };
}

function hasExistingStaticFile(outDir: string, pathname: string): boolean {
  const absOut = resolve(outDir);
  const cleanRel = pathname.replace(/^\/+/, "");
  let decodedRel = cleanRel;
  try {
    decodedRel = cleanRel
      .split("/")
      .filter(Boolean)
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return false;
  }
  if (!decodedRel) return false;
  const target = resolve(absOut, decodedRel);
  const rel = relative(absOut, target);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return false;
  }
  if (statSync(target, { throwIfNoEntry: false })?.isFile()) return true;
  const indexTarget = resolve(target, "index.html");
  return Boolean(statSync(indexTarget, { throwIfNoEntry: false })?.isFile());
}

/**
 * Prerender static & hybrid routes to disk (`index.html`, `__c7t.json` receipt sidecars, and non-HTML endpoints).
 */
export async function prerenderApp(options: PrerenderOptions): Promise<PrerenderResult> {
  const mode = options.mode ?? "marked";
  const crawl = options.crawl ?? true;
  const onBrokenLink = options.onBrokenLink ?? "error";
  const origin = (options.origin ?? "http://prerender.local").replace(/\/$/, "");

  const defaultPrerender = mode === "all";
  const pageEntries = options.routes.filter((r) => Boolean(r.component));
  const compiledPages: CompiledRoute[] = buildRoutes(pageEntries, {
    prerender: defaultPrerender,
  });
  const compiledByPattern = new Map<string, CompiledRoute>();
  for (const cp of compiledPages) {
    compiledByPattern.set(cp.pattern, cp);
  }

  interface QueueItem {
    pathname: string;
    referrer?: string;
  }

  const queue: QueueItem[] = [];
  const enqueued = new Set<string>();

  const pushPath = (pathname: string, referrer?: string) => {
    const norm = pathname === "/" ? "/" : pathname.replace(/\/+$/, "") || "/";
    if (enqueued.has(norm)) return;
    enqueued.add(norm);
    queue.push({ pathname: norm, referrer });
  };

  for (const seed of options.entries ?? []) {
    pushPath(seed);
  }

  for (const entry of options.routes) {
    const base = entry.file
      .replace(/\\/g, "/")
      .split("/")
      .at(-1)
      ?.replace(/\.(tsx|ts|jsx|js)$/, "");
    if (
      base === "layout" ||
      base === "_layout" ||
      base === "404" ||
      base === "_404" ||
      base === "error" ||
      base === "_error"
    ) {
      continue;
    }

    // For API routes without `component`, only prerender if `GET` handler exists
    if (!entry.component && !entry.handlers?.GET) continue;

    const { pattern, isDynamic } = routeFileToUrlPattern(entry.file);
    const compiledPage = entry.component ? compiledByPattern.get(pattern) : undefined;
    const shouldPrerender = compiledPage
      ? compiledPage.prerender
      : entry.prerender !== undefined
        ? Boolean(entry.prerender)
        : defaultPrerender;
    if (!shouldPrerender) continue;

    if (typeof entry.prerender === "function") {
      const generated = await entry.prerender();
      for (const item of generated) {
        if (typeof item === "string") {
          pushPath(item);
        } else {
          pushPath(interpolateRoutePattern(pattern, item));
        }
      }
    } else if (!isDynamic) {
      pushPath(pattern);
    }
  }

  const pages: string[] = [];
  const sidecars: string[] = [];
  const assets: string[] = [];

  while (queue.length > 0) {
    const { pathname, referrer } = queue.shift()!;

    // If a crawled link points to a route whose effective `prerender` is `false` (e.g. dynamic SSR route
    // in hybrid mode or explicit `export const prerender = false` opt-out), skip writing static HTML!
    if (referrer) {
      const matchedPage = matchNestedRoutes(compiledPages, pathname);
      if (matchedPage && !matchedPage.prerender) {
        continue;
      }
    }

    const res = await options.app.request(`${origin}${pathname}`, {
      method: "GET",
      headers: {
        "X-C7T-Prerender": "1",
      },
    });

    if (res.status === 404) {
      if (hasExistingStaticFile(options.outDir, pathname)) {
        continue;
      }
      const msg = `[c7t SSG] Broken route "${pathname}"${referrer ? ` (linked from "${referrer}")` : ""} returned HTTP 404.`;
      if (onBrokenLink === "error") {
        throw new Error(msg);
      }
      if (onBrokenLink === "warn") {
        console.warn(msg);
      }
      continue;
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (loc && loc.startsWith("/") && !loc.startsWith("//") && crawl) {
        pushPath(loc, pathname);
      }
      continue;
    }

    if (res.status !== 200) {
      throw new Error(`[c7t SSG] Prerendering "${pathname}" failed with HTTP ${res.status}.`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/html")) {
      const html = await res.text();
      const htmlFile =
        pathname === "/"
          ? join(options.outDir, "index.html")
          : join(options.outDir, pathname.slice(1), "index.html");
      await mkdir(dirname(htmlFile), { recursive: true });
      await writeFile(htmlFile, html, "utf-8");
      pages.push(pathname);

      // Write `__c7t.json` static receipt sidecar so client `<a href>` SPA navigation needs zero server!
      const receiptStore = extractEmbeddedReceiptJson(html);
      const sidecarRel = getSidecarPathname(pathname);
      const sidecarFile = join(options.outDir, sidecarRel.slice(1));
      await mkdir(dirname(sidecarFile), { recursive: true });
      await writeFile(sidecarFile, JSON.stringify(receiptStore), "utf-8");
      sidecars.push(sidecarRel);

      if (crawl) {
        for (const discovered of extractInternalLinks(html, origin)) {
          pushPath(discovered, pathname);
        }
      }
    } else {
      // Non-HTML static asset (`sitemap.xml`, `rss.xml`, `robots.txt`, `og.png`, etc.)
      const bytes = new Uint8Array(await res.arrayBuffer());
      const targetRel = pathname === "/" ? "index" : pathname.slice(1);
      const assetFile = join(options.outDir, targetRel);
      await mkdir(dirname(assetFile), { recursive: true });
      await writeFile(assetFile, bytes);
      assets.push(pathname);
    }
  }

  return { pages, sidecars, assets };
}
