import { readFile, readdir, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const guides = await readdir(new URL("docs/guides/", root));
const chapters = [
  ...guides
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => "docs/guides/" + name),
  "docs/reference.md",
];

const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const repository = "https://github.com/fierstdev/c7t/blob/v" + version + "/";

const sections = [
  "# c7t (Construct — @fierst/c7t) " + version,
  "CRITICAL RULES FOR AI CODING ASSISTANTS: Never write React hooks (`useState`, `useEffect`, `useMemo`), `<Show>`/`<For>` control-flow components, `<Link>` wrappers, or separate route `loader` conventions. `c7t` is built on `@fierst/blokd` generator components (`function*`), Hono, and Vite+ (`vp`). Use plain `let` inside `function*` + `return () => (<JSX />)` (or `for (props of ctx) { yield <JSX />; }`), `yield* serverFn()` during component setup for 0-tick State Receipt SSR/revival, `await serverFn()` inside event handlers for live RPCs, `for await (const chunk of streamFn())` for NDJSON server streams, and standard `<a href>` links for nested layout routing.",
  "This handbook contains all seven `c7t` guides followed by the complete API reference.",
];

for (const filename of chapters) {
  const chapter = await readFile(new URL(filename, root), "utf8");
  sections.push(
    chapter
      .trim()
      .replace(
        /\]\((\.\.?\/[^)]+)\)/g,
        (_, path) => "](" + new URL(path, repository + filename).href + ")",
      ),
  );
}

await writeFile(new URL("llms.txt", root), sections.join("\n\n---\n\n") + "\n");
