import "../styles.css";
import { head, type RouteProps } from "@fierst/c7t";

export default function DocsLayout(props: RouteProps) {
  head({
    meta: [{ name: "generator", content: "@fierst/c7t" }],
  });
  return (
    <div class="docs-shell">
      <nav class="docs-nav" aria-label="Docs navigation">
        <a href="/">Home</a>
        <a href="/guides/getting-started">Getting Started</a>
        <a href="/guides/state-receipts">State Receipts</a>
        <a href="/terms">Terms (0-JS)</a>
      </nav>
      {props.children}
    </div>
  );
}
