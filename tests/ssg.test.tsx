import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { registerServerFn, cookies, createServer } from "../src/server.ts";
import { prerenderApp } from "../src/ssg.ts";
import { compileC7tModule } from "../src/vite.ts";
import type { RouteModuleEntry, View } from "../src/index.ts";

let tempDirs: string[] = [];

async function makeOutDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "c7t-ssg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@fierst/c7t/ssg — Static Site Generation, Sidecars, Link Crawler, & Guardrails", () => {
  it("prerenders static pages, dynamic entries, crawled <a href> links, __c7t.json sidecars, 0-JS csr:false pages, and XML assets", async () => {
    const outDir = await makeOutDir();

    const loadPost = registerServerFn("blog#loadPost", async (slug: string) => {
      if (slug === "404-post") return null;
      return { slug, title: `Title for ${slug}`, words: 420 };
    });

    function SiteLayout(props: { children?: View }) {
      return <div class="site">{props.children}</div>;
    }

    function HomePage() {
      return (
        <main>
          <h1>Static Home</h1>
          {/* Crawled automatically without being listed in `prerender()`! */}
          <a href="/blog/crawled-post">Read Crawled Post</a>
          <a href="/pure-static">Pure Static</a>
        </main>
      );
    }

    function PureStaticPage() {
      return <article>Zero JavaScript Here</article>;
    }

    function* BlogPostPage(props: { params: { slug: string } }) {
      const post = yield* loadPost(props.params.slug);
      return () => (
        <article>
          <h2>{post?.title}</h2>
          <span>{post?.words} words</span>
        </article>
      );
    }
    (BlogPostPage as any).__blokdSrc = "/routes/blog/[slug].tsx#default";

    const routes: RouteModuleEntry[] = [
      { file: "layout.tsx", component: SiteLayout },
      { file: "index.tsx", component: HomePage, prerender: true },
      { file: "pure-static.tsx", component: PureStaticPage, prerender: true, csr: false },
      {
        file: "blog/[slug].tsx",
        component: BlogPostPage,
        prerender: async () => [{ slug: "listed-post" }],
      },
      {
        file: "sitemap.xml.ts",
        prerender: true,
        handlers: {
          GET: () =>
            new Response("<urlset><url><loc>https://example.com/</loc></url></urlset>", {
              headers: { "Content-Type": "application/xml" },
            }),
        },
      },
      {
        // Dynamic SSR-only route (NOT marked `prerender`): untouched during `'marked'` build!
        file: "dashboard.tsx",
        component: () => <div>Live Dashboard</div>,
      },
    ];

    const app = createServer({ routes });
    const result = await prerenderApp({ app, routes, outDir, mode: "marked" });

    expect(result.pages).toEqual(
      expect.arrayContaining(["/", "/pure-static", "/blog/listed-post", "/blog/crawled-post"]),
    );
    expect(result.pages).not.toContain("/dashboard");
    expect(result.assets).toEqual(["/sitemap.xml"]);

    // 1. Check 0-KB JS pure static HTML (`csr: false` -> zero `<script>` and zero `<blokd-island>`)
    const pureHtml = await readFile(join(outDir, "pure-static", "index.html"), "utf-8");
    expect(pureHtml).toContain("<article>Zero JavaScript Here</article>");
    expect(pureHtml).not.toContain("<script");
    expect(pureHtml).not.toContain("<blokd-island");

    // 2. Check crawled dynamic post HTML + `__c7t.json` static receipt sidecar!
    const crawledHtml = await readFile(join(outDir, "blog", "crawled-post", "index.html"), "utf-8");
    expect(crawledHtml).toContain("Title for crawled-post");

    const sidecarRaw = await readFile(join(outDir, "blog", "crawled-post", "__c7t.json"), "utf-8");
    const sidecar = JSON.parse(sidecarRaw);
    expect(sidecar.p).toContainEqual({
      slug: "crawled-post",
      title: "Title for crawled-post",
      words: 420,
    });

    // 3. Check static XML endpoint output
    const xml = await readFile(join(outDir, "sitemap.xml"), "utf-8");
    expect(xml).toContain("<loc>https://example.com/</loc>");
  });

  it("detects broken internal <a href> links at build time while allowing static files in outDir", async () => {
    const outDir = await makeOutDir();
    const { writeFile: writeFs } = await import("node:fs/promises");
    await writeFs(join(outDir, "llms.txt"), "# Handbook\n", "utf-8");

    const okRoutes: RouteModuleEntry[] = [
      {
        file: "index.tsx",
        prerender: true,
        component: () => <a href="/llms.txt">Handbook</a>,
      },
    ];
    const okApp = createServer({ routes: okRoutes });
    const okRes = await prerenderApp({
      app: okApp,
      routes: okRoutes,
      outDir,
      onBrokenLink: "error",
    });
    expect(okRes.pages).toEqual(["/"]);

    const routes: RouteModuleEntry[] = [
      {
        file: "index.tsx",
        prerender: true,
        component: () => <a href="/does-not-exist">Broken</a>,
      },
    ];
    const app = createServer({ routes });

    await expect(prerenderApp({ app, routes, outDir, onBrokenLink: "error" })).rejects.toThrow(
      /Broken route "\/does-not-exist".*returned HTTP 404/,
    );
  });

  it("blocks dynamic cookie reads inside prerendered SSG routes at build time", async () => {
    const outDir = await makeOutDir();
    const readSecretCookie = registerServerFn("auth#leaky", async () => {
      return cookies.get("session_token") ?? "none";
    });

    function* BadStaticPage() {
      const val = yield* readSecretCookie();
      return () => <div>{val}</div>;
    }

    const routes: RouteModuleEntry[] = [
      { file: "pricing.tsx", prerender: true, component: BadStaticPage },
    ];
    const app = createServer({ routes });

    await expect(prerenderApp({ app, routes, outDir })).rejects.toThrow(/\[c7t SSG\]|500/);
  });

  it("strips prerender() generator function bodies and node:fs imports on client builds", () => {
    const routeCode = `
      import { readdirSync } from 'node:fs';
      export const prerender = async () => {
        return readdirSync('./posts').map((f) => ({ slug: f }));
      };
      export default function Post() {
        return <article>Post</article>;
      }
    `;

    const clientResult = compileC7tModule(routeCode, {
      moduleUrl: "/src/routes/blog/[slug].tsx",
      ssr: false,
    })!;

    expect(clientResult.code).not.toContain("node:fs");
    expect(clientResult.code).not.toContain("readdirSync");
    expect(clientResult.code).toContain("export const prerender = true;");
  });
});
