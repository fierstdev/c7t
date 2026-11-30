// @fierst/c7t/bun — Native `Bun.serve()` Adapter with Zero-Copy `Bun.file` Static & SSG Asset Serving

import { existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

export interface BunAdapterOptions {
  /** Port to listen on (default: `Number(process.env.PORT) || 3000`) */
  port?: number;
  /** Hostname to bind (default: `'0.0.0.0'`) */
  hostname?: string;
  /** Directory containing built static client assets & prerendered SSG files (default: `'dist/client'`) */
  clientDir?: string;
  /** Callback fired once `Bun.serve()` starts listening */
  onListen?: (info: { port: number; hostname: string }) => void;
}

export interface BunServerInstance {
  readonly port: number;
  readonly hostname: string;
  stop(closeActiveConnections?: boolean): void;
}

interface BunGlobalLike {
  file(path: string): Blob;
  serve(options: {
    port?: number;
    hostname?: string;
    fetch(req: Request): Response | Promise<Response>;
  }): BunServerInstance;
}

function resolveStaticFile(absClientRoot: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const safeRel = normalize(decoded)
    .replace(/^(\.\.(\/|\\|$))+/, "")
    .replace(/^[/\\]+/, "");
  const candidate = resolve(absClientRoot, safeRel);
  if (!candidate.startsWith(absClientRoot)) return null;

  if (existsSync(candidate)) {
    const st = statSync(candidate);
    if (st.isFile()) return candidate;
    if (st.isDirectory()) {
      const idx = join(candidate, "index.html");
      if (existsSync(idx) && statSync(idx).isFile()) return idx;
    }
  }
  const htmlFallback = `${candidate}.html`;
  if (existsSync(htmlFallback) && statSync(htmlFallback).isFile()) {
    return htmlFallback;
  }
  return null;
}

/**
 * Declarative adapter preset for `c7t({ adapter: bunAdapter() })` in `vite.config.ts`.
 */
export function bunAdapter(options: BunAdapterOptions = {}) {
  return { name: "bun" as const, options };
}

/**
 * Create a Web-Standard `fetch` handler for `Bun.serve()` that serves static `dist/client` assets
 * and prerendered SSG pages via `Bun.file()` (falling back to standard `fs.readFile` in non-Bun tests)
 * before delegating dynamic SSR & NDJSON streaming RPCs to `app.fetch(request)`.
 */
export function createBunFetchHandler(
  app: { fetch(req: Request): Response | Promise<Response> },
  options: Pick<BunAdapterOptions, "clientDir"> = {},
): (req: Request) => Promise<Response> {
  const absClientDir = resolve(process.cwd(), options.clientDir ?? "dist/client");
  const hasClientDir = existsSync(absClientDir);
  const bunRuntime = (globalThis as unknown as { Bun?: BunGlobalLike }).Bun;

  return async (req: Request): Promise<Response> => {
    const method = req.method || "GET";
    if (hasClientDir && (method === "GET" || method === "HEAD")) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/_c7t/")) {
        const staticFile = resolveStaticFile(absClientDir, url.pathname);
        if (staticFile) {
          const ext = extname(staticFile).toLowerCase();
          const mime = MIME_TYPES[ext] ?? "application/octet-stream";
          const isImmutableAsset = url.pathname.startsWith("/assets/");
          const headers = {
            "Content-Type": mime,
            "Cache-Control": isImmutableAsset
              ? "public, max-age=31536000, immutable"
              : "public, max-age=0, must-revalidate",
          };
          if (method === "HEAD") {
            return new Response(null, { status: 200, headers });
          }
          if (bunRuntime?.file) {
            return new Response(bunRuntime.file(staticFile), { status: 200, headers });
          }
          const { readFile } = await import("node:fs/promises");
          const bytes = await readFile(staticFile);
          return new Response(bytes, { status: 200, headers });
        }
      }
    }

    return app.fetch(req);
  };
}

/**
 * Start a native `Bun.serve()` HTTP server for a `c7t` Hono application.
 */
export function serveBun(
  app: { fetch(req: Request): Response | Promise<Response> },
  options: BunAdapterOptions = {},
): BunServerInstance {
  const bunRuntime = (globalThis as unknown as { Bun?: BunGlobalLike }).Bun;
  if (!bunRuntime?.serve) {
    throw new Error(
      `[c7t Bun] \`serveBun()\` requires the Bun runtime (\`bun dist/server/start.bun.mjs\`).`,
    );
  }
  const port = options.port ?? (Number(process.env.PORT) || 3000);
  const hostname = options.hostname ?? "0.0.0.0";
  const server = bunRuntime.serve({
    port,
    hostname,
    fetch: createBunFetchHandler(app, options),
  });
  options.onListen?.({ port: server.port, hostname: server.hostname });
  return server;
}

export default serveBun;
