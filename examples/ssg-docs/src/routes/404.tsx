import { head } from "@fierst/c7t";

export default function NotFoundPage(props: { pathname: string }) {
  head({ title: "404 — Docs Not Found" });
  return (
    <main>
      <h1>Document Not Found</h1>
      <p>Missing path: {props.pathname}</p>
      <a href="/">Return Home</a>
    </main>
  );
}
