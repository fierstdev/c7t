import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import * as v from "valibot";
import { defineEnv, type RouteModuleEntry } from "../src/index.ts";
import { configureClient, createRpcStub } from "../src/client.ts";
import { createServer, createSession, registerServerFn, req } from "../src/server.ts";
import { cloudflareAdapter } from "../src/adapters/cloudflare.ts";
import { createNodeHandler } from "../src/adapters/node.ts";
import { scaffoldProject } from "../bin/create.mjs";

let tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "c7t-feat-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("@fierst/c7t Adoption Suite (API Endpoints, Multipart Files, Sessions, Env, Adapters, CLI)", () => {
  it("mounts file-system HTTP verb endpoints (GET, POST, DELETE) with params & req context", async () => {
    const routes: RouteModuleEntry[] = [
      {
        file: "api/webhooks/[provider].ts",
        handlers: {
          GET: (c) => c.json({ provider: c.req.param("provider"), method: req.method }),
          POST: async (c) => {
            const payload = await c.req.json();
            return c.json({ received: payload, provider: c.req.param("provider") }, 201);
          },
        },
      },
      {
        file: "index.tsx",
        component: () => <h1>Home</h1>,
      },
    ];

    const app = createServer({ routes });

    const getRes = await app.request("http://localhost/api/webhooks/stripe");
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ provider: "stripe", method: "GET" });

    const postRes = await app.request("http://localhost/api/webhooks/github", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "push" }),
    });
    expect(postRes.status).toBe(201);
    expect(await postRes.json()).toEqual({
      received: { event: "push" },
      provider: "github",
    });
  });

  it("uploads File & Blob arguments transparently via automatic multipart/form-data RPCs", async () => {
    const UploadSchema = v.object({
      folder: v.string(),
      doc: v.instance(File),
    });

    registerServerFn(
      "files#upload",
      UploadSchema,
      async ({ folder, doc }: { folder: string; doc: File }) => {
        const text = await doc.text();
        return {
          folder,
          name: doc.name,
          size: doc.size,
          content: text,
        };
      },
    );

    const app = createServer();
    configureClient({
      fetch: async (input, init) => {
        const raw =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        return app.request(raw.replace(/^\//, "http://localhost/"), init);
      },
    });

    const uploadStub = createRpcStub<
      [{ folder: string; doc: File }],
      { folder: string; name: string; size: number; content: string }
    >("files#upload");

    const file = new File(["Hello Construct Multipart!"], "notes.txt", { type: "text/plain" });
    const result = await uploadStub({ folder: "specs", doc: file });

    expect(result).toEqual({
      folder: "specs",
      name: "notes.txt",
      size: 26,
      content: "Hello Construct Multipart!",
    });
  });

  it("signs, verifies, rotates keys, and rejects tampered cookies in createSession()", async () => {
    const primarySession = createSession<{ userId: string; role: string }>({
      name: "app_sid",
      secret: ["new-secret-key-2026", "old-secret-key-2025"],
    });
    const legacySession = createSession<{ userId: string; role: string }>({
      name: "app_sid",
      secret: "old-secret-key-2025",
    });

    // 1. Token signed with old secret verifies cleanly during rotation, and tampering is rejected!
    const oldToken = await legacySession.sign({ userId: "u-42", role: "owner" });
    expect(await primarySession.verify(oldToken)).toEqual({ userId: "u-42", role: "owner" });
    expect(await primarySession.verify(oldToken + "tamper")).toBeNull();

    // 2. End-to-end HTTP cookie round-trip inside Hono routes
    const app = createServer({
      routes: [
        {
          file: "auth/login.ts",
          handlers: {
            POST: async (c) => {
              await primarySession.set({ userId: "u-99", role: "admin" });
              return c.json({ ok: true });
            },
          },
        },
        {
          file: "auth/me.ts",
          handlers: {
            GET: async (c) => {
              const data = await primarySession.get();
              return c.json({ session: data });
            },
          },
        },
      ],
    });

    const loginRes = await app.request("http://localhost/auth/login", { method: "POST" });
    const setCookieHeader = loginRes.headers.get("set-cookie")!;
    expect(setCookieHeader).toContain("app_sid=");
    expect(setCookieHeader).toContain("HttpOnly");

    const cookiePair = setCookieHeader.split(";")[0];
    const meRes = await app.request("http://localhost/auth/me", {
      headers: { Cookie: cookiePair },
    });
    expect(await meRes.json()).toEqual({
      session: { userId: "u-99", role: "admin" },
    });
  });

  it("validates defineEnv() across Cloudflare Workers c.env bindings and runtimeEnv", async () => {
    const env = defineEnv({
      server: {
        DB_URL: v.pipe(v.string(), v.startsWith("postgres://")),
      },
      public: {
        PUBLIC_SITE: v.optional(v.string(), "Construct"),
      },
    });

    const app = createServer({
      routes: [
        {
          file: "api/env.ts",
          handlers: {
            GET: (c) => c.json({ db: env.DB_URL, site: env.PUBLIC_SITE }),
          },
        },
      ],
    });

    const res = await app.fetch(new Request("http://localhost/api/env"), {
      DB_URL: "postgres://edge-host/prod",
    });
    expect(await res.json()).toEqual({
      db: "postgres://edge-host/prod",
      site: "Construct",
    });

    const badEnv = defineEnv({
      server: { REQUIRED_KEY: v.string() },
      runtimeEnv: {},
    });
    expect(() => badEnv.REQUIRED_KEY).toThrow(/Invalid environment variable "REQUIRED_KEY"/);
  });

  it("works with Cloudflare ASSETS binding adapter, Node static handler, and create-c7t scaffolder", async () => {
    // 1. Cloudflare Workers Adapter (`env.ASSETS` static hit vs dynamic Hono fallback)
    const app = createServer({
      routes: [{ file: "dynamic.tsx", component: () => <p>Dynamic Edge</p> }],
    });
    const worker = cloudflareAdapter(app);
    const fakeEnv = {
      ASSETS: {
        async fetch(request: Request | URL | string) {
          const u = new URL(
            typeof request === "string"
              ? request
              : request instanceof URL
                ? request.href
                : request.url,
          );
          if (u.pathname === "/static-page")
            return new Response("Static Asset Hit", { status: 200 });
          return new Response("Miss", { status: 404 });
        },
      },
    };
    const dummyCtx = { waitUntil() {}, passThroughOnException() {} };

    const staticRes = await worker.fetch(
      new Request("https://app.dev/static-page"),
      fakeEnv,
      dummyCtx,
    );
    expect(await staticRes.text()).toBe("Static Asset Hit");

    const dynRes = await worker.fetch(new Request("https://app.dev/dynamic"), fakeEnv, dummyCtx);
    expect(await dynRes.text()).toContain("Dynamic Edge");

    // 2. Node static directory resolution + `scaffoldProject` CLI
    const dir = await makeTempDir();
    const clientDir = join(dir, "client");
    await mkdir(join(clientDir, "assets"), { recursive: true });
    await writeFile(join(clientDir, "assets", "app-123.js"), "console.log(1);", "utf-8");

    const nodeHandler = createNodeHandler(app, { clientDir });
    const headersMap = new Map<string, string>();
    let chunks = "";
    await new Promise<void>((resolvePromise) => {
      void nodeHandler(
        { method: "GET", url: "/assets/app-123.js", headers: { host: "localhost" } },
        {
          statusCode: 200,
          writableEnded: false,
          setHeader(k: string, v: string) {
            headersMap.set(k.toLowerCase(), v);
          },
          on() {},
          write(c: Buffer | string) {
            chunks += c.toString();
          },
          end(c?: Buffer | string) {
            if (c) chunks += c.toString();
            resolvePromise();
          },
          once() {},
          emit() {},
        },
      );
    });
    expect(headersMap.get("cache-control")).toContain("immutable");

    // 3. Scaffolder copies starter template + `llms.txt`
    const scaffoldDir = join(dir, "new-c7t-app");
    scaffoldProject(scaffoldDir, { name: "my-cool-app" });
    const pkgJson = JSON.parse(await readFile(join(scaffoldDir, "package.json"), "utf-8"));
    expect(pkgJson.name).toBe("my-cool-app");
    const copiedLlms = await readFile(join(scaffoldDir, "llms.txt"), "utf-8");
    expect(copiedLlms).toContain('c7t ("Construct"');
  });
});
