import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite-plus";
import { playwright } from "vite-plus/test/browser-playwright";
import c7t from "./src/vite.ts";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const blokdDir = resolve(rootDir, "../blokd");

export default defineConfig({
  plugins: [
    c7t({ routesDir: "example/routes" }),
    {
      name: "c7t:example-test-bridge",
      configureServer(viteServer) {
        viteServer.middlewares.use(async (nodeReq: any, nodeRes: any, next: any) => {
          const rawUrl: string = nodeReq.url || "/";
          const isRpc = rawUrl.startsWith("/_c7t/rpc/");
          const isApi = rawUrl.startsWith("/api/");
          const isSsrProxy = rawUrl.startsWith("/_ssr/");
          if (!isRpc && !isApi && !isSsrProxy) return next();

          try {
            const mod = await viteServer.ssrLoadModule("/example/app.ts");
            const app = mod.default;
            const forwardedPath = isSsrProxy ? rawUrl.slice("/_ssr".length) || "/" : rawUrl;
            const host = nodeReq.headers.host || "localhost";
            const fullUrl = `http://${host}${forwardedPath}`;
            const method = nodeReq.method || "GET";
            const hasBody = method !== "GET" && method !== "HEAD";

            const chunks: Buffer[] = [];
            if (hasBody) {
              for await (const chunk of nodeReq) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              }
            }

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
              body: hasBody ? Buffer.concat(chunks) : undefined,
              signal: abortController.signal,
            });

            const webRes: Response = await app.fetch(webReq);
            nodeRes.statusCode = webRes.status;
            webRes.headers.forEach((v, k) => nodeRes.setHeader(k, v));

            if (!webRes.body) {
              nodeRes.end();
              return;
            }
            const reader = webRes.body.getReader();
            nodeRes.on("close", () => {
              if (!nodeRes.writableEnded) {
                abortController.abort();
                void reader.cancel().catch(() => {});
              }
            });
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                nodeRes.write(value);
              }
            } finally {
              if (abortController.signal.aborted) {
                await reader.cancel().catch(() => {});
              }
              if (!nodeRes.writableEnded) nodeRes.end();
            }
          } catch (err) {
            next(err);
          }
        });
      },
    },
  ],

  resolve: {
    alias: {
      "@fierst/c7t/client": resolve(rootDir, "src/client.ts"),
      "@fierst/c7t/router": resolve(rootDir, "src/router.ts"),
      "@fierst/c7t/server": resolve(rootDir, "src/server.ts"),
      "@fierst/c7t/ssg": resolve(rootDir, "src/ssg.ts"),
      "@fierst/c7t/node": resolve(rootDir, "src/adapters/node.ts"),
      "@fierst/c7t/cloudflare": resolve(rootDir, "src/adapters/cloudflare.ts"),
      "@fierst/c7t/vercel": resolve(rootDir, "src/adapters/vercel.ts"),
      "@fierst/c7t/bun": resolve(rootDir, "src/adapters/bun.ts"),
      "@fierst/c7t/static": resolve(rootDir, "src/adapters/static.ts"),
      "@fierst/c7t/vite": resolve(rootDir, "src/vite.ts"),
      "@fierst/c7t": resolve(rootDir, "src/index.ts"),
      "@fierst/blokd/jsx-runtime": resolve(blokdDir, "src/jsx-runtime.ts"),
      "@fierst/blokd/jsx-dev-runtime": resolve(blokdDir, "src/jsx-runtime.ts"),
      "@fierst/blokd/router": resolve(blokdDir, "src/router.ts"),
      "@fierst/blokd/ssr": resolve(blokdDir, "src/ssr.ts"),
      "@fierst/blokd/revive": resolve(blokdDir, "src/revive.ts"),
      "@fierst/blokd/vite": resolve(blokdDir, "src/vite.ts"),
      "@fierst/blokd": resolve(blokdDir, "src/index.ts"),
    },
  },

  pack: {
    entry: [
      "src/index.ts",
      "src/client.ts",
      "src/router.ts",
      "src/server.ts",
      "src/ssg.ts",
      "src/adapters/node.ts",
      "src/adapters/cloudflare.ts",
      "src/adapters/vercel.ts",
      "src/adapters/bun.ts",
      "src/adapters/static.ts",
      "src/vite.ts",
    ],
    format: ["esm"],
    dts: true,
    clean: true,
  },

  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["tests/*.test.{ts,tsx}"],
        },
      },
      {
        extends: true,
        test: {
          name: "browser",
          include: ["tests/browser/**/*.test.{ts,tsx}"],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },

  lint: {
    ignorePatterns: ["dist/**", "template/**"],
    rules: {
      "require-yield": "off",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },

  fmt: {
    ignorePatterns: ["dist/**", "template/**"],
  },
});
