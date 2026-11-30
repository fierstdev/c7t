# 07. Databases, `defineDb()`, and Drizzle ORM

`@fierst/c7t` keeps its core runtime 100% database-agnostic while providing a first-class paved road for SQL databases through two pieces:

1. **`defineDb()` (`@fierst/c7t/server`):** A zero-dependency, lazy database proxy that seamlessly bridges Node/Bun connection pools (`process.env.DATABASE_URL`) and Cloudflare Workers per-request bindings (`req.env.DB` D1 / Hyperdrive) without passing `db` arguments through every function.
2. **`c7t create --db=sqlite|postgres|d1`:** Opt-in project scaffolding powered by **[Drizzle ORM](https://orm.drizzle.team)** + **`drizzle-valibot`**, turning a single SQL table definition into your database schema, TypeScript row types, and `server(Schema, fn)` Standard Schema v1 validator!

---

## 1. Scaffold a Project with Drizzle (`--db`)

Choose your database target when scaffolding a project (omit `--db` if you don't need a database):

```bash
# Local SQLite / Turso / LibSQL (zero native C++ compile — works everywhere)
npx @fierst/c7t my-app --db=sqlite

# PostgreSQL / Neon / Supabase
npx @fierst/c7t my-app --db=postgres

# Cloudflare Workers D1 (auto-configures cloudflarePreset() + wrangler.jsonc)
npx @fierst/c7t my-app --db=d1
```

Push your initial schema and launch the dev server + visual database studio:

```bash
cd my-app
npm install
npm run db:push      # Push src/db/schema.ts directly to your database
npm run dev          # Start Construct at http://localhost:5173
npm run db:studio    # Optional: inspect tables in Drizzle Studio
```

---

## 2. How `defineDb()` Solves Singleton Pools & Edge Bindings

In traditional frameworks, switching from Node/Bun (where you want **one module-level connection pool** reused across requests) to Cloudflare Workers (where D1 and Hyperdrive bindings are injected **per request** on `env.DB` inside `fetch(req, env)`) forces you to refactor every helper function to accept `(db, ...)` as an argument.

`defineDb(factory, options?)` eliminates that split using `c7t`'s `AsyncLocalStorage` request store:

- **Lazy Initialization:** Importing `db` at module top-level opens **zero connections** until a query actually runs—keeping build-time route discovery and edge cold starts instantaneous.
- **Smart `scope: "auto"` Caching (Default):**
  - When running on Node.js, Bun, or Vercel against `process.env`, `defineDb()` initializes your pool once and reuses the singleton across requests.
  - When running on Cloudflare Workers with request bindings (`req.env.DB`), `defineDb()` caches the Drizzle wrapper in a `WeakMap` keyed by `req.env`—isolating bindings cleanly with zero per-query allocation overhead.
- **Private-Field Safe:** Method accesses bind the underlying client (`Reflect.get` + `.bind()`), so native classes using ES `#private` fields (such as Node's built-in `node:sqlite` `DatabaseSync`) work out of the box.

### Example A: SQLite / LibSQL / Turso (`--db=sqlite`)

```ts
// src/db/index.ts
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { defineDb } from "@fierst/c7t/server";
import * as schema from "./schema";

export const db = defineDb((env) => {
  const client = createClient({
    url: env.DATABASE_URL ?? "file:local.db",
    authToken: env.DATABASE_AUTH_TOKEN,
  });
  return drizzle(client, { schema });
});

export * from "./schema";
```

### Example B: Cloudflare Workers D1 (`--db=d1`)

```ts
// src/db/index.ts
import { drizzle } from "drizzle-orm/d1";
import { defineDb } from "@fierst/c7t/server";
import * as schema from "./schema";

export const db = defineDb((env) => {
  if (!env.DB) throw new Error('Missing Cloudflare D1 binding "DB"');
  return drizzle(env.DB, { schema });
});

export * from "./schema";
```

---

## 3. Single Source of Truth: SQL Table -> Standard Schema -> `server()`

Because `drizzle-valibot` (and `drizzle-zod`) implement **Standard Schema v1**, `createInsertSchema(table)` passes directly into `server(Schema, fn)`—giving you SQL constraints, runtime HTTP `400` validation, TypeScript inference, and `err.fields` form errors from **one** schema definition:

```ts
// src/db/schema.ts
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-valibot";
import * as v from "valibot";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const InsertProjectSchema = createInsertSchema(projects, {
  name: v.pipe(v.string(), v.trim(), v.minLength(2, "Name must be at least 2 characters")),
  slug: v.pipe(v.string(), v.regex(/^[a-z0-9-]+$/, "Use lowercase letters, numbers, and hyphens")),
});
```

Use it directly inside a colocated route (Oxc strips `drizzle-orm` and `../db` from the browser bundle automatically):

```tsx
// src/routes/projects/index.tsx
import { desc } from "drizzle-orm";
import { head, server, ValidationError } from "@fierst/c7t";
import { db, InsertProjectSchema, projects } from "../../db";

export const listProjects = server(async () => {
  return db.select().from(projects).orderBy(desc(projects.createdAt));
});

export const createProject = server(InsertProjectSchema, async (input) => {
  const [created] = await db
    .insert(projects)
    .values({ name: input.name, slug: input.slug })
    .returning();
  return created;
});

export default function* ProjectsPage() {
  let rows = yield* listProjects();
  let name = "";
  let slug = "";
  let errors: Record<string, string> = {};

  head({ title: "Projects" });

  return () => (
    <main>
      <h1>Projects ({rows.length})</h1>

      <form
        onSubmit={async (e) => {
          e.preventDefault();
          errors = {};
          try {
            const created = await createProject({ name, slug });
            rows = [created, ...rows];
            name = "";
            slug = "";
          } catch (err) {
            if (err instanceof ValidationError) {
              errors = err.fields;
              return;
            }
            throw err;
          }
        }}
      >
        <input bind:value={name} placeholder="Project name" />
        {errors.name && <span class="error">{errors.name}</span>}

        <input bind:value={slug} placeholder="project-slug" />
        {errors.slug && <span class="error">{errors.slug}</span>}

        <button type="submit">Create Project</button>
      </form>

      <ul>
        {rows.map((p) => (
          <li key={p.id}>
            <a href={`/projects/${p.slug}`}>{p.name}</a>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

---

## 4. Using Built-In `node:sqlite`, `Bun.sql`, or Kysely

`defineDb()` is completely ORM-agnostic. For zero-dependency local tools on Node.js 22.5+, you can even wrap Node's built-in `node:sqlite` directly:

```ts
import { DatabaseSync } from "node:sqlite";
import { defineDb } from "@fierst/c7t/server";

export const sqlite = defineDb((env) => {
  const conn = new DatabaseSync(env.SQLITE_PATH ?? "./app.db");
  conn.exec("PRAGMA journal_mode = WAL;");
  return conn;
});
```

Need the raw unwrapped instance for `instanceof` checks or driver plugins? Access **`db.$client`**.
