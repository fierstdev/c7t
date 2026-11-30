import { beforeEach, describe, expect, it } from "vite-plus/test";
import { ValidationError, all, notFound, redirect, server } from "../src/index.ts";
import { configureClient, createRpcStub, createStreamStub } from "../src/client.ts";
import { cookies, createServer, registerServerFn, req } from "../src/server.ts";
import { createExampleApp } from "../example/app.ts";
import { db } from "../example/lib/db.ts";

function toTestUrl(input: RequestInfo | URL): string {
  const str = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return str.replace(/^\//, "http://localhost/");
}

beforeEach(() => {
  db.reset();
});

describe("@fierst/c7t Hono Server, SSR Receipts, Validation, Security & Streaming", () => {
  it("renders nested SSR routes with State Receipts and colocated server() functions", async () => {
    const app = createExampleApp();

    const overviewRes = await app.request("http://localhost/");
    expect(overviewRes.status).toBe(200);
    const overviewHtml = await overviewRes.text();
    expect(overviewHtml).toContain("<title>Construct Workspace</title>");
    expect(overviewHtml).toContain('<meta name="theme-color" content="#0f172a" />');
    expect(overviewHtml).toContain("Projects Overview");
    expect(overviewHtml).toContain("Signed in as");
    expect(overviewHtml).toContain("Ada Lovelace");
    expect(overviewHtml).toContain("alpha");
    expect(overviewHtml).toContain("tasks)");
    expect(overviewHtml).toContain('id="__C7T_RECEIPTS__"');

    const projectRes = await app.request("http://localhost/projects/alpha");
    expect(projectRes.status).toBe(200);
    const projectHtml = await projectRes.text();
    // Child route `head()` overrides `<title>` while inheriting parent layout `theme-color` `<meta>`!
    expect(projectHtml).toContain("<title>Project: alpha · Construct</title>");
    expect(projectHtml).toContain('<meta name="theme-color" content="#0f172a" />');
    expect(projectHtml).toContain('<meta name="description" content="Manage 2 tasks in alpha." />');
    expect(projectHtml).toContain("Project:");
    expect(projectHtml).toContain("alpha");
    expect(projectHtml).toContain("Design State Receipts");
    expect(projectHtml).toContain("open ·");
    expect(projectHtml).toContain("admin");
    expect(projectHtml).toContain('<c7t-outlet data-c7t-depth="0">');
  });

  it("executes all([...]) steps concurrently in parallel", async () => {
    const order: string[] = [];
    const slowA = server(async () => {
      order.push("startA");
      await new Promise((r) => setTimeout(r, 20));
      order.push("endA");
      return "A";
    });
    const fastB = server(async () => {
      order.push("startB");
      await new Promise((r) => setTimeout(r, 5));
      order.push("endB");
      return 42;
    });

    const [a, b] = await all([slowA(), fastB()]);
    expect(a).toBe("A");
    expect(b).toBe(42);
    expect(order.slice(0, 2)).toEqual(["startA", "startB"]);
    expect(order[2]).toBe("endB");
  });

  it("enforces CSRF Origin / Sec-Fetch-Site protection and Valibot Standard Schema HTTP 400 validation", async () => {
    const app = createExampleApp();
    const createRpcId = "/example/server/tasks.server.ts#createTask";

    // 1. Cross-Origin request blocked with 403
    const csrfRes = await app.request(
      `http://localhost/_c7t/rpc/${encodeURIComponent(createRpcId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ args: [{ projectId: "alpha", title: "Valid title" }] }),
      },
    );
    expect(csrfRes.status).toBe(403);

    // 2. Sec-Fetch-Site: cross-site blocked with 403
    const secFetchRes = await app.request(
      `http://localhost/_c7t/rpc/${encodeURIComponent(createRpcId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ args: [{ projectId: "alpha", title: "Valid title" }] }),
      },
    );
    expect(secFetchRes.status).toBe(403);

    // 3. Invalid payload ("x" < 2 chars) returns structured HTTP 400 ValidationError
    configureClient({
      fetch: async (input, init) => app.request(toTestUrl(input), init),
    });
    const stub = createRpcStub<[{ projectId: string; title: string }], unknown>(createRpcId);

    let caughtValidation: ValidationError | null = null;
    try {
      await stub({ projectId: "alpha", title: "x" });
    } catch (err) {
      if (err instanceof ValidationError) caughtValidation = err;
    }
    expect(caughtValidation).toBeInstanceOf(ValidationError);
    expect(caughtValidation!.fields).toEqual({
      title: "Title must be at least 2 characters",
    });

    // 4. Valid same-origin RPC succeeds and reads req.user from middleware!
    const created = (await stub({ projectId: "alpha", title: "Test RPC task" })) as {
      title: string;
      authorId: string;
    };
    expect(created.title).toBe("Test RPC task");
    expect(created.authorId).toBe("u-ada");
  });

  it("handles redirect() and notFound() cleanly on SSR and RPC", async () => {
    const checkAccess = registerServerFn("test#guard", async (role: string) => {
      if (role === "guest") throw redirect("/login", 302);
      if (role === "missing") throw notFound("Project archived");
      cookies.set("visited", "yes");
      return { url: req.url };
    });

    function* ProtectedPage(props: { params: { mode: string } }) {
      const info = yield* checkAccess(props.params.mode);
      return () => <div>Allowed: {info.url}</div>;
    }

    const app = createServer({
      routes: [{ file: "guard/[mode].tsx", component: ProtectedPage }],
    });

    const redirectRes = await app.request("http://localhost/guard/guest");
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe("/login");

    const missingRes = await app.request("http://localhost/guard/missing");
    expect(missingRes.status).toBe(404);

    const okRes = await app.request("http://localhost/guard/admin");
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("set-cookie")).toContain("visited=yes");
    expect(await okRes.text()).toContain("Allowed: http://localhost/guard/admin");
  });

  it("streams NDJSON async function* chunks and runs server finally cleanup when client breaks early", async () => {
    const app = createExampleApp();
    const streamId = "/example/server/tasks.server.ts#importTasksFromCsv";

    configureClient({
      fetch: async (input, init) => app.request(toTestUrl(input), init),
    });

    const streamStub = createStreamStub<
      [string, string, number],
      { status: string; done: number; total: number; progress: number }
    >(streamId);

    const received: number[] = [];
    for await (const chunk of streamStub("alpha", "One\nTwo\nThree\nFour", 5)) {
      received.push(chunk.progress);
      if (chunk.done === 2) {
        break; // Early client break aborts stream -> triggers server gen.return() -> finally block!
      }
    }

    await new Promise((r) => setTimeout(r, 25));
    expect(received).toEqual([0, 25, 50]);
    expect(db.streamCleanupCount).toBe(1);
  });
});
