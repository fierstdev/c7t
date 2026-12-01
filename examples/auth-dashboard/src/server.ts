import { createServer } from "@fierst/c7t/server";
import { readSessionUser } from "./lib/auth.server.ts";

export default createServer({
  middleware: async (c, next) => {
    const user = await readSessionUser();
    c.set("dashUser", user);
    await next();
  },
});
