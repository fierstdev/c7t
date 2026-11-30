import * as v from "valibot";
import { server } from "@fierst/c7t";
import { cookies, req } from "@fierst/c7t/server";
import type { User } from "../context/auth.ts";
import { db, type TaskRecord } from "../lib/db.ts";

declare module "@fierst/c7t/server" {
  interface RequestContext {
    user: User | null;
  }
}

export const getCurrentUser = server(async (): Promise<User | null> => {
  db.bumpQuery("getCurrentUser");
  return req.user;
});

export async function logoutSession(): Promise<{ ok: true }> {
  cookies.delete("c7t_session");
  return { ok: true };
}

export const getTasks = server(async (projectId: string): Promise<TaskRecord[]> => {
  return db.getTasksByProject(projectId);
});

export async function toggleTask(id: string, done: boolean): Promise<TaskRecord | null> {
  return db.updateTaskDone(id, done);
}

const CreateTaskSchema = v.object({
  projectId: v.pipe(v.string(), v.minLength(1)),
  title: v.pipe(v.string(), v.trim(), v.minLength(2, "Title must be at least 2 characters")),
});

export const createTask = server(CreateTaskSchema, async ({ projectId, title }) => {
  const authorId = req.user?.id ?? "guest";
  return db.insertTask({
    id: `task-${crypto.randomUUID().slice(0, 8)}`,
    projectId,
    title,
    done: false,
    authorId,
  });
});

export async function* importTasksFromCsv(
  projectId: string,
  csvLines: string,
  delayMs = 15,
): AsyncGenerator<{ status: string; done: number; total: number; progress: number }> {
  const titles = csvLines
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  try {
    yield { status: "starting", done: 0, total: titles.length, progress: 0 };

    for (let i = 0; i < titles.length; i++) {
      if (delayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, delayMs);
          req.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      db.insertTask({
        id: `csv-${i}-${Date.now()}`,
        projectId,
        title: titles[i],
        done: false,
        authorId: req.user?.id ?? "guest",
      });
      const done = i + 1;
      yield {
        status: done === titles.length ? "complete" : "importing",
        done,
        total: titles.length,
        progress: Math.round((done / titles.length) * 100),
      };
    }
  } finally {
    db.recordStreamCleanup();
  }
}
