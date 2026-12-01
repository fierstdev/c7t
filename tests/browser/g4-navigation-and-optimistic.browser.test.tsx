import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { claim, type Ctx, render } from "@fierst/blokd";
import {
  buildMatchedRouteView,
  buildRoutes,
  head,
  matchNestedRoutes,
  navigate,
  searchParam,
  type View,
} from "@fierst/c7t";
import {
  configureClient,
  createRpcStub,
  installC7t,
  installReceiptResolver,
} from "@fierst/c7t/client";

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

describe("C7T-004 & C7T-005 Browser Navigation Races, Head Updates, SearchParam Push/Cleanup & Optimistic Rollback", () => {
  it("prevents rapid A -> B -> C route race from rendering stale B, preserves RootLayout, and deduplicates head() meta tags", async () => {
    const origPath = window.location.pathname + window.location.search + window.location.hash;
    let routeBAborted = false;

    function* PersistentShell(props: { children?: View }) {
      let ticks = 0;
      return () => (
        <div>
          <button id="shell-btn" type="button" onClick={() => ticks++}>
            Shell:{ticks}
          </button>
          <a id="hash-self" href={`${window.location.pathname}#anchor-target`}>
            Anchor
          </a>
          <a id="ext-blank" href="/page-c" target="_blank">
            Blank
          </a>
          <a id="dl-link" href="/page-c" download="">
            Download
          </a>
          <a id="reload-link" href="/page-c" data-c7t-reload>
            Reload
          </a>
          {props.children}
        </div>
      );
    }

    function PageA() {
      head({
        title: "Page A",
        canonical: "https://fierst.dev/a",
        meta: [
          { name: "description", content: "Alpha" },
          { property: "og:title", content: "OG Alpha" },
        ],
      });
      return <h2 id="anchor-target">Page A Content</h2>;
    }

    function* PageB(_p: {}, ctx: Ctx) {
      ctx.onCleanup(() => {
        routeBAborted = true;
      });
      head({ title: "Page B", meta: [{ name: "description", content: "Beta" }] });
      return () => <h2>Page B Content</h2>;
    }

    function PageC() {
      head({
        title: "Page C",
        canonical: "https://fierst.dev/c",
        meta: [
          { name: "description", content: "Gamma" },
          { property: "og:title", content: "OG Gamma" },
        ],
      });
      return <h2>Page C Content</h2>;
    }

    const routes = buildRoutes([
      { file: "layout.tsx", component: PersistentShell },
      { file: "index.tsx", component: () => <div>Index</div> },
      { file: "page-a.tsx", prerender: true, component: PageA },
      { file: "page-b.tsx", prerender: true, component: PageB },
      { file: "page-c.tsx", prerender: true, component: PageC },
    ]);

    const disposeRender = render(buildMatchedRouteView(matchNestedRoutes(routes, "/")!), root);
    const uninstallRouter = installC7t({
      routes,
      rootElement: root,
      initialUrl: "/",
      transitions: false,
      fetch: async (input, init) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u.includes("/page-b/__c7t.json")) {
          // Delay B longer than C so C resolves first!
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 120);
            init?.signal?.addEventListener(
              "abort",
              () => {
                routeBAborted = true;
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
        }
        return new Response(JSON.stringify({ p: [], r: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    cleanup = () => {
      uninstallRouter();
      disposeRender();
    };

    try {
      await navigate("/page-a");
      expect(document.title).toBe("Page A");
      (root.querySelector("#shell-btn") as HTMLButtonElement).click();
      await flush();
      expect(root.querySelector("#shell-btn")!.textContent).toBe("Shell:1");

      // Fire B (slow) then C (fast) immediately without awaiting B
      const navB = navigate("/page-b");
      const navC = navigate("/page-c");
      await Promise.all([navB, navC]);
      await wait(140);

      expect(routeBAborted).toBe(true);
      expect(root.textContent).toContain("Page C Content");
      expect(root.textContent).not.toContain("Page B Content");
      expect(root.querySelector("#shell-btn")!.textContent).toBe("Shell:1");
      expect(document.title).toBe("Page C");
      expect(document.head.querySelectorAll('meta[name="description"]')).toHaveLength(1);
      expect(
        document.head.querySelector<HTMLMetaElement>('meta[name="description"]')!.content,
      ).toBe("Gamma");
      expect(document.head.querySelectorAll('meta[property="og:title"]')).toHaveLength(1);
      expect(document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]')!.href).toBe(
        "https://fierst.dev/c",
      );

      // Native anchor exclusions do not trigger SPA nav
      await navigate("/page-a");
      for (const id of ["#ext-blank", "#dl-link", "#reload-link", "#hash-self"]) {
        const el = root.querySelector<HTMLAnchorElement>(id)!;
        el.addEventListener("click", (e) => e.preventDefault(), { once: true });
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      }
      await flush();
      expect(root.textContent).toContain("Page A Content");
    } finally {
      window.history.replaceState(null, "", origPath);
    }
  });

  it("supports searchParam({ replace: false }) history push + popstate and optimistic UI rollback", async () => {
    const origPath = window.location.pathname + window.location.search + window.location.hash;
    let shouldFail = true;

    configureClient({
      fetch: async () => {
        await wait(15);
        if (shouldFail) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: { name: "HttpError", message: "Server conflict", status: 409 },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, value: "Optimistic" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const saveItem = createRpcStub<[string], string>("g4_opt_save");

    function* OptimisticPage() {
      const page = searchParam<number>("page", 1, { replace: false });
      let items = ["Initial"];
      let pending = false;
      let errMsg = "";

      return () => (
        <div>
          <span class="page-num">{page()}</span>
          <button class="next-page" type="button" onClick={() => page.set(page() + 1)}>
            Next
          </button>
          <button
            class="add-item"
            type="button"
            onClick={async () => {
              const prev = items;
              errMsg = "";
              pending = true;
              items = [...items, "Optimistic"];
              try {
                const confirmed = await saveItem("Optimistic");
                items = prev.concat(confirmed);
              } catch (err) {
                items = prev;
                errMsg = (err as Error).message;
              } finally {
                pending = false;
              }
            }}
          >
            Add
          </button>
          <span class="pending">{String(pending)}</span>
          <span class="items">{items.join(",")}</span>
          <span class="err">{errMsg}</span>
        </div>
      );
    }

    try {
      cleanup = render(<OptimisticPage />, root);
      expect(root.querySelector(".page-num")!.textContent).toBe("1");

      (root.querySelector(".next-page") as HTMLButtonElement).click();
      await flush();
      expect(window.location.search).toContain("page=2");
      expect(root.querySelector(".page-num")!.textContent).toBe("2");

      // Optimistic add -> shows pending & Optimistic immediately -> rolls back cleanly on server error
      (root.querySelector(".add-item") as HTMLButtonElement).click();
      await flush();
      expect(root.querySelector(".pending")!.textContent).toBe("true");
      expect(root.querySelector(".items")!.textContent).toBe("Initial,Optimistic");

      await wait(45);
      expect(root.querySelector(".pending")!.textContent).toBe("false");
      expect(root.querySelector(".items")!.textContent).toBe("Initial");
      expect(root.querySelector(".err")!.textContent).toBe("Server conflict");

      // Retry when server succeeds
      shouldFail = false;
      (root.querySelector(".add-item") as HTMLButtonElement).click();
      await wait(45);
      expect(root.querySelector(".items")!.textContent).toBe("Initial,Optimistic");
      expect(root.querySelector(".err")!.textContent).toBe("");
    } finally {
      window.history.replaceState(null, "", origPath);
      configureClient({ fetch: undefined });
    }
  });

  it("diagnoses receipt step mismatch during claim() and falls back safely without replaying wrong step data", async () => {
    let clientStepCalls = 0;
    configureClient({
      fetch: async () => {
        clientStepCalls++;
        return new Response(JSON.stringify({ ok: true, value: "value-B-live" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    const queryB = createRpcStub<[], string>("g4_step_B");

    function* SkewedComponent() {
      // Simulate a client branch mismatch vs recorded SSR receipt ("g4_step_A")
      const val = yield* queryB();
      return () => <div class="skew-out">{val}</div>;
    }

    root.innerHTML = `<blokd-island data-blokd-rid="r0"><div class="skew-out">value-A</div></blokd-island>`;
    const islandEl = root.querySelector("blokd-island")!;
    const uninstall = installReceiptResolver(() => ({
      p: [],
      r: {
        r0: { s: [{ i: "g4_step_A", v: "wrong-value" }] },
      },
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const handle = claim(SkewedComponent, {}, islandEl);
      cleanup = () => handle.dispose();
      await wait(30);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Receipt step mismatch"));
      expect(clientStepCalls).toBe(1);
      expect(islandEl.textContent).toBe("value-B-live");
      expect(islandEl.textContent).not.toContain("wrong-value");
    } finally {
      warnSpy.mockRestore();
      uninstall();
      configureClient({ fetch: undefined });
    }
  });
});
