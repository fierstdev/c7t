import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vite-plus/test";
import * as v from "valibot";
import { forbidden, head, notFound, type RouteModuleEntry } from "@fierst/c7t";
import { createServer, registerServerFn } from "@fierst/c7t/server";
import { prerenderApp } from "@fierst/c7t/ssg";
import { buildStaticSite } from "@fierst/c7t/static";
import { buildVercelOutput } from "@fierst/c7t/vercel";
import { createBunFetchHandler } from "@fierst/c7t/bun";

describe("v1.0.0-beta adapters, error sanitization, 404/error conventions, and CSS links", () => {
  it("masks unexpected 500 RPC & stream errors in production while preserving ValidationError and HttpStatusError", async () => {
    const prevEnv = process.env.NODE_ENV;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    registerServerFn("prod_secret_crash", async () => {
      throw new Error("SELECT * FROM users WHERE password_hash = 'secret'");
    });
    registerServerFn("prod_domain_forbidden", async () => {
      throw forbidden("Billing plan upgrade required");
    });
    registerServerFn(
      "prod_validated",
      v.object({ email: v.pipe(v.string(), v.email()) }),
      async (input) => input,
    );
    registerServerFn("prod_stream_crash", async function* () {
      yield { step: 1 };
      throw new Error("internal redis connection string leaked");
    });

    const app = createServer({ routes: [] });

    try {
      process.env.NODE_ENV = "production";

      // 1. Unexpected 500 error is sanitized
      const crashRes = await app.request("http://localhost/_c7t/rpc/prod_secret_crash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: [] }),
      });
      expect(crashRes.status).toBe(500);
      const crashJson = await crashRes.json();
      expect(crashJson).toEqual({
        ok: false,
        error: {
          name: "InternalServerError",
          message: "Internal Server Error",
          status: 500,
        },
      });
      expect(JSON.stringify(crashJson)).not.toContain("password_hash");
      expect(errorSpy).toHaveBeenCalled();

      // 2. Intentional HttpStatusError is preserved
      const forbiddenRes = await app.request("http://localhost/_c7t/rpc/prod_domain_forbidden", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: [] }),
      });
      expect(forbiddenRes.status).toBe(403);
      const forbiddenJson = await forbiddenRes.json();
      expect(forbiddenJson.error.message).toBe("Billing plan upgrade required");

      // 3. Standard Schema ValidationError (400) is preserved
      const invalidRes = await app.request("http://localhost/_c7t/rpc/prod_validated", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: [{ email: "not-an-email" }] }),
      });
      expect(invalidRes.status).toBe(400);
      const invalidJson = await invalidRes.json();
      expect(invalidJson.error.name).toBe("ValidationError");

      // 4. Streaming 500 error frame is sanitized
      const streamRes = await app.request("http://localhost/_c7t/rpc/prod_stream_crash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ args: [] }),
      });
      const rawFrames = await streamRes.text();
      expect(rawFrames).toContain('"Internal Server Error"');
      expect(rawFrames).not.toContain("redis");
    } finally {
      errorSpy.mockRestore();
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }
  });

  it("auto-wires 404.tsx (inside root layout.tsx), error.tsx boundary, and zero-FOUC CSS <link> tags", async () => {
    const routes: RouteModuleEntry[] = [
      {
        file: "layout.tsx",
        component: (props: any) => <div class="shell">{props.children}</div>,
      },
      {
        file: "index.tsx",
        component: () => <h1>Home</h1>,
      },
      {
        file: "missing-item.tsx",
        component: () => {
          throw notFound("Item missing");
        },
      },
      {
        file: "boom.tsx",
        component: () => {
          throw new Error("Widget exploded");
        },
      },
      {
        file: "404.tsx",
        component: (props: { pathname: string }) => {
          head({ title: "Custom 404" });
          return <p class="custom-404">Lost at {props.pathname}</p>;
        },
      },
      {
        file: "error.tsx",
        component: (props: { error: unknown }) => (
          <div role="alert" class="custom-error">
            Recovered: {(props.error as Error)?.message}
          </div>
        ),
      },
    ];

    const app = createServer({
      routes,
      styles: ["/assets/app-1234.css"],
    });

    // Normal page includes zero-FOUC stylesheet <link> in <head>
    const okRes = await app.request("http://localhost/");
    expect(okRes.status).toBe(200);
    const okHtml = await okRes.text();
    expect(okHtml).toContain('<link rel="stylesheet" href="/assets/app-1234.css" />');
    expect(okHtml).toContain('<div class="shell"><c7t-outlet data-c7t-depth="0"><h1>Home</h1>');

    // Unmatched URL renders 404.tsx inside layout.tsx with status 404 + head() + CSS link
    const missRes = await app.request("http://localhost/no-such-route");
    expect(missRes.status).toBe(404);
    const missHtml = await missRes.text();
    expect(missHtml).toContain("<title>Custom 404</title>");
    expect(missHtml).toContain('<link rel="stylesheet" href="/assets/app-1234.css" />');
    expect(missHtml).toContain("shell");
    expect(missHtml).toContain("Lost at /no-such-route");

    // Calling notFound() inside a matched route also renders custom 404.tsx!
    const thrown404 = await app.request("http://localhost/missing-item");
    expect(thrown404.status).toBe(404);
    expect(await thrown404.text()).toContain("Lost at /missing-item");

    // Uncaught component error renders error.tsx fallback cleanly
    const boomRes = await app.request("http://localhost/boom");
    expect(boomRes.status).toBe(200);
    expect(await boomRes.text()).toContain("Recovered: Widget exploded");
  });

  it("builds static sites with 404.html (@fierst/c7t/static), Vercel Build Output v3 (@fierst/c7t/vercel), and Bun static/SSR handler (@fierst/c7t/bun)", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "c7t-adapters-"));
    try {
      const clientDir = join(tmp, "dist", "client");
      const serverDir = join(tmp, "dist", "server");
      await mkdir(join(clientDir, "assets"), { recursive: true });
      await mkdir(serverDir, { recursive: true });

      const routes: RouteModuleEntry[] = [
        {
          file: "index.tsx",
          component: () => (
            <main>
              <h1>Static Home</h1>
              <a href="/docs">Docs</a>
            </main>
          ),
        },
        {
          file: "docs.tsx",
          component: () => <h1>Docs Page</h1>,
        },
        {
          file: "404.tsx",
          component: ({ pathname }: { pathname: string }) => <h1>Static 404 ({pathname})</h1>,
        },
      ];

      const app = createServer({ routes });

      // 1. Static adapter (`buildStaticSite`)
      const staticRes = await buildStaticSite({
        app,
        routes,
        outDir: clientDir,
      });
      expect(staticRes.pages).toContain("/");
      expect(staticRes.pages).toContain("/docs");
      expect(staticRes.fallbackFile).toBe("404.html");
      expect(existsSync(join(clientDir, "404.html"))).toBe(true);
      expect(await readFile(join(clientDir, "404.html"), "utf-8")).toContain("Static 404");

      // Write hashed asset & dummy compiled server entry to test Bun + Vercel adapters
      await writeFile(join(clientDir, "assets", "app-hash.css"), "body{margin:0}", "utf-8");
      await writeFile(
        join(serverDir, "entry.mjs"),
        `export default { fetch(req) { return new Response("dynamic:" + new URL(req.url).pathname); } };\n`,
        "utf-8",
      );

      // 2. Bun adapter (`createBunFetchHandler`)
      const bunFetch = createBunFetchHandler(app, { clientDir });
      const assetRes = await bunFetch(new Request("http://localhost/assets/app-hash.css"));
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("cache-control")).toContain("immutable");
      expect(await assetRes.text()).toBe("body{margin:0}");

      const prerenderedRes = await bunFetch(new Request("http://localhost/docs"));
      expect(prerenderedRes.status).toBe(200);
      expect(await prerenderedRes.text()).toContain("Docs Page");

      // 3. Vercel Build Output API v3 (`buildVercelOutput`)
      const vercelRes = await buildVercelOutput({ rootDir: tmp });
      const vcConfig = JSON.parse(await readFile(vercelRes.configPath, "utf-8"));
      expect(vcConfig.version).toBe(3);
      expect(existsSync(join(vercelRes.staticDir, "docs", "index.html"))).toBe(true);
      expect(existsSync(join(vercelRes.functionDir, ".vc-config.json"))).toBe(true);

      const funcMod = await import(pathToFileURL(join(vercelRes.functionDir, "index.mjs")).href);
      const fnResp = await funcMod.default.fetch(new Request("https://example.vercel.app/live"));
      expect(await fnResp.text()).toBe("dynamic:/live");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("defaults to csr: 'auto' (0 scripts on stateless pages, automatic loader on island pages), supports csr: 'islands', and cascades prerender/csr across layouts with prerender = false opt-outs", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "c7t-csr-cascade-"));
    try {
      function StatelessShell(props: any) {
        return <div class="shell">{props.children}</div>;
      }
      (StatelessShell as any).__blokdOwnerSrc = "/routes/layout.tsx#default";

      function PureStaticCopy() {
        return (
          <article>
            <h1>Pure Marketing Copy</h1>
            <a href="/portal">Portal</a>
          </article>
        );
      }
      (PureStaticCopy as any).__blokdOwnerSrc = "/routes/(marketing)/features.tsx#default";

      function* InteractiveCalc() {
        let count = 1;
        return () => <button onClick={() => count++}>Seats: {count}</button>;
      }
      (InteractiveCalc as any).__blokdSrc = "/routes/(marketing)/pricing.tsx#default";

      const routes: RouteModuleEntry[] = [
        {
          file: "layout.tsx",
          component: StatelessShell,
        },
        {
          file: "(marketing)/layout.tsx",
          component: (props: any) => <section class="mkt">{props.children}</section>,
          // Subtree defaults: every page in `(marketing)/` inherits prerender + islands-only MPA!
          prerender: true,
          csr: "islands",
        },
        {
          file: "(marketing)/features.tsx",
          component: PureStaticCopy,
        },
        {
          file: "(marketing)/pricing.tsx",
          component: InteractiveCalc,
        },
        {
          file: "portal.tsx",
          component: InteractiveCalc,
          // Explicit opt-out even under `mode: "all"`!
          prerender: false,
        },
      ];

      const manifest = {
        "@fierst/blokd": "/assets/blokd.js",
        "@fierst/blokd/revive": "/assets/revive.js",
        "@fierst/c7t/client-entry": "/assets/client-entry.js",
        "@fierst/c7t/islands-entry": "/assets/islands-entry.js",
        "@fierst/c7t/router": "/assets/router.js",
      };

      const app = createServer({ routes, manifest });

      // 1. `/features` has 0 islands -> emits ZERO <script> tags automatically (without `csr = false`!)
      const featuresRes = await app.request("http://localhost/features");
      const featuresHtml = await featuresRes.text();
      expect(featuresHtml).toContain("Pure Marketing Copy");
      expect(featuresHtml).not.toContain("<script");

      // 2. `/pricing` inherits `csr: "islands"` from `(marketing)/layout.tsx` AND has an island ->
      //    loads lightweight `/assets/islands-entry.js` (NOT `/assets/client-entry.js`)!
      const pricingRes = await app.request("http://localhost/pricing");
      const pricingHtml = await pricingRes.text();
      expect(pricingHtml).toContain("/assets/islands-entry.js");
      expect(pricingHtml).not.toContain("/assets/client-entry.js");

      // 3. `/portal` outside `(marketing)` uses default `csr: "auto"` + has an island ->
      //    loads full `/assets/client-entry.js`!
      const portalRes = await app.request("http://localhost/portal");
      const portalHtml = await portalRes.text();
      expect(portalHtml).toContain("/assets/client-entry.js");

      // 4. `prerenderApp({ mode: "marked" })` prerenders `/features` and `/pricing` via layout inheritance,
      //    and `prerenderApp({ mode: "all" })` respects `portal.tsx`'s `prerender: false` opt-out!
      const markedOut = join(tmp, "marked");
      const markedResult = await prerenderApp({ app, routes, outDir: markedOut, mode: "marked" });
      expect(markedResult.pages).toContain("/features");
      expect(markedResult.pages).toContain("/pricing");
      expect(markedResult.pages).not.toContain("/portal");

      const allOut = join(tmp, "all");
      const allResult = await prerenderApp({ app, routes, outDir: allOut, mode: "all" });
      expect(allResult.pages).toContain("/features");
      expect(allResult.pages).toContain("/pricing");
      expect(allResult.pages).not.toContain("/portal");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
