import { forbidden, server, unauthorized } from "@fierst/c7t";
import { createSession, req } from "@fierst/c7t/server";
import * as v from "valibot";
import { CreateDashTaskSchema, dashDb, ToggleDashTaskSchema, type DashTask } from "./db.server.ts";

export interface AuthSession {
  id: string;
  email: string;
}

export const dashSession = createSession<AuthSession>({
  name: "c7t_dash_session",
  secret: [
    process.env.SESSION_SECRET || "dev-primary-secret-at-least-32-chars!!",
    "dev-previous-secret-for-rotation-32ch",
  ],
  maxAge: 60 * 60 * 24,
});

export async function readSessionUser(): Promise<AuthSession | null> {
  return dashSession.get();
}

export const signInDemo = server(
  v.strictObject({ email: v.pipe(v.string(), v.email()) }),
  async (input) => {
    const user: AuthSession = { id: `usr_${input.email}`, email: input.email };
    await dashSession.set(user);
    return user;
  },
);

export const signOutDemo = server(async () => {
  dashSession.clear();
  return { ok: true };
});

export const getDashboardState = server(async () => {
  const user =
    (req.c.get("dashUser") as AuthSession | null | undefined) ?? (await dashSession.get());
  if (!user) return { user: null as AuthSession | null, tasks: [] as DashTask[] };
  const rows = dashDb
    .prepare(
      "SELECT id, owner_id as ownerId, title, done FROM dash_tasks WHERE owner_id = ? ORDER BY id DESC",
    )
    .all(user.id) as unknown as DashTask[];
  return { user, tasks: rows };
});

export const createDashTask = server(CreateDashTaskSchema, async (input) => {
  const user =
    (req.c.get("dashUser") as AuthSession | null | undefined) ?? (await dashSession.get());
  if (!user) throw unauthorized("Sign in to create tasks");
  const info = dashDb
    .prepare("INSERT INTO dash_tasks (owner_id, title, done) VALUES (?, ?, 0)")
    .run(user.id, input.title);
  return {
    id: Number(info.lastInsertRowid),
    ownerId: user.id,
    title: input.title,
    done: 0,
  } satisfies DashTask;
});

export const toggleDashTask = server(ToggleDashTaskSchema, async (input) => {
  const user =
    (req.c.get("dashUser") as AuthSession | null | undefined) ?? (await dashSession.get());
  if (!user) throw unauthorized("Sign in required");
  const existing = dashDb
    .prepare("SELECT id, owner_id as ownerId FROM dash_tasks WHERE id = ?")
    .get(input.id) as { id: number; ownerId: string } | undefined;
  if (!existing || existing.ownerId !== user.id) {
    throw forbidden("Cannot modify another user's task");
  }
  dashDb
    .prepare("UPDATE dash_tasks SET done = ? WHERE id = ? AND owner_id = ?")
    .run(input.done ? 1 : 0, input.id, user.id);
  return { id: input.id, done: input.done ? 1 : 0 };
});
