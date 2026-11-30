#!/usr/bin/env node
// c7t ("Construct") — Zero-Dependency Project Scaffolder (`npx @fierst/c7t my-app`)

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function scaffoldProject(targetDir, options = {}) {
  const absTarget = resolve(process.cwd(), targetDir);
  if (existsSync(absTarget) && readdirSync(absTarget).length > 0 && !options.force) {
    throw new Error(`Target directory "${targetDir}" already exists and is not empty.`);
  }

  mkdirSync(absTarget, { recursive: true });
  const templateDir = join(pkgRoot, "template");
  cpSync(templateDir, absTarget, { recursive: true });

  // Rename `gitignore` -> `.gitignore` (npm strips `.gitignore` from tarballs unless named `gitignore`)
  const rawGitignore = join(absTarget, "gitignore");
  if (existsSync(rawGitignore)) {
    writeFileSync(join(absTarget, ".gitignore"), readFileSync(rawGitignore, "utf-8"));
  }

  // Copy `llms.txt` so AI coding tools know idiomatic c7t + Blokd immediately
  const llmsSrc = join(pkgRoot, "llms.txt");
  if (existsSync(llmsSrc)) {
    cpSync(llmsSrc, join(absTarget, "llms.txt"));
  }

  // Stamp project name in `package.json`
  const pkgJsonPath = join(absTarget, "package.json");
  if (existsSync(pkgJsonPath)) {
    const rawName =
      (options.name ?? basename(absTarget))
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, "-")
        .replace(/^-+|-+$/g, "") || "c7t-app";
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    pkg.name = rawName;
    writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n");
  }

  return absTarget;
}

const isDirectCli =
  process.argv[1] &&
  resolve(process.argv[1]).replace(/\\/g, "/") ===
    fileURLToPath(import.meta.url).replace(/\\/g, "/");

if (isDirectCli) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  const dir = args[0] ?? "my-c7t-app";
  try {
    scaffoldProject(dir);
    console.log(`\nConstructed c7t project in ./${dir}`);
    console.log(`\nNext steps:\n  cd ${dir}\n  npm install\n  npm run dev\n`);
  } catch (err) {
    console.error(`[c7t] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
