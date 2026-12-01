#!/usr/bin/env node
// c7t ("Construct") — Unified CLI (`c7t build`, `c7t start`, `c7t create <dir> [--db=...]`, or `c7t <dir>`)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffoldProject } from "./create.mjs";

const selfPkg = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf-8"),
);

function parseFlag(args, prefix) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith(`${prefix}=`)) return a.slice(prefix.length + 1);
    if (a === prefix && args[i + 1] && !args[i + 1].startsWith("-")) return args[i + 1];
  }
  return undefined;
}

function collectPositional(args, valuedFlags) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valuedFlags.has(a) && args[i + 1]) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

async function runCli() {
  const rawArgs = process.argv.slice(2);
  const cmd = rawArgs[0];

  if (cmd === "--version" || cmd === "-v") {
    console.log(selfPkg.version);
    return;
  }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(
      [
        "c7t (Construct) CLI",
        "",
        "Usage:",
        "  c7t <project-dir> [--db=sqlite|postgres|d1] [--install]   Scaffold a new c7t project",
        "  c7t create <dir> [--db=sqlite|postgres|d1] [--install]    Scaffold a new c7t project",
        "  c7t build [--adapter=<target>]                            Build client + SSR + SSG + adapter output",
        "  c7t start [--port=3000]                                   Start built Node production server",
        "  c7t --version                                             Print CLI version",
      ].join("\n"),
    );
    return;
  }

  if (cmd === "build") {
    const adapterFlag = parseFlag(rawArgs, "--adapter");
    const prerenderFlag = parseFlag(rawArgs, "--prerender");
    const rootFlag = parseFlag(rawArgs, "--root");

    const distViteUrl = new URL("../dist/vite.mjs", import.meta.url);
    const srcViteUrl = new URL("../src/vite.ts", import.meta.url);
    const viteMod = existsSync(fileURLToPath(distViteUrl))
      ? await import(distViteUrl.href)
      : await import(srcViteUrl.href);

    let prerender;
    if (prerenderFlag === "false" || prerenderFlag === "0") prerender = false;
    else if (prerenderFlag === "true" || prerenderFlag === "1" || prerenderFlag === "all")
      prerender = "all";
    else if (prerenderFlag === "marked") prerender = "marked";

    const result = await viteMod.buildApp({
      root: rootFlag ? resolve(process.cwd(), rootFlag) : process.cwd(),
      adapter: adapterFlag,
      prerender,
    });

    const pageCount = result.prerendered?.pages.length ?? 0;
    console.log(
      `[c7t] Built target "${result.adapter}" (${pageCount} prerendered page${pageCount === 1 ? "" : "s"}).`,
    );
    return;
  }

  if (cmd === "start") {
    const portFlag = parseFlag(rawArgs, "--port");
    if (portFlag) process.env.PORT = portFlag;
    process.env.NODE_ENV ??= "production";
    const startFile = resolve(process.cwd(), "dist", "server", "start.mjs");
    if (!existsSync(startFile)) {
      throw new Error(`Missing "${startFile}". Run \`c7t build\` first.`);
    }
    await import(pathToFileURL(startFile).href);
    return;
  }

  const targetArgs = cmd === "create" ? rawArgs.slice(1) : rawArgs;
  const dbFlag = parseFlag(targetArgs, "--db");
  const positional = collectPositional(targetArgs, new Set(["--db"]));
  const dir = positional[0] ?? "my-c7t-app";
  const force = rawArgs.includes("--force") || rawArgs.includes("-f");
  const install = rawArgs.includes("--install") || rawArgs.includes("-i");

  const absTarget = scaffoldProject(dir, { force, db: dbFlag });
  if (install) {
    if (process.platform === "win32") {
      execFileSync("cmd.exe", ["/d", "/s", "/c", "npm install"], {
        cwd: absTarget,
        stdio: "inherit",
      });
    } else {
      execFileSync("npm", ["install"], { cwd: absTarget, stdio: "inherit" });
    }
  }
  console.log(`\nConstructed c7t project in ./${dir}${dbFlag ? ` (Drizzle ${dbFlag})` : ""}`);
  const dbStep = dbFlag === "sqlite" || dbFlag === "postgres" ? "\n  npm run db:push" : "";
  const installStep = install ? "" : "\n  npm install";
  console.log(`\nNext steps:\n  cd ${dir}${installStep}${dbStep}\n  npm run dev\n`);
}

runCli().catch((err) => {
  console.error(`[c7t] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
