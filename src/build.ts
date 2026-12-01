// @fierst/c7t/vite — Automated 3-Stage Production Build Pipeline (`c7t build` / `buildApp()`)

import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildStaticSite } from "./adapters/static.ts";
import { buildVercelOutput } from "./adapters/vercel.ts";
import { prerenderApp, type PrerenderResult } from "./ssg.ts";
import {
  _setActiveSsrBuildContext,
  type C7tAdapterOption,
  type C7tBuildManifestFile,
  type C7tPluginOptions,
} from "./vite.ts";

export interface BuildAppOptions {
  /** Project root directory (default: `process.cwd()`) */
  root?: string;
  /** Override deployment adapter (`'node'`, `'cloudflare'`, `'vercel'`, `'bun'`, `'static'`, or preset object) */
  adapter?: C7tAdapterOption;
  /** Override static prerender mode (`true` / `'marked'`, `'all'`, or `false`) */
  prerender?: boolean | "marked" | "all";
  /** Vite log level (default: `'info'`) */
  logLevel?: "info" | "warn" | "error" | "silent";
}

export interface BuildAppResult {
  readonly adapter: "node" | "cloudflare" | "vercel" | "bun" | "static";
  readonly clientDir: string;
  readonly serverDir: string | null;
  readonly entryFile: string | null;
  readonly manifest: Record<string, string>;
  readonly styles: readonly string[];
  readonly prerendered: PrerenderResult | null;
}

async function loadViteApi(): Promise<{
  build: (inlineConfig?: Record<string, any>) => Promise<unknown>;
  resolveConfig: (inlineConfig: Record<string, any>, command: "build" | "serve") => Promise<any>;
}> {
  const vitePlusSpecifier = "vite-plus";
  try {
    return (await import(/* @vite-ignore */ vitePlusSpecifier)) as any;
  } catch {
    const viteSpecifier = "vite";
    return (await import(/* @vite-ignore */ viteSpecifier)) as any;
  }
}

function normalizeAdapter(input: C7tAdapterOption | undefined): {
  name: "node" | "cloudflare" | "vercel" | "bun" | "static";
  options: Record<string, any>;
} {
  if (!input) return { name: "node", options: {} };
  if (typeof input === "string") return { name: input, options: {} };
  return { name: input.name, options: input.options ?? {} };
}

/**
 * Execute the full 3-stage `c7t` production build:
 * 1. Client asset + island bundle (`dist/client` + `c7t-manifest.json` + hashed CSS)
 * 2. Self-contained SSR & RPC bundle (`dist/server/entry.mjs` with inline manifest + zero-FOUC `<link>` styles)
 * 3. Hybrid/Static prerendering (`__c7t.json` sidecars) + target adapter output (`node`, `cloudflare`, `vercel`, `bun`, `static`)
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<BuildAppResult> {
  const absRoot = resolve(options.root ?? process.cwd());
  const logLevel = options.logLevel ?? "info";
  const vite = await loadViteApi();

  // Discover `c7t(...)` options configured in the project's `vite.config.ts`
  const resolvedCfg = await vite.resolveConfig({ root: absRoot, logLevel: "silent" }, "build");
  const compilerPlugin = (resolvedCfg?.plugins ?? []).find((p: any) => p?.name === "c7t:compiler");
  const pluginOpts: C7tPluginOptions = compilerPlugin?.__c7tOptions ?? {};

  const { name: adapterName, options: adapterOpts } = normalizeAdapter(
    options.adapter ?? pluginOpts.adapter,
  );
  const prerenderOption = options.prerender ?? pluginOpts.prerender ?? "marked";

  const absClientDir = join(absRoot, "dist", "client");
  const absServerDir = join(absRoot, "dist", "server");

  // ---------------------------------------------------------------------------
  // Stage 1: Client Bundle (`dist/client`)
  // ---------------------------------------------------------------------------
  await vite.build({
    root: absRoot,
    logLevel,
    build: {
      outDir: "dist/client",
      emptyOutDir: true,
      ssr: false,
      rollupOptions: {
        input: "virtual:c7t/client-entry",
      },
    },
  });

  const manifestFile = join(absClientDir, "c7t-manifest.json");
  let manifestPayload: C7tBuildManifestFile = { manifest: {}, styles: [] };
  if (existsSync(manifestFile)) {
    manifestPayload = JSON.parse(readFileSync(manifestFile, "utf-8")) as C7tBuildManifestFile;
  }

  // ---------------------------------------------------------------------------
  // Stage 2: SSR Server Bundle (`dist/server/entry.mjs`)
  // ---------------------------------------------------------------------------
  _setActiveSsrBuildContext({
    manifest: manifestPayload.manifest,
    styles: manifestPayload.styles,
    adapterName,
  });
  try {
    await vite.build({
      root: absRoot,
      logLevel,
      ssr: {
        noExternal: [/^@fierst\//, "hono"],
      },
      build: {
        outDir: "dist/server",
        emptyOutDir: true,
        ssr: true,
        rollupOptions: {
          input: "virtual:c7t/ssr-entry",
          output: {
            format: "es",
            entryFileNames: "entry.mjs",
          },
        },
      },
    });
  } finally {
    _setActiveSsrBuildContext(null);
  }

  const serverEntryPath = join(absServerDir, "entry.mjs");

  // ---------------------------------------------------------------------------
  // Stage 3: Static Prerendering & Adapter Finalization
  // ---------------------------------------------------------------------------
  let prerendered: PrerenderResult | null = null;
  let entryFile: string | null = serverEntryPath;

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const ssrModuleUrl = `${pathToFileURL(serverEntryPath).href}?t=${Date.now()}`;
    const ssrMod = await import(/* @vite-ignore */ ssrModuleUrl);
    const app = ssrMod.app ?? ssrMod.default;
    const routeEntries = Array.isArray(ssrMod.routeEntries) ? ssrMod.routeEntries : [];

    if (adapterName === "static") {
      const staticOutDir = adapterOpts.outDir ? resolve(absRoot, adapterOpts.outDir) : absClientDir;
      prerendered = await buildStaticSite({
        app,
        routes: routeEntries,
        ...adapterOpts,
        outDir: staticOutDir,
      });
      await rm(absServerDir, { recursive: true, force: true });
      return {
        adapter: "static",
        clientDir: staticOutDir,
        serverDir: null,
        entryFile: null,
        manifest: manifestPayload.manifest,
        styles: manifestPayload.styles,
        prerendered,
      };
    }

    if (prerenderOption !== false && app && routeEntries.length > 0) {
      const prerenderAll = prerenderOption === true || prerenderOption === "all";
      const hasMarkedRoutes = routeEntries.some((r: any) => Boolean(r.prerender));
      if (prerenderAll || hasMarkedRoutes) {
        prerendered = await prerenderApp({
          app,
          routes: routeEntries,
          outDir: absClientDir,
          mode: prerenderAll ? "all" : "marked",
        });
      }
    }
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }

  if (adapterName === "node") {
    const startPath = join(absServerDir, "start.mjs");
    const trustProxyLine =
      adapterOpts.trustProxy !== undefined
        ? `  trustProxy: ${Boolean(adapterOpts.trustProxy)},\n`
        : "";
    const startSource =
      `import { fileURLToPath } from "node:url";\n` +
      `import { app, serveNode } from "./entry.mjs";\n\n` +
      `process.env.NODE_ENV ??= "production";\n` +
      `const clientDir = fileURLToPath(new URL("../client", import.meta.url));\n` +
      `const port = Number(process.env.PORT) || ${Number(adapterOpts.port) || 3000};\n` +
      `const hostname = process.env.HOST || ${JSON.stringify(adapterOpts.hostname ?? "0.0.0.0")};\n\n` +
      `export const server = serveNode(app, {\n` +
      `  port,\n` +
      `  hostname,\n` +
      `  clientDir,\n` +
      trustProxyLine +
      `  onListen: ({ port: activePort }) => {\n` +
      `    console.log(\`[c7t] Production server listening on http://localhost:\${activePort}\`);\n` +
      `  },\n` +
      `});\n` +
      `const shutdown = () => {\n` +
      `  server.closeAllConnections?.();\n` +
      `  server.close(() => process.exit(0));\n` +
      `};\n` +
      `process.once("SIGTERM", shutdown);\n` +
      `process.once("SIGINT", shutdown);\n`;
    await writeFile(startPath, startSource, "utf-8");
    entryFile = startPath;
  } else if (adapterName === "bun") {
    const startPath = join(absServerDir, "start.bun.mjs");
    const startSource =
      `import { fileURLToPath } from "node:url";\n` +
      `import { app, serveBun } from "./entry.mjs";\n\n` +
      `process.env.NODE_ENV ??= "production";\n` +
      `const clientDir = fileURLToPath(new URL("../client", import.meta.url));\n` +
      `const port = Number(process.env.PORT) || ${Number(adapterOpts.port) || 3000};\n` +
      `const hostname = process.env.HOST || ${JSON.stringify(adapterOpts.hostname ?? "0.0.0.0")};\n\n` +
      `export const server = serveBun(app, {\n` +
      `  port,\n` +
      `  hostname,\n` +
      `  clientDir,\n` +
      `  onListen: ({ port: activePort }) => {\n` +
      `    console.log(\`[c7t] Bun production server listening on http://localhost:\${activePort}\`);\n` +
      `  },\n` +
      `});\n` +
      `const shutdown = () => {\n` +
      `  server.stop(true);\n` +
      `  process.exit(0);\n` +
      `};\n` +
      `process.once("SIGTERM", shutdown);\n` +
      `process.once("SIGINT", shutdown);\n` +
      `export default server;\n`;
    await writeFile(startPath, startSource, "utf-8");
    entryFile = startPath;
  } else if (adapterName === "cloudflare") {
    const workerPath = join(absRoot, "dist", "worker.mjs");
    await mkdir(join(absRoot, "dist"), { recursive: true });
    const assetsBinding = adapterOpts.assetsBinding ?? "ASSETS";
    const workerSource =
      `import { app, cloudflareAdapter } from "./server/entry.mjs";\n` +
      `export default cloudflareAdapter(app, { assetsBinding: ${JSON.stringify(assetsBinding)} });\n`;
    await writeFile(workerPath, workerSource, "utf-8");
    entryFile = workerPath;
  } else if (adapterName === "vercel") {
    const vercelResult = await buildVercelOutput({
      rootDir: absRoot,
      clientDir: "dist/client",
      serverDir: "dist/server",
      serverEntry: "entry.mjs",
      ...adapterOpts,
    });
    entryFile = join(vercelResult.functionDir, "index.mjs");
  }

  return {
    adapter: adapterName,
    clientDir: absClientDir,
    serverDir: absServerDir,
    entryFile,
    manifest: manifestPayload.manifest,
    styles: manifestPayload.styles,
    prerendered,
  };
}
