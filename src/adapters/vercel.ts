// @fierst/c7t/vercel — Zero-Dependency Vercel Build Output API v3 Adapter

import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface VercelAdapterOptions {
  /** Project root directory (default: `process.cwd()`) */
  rootDir?: string;
  /** Built client + SSG assets directory relative to `rootDir` (default: `'dist/client'`) */
  clientDir?: string;
  /** Built SSR server directory relative to `rootDir` (default: `'dist/server'`) */
  serverDir?: string;
  /** Server entry filename inside `serverDir` (default: `'entry.mjs'`) */
  serverEntry?: string;
  /** Vercel Build Output directory relative to `rootDir` (default: `'.vercel/output'`) */
  outDir?: string;
  /** Vercel Node.js function runtime identifier (default: `'nodejs22.x'`) */
  runtime?: string;
  /** Optional Vercel function deployment regions (e.g. `['iad1']`) */
  regions?: readonly string[];
  /** Optional maximum execution duration in seconds */
  maxDuration?: number;
  /** Optional function memory size in MB */
  memory?: number;
}

export interface VercelBuildResult {
  readonly outDir: string;
  readonly staticDir: string;
  readonly functionDir: string;
  readonly configPath: string;
}

/**
 * Declarative adapter preset for `c7t({ adapter: vercelAdapter() })` in `vite.config.ts`.
 */
export function vercelAdapter(options: VercelAdapterOptions = {}) {
  return { name: "vercel" as const, options };
}

/**
 * Emit a complete Vercel Build Output API v3 directory (`.vercel/output`) serving static assets
 * and prerendered SSG pages/sidecars from Vercel's edge CDN and routing dynamic SSR + NDJSON RPCs
 * to a Web-Standard serverless function (`functions/index.func`).
 */
export async function buildVercelOutput(
  options: VercelAdapterOptions = {},
): Promise<VercelBuildResult> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const absClientDir = resolve(rootDir, options.clientDir ?? "dist/client");
  const absServerDir = resolve(rootDir, options.serverDir ?? "dist/server");
  const serverEntry = options.serverEntry ?? "entry.mjs";
  const absOutDir = resolve(rootDir, options.outDir ?? ".vercel/output");

  const staticDir = join(absOutDir, "static");
  const functionDir = join(absOutDir, "functions", "index.func");
  const bundledServerDir = join(functionDir, "_server");
  const configPath = join(absOutDir, "config.json");

  await rm(absOutDir, { recursive: true, force: true });
  await mkdir(staticDir, { recursive: true });
  await mkdir(bundledServerDir, { recursive: true });

  // 1. Copy static assets & prerendered SSG HTML + `__c7t.json` sidecars
  if (existsSync(absClientDir)) {
    await cp(absClientDir, staticDir, {
      recursive: true,
      filter: (src) => {
        const name = basename(src);
        return name !== "c7t-manifest.json" && name !== "blokd-manifest.json";
      },
    });
  }

  // 2. Copy compiled SSR server bundle into `functions/index.func/_server`
  if (!existsSync(join(absServerDir, serverEntry))) {
    throw new Error(
      `[c7t Vercel] Missing compiled server entry at "${join(absServerDir, serverEntry)}". Run the SSR build first.`,
    );
  }
  await cp(absServerDir, bundledServerDir, { recursive: true });

  // 3. Emit ESM `package.json`, Web `fetch` handler `index.mjs`, and `.vc-config.json`
  await writeFile(
    join(functionDir, "package.json"),
    JSON.stringify({ type: "module" }, null, 2) + "\n",
    "utf-8",
  );

  const normalizedEntry = serverEntry.replace(/\\/g, "/").replace(/^\/+/, "");
  const handlerSource =
    `import app from "./_server/${normalizedEntry}";\n` +
    `export default {\n` +
    `  fetch(request) {\n` +
    `    return app.fetch(request);\n` +
    `  },\n` +
    `};\n`;
  await writeFile(join(functionDir, "index.mjs"), handlerSource, "utf-8");

  const vcConfig: Record<string, unknown> = {
    runtime: options.runtime ?? "nodejs22.x",
    handler: "index.mjs",
    launcherType: "Nodejs",
    shouldAddHelpers: false,
  };
  if (options.regions && options.regions.length > 0) vcConfig.regions = [...options.regions];
  if (options.maxDuration !== undefined) vcConfig.maxDuration = options.maxDuration;
  if (options.memory !== undefined) vcConfig.memory = options.memory;

  await writeFile(
    join(functionDir, ".vc-config.json"),
    JSON.stringify(vcConfig, null, 2) + "\n",
    "utf-8",
  );

  // 4. Emit Vercel Build Output v3 routing config
  const vercelConfig = {
    version: 3,
    routes: [
      {
        src: "^/assets/(.*)$",
        headers: { "cache-control": "public, max-age=31536000, immutable" },
        continue: true,
      },
      { handle: "filesystem" },
      { src: "/(.*)", dest: "/index" },
    ],
  };
  await writeFile(configPath, JSON.stringify(vercelConfig, null, 2) + "\n", "utf-8");

  return {
    outDir: absOutDir,
    staticDir,
    functionDir,
    configPath,
  };
}

export default vercelAdapter;
