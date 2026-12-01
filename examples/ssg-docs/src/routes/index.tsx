import { head } from "@fierst/c7t";
import { Badge } from "../ui/Badge.tsx";

export default function* DocsHome() {
  let bookmarks = 0;
  head({ title: "Construct Docs", description: "Static SSG documentation reference app" });
  return () => (
    <main>
      <Badge>Static SSG</Badge>
      <h1>Construct Documentation</h1>
      <p>Zero-JS static pages paired with instant lazy islands and __c7t.json sidecars.</p>
      <button type="button" onClick={() => bookmarks++}>
        Bookmarks: {bookmarks}
      </button>
    </main>
  );
}
