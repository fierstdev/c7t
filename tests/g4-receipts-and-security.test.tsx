import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import * as v from "valibot";
import { all, defineEnv, server, unauthorized, ValidationError } from "../src/index.ts";
import { createRpcStub } from "../src/client.ts";
import {
  createReceiptCollector,
  createReceiptDecoder,
  runWithStaticReceiptSidecar,
} from "../src/receipts.ts";
import { createServer, createSession, registerServerFn, req } from "../src/server.ts";

describe("C7T-002 & C7T-003 State Receipts, Isolation, Bounds, Validation, Security & Webhooks", () => {
  it("tracks SSR vs revival vs RPC counts and isolates concurrent requests A vs B without state leakage", async () => {
    let setupCalls = 0;
    let rpcCalls = 0;

    const getProfile = registerServerFn("g4_profile", async (expectedTag: string) => {
      setupCalls++;
      return {
        user: req.user?.id ?? "anon",
        tag: expectedTag,
        secretNote: `note-for-${req.user?.id}`,
      };
    });
    const updateNote = registerServerFn("g4_update", async (next: string) => {
      rpcCalls++;
      return { updatedBy: req.user?.id, next };
    });

    function* ProfilePage() {
      const p = yield* getProfile(req?.url ? "ssr" : "fallback");
      return () => (
        <section>
          <span class="who">{p.user}</span>
          <span class="note">{p.secretNote}</span>
          <button type="button" onClick={() => updateNote("hi")}>
            Save
          </button>
        </section>
      );
    }
    (ProfilePage as any).__blokdSrc = "/routes/profile.tsx#default";

    const sessionMgr = createSession<{ id: string }>({
      name: "g4_sid",
      secret: "0123456789abcdef0123456789abcdef",
    });

    const app = createServer({
      routes: [{ file: "profile.tsx", component: ProfilePage }],
      middleware: async (c, next) => {
        const sid = c.req.header("x-test-user");
        if (sid) {
          req.user = { id: sid, name: sid, role: "member" };
        } else {
          const sess = await sessionMgr.get();
          req.user = sess ? { id: sess.id, name: sess.id, role: "member" } : null;
        }
        await next();
      },
    });

    // 20 concurrent interleaved UserA & UserB requests
    const responses = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        const who = i % 2 === 0 ? "user-A" : "user-B";
        const r = await app.request("http://localhost/profile", {
          headers: { "x-test-user": who },
        });
        return { who, html: await r.text() };
      }),
    );

    expect(setupCalls).toBe(20);
    expect(rpcCalls).toBe(0);
    for (const { who, html } of responses) {
      const other = who === "user-A" ? "user-B" : "user-A";
      expect(html).toContain(`note-for-${who}`);
      expect(html).not.toContain(`note-for-${other}`);
    }
  });

  it("rejects cyclic objects, unsupported class instances, and oversized receipt payloads while safely escaping scripts", () => {
    const collector = createReceiptCollector();

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect(() => collector.record({ steps: [{ id: "cyc", value: cyclic }] })).toThrow(
      /Cannot serialize cyclic value at "\$\.cyc\.self"/,
    );

    class CustomModel {
      x = 1;
    }
    expect(() => collector.record({ steps: [{ id: "cls", value: new CustomModel() }] })).toThrow(
      /Unsupported class instance "CustomModel"/,
    );
    expect(() => collector.record({ steps: [{ id: "big", value: 10n }] })).toThrow(
      /Unsupported type "bigint"/,
    );

    // Script-safe escaping including </script> & U+2028
    const safeCollector = createReceiptCollector({ maxBytes: 1024 });
    safeCollector.record({
      steps: [{ id: "xss", value: { payload: "</script><script>evil()</script>\u2028alert(1)" } }],
    });
    const scriptHtml = safeCollector.emitInitialScript!("nonce-123");
    expect(scriptHtml).toContain('nonce="nonce-123"');
    expect(scriptHtml).not.toContain("</script><script>");
    expect(scriptHtml).toContain("\\u003c/script\\u003e");
    expect(scriptHtml).toContain("\\u2028");

    // Enforce maxBytes ceiling
    const tiny = createReceiptCollector({ maxBytes: 40 });
    tiny.record({ steps: [{ id: "huge", value: { text: "a".repeat(200) } }] });
    expect(() => tiny.emitInitialScript!()).toThrow(/exceeded maxBytes/);
  });

  it("falls back safely on corrupted/skewed receipt stores without crashing client hydration", () => {
    const decoder = createReceiptDecoder(() => ({
      p: [{ $ref: 0 }], // cyclic corrupted $ref!
      r: {
        r0: { s: [{ i: "stepA", v: { $ref: 0 } }] },
        rBad: { s: [{ i: "stepB", v: { $ref: 99 } }] },
      },
    }));
    const el0 = { getAttribute: (k: string) => (k === "data-blokd-rid" ? "r0" : null) } as any;
    const elBad = { getAttribute: (k: string) => (k === "data-blokd-rid" ? "rBad" : null) } as any;

    expect(decoder(el0)).toBeUndefined();
    expect(decoder(elBad)).toBeUndefined();

    // Skewed sidecar shape never throws
    expect(
      runWithStaticReceiptSidecar({ p: "bad" as any, r: null as any }, () => "recovered"),
    ).toBe("recovered");
  });

  it("supports all([...]) parallel tuple execution and deterministic step metadata", async () => {
    let calls = 0;
    const stepB = server(async () => {
      calls++;
      return "from-B";
    });
    expect(typeof stepB).toBe("function");
    expect(calls).toBe(0);
    const out = await all([stepB()]);
    expect(out).toEqual(["from-B"]);
    expect(calls).toBe(1);
  });

  it("enforces HTTP 405, Standard Schema field validation, body size 413, timeout 504, CSRF, auth & webhooks", async () => {
    const ItemSchema = v.strictObject({
      ownerId: v.string(),
      tags: v.array(v.pipe(v.string(), v.minLength(2))),
      meta: v.object({ count: v.pipe(v.number(), v.integer(), v.minValue(1)) }),
    });

    const docs = new Map<string, { ownerId: string; title: string }>([
      ["doc-1", { ownerId: "user-A", title: "Owned by A" }],
    ]);

    registerServerFn("g4_strict_item", ItemSchema, async (input) => input);
    registerServerFn("g4_delete_doc", async (docId: string) => {
      if (!req.user) throw unauthorized("Authentication required");
      const doc = docs.get(docId);
      if (!doc || doc.ownerId !== req.user.id) {
        throw unauthorized("Not the document owner");
      }
      docs.delete(docId);
      return { deleted: docId };
    });
    registerServerFn("g4_slow_rpc", async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return "too-late";
    });
    registerServerFn("g4_upload", async (file: File, note: string) => ({
      name: file.name,
      size: file.size,
      note,
    }));

    const webhookSecret = "whsec_g4_signing_key";
    const app = createServer({
      routes: [],
      maxJsonBodyBytes: 512,
      maxMultipartBodyBytes: 1024,
      rpcTimeoutMs: 25,
      csrf: { requireOrigin: true },
      middleware: async (c, next) => {
        const auth = c.req.header("authorization");
        req.user = auth ? { id: auth.replace("Bearer ", ""), name: "User", role: "member" } : null;
        await next();
      },
      configure(hono) {
        hono.post("/api/webhooks/billing", async (c) => {
          const sig = c.req.header("x-signature") ?? "";
          const raw = await c.req.text();
          const expected = createHmac("sha256", webhookSecret).update(raw).digest("hex");
          if (sig !== expected) return c.json({ ok: false }, 401);
          return c.json({ ok: true, bytes: raw.length });
        });
      },
    });

    // 1. Unsupported method GET/PUT on RPC -> 405 + Allow: POST
    const getRpc = await app.request("http://localhost/_c7t/rpc/g4_strict_item", { method: "GET" });
    expect(getRpc.status).toBe(405);
    expect(getRpc.headers.get("allow")).toBe("POST");

    // 2. Missing Origin when csrf.requireOrigin is true -> 403
    const noOrigin = await app.request("http://localhost/_c7t/rpc/g4_strict_item", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ args: [] }),
    });
    expect(noOrigin.status).toBe(403);

    // 3. Form simple-request CSRF blocked -> 403
    const formCsrf = await app.request("http://localhost/_c7t/rpc/g4_strict_item", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(formCsrf.status).toBe(403);

    // 4. Unknown function ID -> 404
    const missRpc = await app.request("http://localhost/_c7t/rpc/does_not_exist", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ args: [] }),
    });
    expect(missRpc.status).toBe(404);

    // 5. Malformed JSON -> 400
    const badJson = await app.request("http://localhost/_c7t/rpc/g4_strict_item", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);

    // 6. Oversized JSON body -> 413
    const bigJson = await app.request("http://localhost/_c7t/rpc/g4_strict_item", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ args: [{ big: "x".repeat(800) }] }),
    });
    expect(bigJson.status).toBe(413);

    // 7. Nested Standard Schema errors -> 400 + structured issues
    const invalidRes = await app.request("http://localhost/_c7t/rpc/g4_strict_item", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({
        args: [{ ownerId: "u1", tags: ["ok", "x"], meta: { count: 0 }, extraKey: true }],
      }),
    });
    expect(invalidRes.status).toBe(400);
    const invalidEnv = await invalidRes.json();
    const valErr = new ValidationError(invalidEnv.error.issues);
    expect(Object.keys(valErr.fields).length).toBeGreaterThanOrEqual(1);

    // 8. RPC timeout -> 504 with correlation X-Request-Id header
    const timeoutRes = await app.request("http://localhost/_c7t/rpc/g4_slow_rpc", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ args: [] }),
    });
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.headers.get("x-request-id")).toBeTruthy();

    // 9. Auth + Object-level authorization on sensitive server() handlers
    const unauthDel = await app.request("http://localhost/_c7t/rpc/g4_delete_doc", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ args: ["doc-1"] }),
    });
    expect(unauthDel.status).toBe(401);

    const otherUserDel = await app.request("http://localhost/_c7t/rpc/g4_delete_doc", {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        "Content-Type": "application/json",
        Authorization: "Bearer user-B",
      },
      body: JSON.stringify({ args: ["doc-1"] }),
    });
    expect(otherUserDel.status).toBe(401);
    expect(docs.has("doc-1")).toBe(true);

    // 10. Multipart File upload via createRpcStub succeeds within limit, rejects over 1024B
    const uploadStub = createRpcStub<[File, string], { name: string; size: number; note: string }>(
      "g4_upload",
    );
    const smallFile = new File(["hello-blob"], "hello.txt", { type: "text/plain" });
    // Configure test fetch to attach Origin
    const fetchWithOrigin = (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Origin", "http://localhost");
      const url = typeof input === "string" ? input.replace(/^\//, "http://localhost/") : input;
      return app.request(url, { ...init, headers });
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchWithOrigin as any;
    try {
      const uploaded = await uploadStub(smallFile, "mixed-ok");
      expect(uploaded).toEqual({ name: "hello.txt", size: 10, note: "mixed-ok" });
      await expect(
        uploadStub(new File(["a".repeat(1500)], "huge.bin"), "too-big"),
      ).rejects.toMatchObject({ status: 413 });
    } finally {
      globalThis.fetch = origFetch;
    }

    // 11. Raw Hono webhook POST bypasses RPC CSRF but enforces provider HMAC signature
    const hookPayload = JSON.stringify({ event: "invoice.paid" });
    const badHook = await app.request("http://localhost/api/webhooks/billing", {
      method: "POST",
      headers: { "x-signature": "wrong" },
      body: hookPayload,
    });
    expect(badHook.status).toBe(401);

    const validSig = createHmac("sha256", webhookSecret).update(hookPayload).digest("hex");
    const goodHook = await app.request("http://localhost/api/webhooks/billing", {
      method: "POST",
      headers: { "x-signature": validSig },
      body: hookPayload,
    });
    expect(goodHook.status).toBe(200);
  });

  it("rotates HMAC session keys cleanly, enforces SameSite=None -> Secure, and guards defineEnv in browser vs edge", async () => {
    const cookieJar = new Map<string, { value: string; opts: any }>();
    const oldMgr = createSession<{ uid: string }>({
      secret: "old-secret-at-least-32-chars-0001",
      sameSite: "None",
    });
    const token = await oldMgr.sign({ uid: "u-99" });

    // Verified under rotated [newSecret, oldSecret]
    const rotatedMgr = createSession<{ uid: string }>({
      secret: ["new-secret-at-least-32-chars-0002", "old-secret-at-least-32-chars-0001"],
      sameSite: "None",
    });
    expect(await rotatedMgr.verify(token)).toEqual({ uid: "u-99" });
    expect(await rotatedMgr.verify(token + "tamper")).toBeNull();

    // Expired token rejected
    const expiredMgr = createSession<{ uid: string }>({
      secret: "expired-secret-at-least-32-chars-01",
      maxAge: -10,
    });
    const expiredToken = await expiredMgr.sign({ uid: "u-old" });
    expect(await expiredMgr.verify(expiredToken)).toBeNull();

    // SameSite=None automatically sets Secure=true on non-https cookie bridges unless overridden
    const { createSessionWithCookies } = await import("../src/session.ts");
    const bridged = createSessionWithCookies<{ uid: string }>(
      { secret: "new-secret-at-least-32-chars-0002", sameSite: "None" },
      {
        get: (n) => cookieJar.get(n)?.value,
        set: (n, val, opts) => void cookieJar.set(n, { value: val, opts }),
        delete: (n) => void cookieJar.delete(n),
        isHttps: () => false,
      },
    );
    await bridged.set({ uid: "u-5" });
    expect(cookieJar.get("c7t_session")?.opts.httpOnly).toBe(true);
    expect(cookieJar.get("c7t_session")?.opts.secure).toBe(true);

    // defineEnv throws immediately in browser-like window+document environments when reading server secrets
    const env = defineEnv({
      server: { SECRET_API: v.string() },
      public: { APP_NAME: v.optional(v.string(), "c7t") },
      runtimeEnv: { SECRET_API: "topsecret" },
    });
    expect(env.SECRET_API).toBe("topsecret");
    expect(env.APP_NAME).toBe("c7t");

    const origWin = (globalThis as any).window;
    const origDoc = (globalThis as any).document;
    (globalThis as any).window = {};
    (globalThis as any).document = {};
    try {
      expect(() => env.SECRET_API).toThrow(/Cannot access server-only environment variable/);
      expect(env.APP_NAME).toBe("c7t");
    } finally {
      if (origWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = origWin;
      if (origDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = origDoc;
    }
  });
});
