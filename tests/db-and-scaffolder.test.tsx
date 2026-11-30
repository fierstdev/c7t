import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vite-plus/test";
import { server } from "@fierst/c7t";
import { createServer, defineDb, registerServerFn } from "@fierst/c7t/server";
import { scaffoldProject } from "../bin/create.mjs";

describe("defineDb() & c7t --db Drizzle scaffolder presets", () => {
  it("lazily initializes singletons, preserves ES #private fields + node:sqlite DatabaseSync, and isolates Cloudflare Workers req.env.DB bindings", async () => {
    let initCount = 0;

    class PrivateSqliteWrapper {
      #sqlite: DatabaseSync;
      readonly tag: string;

      constructor(tag: string) {
        this.tag = tag;
        this.#sqlite = new DatabaseSync(":memory:");
        this.#sqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
      }

      insert(label: string) {
        this.#sqlite.prepare("INSERT INTO items (label) VALUES (?)").run(label);
      }

      all(): { id: number; label: string }[] {
        return this.#sqlite.prepare("SELECT id, label FROM items ORDER BY id ASC").all() as any;
      }
    }

    const db = defineDb((env) => {
      initCount++;
      if (env.DB) {
        return env.DB as PrivateSqliteWrapper;
      }
      return new PrivateSqliteWrapper(env.DB_TAG ?? "node-singleton");
    });

    // Lazy: 0 initializations before first query
    expect(initCount).toBe(0);

    registerServerFn("db_add_and_list", async (label: string) => {
      db.insert(label);
      return { tag: db.tag, rows: db.all() };
    });

    const app = createServer({
      routes: [
        {
          file: "index.tsx",
          component: function* DbPage() {
            const list = yield* server(async () => ({ tag: db.tag, rows: db.all() }))();
            return () => (
              <p>
                {list.tag}:{list.rows.map((r) => r.label).join(",")}
              </p>
            );
          },
        },
      ],
    });

    // 1. Node singleton behavior (no Cloudflare c.env bindings)
    const r1 = await app.request("http://localhost/_c7t/rpc/db_add_and_list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["alpha"] }),
    });
    const j1 = await r1.json();
    expect(j1).toEqual({
      ok: true,
      value: { tag: "node-singleton", rows: [{ id: 1, label: "alpha" }] },
    });
    expect(initCount).toBe(1);

    const r2 = await app.request("http://localhost/_c7t/rpc/db_add_and_list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["beta"] }),
    });
    const j2 = await r2.json();
    expect(j2.value.rows).toHaveLength(2);
    // Reused exact singleton across requests!
    expect(initCount).toBe(1);

    // 2. Cloudflare Workers per-binding isolation (`app.fetch(req, env)`)
    const d1TenantA = new PrivateSqliteWrapper("d1-tenant-a");
    const d1TenantB = new PrivateSqliteWrapper("d1-tenant-b");
    const cfEnvA = { DB: d1TenantA };
    const cfEnvB = { DB: d1TenantB };

    await app.fetch(
      new Request("http://localhost/_c7t/rpc/db_add_and_list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: ["only-in-a"] }),
      }),
      cfEnvA,
    );

    const resB = await app.fetch(
      new Request("http://localhost/_c7t/rpc/db_add_and_list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: ["only-in-b"] }),
      }),
      cfEnvB,
    );
    const jsonB = await resB.json();
    expect(jsonB.value).toEqual({
      tag: "d1-tenant-b",
      rows: [{ id: 1, label: "only-in-b" }],
    });
    expect(d1TenantA.all()).toEqual([{ id: 1, label: "only-in-a" }]);

    // Repeat request with `cfEnvA` hits WeakMap cache (no extra factory call!)
    const prevCount = initCount;
    await app.fetch(new Request("http://localhost/"), cfEnvA);
    expect(initCount).toBe(prevCount);
  });

  it("scaffolds valid TypeScript/TSX Drizzle projects for --db=sqlite, --db=postgres, and --db=d1", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7t-db-scaffold-"));
    try {
      for (const preset of ["sqlite", "postgres", "d1"] as const) {
        const dir = join(tmp, `app-${preset}`);
        scaffoldProject(dir, { db: preset });

        expect(existsSync(join(dir, ".gitignore"))).toBe(true);
        expect(existsSync(join(dir, "gitignore"))).toBe(false);
        expect(existsSync(join(dir, "drizzle.config.ts"))).toBe(true);
        expect(existsSync(join(dir, "src/db/schema.ts"))).toBe(true);
        expect(existsSync(join(dir, "src/db/index.ts"))).toBe(true);

        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
        expect(pkg.dependencies["drizzle-orm"]).toBeDefined();
        expect(pkg.dependencies["drizzle-valibot"]).toBeDefined();
        expect(pkg.scripts["db:generate"]).toBe("drizzle-kit generate");

        if (preset === "d1") {
          expect(existsSync(join(dir, "wrangler.jsonc"))).toBe(true);
          expect(readFileSync(join(dir, "vite.config.ts"), "utf-8")).toContain("cloudflarePreset");
        }

        // Parse every generated TS/TSX file with Oxc to guarantee 0 syntax errors
        for (const rel of [
          "drizzle.config.ts",
          "vite.config.ts",
          "src/db/schema.ts",
          "src/db/index.ts",
          "src/routes/index.tsx",
        ]) {
          const full = join(dir, rel);
          const parsed = parseSync(full, readFileSync(full, "utf-8"), {
            lang: rel.endsWith(".tsx") ? "tsx" : "ts",
          });
          expect(parsed.errors, `${preset}:${rel} syntax errors`).toHaveLength(0);
        }
      }

      expect(() => scaffoldProject(join(tmp, "invalid"), { db: "oracle" as any })).toThrow(
        /Unsupported --db preset/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
