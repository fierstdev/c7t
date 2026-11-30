import { head, server } from "@fierst/c7t";

export const prerender = true;

const getBuildStamp = server(async () => ({
  framework: "@fierst/c7t",
  mode: "prerendered",
}));

export default function* AboutPage() {
  const info = yield* getBuildStamp();
  head({ title: "About — Construct App" });

  return () => (
    <main>
      <h1>About</h1>
      <p>
        Prerendered at build time by <code>{info.framework}</code> ({info.mode}).
      </p>
    </main>
  );
}
