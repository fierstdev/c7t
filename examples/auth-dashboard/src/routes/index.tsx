import { head, ValidationError } from "@fierst/c7t";
import {
  createDashTask,
  getDashboardState,
  signInDemo,
  signOutDemo,
  toggleDashTask,
} from "../lib/auth.server.ts";

export default function* DashboardHome() {
  let state = yield* getDashboardState();
  let email = "ada@fierst.dev";
  let draft = "";
  let error = "";

  head({ title: "Construct Auth Dashboard" });

  return () => (
    <main class="dash-card">
      <h1>Authenticated Workspace</h1>
      {!state.user ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            error = "";
            try {
              const user = await signInDemo({ email });
              const refreshed = await getDashboardState();
              state = { user, tasks: refreshed.tasks };
            } catch (err) {
              error = err instanceof Error ? err.message : String(err);
            }
          }}
        >
          <input bind:value={email} placeholder="you@example.com" />
          <button class="dash-btn" type="submit">
            Sign In
          </button>
          {error && <p role="alert">{error}</p>}
        </form>
      ) : (
        <section>
          <p>
            Signed in as <strong>{state.user.email}</strong>{" "}
            <button
              type="button"
              onClick={async () => {
                await signOutDemo();
                state = { user: null, tasks: [] };
              }}
            >
              Sign Out
            </button>
          </p>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              error = "";
              const prevTasks = state.tasks;
              const optimisticId = -Date.now();
              state = {
                ...state,
                tasks: [
                  { id: optimisticId, ownerId: state.user!.id, title: draft, done: 0 },
                  ...prevTasks,
                ],
              };
              try {
                const created = await createDashTask({ title: draft });
                state = { ...state, tasks: [created, ...prevTasks] };
                draft = "";
              } catch (err) {
                state = { ...state, tasks: prevTasks };
                error =
                  err instanceof ValidationError
                    ? (err.fields.title ?? err.message)
                    : err instanceof Error
                      ? err.message
                      : String(err);
              }
            }}
          >
            <input bind:value={draft} placeholder="New task..." />
            <button class="dash-btn" type="submit">
              Create Task
            </button>
          </form>
          {error && <p role="alert">{error}</p>}
          <ul>
            {state.tasks.map((t) => (
              <li key={t.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(t.done)}
                    onChange={async (e) => {
                      const checked = (e.currentTarget as HTMLInputElement).checked;
                      await toggleDashTask({ id: t.id, done: checked });
                      state = {
                        ...state,
                        tasks: state.tasks.map((x) =>
                          x.id === t.id ? { ...x, done: checked ? 1 : 0 } : x,
                        ),
                      };
                    }}
                  />
                  <span>{t.title}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
