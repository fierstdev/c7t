import { ValidationError, head, type RouteProps } from "@fierst/c7t";
import { TaskBadge } from "../../components/TaskBadge.tsx";
import { createTask, getTasks, importTasksFromCsv, toggleTask } from "../../server/tasks.server.ts";

export default function* ProjectPage({ params }: RouteProps<"/projects/[id]">) {
  let tasks = yield* getTasks(params.id);
  let draft = "";
  let error = "";
  let fieldErrors: Record<string, string> = {};
  let importProgress = -1;

  head({
    title: `Project: ${params.id} · Construct`,
    description: `Manage ${tasks.length} tasks in ${params.id}.`,
  });

  async function handleAdd(e: SubmitEvent) {
    e.preventDefault();
    const rawTitle = draft;
    if (!rawTitle) return;

    const prev = tasks;
    const tempId = `temp-${crypto.randomUUID().slice(0, 8)}`;
    tasks = [
      { id: tempId, projectId: params.id, title: rawTitle.trim(), done: false, authorId: "me" },
      ...tasks,
    ];
    draft = "";
    error = "";
    fieldErrors = {};

    try {
      const saved = await createTask({ projectId: params.id, title: rawTitle });
      tasks = tasks.map((t) => (t.id === tempId ? saved : t));
    } catch (err) {
      tasks = prev;
      draft = rawTitle;
      if (err instanceof ValidationError) {
        fieldErrors = err.fields;
        error = fieldErrors.title ?? err.message;
      } else {
        error = "Could not save task.";
      }
    }
  }

  async function runCsvImport(csvText: string, delayMs = 15) {
    importProgress = 0;
    for await (const step of importTasksFromCsv(params.id, csvText, delayMs)) {
      importProgress = step.progress;
    }
    tasks = await getTasks(params.id);
  }

  return () => (
    <section class="project-view" data-project={params.id}>
      <header class="project-header">
        <h1>Project: {params.id}</h1>
        <TaskBadge remaining={tasks.filter((t) => !t.done).length} />
      </header>

      {error && (
        <p role="alert" class="error-banner">
          {error}
        </p>
      )}

      <form class="add-task-form" onSubmit={handleAdd}>
        <input
          class="draft-input"
          bind:value={draft}
          placeholder="New task..."
          aria-label="New task"
        />
        <button type="submit" class="add-btn">
          Add
        </button>
      </form>

      <div class="csv-controls">
        <button
          type="button"
          class="import-btn"
          onClick={() => runCsvImport("Import row 1\nImport row 2\nImport row 3", 10)}
        >
          Import Sample CSV
        </button>
        <button
          type="button"
          class="slow-import-btn"
          onClick={() => runCsvImport("Slow 1\nSlow 2\nSlow 3\nSlow 4\nSlow 5", 80)}
        >
          Start Slow Import
        </button>
        {importProgress >= 0 && (
          <output class="import-progress">Progress: {importProgress}%</output>
        )}
      </div>

      <ul class="task-list">
        {tasks.map((task) => (
          <li key={task.id} data-task-id={task.id}>
            <input
              type="checkbox"
              bind:checked={task.done}
              onChange={() => void toggleTask(task.id, task.done)}
            />
            <span class:done={task.done}>{task.title}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
