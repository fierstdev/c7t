// End-to-End Production Build & Runtime Smoke Test (`npm run test:smoke`)
// Verifies:
//   1. `c7t create` scaffolds a valid starter app
//   2. `c7t build` executes the full 3-stage pipeline against compiled `dist/` package exports
//   3. Zero-FOUC `<link rel="stylesheet">` computed styles before any JS interaction
//   4. Hashed `/assets/*.js` lazy revival + SHA-256 hashed `POST /_c7t/rpc/c7t_*` mutation
//   5. Persistent layout + prerendered `/about/__c7t.json` SSG sidecar SPA navigation (0 server RPCs)
//   6. Custom `src/routes/404.tsx` rendered inside root `layout.tsx` with HTTP 404

import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const metaRoot = fileURLToPath(new URL("../", import.meta.url));
const installedBlokd = path.join(metaRoot, "node_modules", "@fierst", "blokd");
const blokdRoot = fs.existsSync(installedBlokd)
  ? installedBlokd
  : path.resolve(metaRoot, "../blokd");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "c7t-prod-smoke-"));
const appDir = path.join(tempRoot, "consumer");
const linkType = process.platform === "win32" ? "junction" : "dir";

function linkPkg(nmDir, pkgName, targetPath) {
  const dest = path.join(nmDir, ...pkgName.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(targetPath, dest, linkType);
}

try {
  // 1. Scaffold fresh starter app via unified CLI (`bin/c7t.mjs create`)
  execFileSync(process.execPath, [path.join(metaRoot, "bin/c7t.mjs"), "create", appDir], {
    stdio: "inherit",
  });

  // Add a pure stateless page (with ZERO `csr` or `prerender` exports) to verify automatic 0-JS output
  fs.writeFileSync(
    path.join(appDir, "src/routes/terms.tsx"),
    `import { head } from "@fierst/c7t";\n\n` +
      `export default function TermsPage() {\n` +
      `  head({ title: "Terms" });\n` +
      `  return (\n` +
      `    <main>\n` +
      `      <h1>Terms of Service</h1>\n` +
      `      <p>Zero JS needed.</p>\n` +
      `    </main>\n` +
      `  );\n` +
      `}\n`,
    "utf-8",
  );

  // 2. Link compiled packages (`dist/` exports) + Vite+/Hono toolchain into temp consumer `node_modules`
  const nm = path.join(appDir, "node_modules");
  fs.mkdirSync(nm, { recursive: true });
  linkPkg(nm, "@fierst/c7t", metaRoot);
  linkPkg(nm, "@fierst/blokd", blokdRoot);
  for (const dep of ["hono", "vite-plus", "oxc-parser", "typescript", "@types"]) {
    const candidate = path.join(metaRoot, "node_modules", dep);
    if (fs.existsSync(candidate)) {
      linkPkg(nm, dep, candidate);
    }
  }

  // 2.25 Verify `vp check` (format + lint + TypeScript typecheck, including `import "../styles.css"`) passes with 0 errors/warnings on the scaffolded app!
  execSync("vp check", {
    cwd: appDir,
    stdio: "inherit",
  });

  // 2.5 Boot real Vite+ dev server (`vp dev` without `index.html`) and verify `/` + RPC + `/about` + `404` in Chromium
  const prevCwd = process.cwd();
  process.chdir(appDir);
  const { createServer: createViteDevServer } = await import(
    pathToFileURL(path.join(metaRoot, "node_modules/vite-plus/dist/node/index.js")).href
  ).catch(() => import("vite-plus"));
  const devServer = await createViteDevServer({
    root: appDir,
    server: { port: 0, host: "127.0.0.1" },
  });
  await devServer.listen();
  try {
    const devAddr = devServer.httpServer?.address();
    const devPort = typeof devAddr === "object" && devAddr ? devAddr.port : 0;
    const devUrl = `http://127.0.0.1:${devPort}`;

    const devHomeRes = await fetch(`${devUrl}/`, { headers: { accept: "text/html" } });
    assert.equal(
      devHomeRes.status,
      200,
      "Expected HTTP 200 on GET / in vp dev (not 404 /index.html)",
    );
    const devHomeHtml = await devHomeRes.text();
    assert(
      devHomeHtml.includes("Construct (c7t)"),
      "Expected index.tsx SSR HTML on GET / in vp dev",
    );
    assert(devHomeHtml.includes("/@vite/client"), "Expected /@vite/client HMR script in vp dev");

    const devMissRes = await fetch(`${devUrl}/definitely-missing`, {
      headers: { accept: "text/html" },
    });
    assert.equal(devMissRes.status, 404, "Expected HTTP 404 on unknown route in vp dev");

    const devBrowser = await chromium.launch({ headless: true });
    try {
      const devPage = await devBrowser.newPage();
      await devPage.goto(`${devUrl}/`, { waitUntil: "networkidle" });
      const devHeading = await devPage.locator("h1").textContent();
      assert.equal(devHeading, "Construct (c7t)");
      const devNavDisplay = await devPage.evaluate(
        () => getComputedStyle(document.querySelector(".app-nav")).display,
      );
      assert.equal(devNavDisplay, "flex", "Expected zero-FOUC dev styles (.app-nav) on GET /");

      await devPage.fill('input[placeholder="Write a note..."]', "Dev server works");
      await devPage.click('button[type="submit"]');
      await devPage.waitForFunction(() => document.body.textContent?.includes("Dev server works"));

      await devPage.click('a[href="/about"]');
      await devPage.waitForFunction(() =>
        document.body.textContent?.includes("Prerendered at build time"),
      );
    } finally {
      await devBrowser.close();
    }
  } finally {
    await devServer.close();
    process.chdir(prevCwd);
  }

  // 3. Run real 3-stage `c7t build` (`dist/client` -> `dist/server` -> SSG prerender + Node adapter)
  execFileSync(process.execPath, [path.join(metaRoot, "bin/c7t.mjs"), "build"], {
    cwd: appDir,
    stdio: "inherit",
  });

  // 4. Verify build artifacts on disk
  const manifestPath = path.join(appDir, "dist/client/c7t-manifest.json");
  assert(fs.existsSync(manifestPath), "Expected dist/client/c7t-manifest.json");
  const c7tManifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  assert(c7tManifest.styles.length >= 1, "Expected hashed CSS stylesheet in c7t-manifest.json");
  assert(
    c7tManifest.manifest["@fierst/c7t/client-entry"]?.startsWith("/assets/"),
    "Expected hashed c7t client-entry chunk",
  );
  assert(
    c7tManifest.manifest["@fierst/c7t/islands-entry"]?.startsWith("/assets/"),
    "Expected hashed c7t islands-entry chunk",
  );
  assert(
    fs.existsSync(path.join(appDir, "dist/client/about/index.html")),
    "Expected prerendered /about/index.html",
  );
  assert(
    fs.existsSync(path.join(appDir, "dist/client/about/__c7t.json")),
    "Expected prerendered /about/__c7t.json sidecar",
  );
  assert(
    fs.existsSync(path.join(appDir, "dist/server/start.mjs")),
    "Expected dist/server/start.mjs",
  );

  // 5. Boot standalone built production server on ephemeral loopback port
  process.env.NODE_ENV = "production";
  const serverEntryUrl = pathToFileURL(path.join(appDir, "dist/server/entry.mjs")).href;
  const { app, serveNode } = await import(serverEntryUrl);

  let boundPort = 0;
  const httpServer = await new Promise((resolve, reject) => {
    const srv = serveNode(app, {
      port: 0,
      hostname: "127.0.0.1",
      clientDir: path.join(appDir, "dist/client"),
      onListen: () => {
        const addr = srv.address();
        boundPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve(srv);
      },
    });
    srv.once("error", reject);
  });

  const baseUrl = `http://127.0.0.1:${boundPort}`;

  const browser = await chromium.launch({ headless: true });
  try {
    // 6. Verify HTTP 404 renders `src/routes/404.tsx` inside root `layout.tsx` with zero-FOUC CSS `<link>`
    const missRes = await fetch(`${baseUrl}/non-existent-page`);
    assert.equal(missRes.status, 404);
    const missHtml = await missRes.text();
    assert(missHtml.includes("<title>404 — Page Not Found</title>"));
    assert(missHtml.includes('rel="stylesheet"'));
    assert(missHtml.includes("app-shell"));
    assert(missHtml.includes("/non-existent-page"));

    // 6b. Verify automatic `csr: "auto"` emits ZERO `<script>` tags on stateless `/terms` page!
    const termsRes = await fetch(`${baseUrl}/terms`);
    assert.equal(termsRes.status, 200);
    const termsHtml = await termsRes.text();
    assert(termsHtml.includes("<h1>Terms of Service</h1>"));
    assert(!termsHtml.includes("<script"), "Expected 0 <script> tags on stateless /terms route");

    // 7. Verify Browser Zero-FOUC CSS, Lazy Revival, Hashed RPC Mutation, and SSG Sidecar Navigation
    const page = await browser.newPage();
    const rpcUrls = [];
    const sidecarUrls = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.pathname.startsWith("/_c7t/rpc/")) rpcUrls.push(u.pathname);
      if (u.pathname.endsWith("__c7t.json")) sidecarUrls.push(u.pathname);
    });

    await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });

    // Zero-FOUC stylesheet applied before any user interaction
    const navDisplay = await page.evaluate(
      () => getComputedStyle(document.querySelector(".app-nav")).display,
    );
    assert.equal(navDisplay, "flex", "Expected .app-nav CSS to be applied on initial SSR paint");

    // 0 RPC calls on initial page load (State Receipt embedded!)
    assert.equal(rpcUrls.length, 0, "Expected 0 initial RPC calls thanks to SSR State Receipts");

    // Tag root layout `<nav>` to prove persistent layout identity across SPA navigation
    await page.evaluate(() => {
      window.__smokeNav = document.querySelector(".app-nav");
    });

    // Trigger lazy revival + hashed RPC mutation
    await page.fill('input[placeholder="Write a note..."]', "Production smoke verified");
    await page.click('button[type="submit"]');
    await page.waitForFunction(() =>
      document.body.textContent?.includes("Production smoke verified"),
    );

    assert.equal(rpcUrls.length, 1, "Expected exactly 1 RPC call (addNote mutation)");
    assert.match(
      rpcUrls[0],
      /^\/_c7t\/rpc\/c7t_[0-9a-f]{12}$/,
      `Expected SHA-256 hashed RPC endpoint, got ${rpcUrls[0]}`,
    );

    // Navigate via `<a href="/about">` to prerendered SSG route
    await page.click('a[href="/about"]');
    await page.waitForFunction(() =>
      document.body.textContent?.includes("Prerendered at build time"),
    );

    assert.equal(await page.title(), "About — Construct App");
    assert.equal(
      rpcUrls.length,
      1,
      "Expected 0 additional server RPCs when navigating to SSG route with __c7t.json sidecar",
    );
    assert(
      sidecarUrls.includes("/about/__c7t.json"),
      "Expected client router to consume /about/__c7t.json sidecar",
    );
    const sameNav = await page.evaluate(
      () => document.querySelector(".app-nav") === window.__smokeNav,
    );
    assert.equal(sameNav, true, "Expected persistent RootLayout DOM to survive SPA navigation");
  } finally {
    await browser.close();
    httpServer.closeAllConnections?.();
    await new Promise((resolve) => httpServer.close(resolve));
  }

  console.log("\n✔ Production smoke test passed end-to-end in Chromium!\n");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
