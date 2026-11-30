// Server-only in-memory store for the Task Manager example & full-stack tests.
// Guard: throws immediately if ever bundled or evaluated in a browser window!
if (typeof window !== "undefined" && typeof document !== "undefined") {
  throw new Error("[SECURITY LEAK] Server-only db.ts was evaluated in browser context!");
}

export interface TaskRecord {
  id: string;
  projectId: string;
  title: string;
  done: boolean;
  authorId: string;
}

const initialTasks = (): TaskRecord[] => [
  { id: "t-1", projectId: "alpha", title: "Design State Receipts", done: true, authorId: "u-ada" },
  { id: "t-2", projectId: "alpha", title: "Ship c7t compiler", done: false, authorId: "u-ada" },
  { id: "t-3", projectId: "beta", title: "Write launch guide", done: false, authorId: "u-ada" },
];

let tasksStore: TaskRecord[] = initialTasks();
let queryCounts: Record<string, number> = {};
let streamCleanupCount = 0;

export const db = {
  get queryCounts() {
    return queryCounts;
  },
  get streamCleanupCount() {
    return streamCleanupCount;
  },
  reset() {
    tasksStore = initialTasks();
    queryCounts = {};
    streamCleanupCount = 0;
  },
  recordStreamCleanup() {
    streamCleanupCount++;
  },
  bumpQuery(name: string) {
    queryCounts[name] = (queryCounts[name] ?? 0) + 1;
  },
  getTasksByProject(projectId: string): TaskRecord[] {
    this.bumpQuery(`getTasks:${projectId}`);
    return tasksStore.filter((t) => t.projectId === projectId).map((t) => ({ ...t }));
  },
  insertTask(record: TaskRecord): TaskRecord {
    this.bumpQuery("insertTask");
    if (record.title.toLowerCase() === "explode") {
      throw new Error("Simulated database write failure");
    }
    const copy = { ...record };
    tasksStore = [copy, ...tasksStore];
    return { ...copy };
  },
  updateTaskDone(id: string, done: boolean): TaskRecord | null {
    this.bumpQuery("updateTaskDone");
    const found = tasksStore.find((t) => t.id === id);
    if (!found) return null;
    found.done = done;
    return { ...found };
  },
  getSummaries() {
    this.bumpQuery("getSummaries");
    return [
      { id: "alpha", count: tasksStore.filter((t) => t.projectId === "alpha").length },
      { id: "beta", count: tasksStore.filter((t) => t.projectId === "beta").length },
    ];
  },
};
