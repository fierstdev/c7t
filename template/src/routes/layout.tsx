import type { RouteProps } from "@fierst/c7t";
import "../styles.css";

export default function RootLayout(props: RouteProps) {
  return () => (
    <div class="app-shell">
      <nav class="app-nav">
        <a href="/">Home</a>
        <a href="/about">About (SSG)</a>
      </nav>
      {props.children}
    </div>
  );
}
