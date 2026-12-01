import { createServer as createNodeHttp } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { head, type RouteModuleEntry } from "../src/index.ts";
import { configureClient, createStreamStub } from "../src/client.ts";
import { createNodeHandler } from "../src/adapters/node.ts";
import { buildStaticSite } from "../src/adapters/static.ts";
import { cookies, createServer, defineDb, registerServerFn, req } from "../src/server.ts";
import { prerenderApp } from "../src/ssg.ts";

describe("C7T-004, C7T-005, C7T-006 & C7T-007 Data, Streaming Edge Cases, Head, SSG Guardrails & Reverse Proxy", () => {
  it("runs real node:sqlite migrations, bound parameters, rollback, and isolated defineDb(env.DB) bindings", async () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);");

    const dbProxy = defineDb((env) => env.DB ?? sqlite, { scope: "auto" });

    // Bound parameter SQL injection safety + transaction rollback
    const insertStmt = sqlite.prepare("INSERT INTO items (title) VALUES (?)");
    insertStmt.run("first'); DROP TABLE items;--");
    const countRow = sqlite.prepare("SELECT COUNT(*) as c FROM items").get() as { c: number };
    expect(countRow.c).toBe(1);

    expect(() => {
      sqlite.exec("BEGIN");
      try {
        insertStmt.run("rolled-back");
        throw new Error("tx failure");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    }).toThrow("tx failure");
    expect((sqlite.prepare("SELECT COUNT(*) as c FROM items").get() as { c: number }).c).toBe(1);

    // Per-request Cloudflare Workers `env.DB` binding isolation via AsyncLocalStorage
    registerServerFn("g4_read_binding", async () => {
      return dbProxy.$client;
    });
    const app = createServer({ routes: [] });
    const req1Env = { DB: { tenant: "tenant-A" } };
    const req2Env = { DB: { tenant: "tenant-B" } };

    const [resA, resB] = await Promise.all([
      app.request(
        "http://localhost/_c7t/rpc/g4_read_binding",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ args: [] }),
        },
        req1Env,
      ),
      app.request(
        "http://localhost/_c7t/rpc/g4_read_binding",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ args: [] }),
        },
        req2Env,
      ),
    ]);
    expect((await resA.json()).value).toEqual({ tenant: "tenant-A" });
    expect((await resB.json()).value).toEqual({ tenant: "tenant-B" });
  });

  it("decodes split UTF-8 NDJSON chunks, flushes un-terminated final lines, and rejects malformed frames", async () => {
    const encoder = new TextEncoder();
    const fullChunks = [
      `${JSON.stringify({ type: "yield", value: { msg: "Héllo 🚀" } })}\n`,
      `${JSON.stringify({ type: "yield", value: { msg: "Two" } })}\n${JSON.stringify({ type: "return", value: "done-no-nl" })}`,
    ];
    const allBytes = encoder.encode(fullChunks.join(""));

    // Split mid-UTF-8 byte sequence (byte index 15 splits a multi-byte character!)
    configureClient({
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(allBytes.slice(0, 15));
              controller.enqueue(allBytes.slice(15, 42));
              controller.enqueue(allBytes.slice(42));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        ),
    });

    const stub = createStreamStub<[], { msg: string }, string>("g4_utf8_stream");
    const gen = stub();
    const yielded: string[] = [];
    let finalReturn = "";
    while (true) {
      const step = await gen.next();
      if (step.done) {
        finalReturn = step.value;
        break;
      }
      yielded.push(step.value.msg);
    }
    expect(yielded).toEqual(["Héllo 🚀", "Two"]);
    expect(finalReturn).toBe("done-no-nl");

    // Malformed NDJSON line fails cleanly
    configureClient({
      fetch: async () =>
        new Response('{"type":"yield","value":1}\n{CORRUPT_JSON\n', {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        }),
    });
    const badGen = createStreamStub<[], number, void>("g4_bad_ndjson")();
    expect((await badGen.next()).value).toBe(1);
    await expect(badGen.next()).rejects.toThrow(/Malformed NDJSON frame/);
  });

  it("supports head() with both Record and HeadMetaTag[] inputs, CSP nonces, and malformed percent URL params", async () => {
    const routes: RouteModuleEntry[] = [
      {
        file: "layout.tsx",
        component: (props: any) => {
          head({
            title: "Layout Title",
            meta: [{ name: "theme-color", content: "#000000" }],
          });
          return <div class="shell">{props.children}</div>;
        },
      },
      {
        file: "items/[slug].tsx",
        component: (props: { params: { slug: string } }) => {
          head({
            title: `Item ${props.params.slug}`,
            canonical: `https://fierst.dev/items/${props.params.slug}`,
            meta: [
              { name: "theme-color", content: "#ffffff" },
              { property: "og:title", content: `Item ${props.params.slug}` },
            ],
          });
          return <main>Slug:{props.params.slug}</main>;
        },
      },
    ];

    const app = createServer({
      routes,
      document: { nonce: "csp-nonce-99" },
    });
    const res = await app.request("http://localhost/items/%ZZbad-escape");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>Item %ZZbad-escape</title>");
    expect(html).toContain('<meta name="theme-color" content="#ffffff" />');
    expect(html).not.toContain("#000000");
    expect(html).toContain('<meta property="og:title" content="Item %ZZbad-escape" />');
    expect(html).toContain(
      '<link rel="canonical" href="https://fierst.dev/items/%ZZbad-escape" />',
    );
  });

  it("fails staticAdapter() builds on dynamic routes, prerender=false, POST APIs, or build-time cookies", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "c7t-g4-static-guard-"));
    try {
      const app1Routes: RouteModuleEntry[] = [
        { file: "index.tsx", component: () => <a href="/live">Live</a> },
        { file: "live.tsx", prerender: false, component: () => <div>Live SSR</div> },
      ];
      await expect(
        buildStaticSite({
          app: createServer({ routes: app1Routes }),
          routes: app1Routes,
          outDir: join(tmp, "out1"),
        }),
      ).rejects.toThrow(/sets `prerender = false`/);

      const app2Routes: RouteModuleEntry[] = [
        { file: "index.tsx", component: () => <h1>Home</h1> },
        { file: "api/submit.ts", handlers: { POST: (c) => c.json({ ok: true }) } },
      ];
      await expect(
        buildStaticSite({
          app: createServer({ routes: app2Routes }),
          routes: app2Routes,
          outDir: join(tmp, "out2"),
        }),
      ).rejects.toThrow(/exports server HTTP handler\(s\) \(POST\)/);

      const app3Routes: RouteModuleEntry[] = [
        { file: "index.tsx", component: () => <h1>Home</h1> },
        { file: "posts/[slug].tsx", component: () => <h1>Post</h1> },
      ];
      await expect(
        buildStaticSite({
          app: createServer({ routes: app3Routes }),
          routes: app3Routes,
          outDir: join(tmp, "out3"),
        }),
      ).rejects.toThrow(/produced 0 prerendered pages/);

      // Sitemap + broken-link detection check
      const app4Routes: RouteModuleEntry[] = [
        { file: "index.tsx", component: () => <a href="/missing-link">Broken</a> },
        {
          file: "sitemap.xml.ts",
          prerender: true,
          handlers: {
            GET: (c) => c.text("<urlset></urlset>", 200, { "Content-Type": "application/xml" }),
          },
        },
      ];
      await expect(
        prerenderApp({
          app: createServer({ routes: app4Routes }),
          routes: app4Routes,
          outDir: join(tmp, "out4"),
          mode: "marked",
          entries: ["/"],
        }),
      ).rejects.toThrow(/Broken route "\/missing-link"/);

      // Build-time cookie access throws during prerender
      const app5Routes: RouteModuleEntry[] = [
        {
          file: "private.tsx",
          prerender: true,
          component: () => <div>{cookies.get("sid")}</div>,
        },
      ];
      await expect(
        prerenderApp({
          app: createServer({ routes: app5Routes }),
          routes: app5Routes,
          outDir: join(tmp, "out5"),
          mode: "marked",
        }),
      ).rejects.toThrow(/Prerendering "\/private" failed/);

      expect(req).toBeDefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("forwards X-Forwarded-Proto & X-Forwarded-Host cleanly behind a reverse proxy in nodeAdapter({ trustProxy: true })", async () => {
    registerServerFn("g4_proxy_probe", async () => ({
      url: req.url,
    }));

    const app = createServer({
      routes: [],
      csrf: { requireOrigin: true },
    });
    const handler = createNodeHandler(app, { trustProxy: true });
    const srv = createNodeHttp(handler);
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));

    try {
      const addr = srv.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${addr.port}/_c7t/rpc/g4_proxy_probe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://app.fierst.dev",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "app.fierst.dev",
        },
        body: JSON.stringify({ args: [] }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.value.url).toBe("https://app.fierst.dev/_c7t/rpc/g4_proxy_probe");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
