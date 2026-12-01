import { DatabaseSync } from "node:sqlite";
import * as v from "valibot";
import { defineDb } from "@fierst/c7t/server";

export interface DashTask {
  id: number;
  ownerId: string;
  title: string;
  done: number;
}

export const CreateDashTaskSchema = v.strictObject({
  title: v.pipe(v.string(), v.trim(), v.minLength(2, "Title must be at least 2 characters")),
});

export const ToggleDashTaskSchema = v.strictObject({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  done: v.boolean(),
});

export const dashDb = defineDb((env) => {
  const filename = typeof env.DASH_DB_PATH === "string" ? env.DASH_DB_PATH : ":memory:";
  const db = new DatabaseSync(filename);
  db.exec(`
    CREATE TABLE IF NOT EXISTS dash_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
});
