// Routes in `example/routes/**` are auto-discovered by `@fierst/c7t/vite` — zero manual route imports needed!
import { cookies, createServer } from "@fierst/c7t/server";
import { db } from "./lib/db.ts";

export function createExampleApp(opts: { revive?: boolean; ssrMode?: "stream" | "string" } = {}) {
  return createServer({
    ssrMode: opts.ssrMode ?? "stream",
    document: {
      title: "c7t Task Manager",
      revive: opts.revive ?? true,
    },
    async middleware(c, next) {
      const session = cookies.get("c7t_session") ?? c.req.header("x-demo-user") ?? "ada";
      if (session === "anon") {
        c.set("user", null);
      } else {
        c.set("user", {
          id: `u-${session}`,
          name: session === "ada" ? "Ada Lovelace" : session,
          role: "admin",
        });
      }
      await next();
    },
    configure(app) {
      app.get("/api/stats", (c) =>
        c.json({
          queries: db.queryCounts,
          streamCleanups: db.streamCleanupCount,
        }),
      );
      app.post("/api/reset", (c) => {
        db.reset();
        return c.json({ reset: true });
      });
    },
  });
}

export default createExampleApp();
