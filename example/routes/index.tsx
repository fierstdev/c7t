// Single-file colocated `server()` + UI route!
// On client builds, `@fierst/c7t/vite` replaces `getProjectSummaries` with an RPC stub
// and strips `import { db }` completely so `db.ts` never enters the browser bundle.
import { server } from "@fierst/c7t";
import { db } from "../lib/db.ts";

export const getProjectSummaries = server(async () => {
  return db.getSummaries();
});

export default function* OverviewPage() {
  const summaries = yield* getProjectSummaries();

  return () => (
    <section class="overview">
      <h1>Projects Overview</h1>
      <ul class="summary-list">
        {summaries.map((item) => (
          <li key={item.id}>
            <a href={`/projects/${item.id}`}>
              {item.id} ({item.count} tasks)
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
