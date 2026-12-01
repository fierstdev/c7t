// @fierst/c7t/node — Zero-Dependency Node.js Production HTTP Adapter + Static Asset/SSG Server

import { createServer as createNodeHttpServer, type Server } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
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

export interface NodeAdapterOptions {
  /** Port to listen on (default: `Number(process.env.PORT) || 3000`) */
  port?: number;
  /** Hostname to bind (default: `'0.0.0.0'`) */
  hostname?: string;
  /** Directory containing built static client assets & prerendered SSG files (default: `'dist/client'`) */
  clientDir?: string;
  /** Trust `X-Forwarded-Proto` and `X-Forwarded-Host` headers behind reverse proxies (defaults to `process.env.TRUST_PROXY === "1" || "true"`). */
  trustProxy?: boolean;
  /** Callback fired once the server starts listening */
  onListen?: (info: { port: number; hostname: string }) => void;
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
 * Declarative adapter preset for `c7t({ adapter: nodeAdapter() })` in `vite.config.ts`.
 */
export function nodeAdapter(options: NodeAdapterOptions = {}) {
  return { name: "node" as const, options };
}

/**
 * Create a production Node.js `http.Server` serving static `dist/client` assets (including prerendered
 * SSG `.html` & `__c7t.json` sidecars with optimal `Cache-Control`) and streaming Hono SSR / NDJSON RPCs.
 */
export function createNodeHandler(
  app: { fetch(req: Request): Response | Promise<Response> },
  options: Pick<NodeAdapterOptions, "clientDir" | "trustProxy"> = {},
) {
  const absClientDir = resolve(process.cwd(), options.clientDir ?? "dist/client");
  const hasClientDir = existsSync(absClientDir);
  const trustProxy =
    options.trustProxy ?? (process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY === "true");

  return async (nodeReq: any, nodeRes: any) => {
    const method: string = nodeReq.method || "GET";
    const rawUrl: string = nodeReq.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);

    // 1. Fast static asset & prerendered SSG serving on GET / HEAD
    if (hasClientDir && (method === "GET" || method === "HEAD") && !pathname.startsWith("/_c7t/")) {
      const staticFile = resolveStaticFile(absClientDir, pathname);
      if (staticFile) {
        const ext = extname(staticFile).toLowerCase();
        const mime = MIME_TYPES[ext] ?? "application/octet-stream";
        const isImmutableAsset = pathname.startsWith("/assets/");
        nodeRes.statusCode = 200;
        nodeRes.setHeader("Content-Type", mime);
        nodeRes.setHeader(
          "Cache-Control",
          isImmutableAsset
            ? "public, max-age=31536000, immutable"
            : "public, max-age=0, must-revalidate",
        );
        if (method === "HEAD") {
          nodeRes.end();
          return;
        }
        createReadStream(staticFile).pipe(nodeRes);
        return;
      }
    }

    // 2. Dynamic Hono SSR & Streaming RPCs
    let protocol = nodeReq.socket?.encrypted ? "https" : "http";
    let host = nodeReq.headers.host || "localhost";
    if (trustProxy) {
      const fwdProtoRaw = nodeReq.headers["x-forwarded-proto"];
      const fwdProto = (Array.isArray(fwdProtoRaw) ? fwdProtoRaw[0] : (fwdProtoRaw ?? ""))
        .split(",")[0]
        .trim()
        .toLowerCase();
      if (fwdProto === "https" || fwdProto === "http") {
        protocol = fwdProto;
      }
      const fwdHostRaw = nodeReq.headers["x-forwarded-host"];
      const fwdHost = (Array.isArray(fwdHostRaw) ? fwdHostRaw[0] : (fwdHostRaw ?? ""))
        .split(",")[0]
        .trim();
      if (fwdHost && !/[\r\n/@\\]/.test(fwdHost)) {
        host = fwdHost;
      }
    }
    const fullUrl = `${protocol}://${host}${rawUrl}`;
    const hasBody = method !== "GET" && method !== "HEAD";

    const abortController = new AbortController();
    nodeRes.on("close", () => {
      if (!nodeRes.writableEnded) abortController.abort();
    });

    const headers = new Headers();
    for (const [k, v] of Object.entries(nodeReq.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }

    const webReq = new Request(fullUrl, {
      method,
      headers,
      body: hasBody ? nodeReq : undefined,
      signal: abortController.signal,
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);

    const webRes = await app.fetch(webReq);
    nodeRes.statusCode = webRes.status;
    webRes.headers.forEach((v, k) => {
      if (k.toLowerCase() === "set-cookie") return;
      nodeRes.setHeader(k, v);
    });
    const setCookies =
      typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
    if (setCookies.length > 0) {
      nodeRes.setHeader("Set-Cookie", setCookies);
    }

    if (!webRes.body) {
      nodeRes.end();
      return;
    }

    const reader = webRes.body.getReader();
    nodeRes.on("close", () => {
      if (!nodeRes.writableEnded) void reader.cancel().catch(() => {});
    });

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        nodeRes.write(value);
      }
    } finally {
      if (!nodeRes.writableEnded) nodeRes.end();
    }
  };
}

export function serveNode(
  app: { fetch(req: Request): Response | Promise<Response> },
  options: NodeAdapterOptions = {},
): Server {
  const port = options.port ?? (Number(process.env.PORT) || 3000);
  const hostname = options.hostname ?? "0.0.0.0";
  const server = createNodeHttpServer(createNodeHandler(app, options));
  server.listen(port, hostname, () => {
    options.onListen?.({ port, hostname });
  });
  return server;
}
