import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { createServer, registerServerFn } from "../dist/server.mjs";
import { prerenderApp } from "../dist/ssg.mjs";
import { head } from "../dist/index.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));

function measureBundle(relPath) {
  const buf = fs.readFileSync(path.join(distDir, relPath));
  return { rawBytes: buf.byteLength, gzipBytes: gzipSync(buf).byteLength };
}

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function p95(sorted) {
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return sorted[idx];
}

const entryFiles = fs
  .readdirSync(distDir)
  .filter((f) => f.endsWith(".mjs"))
  .concat(
    fs
      .readdirSync(path.join(distDir, "adapters"))
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => `adapters/${f}`),
  )
  .sort();

const bundles = {};
for (const f of entryFiles) {
  bundles[f] = measureBundle(f);
}

registerServerFn("bench#loadRows", async (count) =>
  Array.from({ length: count }, (_, i) => ({ id: i, title: `Item ${i}` })),
);

// Realistic compiled-style generator route via createServer
async function runSsrBench(ssrMode, iterations) {
  function BenchRoute(props) {
    head({ title: "Bench Route", description: "G4 SSR Benchmark" });
    return `Row count=${props.params?.id ?? "all"}`;
  }
  const app = createServer({
    ssrMode,
    routes: [{ file: "bench/[id].tsx", component: BenchRoute }],
  });
  // Warmup
  for (let i = 0; i < 10; i++) {
    await (await app.request(`http://localhost/bench/${i}`)).text();
  }
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await (await app.request(`http://localhost/bench/${i}`)).text();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    iterations,
    medianMs: Number(median(times).toFixed(3)),
    p95Ms: Number(p95(times).toFixed(3)),
  };
}

// Static prerenderApp benchmark (20 pages)
const tmpSsg = fs.mkdtempSync(path.join(os.tmpdir(), "c7t-bench-ssg-"));
let ssgBuildMs = 0;
let ssgPagesCount = 0;
try {
  const ssgRoutes = [
    {
      file: "index.tsx",
      prerender: true,
      component: () => "Home",
    },
    ...Array.from({ length: 19 }, (_, i) => ({
      file: `doc-${i}.tsx`,
      prerender: true,
      component: () => `Doc ${i}`,
    })),
  ];
  const ssgApp = createServer({ routes: ssgRoutes });
  const t0 = performance.now();
  const res = await prerenderApp({
    app: ssgApp,
    routes: ssgRoutes,
    outDir: tmpSsg,
    mode: "marked",
  });
  ssgBuildMs = Number((performance.now() - t0).toFixed(3));
  ssgPagesCount = res.pages.length;
} finally {
  fs.rmSync(tmpSsg, { recursive: true, force: true });
}

// Concurrency + NDJSON cancellation memory delta benchmark
let cancelledCleanups = 0;
registerServerFn("bench#stream", async function* () {
  try {
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 5));
      yield { i };
    }
  } finally {
    cancelledCleanups++;
  }
});

const benchApp = createServer({
  routes: [{ file: "ping.tsx", component: () => "pong" }],
});

if (typeof globalThis.gc === "function") globalThis.gc();
const heapBefore = process.memoryUsage().heapUsed;

await Promise.all(
  Array.from({ length: 200 }, () =>
    benchApp.request("http://localhost/ping").then((r) => r.text()),
  ),
);
await Promise.all(
  Array.from({ length: 50 }, async () => {
    const res = await benchApp.request("http://localhost/_c7t/rpc/bench%23stream", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost" },
      body: JSON.stringify({ args: [] }),
    });
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();
  }),
);
await new Promise((r) => setTimeout(r, 30));
if (typeof globalThis.gc === "function") globalThis.gc();
const heapAfter = process.memoryUsage().heapUsed;

const syncSsr = await runSsrBench("string", 200);
const streamSsr = await runSsrBench("stream", 200);

const report = {
  package: `${pkg.name}@${pkg.version}`,
  nodeVersion: process.version,
  platform: process.platform,
  bundles,
  benchmarks: {
    bufferedSsr: syncSsr,
    streamingSsr: streamSsr,
    ssgPrerender20Pages: { pages: ssgPagesCount, durationMs: ssgBuildMs },
    concurrency200And50CancelledStreams: {
      cancelledCleanups,
      heapBeforeBytes: heapBefore,
      heapAfterBytes: heapAfter,
      heapDeltaBytes: heapAfter - heapBefore,
    },
  },
  regressionBudgets: {
    maxClientEntryGzipBytes: 12000,
    maxBufferedSsrMedianMs: 10,
    maxStreamingSsrMedianMs: 10,
    maxSsg20PagesMs: 2000,
    expectedCancelledCleanups: 50,
  },
};

console.log(JSON.stringify(report, null, 2));

if (bundles["client.mjs"].gzipBytes > report.regressionBudgets.maxClientEntryGzipBytes) {
  throw new Error(`client.mjs gzip ${bundles["client.mjs"].gzipBytes} exceeded budget`);
}
if (syncSsr.medianMs > report.regressionBudgets.maxBufferedSsrMedianMs) {
  throw new Error(`bufferedSsr median ${syncSsr.medianMs}ms exceeded budget`);
}
if (streamSsr.medianMs > report.regressionBudgets.maxStreamingSsrMedianMs) {
  throw new Error(`streamingSsr median ${streamSsr.medianMs}ms exceeded budget`);
}
if (cancelledCleanups !== 50) {
  throw new Error(`Expected 50 cancelled stream cleanups, got ${cancelledCleanups}`);
}
