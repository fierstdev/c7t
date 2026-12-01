#!/usr/bin/env node
// c7t ("Construct") — Zero-Dependency Project Scaffolder (`npx @fierst/c7t my-app [--db=sqlite|postgres|d1]`)

import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const selfPkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
const VALID_DB_PRESETS = new Set(["sqlite", "postgres", "d1"]);

function parseFlag(args, prefix) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith(`${prefix}=`)) return a.slice(prefix.length + 1);
    if (a === prefix && args[i + 1] && !args[i + 1].startsWith("-")) return args[i + 1];
  }
  return undefined;
}

function writeDbFiles(absTarget, pkgName, dbPreset, pkg) {
  const dbDir = join(absTarget, "src", "db");
  mkdirSync(dbDir, { recursive: true });

  pkg.dependencies["drizzle-orm"] = "^0.40.0";
  pkg.dependencies["drizzle-valibot"] = "^0.4.0";
  pkg.dependencies["valibot"] = "^1.0.0";
  pkg.devDependencies["drizzle-kit"] = "^0.30.0";

  pkg.scripts["db:generate"] = "drizzle-kit generate";
  pkg.scripts["db:push"] = "drizzle-kit push";
  pkg.scripts["db:studio"] = "drizzle-kit studio";

  const sqliteSchema =
    `import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";\n` +
    `import { createInsertSchema } from "drizzle-valibot";\n` +
    `import * as v from "valibot";\n\n` +
    `export const notes = sqliteTable("notes", {\n` +
    `  id: integer("id").primaryKey({ autoIncrement: true }),\n` +
    `  text: text("text").notNull(),\n` +
    `  createdAt: integer("created_at", { mode: "timestamp" })\n` +
    `    .notNull()\n` +
    `    .$defaultFn(() => new Date()),\n` +
    `});\n\n` +
    `export const InsertNoteSchema = createInsertSchema(notes, {\n` +
    `  text: v.pipe(v.string(), v.trim(), v.minLength(1, "Please enter a note")),\n` +
    `});\n`;

  if (dbPreset === "sqlite") {
    pkg.dependencies["@libsql/client"] = "^0.15.0";
    writeFileSync(join(dbDir, "schema.ts"), sqliteSchema);
    writeFileSync(
      join(dbDir, "index.ts"),
      `import { createClient } from "@libsql/client";\n` +
        `import { drizzle } from "drizzle-orm/libsql";\n` +
        `import { defineDb } from "@fierst/c7t/server";\n` +
        `import * as schema from "./schema";\n\n` +
        `export const db = defineDb((env) => {\n` +
        `  const client = createClient({\n` +
        `    url: env.DATABASE_URL ?? "file:local.db",\n` +
        `    authToken: env.DATABASE_AUTH_TOKEN,\n` +
        `  });\n` +
        `  return drizzle(client, { schema });\n` +
        `});\n\n` +
        `export * from "./schema";\n`,
    );
    writeFileSync(
      join(absTarget, "drizzle.config.ts"),
      `import { defineConfig } from "drizzle-kit";\n\n` +
        `export default defineConfig({\n` +
        `  schema: "./src/db/schema.ts",\n` +
        `  out: "./drizzle",\n` +
        `  dialect: "sqlite",\n` +
        `  dbCredentials: {\n` +
        `    url: process.env.DATABASE_URL ?? "file:local.db",\n` +
        `  },\n` +
        `});\n`,
    );
    const envBody = `DATABASE_URL="file:local.db"\n# Optional Turso token:\n# DATABASE_AUTH_TOKEN=""\n`;
    writeFileSync(join(absTarget, ".env.example"), envBody);
    writeFileSync(join(absTarget, ".env"), `DATABASE_URL="file:local.db"\n`);
  } else if (dbPreset === "postgres") {
    pkg.dependencies["postgres"] = "^3.4.5";
    writeFileSync(
      join(dbDir, "schema.ts"),
      `import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";\n` +
        `import { createInsertSchema } from "drizzle-valibot";\n` +
        `import * as v from "valibot";\n\n` +
        `export const notes = pgTable("notes", {\n` +
        `  id: serial("id").primaryKey(),\n` +
        `  text: text("text").notNull(),\n` +
        `  createdAt: timestamp("created_at").defaultNow().notNull(),\n` +
        `});\n\n` +
        `export const InsertNoteSchema = createInsertSchema(notes, {\n` +
        `  text: v.pipe(v.string(), v.trim(), v.minLength(1, "Please enter a note")),\n` +
        `});\n`,
    );
    writeFileSync(
      join(dbDir, "index.ts"),
      `import { drizzle } from "drizzle-orm/postgres-js";\n` +
        `import postgres from "postgres";\n` +
        `import { defineDb } from "@fierst/c7t/server";\n` +
        `import * as schema from "./schema";\n\n` +
        `export const db = defineDb((env) => {\n` +
        `  if (!env.DATABASE_URL) {\n` +
        `    throw new Error("Missing DATABASE_URL environment variable");\n` +
        `  }\n` +
        `  const client = postgres(env.DATABASE_URL);\n` +
        `  return drizzle(client, { schema });\n` +
        `});\n\n` +
        `export * from "./schema";\n`,
    );
    writeFileSync(
      join(absTarget, "drizzle.config.ts"),
      `import { defineConfig } from "drizzle-kit";\n\n` +
        `export default defineConfig({\n` +
        `  schema: "./src/db/schema.ts",\n` +
        `  out: "./drizzle",\n` +
        `  dialect: "postgresql",\n` +
        `  dbCredentials: {\n` +
        `    url: process.env.DATABASE_URL!,\n` +
        `  },\n` +
        `});\n`,
    );
    writeFileSync(
      join(absTarget, ".env.example"),
      `DATABASE_URL="postgres://postgres:postgres@localhost:5432/${pkgName.replace(/-/g, "_")}"\n`,
    );
  } else if (dbPreset === "d1") {
    pkg.devDependencies["wrangler"] = "^4.0.0";
    pkg.scripts["deploy"] = "c7t build && wrangler deploy";
    writeFileSync(join(dbDir, "schema.ts"), sqliteSchema);
    writeFileSync(
      join(dbDir, "index.ts"),
      `import { drizzle } from "drizzle-orm/d1";\n` +
        `import { defineDb } from "@fierst/c7t/server";\n` +
        `import * as schema from "./schema";\n\n` +
        `export const db = defineDb((env) => {\n` +
        `  if (!env.DB) {\n` +
        `    throw new Error('Missing Cloudflare D1 binding "DB" on req.env');\n` +
        `  }\n` +
        `  return drizzle(env.DB, { schema });\n` +
        `});\n\n` +
        `export * from "./schema";\n`,
    );
    writeFileSync(
      join(absTarget, "drizzle.config.ts"),
      `import { defineConfig } from "drizzle-kit";\n\n` +
        `export default defineConfig({\n` +
        `  schema: "./src/db/schema.ts",\n` +
        `  out: "./drizzle",\n` +
        `  dialect: "sqlite",\n` +
        `});\n`,
    );
    writeFileSync(
      join(absTarget, "vite.config.ts"),
      `import { defineConfig } from "vite-plus";\n` +
        `import c7t from "@fierst/c7t/vite";\n` +
        `import { cloudflarePreset } from "@fierst/c7t/cloudflare";\n\n` +
        `export default defineConfig({\n` +
        `  plugins: [c7t({ adapter: cloudflarePreset() })],\n` +
        `  lint: {\n` +
        `    ignorePatterns: ["node_modules/**", "dist/**", ".wrangler/**"],\n` +
        `    rules: {\n` +
        `      "require-yield": "off",\n` +
        `    },\n` +
        `    options: {\n` +
        `      typeAware: true,\n` +
        `      typeCheck: true,\n` +
        `    },\n` +
        `  },\n` +
        `});\n`,
    );
    writeFileSync(
      join(absTarget, "wrangler.jsonc"),
      JSON.stringify(
        {
          name: pkgName,
          main: "dist/worker.mjs",
          compatibility_date: "2026-01-01",
          compatibility_flags: ["nodejs_als"],
          assets: {
            directory: "dist/client",
            binding: "ASSETS",
          },
          d1_databases: [
            {
              binding: "DB",
              database_name: `${pkgName}-db`,
              database_id: "00000000-0000-0000-0000-000000000000",
            },
          ],
        },
        null,
        2,
      ) + "\n",
    );
  }

  // Upgrade `src/routes/index.tsx` to use Drizzle + `InsertNoteSchema` (Standard Schema v1) + `ValidationError`
  writeFileSync(
    join(absTarget, "src", "routes", "index.tsx"),
    `import { desc } from "drizzle-orm";\n` +
      `import { head, server, ValidationError } from "@fierst/c7t";\n` +
      `import { db, InsertNoteSchema, notes } from "../db";\n\n` +
      `export const getNotes = server(async () => {\n` +
      `  return db.select().from(notes).orderBy(desc(notes.id));\n` +
      `});\n\n` +
      `export const addNote = server(InsertNoteSchema, async (input) => {\n` +
      `  const [created] = await db.insert(notes).values({ text: input.text }).returning();\n` +
      `  return created;\n` +
      `});\n\n` +
      `export default function* HomePage() {\n` +
      `  let items = yield* getNotes();\n` +
      `  let draft = "";\n` +
      `  let error = "";\n\n` +
      `  head({ title: "Construct + Drizzle" });\n\n` +
      `  return () => (\n` +
      `    <main>\n` +
      `      <h1>Construct (c7t) + Drizzle</h1>\n` +
      `      <form\n` +
      `        class="note-form"\n` +
      `        onSubmit={async (e) => {\n` +
      `          e.preventDefault();\n` +
      `          error = "";\n` +
      `          try {\n` +
      `            const created = await addNote({ text: draft });\n` +
      `            items = [created, ...items];\n` +
      `            draft = "";\n` +
      `          } catch (err) {\n` +
      `            if (err instanceof ValidationError) {\n` +
      `              error = err.fields.text ?? err.message;\n` +
      `              return;\n` +
      `            }\n` +
      `            throw err;\n` +
      `          }\n` +
      `        }}\n` +
      `      >\n` +
      `        <input bind:value={draft} placeholder="Write a note..." />\n` +
      `        <button type="submit">Save</button>\n` +
      `      </form>\n` +
      `      {error && <p role="alert">{error}</p>}\n` +
      `      <ul>\n` +
      `        {items.map((item) => (\n` +
      `          <li key={item.id}>{item.text}</li>\n` +
      `        ))}\n` +
      `      </ul>\n` +
      `    </main>\n` +
      `  );\n` +
      `}\n`,
  );
}

export function scaffoldProject(targetDir, options = {}) {
  if (options.db !== undefined && !VALID_DB_PRESETS.has(options.db)) {
    throw new Error(
      `Unsupported --db preset "${options.db}". Expected one of: sqlite, postgres, d1.`,
    );
  }

  const absTarget = resolve(process.cwd(), targetDir);
  if (existsSync(absTarget) && readdirSync(absTarget).length > 0 && !options.force) {
    throw new Error(`Target directory "${targetDir}" already exists and is not empty.`);
  }

  mkdirSync(absTarget, { recursive: true });
  const templateDir = join(pkgRoot, "template");
  cpSync(templateDir, absTarget, { recursive: true });

  // Rename `gitignore` -> `.gitignore`
  const rawGitignore = join(absTarget, "gitignore");
  if (existsSync(rawGitignore)) {
    writeFileSync(join(absTarget, ".gitignore"), readFileSync(rawGitignore, "utf-8"));
    rmSync(rawGitignore, { force: true });
  }

  // Copy `llms.txt` so AI coding tools know idiomatic c7t + Blokd + Drizzle immediately
  const llmsSrc = join(pkgRoot, "llms.txt");
  if (existsSync(llmsSrc)) {
    cpSync(llmsSrc, join(absTarget, "llms.txt"));
  }

  // Stamp project name & optional `--db` Drizzle setup in `package.json`
  const pkgJsonPath = join(absTarget, "package.json");
  if (existsSync(pkgJsonPath)) {
    const rawName =
      (options.name ?? basename(absTarget))
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, "-")
        .replace(/^-+|-+$/g, "") || "c7t-app";
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8"));
    pkg.name = rawName;
    if (pkg.dependencies?.["@fierst/c7t"]) {
      pkg.dependencies["@fierst/c7t"] = `^${selfPkg.version}`;
    }
    if (pkg.dependencies?.["@fierst/blokd"] && selfPkg.dependencies?.["@fierst/blokd"]) {
      pkg.dependencies["@fierst/blokd"] = selfPkg.dependencies["@fierst/blokd"];
    }
    if (options.db) {
      writeDbFiles(absTarget, rawName, options.db, pkg);
    }
    writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n");
  }

  return absTarget;
}

const isDirectCli =
  process.argv[1] &&
  resolve(process.argv[1]).replace(/\\/g, "/") ===
    fileURLToPath(import.meta.url).replace(/\\/g, "/");

if (isDirectCli) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes("--version") || rawArgs.includes("-v")) {
    console.log(selfPkg.version);
    process.exit(0);
  }
  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    console.log(
      [
        "create-c7t",
        "",
        "Usage:",
        "  npx @fierst/c7t [project-dir] [--db=sqlite|postgres|d1] [--install] [--force]",
      ].join("\n"),
    );
    process.exit(0);
  }
  const dbFlag = parseFlag(rawArgs, "--db");
  const force = rawArgs.includes("--force") || rawArgs.includes("-f");
  const install = rawArgs.includes("--install") || rawArgs.includes("-i");
  const positional = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--db" && rawArgs[i + 1]) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) positional.push(a);
  }
  const dir = positional[0] ?? "my-c7t-app";
  try {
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
  } catch (err) {
    console.error(`[c7t] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
