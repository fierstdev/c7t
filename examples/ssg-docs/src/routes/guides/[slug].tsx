import { head, notFound, server, type RouteProps } from "@fierst/c7t";
import { Badge } from "../../ui/Badge.tsx";

const GUIDES = new Map<string, { title: string; summary: string }>([
  ["getting-started", { title: "Getting Started", summary: "Scaffold and build with c7t." }],
  [
    "state-receipts",
    { title: "State Receipts", summary: "Deterministic 0-tick hydration sidecars." },
  ],
]);

export function prerender() {
  return Array.from(GUIDES.keys()).map((slug) => ({ slug }));
}

const getGuide = server(async (slug: string) => {
  const doc = GUIDES.get(slug);
  if (!doc) throw notFound(`Guide "${slug}" not found`);
  return { slug, ...doc };
});

export default function* GuidePage(props: RouteProps<"/guides/[slug]">) {
  const guide = yield* getGuide(props.params.slug);
  head({ title: `${guide.title} — Construct Docs`, description: guide.summary });
  return () => (
    <article>
      <Badge variant="outline">{guide.slug}</Badge>
      <h1>{guide.title}</h1>
      <p>{guide.summary}</p>
    </article>
  );
}
