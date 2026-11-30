import { head } from "@fierst/c7t";

export default function NotFoundPage(props: { pathname: string }) {
  head({ title: "404 — Page Not Found" });
  return (
    <main>
      <h1>404 — Not Found</h1>
      <p>
        No route matched <code>{props.pathname}</code>.
      </p>
      <p>
        <a href="/">Return home</a>
      </p>
    </main>
  );
}
