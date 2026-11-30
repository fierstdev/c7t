import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as v from "valibot";
import { render } from "@fierst/blokd";
import { buildRoutes, defineEnv, navigate, searchParam, type View } from "@fierst/c7t";
import { createRpcStub, installC7t } from "@fierst/c7t/client";
import type { EncodedReceiptStore } from "../../src/receipts.ts";

let root: HTMLDivElement;
let cleanup: (() => void) | null = null;

const flush = () => new Promise<void>((r) => queueMicrotask(r));
const wait = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

beforeEach(() => {
  root = document.createElement("div");
  root.id = "app";
  document.body.appendChild(root);
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  root.remove();
});

describe("c7t Browser Features (Bindable searchParam, Hover Preload + SSG Sidecar Navigation, Env Guard)", () => {
  it("binds searchParam('q', '') directly to <input bind:value={q} /> and updates reactive slots", async () => {
    function FilterBox() {
      const q = searchParam("q", "");
      const showDone = searchParam("done", false);

      return () => (
        <div>
          <input class="q-input" bind:value={q} />
          <input class="done-check" type="checkbox" bind:checked={showDone} />
          <output class="summary">
            query={q() || "all"}|done={String(showDone())}
          </output>
        </div>
      );
    }

    cleanup = render(<FilterBox />, root);
    expect(root.querySelector(".summary")!.textContent).toBe("query=all|done=false");

    const qInput = root.querySelector<HTMLInputElement>(".q-input")!;
    qInput.value = "construct";
    qInput.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();

    expect(root.querySelector(".summary")!.textContent).toBe("query=construct|done=false");

    const check = root.querySelector<HTMLInputElement>(".done-check")!;
    check.checked = true;
    check.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(root.querySelector(".summary")!.textContent).toBe("query=construct|done=true");
  });

  it("preloads route chunks + __c7t.json sidecars on link hover and navigates SSG routes with 0 RPC calls", async () => {
    const liveServerFetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      // Serve static `__c7t.json` sidecar from CDN; reject any `/_c7t/rpc/` server call!
      if (url === "/blog/hello/__c7t.json") {
        const sidecar: EncodedReceiptStore = {
          p: [{ slug: "hello", title: "Hello From Static Sidecar!" }],
          r: {
            r0: {
              s: [{ i: "blog#getPost", v: { $ref: 0 } }],
            },
          },
        };
        return new Response(JSON.stringify(sidecar), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected live server request: ${url}`);
    });

    const getPostStub = createRpcStub<[string], { slug: string; title: string }>("blog#getPost");
    const pageChunkLoader = vi.fn(async () => ({ default: BlogPostPage }));

    function ShellLayout(props: { children?: View }) {
      return (
        <div class="shell">
          <a class="blog-link" href="/blog/hello">
            Read Hello
          </a>
          <c7t-outlet data-c7t-depth="0">{props.children}</c7t-outlet>
        </div>
      );
    }

    function HomePage() {
      return <h1>Home</h1>;
    }

    function* BlogPostPage(props: { params: { slug: string } }) {
      const post = yield* getPostStub(props.params.slug);
      return () => <article class="post-title">{post.title}</article>;
    }

    const routes = buildRoutes([
      { file: "layout.tsx", component: ShellLayout },
      { file: "index.tsx", component: HomePage, prerender: true },
      {
        file: "blog/[slug].tsx",
        component: BlogPostPage,
        load: pageChunkLoader,
        prerender: true,
      },
    ]);

    root.innerHTML = `<div class="shell"><a class="blog-link" href="/blog/hello">Read Hello</a><c7t-outlet data-c7t-depth="0"><h1>Home</h1></c7t-outlet></div>`;
    cleanup = installC7t({
      routes,
      rootElement: root,
      initialUrl: "/",
      transitions: false,
      fetch: liveServerFetchSpy,
    });

    // 1. Hovering `<a href="/blog/hello">` preloads BOTH the JS chunk AND `/blog/hello/__c7t.json`!
    const link = root.querySelector<HTMLAnchorElement>(".blog-link")!;
    link.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
    await wait(25);

    expect(pageChunkLoader).toHaveBeenCalledTimes(1);
    expect(liveServerFetchSpy).toHaveBeenCalledTimes(1);
    expect(liveServerFetchSpy.mock.calls[0][0]).toBe("/blog/hello/__c7t.json");

    // 2. Navigating to `/blog/hello` hydrates synchronously from cached sidecar with ZERO `/_c7t/rpc/` calls!
    await navigate("/blog/hello", { transition: false });
    expect(root.querySelector(".post-title")?.textContent).toBe("Hello From Static Sidecar!");
    expect(liveServerFetchSpy).toHaveBeenCalledTimes(1); // Still 1 (reused preloaded sidecar)!
  });

  it("blocks access to server-only defineEnv() secrets in browser code", () => {
    const env = defineEnv({
      server: { STRIPE_SECRET: v.string() },
      public: { PUBLIC_APP: v.optional(v.string(), "Construct") },
    });

    expect(env.PUBLIC_APP).toBe("Construct");
    expect(() => env.STRIPE_SECRET).toThrow(
      /Cannot access server-only environment variable "STRIPE_SECRET" in browser/,
    );
  });
});
