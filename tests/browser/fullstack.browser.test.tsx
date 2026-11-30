import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { buildRoutes, navigate } from "@fierst/c7t";
import { installC7t, type InstallC7tOptions } from "@fierst/c7t/client";
import type { EncodedReceiptStore } from "../../src/receipts.ts";
import RootLayout from "../../example/routes/layout.tsx";
import OverviewPage from "../../example/routes/index.tsx";
import ProjectPage from "../../example/routes/projects/[id].tsx";

const routes = buildRoutes([
  { file: "layout.tsx", component: RootLayout },
  { file: "index.tsx", component: OverviewPage },
  { file: "projects/[id].tsx", component: ProjectPage },
]);

let appRoot: HTMLDivElement;
let cleanupC7t: (() => void) | null = null;

const flush = () => new Promise<void>((r) => queueMicrotask(r));
const wait = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await wait(15);
  }
  throw new Error("Timed out waiting for DOM condition");
}

async function getServerStats(): Promise<{
  queries: Record<string, number>;
  streamCleanups: number;
}> {
  const res = await fetch("/api/stats");
  return res.json();
}

async function mountSsrPage(path: string, opts: Partial<InstallC7tOptions> = {}) {
  const res = await fetch(`/_ssr${path}`);
  expect(res.status).toBe(200);
  const fullHtml = await res.text();

  // Extract `#app` innerHTML and `__C7T_RECEIPTS__` JSON just as the browser parser does
  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(fullHtml, "text/html");
  const ssrApp = parsedDoc.getElementById("app")!;
  const receiptScript = parsedDoc.getElementById("__C7T_RECEIPTS__");
  if (receiptScript?.textContent) {
    const prefix = "window.__C7T_R=";
    const jsonText = receiptScript.textContent.trim().slice(prefix.length).replace(/;$/, "");
    (window as any).__C7T_R = JSON.parse(jsonText) as EncodedReceiptStore;
  } else {
    delete (window as any).__C7T_R;
  }

  appRoot.innerHTML = ssrApp.innerHTML;
  cleanupC7t = installC7t({
    routes,
    rootElement: appRoot,
    initialUrl: path,
    transitions: false,
    ...opts,
  });
}

beforeEach(async () => {
  await fetch("/api/reset", { method: "POST" });
  appRoot = document.createElement("div");
  appRoot.id = "app";
  document.body.appendChild(appRoot);
});

afterEach(() => {
  cleanupC7t?.();
  cleanupC7t = null;
  delete (window as any).__C7T_R;
  appRoot.remove();
});

describe("c7t Full-Stack End-to-End in Chromium (Real Node Hono + Real Browser)", () => {
  it("hydrates lazily with 0 network queries via State Receipts, handles optimistic CRUD + rollback, and streams NDJSON", async () => {
    await mountSsrPage("/projects/alpha");

    // Verify SSR HTML rendered both RootLayout and ProjectPage
    expect(appRoot.querySelector(".current-user")!.textContent).toBe("Signed in as Ada Lovelace");
    expect(appRoot.querySelector(".project-header h1")!.textContent).toBe("Project: alpha");
    expect(appRoot.querySelector(".task-badge")!.textContent).toBe("1 open · admin");

    const beforeStats = await getServerStats();
    expect(beforeStats.queries["getCurrentUser"]).toBe(1);
    expect(beforeStats.queries["getTasks:alpha"]).toBe(1);

    // 1. Trigger Lazy Revival by typing into `bind:value` input: ZERO server queries fired!
    const input = appRoot.querySelector<HTMLInputElement>(".draft-input")!;
    input.focus();
    input.value = "x";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(60);

    const afterReviveStats = await getServerStats();
    expect(afterReviveStats.queries["getCurrentUser"]).toBe(1);
    expect(afterReviveStats.queries["getTasks:alpha"]).toBe(1);

    // 2. Submit invalid 1-char title ("x") -> Valibot 400 error rolls back optimistic task & restores draft!
    const form = appRoot.querySelector<HTMLFormElement>(".add-task-form")!;
    form.requestSubmit();
    await waitFor(() => Boolean(appRoot.querySelector(".error-banner")));
    expect(appRoot.querySelector(".error-banner")!.textContent).toContain(
      "Title must be at least 2 characters",
    );
    expect(appRoot.querySelectorAll(".task-list li")).toHaveLength(2);
    expect(input.value).toBe("x");

    // 3. Submit valid task -> Optimistic insert + real RPC persistence!
    input.value = "Launch Construct";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    form.requestSubmit();
    await waitFor(() => appRoot.querySelectorAll(".task-list li").length === 3);
    expect(appRoot.querySelector(".error-banner")).toBeNull();
    expect(appRoot.querySelector(".task-list li")!.textContent).toContain("Launch Construct");
    expect(appRoot.querySelector(".task-badge")!.textContent).toBe("2 open · admin");

    // 4. Submit simulated server failure ("explode") -> Rolls back cleanly to 3 tasks!
    input.value = "explode";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    form.requestSubmit();
    await waitFor(() => Boolean(appRoot.querySelector(".error-banner")));
    expect(appRoot.querySelector(".error-banner")!.textContent).toBe("Could not save task.");
    expect(appRoot.querySelectorAll(".task-list li")).toHaveLength(3);

    // 5. Stream CSV progress over NDJSON (`for await` auto-updates progress slot without manual refresh!)
    appRoot.querySelector<HTMLButtonElement>(".import-btn")!.click();
    await waitFor(
      () => appRoot.querySelector(".import-progress")?.textContent === "Progress: 100%",
    );
    await waitFor(() => appRoot.querySelectorAll(".task-list li").length === 6);
  });

  it("preserves RootLayout local let & Context state across route navigations and aborts in-flight server streams on navigation", async () => {
    await mountSsrPage("/projects/alpha");

    // Toggle sidebarOpen (`let sidebarOpen = false`) in RootLayout
    const toggleBtn = appRoot.querySelector<HTMLButtonElement>(".toggle-sidebar")!;
    expect(appRoot.querySelector(".sidebar")).not.toBeNull();
    toggleBtn.click();
    await waitFor(() => appRoot.querySelector(".sidebar") === null);
    expect(toggleBtn.textContent?.trim()).toBe("Show Menu");

    // Navigate to `/projects/beta`: RootLayout stays mounted (`sidebar` remains hidden!), child swaps to beta!
    await navigate("/projects/beta", { transition: false });
    await waitFor(
      () => appRoot.querySelector(".project-header h1")?.textContent === "Project: beta",
    );
    expect(appRoot.querySelector(".sidebar")).toBeNull();
    expect(appRoot.querySelector(".task-list li")!.textContent).toContain("Write launch guide");

    // Start slow NDJSON stream on `/projects/beta`, then navigate away mid-stream to `/`!
    appRoot.querySelector<HTMLButtonElement>(".slow-import-btn")!.click();
    await waitFor(() => Boolean(appRoot.querySelector(".import-progress")));

    // Navigating to `/` disposes ProjectPage -> aborts fetch -> triggers Node Hono `finally` cleanup!
    await navigate("/", { transition: false });
    await waitFor(() => Boolean(appRoot.querySelector(".overview")));
    expect(appRoot.querySelector(".overview h1")!.textContent).toBe("Projects Overview");
    // Sidebar in RootLayout is STILL hidden across a 2nd route transition!
    expect(appRoot.querySelector(".sidebar")).toBeNull();

    await wait(60);
    const stats = await getServerStats();
    expect(stats.streamCleanups).toBeGreaterThanOrEqual(1);
  });
});
