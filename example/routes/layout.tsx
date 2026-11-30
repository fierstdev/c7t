import { head, provide, signal, type View } from "@fierst/c7t";
import { AuthContext } from "../context/auth.ts";
import { getCurrentUser, logoutSession } from "../server/tasks.server.ts";

export default function* RootLayout(props: { children?: View }) {
  const user = signal(yield* getCurrentUser());
  let sidebarOpen = true;

  head({
    title: "Construct Workspace",
    meta: { "theme-color": "#0f172a" },
  });

  provide(AuthContext, {
    user,
    async logout() {
      await logoutSession();
      user.set(null);
    },
  });

  return () => (
    <div class="app-shell">
      <header class="top-bar">
        <button type="button" class="toggle-sidebar" onClick={() => (sidebarOpen = !sidebarOpen)}>
          {sidebarOpen ? "Hide" : "Show"} Menu
        </button>
        <span class="current-user">Signed in as {user()?.name ?? "Guest"}</span>
        {user() && (
          <button
            type="button"
            class="logout-btn"
            onClick={async () => {
              await logoutSession();
              user.set(null);
            }}
          >
            Sign out
          </button>
        )}
      </header>

      <div class="workspace">
        {sidebarOpen && (
          <nav class="sidebar">
            <a href="/">Overview</a>
            <a href="/projects/alpha">Alpha Project</a>
            <a href="/projects/beta">Beta Project</a>
          </nav>
        )}
        <main class="content">{props.children}</main>
      </div>
    </div>
  );
}
