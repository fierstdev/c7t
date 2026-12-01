// End-to-End Packed-Tarball Production Smoke Test (`npm run test:smoke`)
// Verifies with REAL `npm pack` `.tgz` extracts of `@fierst/blokd` & `@fierst/c7t` (no source aliases):
//   1. `c7t create` scaffolds starter -> `vp check` -> `vp dev` in Chromium
//   2. Two consecutive `c7t build` runs emit byte-identical `c7t-manifest.json` + zero leaked sentinel secret
//   3. `c7t start --port=<ephemeral>` Node CLI child process + Chromium E2E (State Receipt, RPC, SSG sidecar, 404, 0-JS)
//   4. `c7t build --adapter=bun` + live `bun dist/server/start.bun.mjs` child process (when bun binary installed)
//   5. `c7t build --adapter=cloudflare` (`dist/worker.mjs` ASSETS + SSR) & `c7t build --adapter=vercel` (Build Output v3)
//   6. All 3 reference apps (`examples/ssg-docs`, `examples/auth-dashboard`, `examples/streaming-lab`) built & verified!

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";

const metaRoot = fileURLToPath(new URL("../", import.meta.url));
const blokdRepoRoot = path.resolve(metaRoot, "../blokd");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "c7t-prod-smoke-"));
const tarDir = path.join(tempRoot, "tarballs");
const sharedNm = path.join(tempRoot, "shared", "node_modules");
const linkType = process.platform === "win32" ? "junction" : "dir";

function runNpmPack(cwd, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const raw =
    process.platform === "win32"
      ? execFileSync("cmd.exe", ["/d", "/s", "/c", "npm pack"], {
          cwd,
          encoding: "utf8",
        })
      : execFileSync("npm", ["pack"], { cwd, encoding: "utf8" });
  const tgzName = raw.trim().split(/\r?\n/).pop().trim();
  const srcTgz = path.join(cwd, tgzName);
  const destTgz = path.join(outDir, tgzName);
  fs.renameSync(srcTgz, destTgz);
  return destTgz;
}

function extractTgz(tgzPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync("tar", ["-xzf", tgzPath, "-C", destDir, "--strip-components=1"], {
    stdio: "pipe",
  });
}

function linkPkg(nmDir, pkgName, targetPath) {
  const dest = path.join(nmDir, ...pkgName.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(targetPath, dest, linkType);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status > 0) return res;
    } catch {
      // Retry until server binds
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve();
    }, 2000);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function collectFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function resolveBunBinary() {
  const candidates = [
    process.env.BUN_BIN,
    process.platform === "win32"
      ? path.join(os.homedir(), "AppData", "Local", "vite-plus", "bin", "bun.exe")
      : null,
  ].filter(Boolean);
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  try {
    execFileSync("bun", ["--version"], { stdio: "pipe" });
    return "bun";
  } catch {
    return null;
  }
}

try {
  // 0. Pack REAL .tgz tarballs for `@fierst/blokd` and `@fierst/c7t` (zero workspace aliases!)
  fs.mkdirSync(sharedNm, { recursive: true });
  const blokdSourceRoot = fs.existsSync(path.join(blokdRepoRoot, "package.json"))
    ? blokdRepoRoot
    : path.join(metaRoot, "node_modules", "@fierst", "blokd");
  const blokdTgz = runNpmPack(blokdSourceRoot, tarDir);
  const c7tTgz = runNpmPack(metaRoot, tarDir);

  extractTgz(blokdTgz, path.join(sharedNm, "@fierst", "blokd"));
  extractTgz(c7tTgz, path.join(sharedNm, "@fierst", "c7t"));
  for (const dep of ["hono", "valibot", "vite-plus", "oxc-parser", "typescript", "@types"]) {
    const candidate = path.join(metaRoot, "node_modules", dep);
    if (fs.existsSync(candidate)) {
      linkPkg(sharedNm, dep, candidate);
    }
  }

  const c7tCliBin = path.join(sharedNm, "@fierst", "c7t", "bin", "c7t.mjs");
  const sentinelSecret = "PROD_SMOKE_SECRET_DO_NOT_LEAK_8812";

  // 1. Scaffold fresh starter app via CLI (`bin/c7t.mjs create`)
  const appDir = path.join(tempRoot, "consumer");
  execFileSync(process.execPath, [c7tCliBin, "create", appDir], { stdio: "inherit" });
  fs.symlinkSync(sharedNm, path.join(appDir, "node_modules"), linkType);

  // Inject sentinel server secret inside `server(...)` in `src/routes/index.tsx` & add 0-JS `/terms` route
  const idxRoutePath = path.join(appDir, "src/routes/index.tsx");
  const origIdx = fs.readFileSync(idxRoutePath, "utf8");
  fs.writeFileSync(
    idxRoutePath,
    origIdx.replace(
      "export const getNotes = server(async () => [...notes]);",
      `const INTERNAL_SIGNING_SECRET = "${sentinelSecret}";\nexport const getNotes = server(async () =>\n  notes.map((n) => n + INTERNAL_SIGNING_SECRET.slice(0, 0)),\n);`,
    ),
    "utf8",
  );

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

  // 2. Verify `vp check` (format + lint + TypeScript) passes cleanly on scaffolded app
  execFileSync(
    process.platform === "win32" ? "cmd.exe" : "npm",
    process.platform === "win32" ? ["/d", "/s", "/c", "npm run check"] : ["run", "check"],
    { cwd: appDir, stdio: "inherit" },
  );

  // 2.5 Boot real Vite+ dev server (`vp dev`) and verify `/` + RPC + `/about` + `404` in Chromium
  const prevCwd = process.cwd();
  process.chdir(appDir);
  const { createServer: createViteDevServer } = await import(
    pathToFileURL(path.join(sharedNm, "vite-plus/dist/index.js")).href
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
    assert.equal(devHomeRes.status, 200);
    const devHomeHtml = await devHomeRes.text();
    assert(devHomeHtml.includes("Construct (c7t)"));
    assert(devHomeHtml.includes("/@vite/client"));

    const devMissRes = await fetch(`${devUrl}/definitely-missing`, {
      headers: { accept: "text/html" },
    });
    assert.equal(devMissRes.status, 404);

    const devBrowser = await chromium.launch({ headless: true });
    try {
      const devPage = await devBrowser.newPage();
      await devPage.goto(`${devUrl}/`, { waitUntil: "networkidle" });
      assert.equal(await devPage.locator("h1").textContent(), "Construct (c7t)");
      const devNavDisplay = await devPage.evaluate(
        () => getComputedStyle(document.querySelector(".app-nav")).display,
      );
      assert.equal(devNavDisplay, "flex");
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

  // 3. Run two consecutive `c7t build` runs -> verify deterministic manifests & zero sentinel secret leakage!
  execFileSync(process.execPath, [c7tCliBin, "build"], { cwd: appDir, stdio: "inherit" });
  const manifestPath = path.join(appDir, "dist/client/c7t-manifest.json");
  const manifestFirst = fs.readFileSync(manifestPath, "utf8");

  execFileSync(process.execPath, [c7tCliBin, "build"], { cwd: appDir, stdio: "inherit" });
  const manifestSecond = fs.readFileSync(manifestPath, "utf8");
  assert.equal(
    manifestSecond,
    manifestFirst,
    "Expected deterministic byte-identical c7t-manifest.json across repeated builds",
  );

  for (const clientFile of collectFilesRecursive(path.join(appDir, "dist/client"))) {
    const content = fs.readFileSync(clientFile, "utf8");
    assert(
      !content.includes(sentinelSecret),
      `Sentinel server secret leaked into client artifact: ${clientFile}`,
    );
  }

  // 4. Spawn real `c7t start --port=<freePort>` CLI process and test Chromium + HTTP
  const nodePort = await getFreePort();
  const nodeChild = spawn(process.execPath, [c7tCliBin, "start", `--port=${nodePort}`], {
    cwd: appDir,
    env: { ...process.env, HOST: "127.0.0.1", NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const baseUrl = `http://127.0.0.1:${nodePort}`;
    await waitForHttp(`${baseUrl}/terms`);

    const missRes = await fetch(`${baseUrl}/non-existent-page`);
    assert.equal(missRes.status, 404);
    const missHtml = await missRes.text();
    assert(missHtml.includes("<title>404 — Page Not Found</title>"));

    const termsRes = await fetch(`${baseUrl}/terms`);
    assert.equal(termsRes.status, 200);
    const termsHtml = await termsRes.text();
    assert(termsHtml.includes("<h1>Terms of Service</h1>"));
    assert(!termsHtml.includes("<script"), "Expected 0 <script> tags on stateless /terms route");

    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const rpcUrls = [];
      const sidecarUrls = [];
      page.on("request", (req) => {
        const u = new URL(req.url());
        if (u.pathname.startsWith("/_c7t/rpc/")) rpcUrls.push(u.pathname);
        if (u.pathname.endsWith("__c7t.json")) sidecarUrls.push(u.pathname);
      });

      await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
      assert.equal(
        await page.evaluate(() => getComputedStyle(document.querySelector(".app-nav")).display),
        "flex",
      );
      assert.equal(rpcUrls.length, 0);
      await page.evaluate(() => {
        window.__smokeNav = document.querySelector(".app-nav");
      });

      await page.fill('input[placeholder="Write a note..."]', "Production smoke verified");
      await page.click('button[type="submit"]');
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Production smoke verified"),
      );
      assert.equal(rpcUrls.length, 1);
      assert.match(rpcUrls[0], /^\/_c7t\/rpc\/c7t_[0-9a-f]{12}$/);

      await page.click('a[href="/about"]');
      await page.waitForFunction(() =>
        document.body.textContent?.includes("Prerendered at build time"),
      );
      assert.equal(await page.title(), "About — Construct App");
      assert.equal(rpcUrls.length, 1);
      assert(sidecarUrls.includes("/about/__c7t.json"));
      assert.equal(
        await page.evaluate(() => document.querySelector(".app-nav") === window.__smokeNav),
        true,
      );
    } finally {
      await browser.close();
    }
  } finally {
    await stopChild(nodeChild);
  }

  // 5. Build & verify Cloudflare adapter (`dist/worker.mjs`) and Vercel Build Output v3
  execFileSync(process.execPath, [c7tCliBin, "build", "--adapter=cloudflare"], {
    cwd: appDir,
    stdio: "pipe",
  });
  const cfWorkerPath = path.join(appDir, "dist/worker.mjs");
  assert(fs.existsSync(cfWorkerPath), "Expected Cloudflare dist/worker.mjs");
  const cfMod = await import(pathToFileURL(cfWorkerPath).href);
  const cfRes = await cfMod.default.fetch(
    new Request("https://c7t.workers.dev/terms"),
    {
      ASSETS: {
        fetch: async () => new Response("miss", { status: 404 }),
      },
    },
    { waitUntil: () => {}, passThroughOnException: () => {} },
  );
  assert.equal(cfRes.status, 200);
  assert((await cfRes.text()).includes("Terms of Service"));

  execFileSync(process.execPath, [c7tCliBin, "build", "--adapter=vercel"], {
    cwd: appDir,
    stdio: "pipe",
  });
  const vercelCfg = JSON.parse(
    fs.readFileSync(path.join(appDir, ".vercel/output/config.json"), "utf8"),
  );
  assert.equal(vercelCfg.version, 3);
  const vercelFnMod = await import(
    pathToFileURL(path.join(appDir, ".vercel/output/functions/index.func/index.mjs")).href
  );
  const vercelRes = await vercelFnMod.default.fetch(new Request("https://c7t.vercel.app/terms"));
  assert.equal(vercelRes.status, 200);

  // 6. Build & live-execute Bun adapter (`--adapter=bun`)
  execFileSync(process.execPath, [c7tCliBin, "build", "--adapter=bun"], {
    cwd: appDir,
    stdio: "pipe",
  });
  const bunBin = resolveBunBinary();
  if (bunBin) {
    const bunPort = await getFreePort();
    const bunChild = spawn(bunBin, [path.join(appDir, "dist/server/start.bun.mjs")], {
      cwd: appDir,
      env: { ...process.env, PORT: String(bunPort), HOST: "127.0.0.1", NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const bunBase = `http://127.0.0.1:${bunPort}`;
      const bunHome = await waitForHttp(`${bunBase}/terms`);
      assert.equal(bunHome.status, 200);
      const bunHtml = await bunHome.text();
      assert(bunHtml.includes("Terms of Service"));
      const bunAbout = await fetch(`${bunBase}/about`);
      assert.equal(bunAbout.status, 200);
    } finally {
      await stopChild(bunChild);
    }
    console.log("✔ Verified Bun adapter live process via", bunBin);
  }

  // 7. Build & verify all 3 Reference Apps (`examples/ssg-docs`, `examples/auth-dashboard`, `examples/streaming-lab`)
  const standaloneTsconfig = fs.readFileSync(path.join(metaRoot, "template/tsconfig.json"), "utf8");
  for (const exName of ["ssg-docs", "auth-dashboard", "streaming-lab"]) {
    const srcEx = path.join(metaRoot, "examples", exName);
    const tmpEx = path.join(tempRoot, `ex-${exName}`);
    fs.cpSync(srcEx, tmpEx, {
      recursive: true,
      filter: (p) => !p.includes("node_modules") && !p.includes(`${path.sep}dist`),
    });
    fs.writeFileSync(path.join(tmpEx, "tsconfig.json"), standaloneTsconfig, "utf8");
    fs.symlinkSync(sharedNm, path.join(tmpEx, "node_modules"), linkType);

    execFileSync(process.execPath, [c7tCliBin, "build"], { cwd: tmpEx, stdio: "inherit" });

    if (exName === "ssg-docs") {
      assert(
        !fs.existsSync(path.join(tmpEx, "dist/server")),
        "Expected static build to remove dist/server",
      );
      assert(fs.existsSync(path.join(tmpEx, "dist/client/guides/getting-started/index.html")));
      assert(fs.existsSync(path.join(tmpEx, "dist/client/guides/getting-started/__c7t.json")));
      assert(fs.existsSync(path.join(tmpEx, "dist/client/sitemap.xml")));
      assert(fs.existsSync(path.join(tmpEx, "dist/client/404.html")));
      const zeroJsTerms = fs.readFileSync(path.join(tmpEx, "dist/client/terms/index.html"), "utf8");
      assert(!zeroJsTerms.includes("<script"), "Expected ssg-docs /terms to emit 0 <script> tags");
    } else if (exName === "auth-dashboard") {
      const { compileC7tModule } = await import(
        pathToFileURL(path.join(sharedNm, "@fierst/c7t/dist/vite.mjs")).href
      );
      const authSrc = fs.readFileSync(path.join(tmpEx, "src/lib/auth.server.ts"), "utf8");
      const rpcs = Object.fromEntries(
        compileC7tModule(authSrc, {
          moduleUrl: "/src/lib/auth.server.ts",
          ssr: false,
          hashIds: true,
        }).rpcs.map((r) => [r.name, r.id]),
      );
      const mod = await import(pathToFileURL(path.join(tmpEx, "dist/server/entry.mjs")).href);
      const dashPage = await mod.app.request("http://localhost/");
      assert.equal(dashPage.status, 200);
      assert((await dashPage.text()).includes("Authenticated Workspace"));

      const createId = rpcs.createDashTask;
      const signInId = rpcs.signInDemo;
      const toggleId = rpcs.toggleDashTask;

      // 1. Unauthenticated create fails with 401
      const unauthRes = await mod.app.request(`http://localhost/_c7t/rpc/${createId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ args: [{ title: "Blocked" }] }),
      });
      assert.equal(unauthRes.status, 401);

      // 2. Sign in sets HttpOnly signed session cookie
      const loginRes = await mod.app.request(`http://localhost/_c7t/rpc/${signInId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ args: [{ email: "ada@fierst.dev" }] }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get("set-cookie") ?? "";
      assert(setCookie.includes("c7t_dash_session="));
      assert(setCookie.toLowerCase().includes("httponly"));
      const cookiePair = setCookie.split(";")[0];

      // 3. Authenticated create persists to node:sqlite
      const okCreate = await mod.app.request(`http://localhost/_c7t/rpc/${createId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          Cookie: cookiePair,
        },
        body: JSON.stringify({ args: [{ title: "Verified Task" }] }),
      });
      assert.equal(okCreate.status, 200);
      const createdJson = await okCreate.json();
      assert.equal(createdJson.value.title, "Verified Task");

      // 4. Other user cannot toggle Ada's task -> 403
      const loginOther = await mod.app.request(`http://localhost/_c7t/rpc/${signInId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ args: [{ email: "mallory@fierst.dev" }] }),
      });
      const otherCookie = (loginOther.headers.get("set-cookie") ?? "").split(";")[0];
      const forbiddenToggle = await mod.app.request(`http://localhost/_c7t/rpc/${toggleId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          Cookie: otherCookie,
        },
        body: JSON.stringify({ args: [{ id: createdJson.value.id, done: true }] }),
      });
      assert.equal(forbiddenToggle.status, 403);
    } else if (exName === "streaming-lab") {
      const { computeRpcId } = await import(
        pathToFileURL(path.join(sharedNm, "@fierst/c7t/dist/vite.mjs")).href
      );
      const mod = await import(pathToFileURL(path.join(tmpEx, "dist/server/entry.mjs")).href);
      const streamRes = await mod.app.request("http://localhost/");
      assert.equal(streamRes.status, 200);
      const streamHtml = await streamRes.text();
      assert(streamHtml.includes("Streaming Lab"));
      assert(streamHtml.includes("Summary Ready (Streamed Out-of-Order)"));

      const jobId = computeRpcId("/src/server/stream.server.ts", "runNdjsonJob", 0, true);
      const statsId = computeRpcId("/src/server/stream.server.ts", "getCleanupStats", 1, true);
      const ndjsonRes = await mod.app.request(`http://localhost/_c7t/rpc/${jobId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ args: [10, 5] }),
      });
      assert.equal(ndjsonRes.status, 200);
      const reader = ndjsonRes.body.getReader();
      await reader.read();
      await reader.cancel();
      await new Promise((r) => setTimeout(r, 30));
      const statsRes = await mod.app.request(`http://localhost/_c7t/rpc/${statsId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://localhost" },
        body: JSON.stringify({ args: [] }),
      });
      const statsJson = await statsRes.json();
      assert.equal(statsJson.value.activeCleanups, 1);
    }
  }

  console.log(
    "\n✔ Packed-tarball production smoke test (starter, Node CLI, Bun, Cloudflare, Vercel, 3 reference apps & Chromium E2E) passed!\n",
  );
} finally {
  process.chdir(metaRoot);
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Ignore transient Windows file handle cleanup delays in %TEMP%
  }
}
process.exit(0);
