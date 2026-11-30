import { describe, expect, it } from "vite-plus/test";
import { buildRoutes, matchNestedRoutes, type View } from "../src/index.ts";
import { createServer } from "../src/server.ts";

describe("Multiple & Pathless `(group)` Layouts", () => {
  it("supports disjoint `(marketing)` and `(app)` root layouts without adding URL prefixes", async () => {
    function MarketingLayout(props: { children?: View }) {
      return <div class="marketing-shell">{props.children}</div>;
    }
    function AppLayout(props: { children?: View }) {
      return <div class="app-shell">{props.children}</div>;
    }
    function ProjectsSubLayout(props: { children?: View }) {
      return <section class="projects-subshell">{props.children}</section>;
    }
    function LandingPage() {
      return <h1>Welcome</h1>;
    }
    function PricingPage() {
      return <h1>Pricing</h1>;
    }
    function DashboardPage() {
      return <h1>Dashboard</h1>;
    }
    function ProjectDetailPage(props: { params: { id: string } }) {
      return <h2>Project {props.params.id}</h2>;
    }

    const routes = buildRoutes([
      { file: "(marketing)/layout.tsx", component: MarketingLayout },
      { file: "(marketing)/index.tsx", component: LandingPage },
      { file: "(marketing)/pricing.tsx", component: PricingPage },
      { file: "(app)/layout.tsx", component: AppLayout },
      { file: "(app)/dashboard.tsx", component: DashboardPage },
      { file: "(app)/projects/layout.tsx", component: ProjectsSubLayout },
      { file: "(app)/projects/[id].tsx", component: ProjectDetailPage },
    ]);

    const homeMatch = matchNestedRoutes(routes, "/");
    expect(homeMatch?.stack.map((s) => s.id)).toEqual([
      "layout:/(marketing)",
      "page:(marketing)/index",
    ]);

    const pricingMatch = matchNestedRoutes(routes, "/pricing");
    expect(pricingMatch?.stack.map((s) => s.id)).toEqual([
      "layout:/(marketing)",
      "page:(marketing)/pricing",
    ]);

    const projMatch = matchNestedRoutes(routes, "/projects/apollo");
    expect(projMatch?.params).toEqual({ id: "apollo" });
    expect(projMatch?.stack.map((s) => s.id)).toEqual([
      "layout:/(app)",
      "layout:/(app)/projects",
      "page:(app)/projects/[id]",
    ]);

    const app = createServer({ routes });
    const mktHtml = await (await app.request("http://localhost/pricing")).text();
    expect(mktHtml).toContain('class="marketing-shell"');
    expect(mktHtml).not.toContain('class="app-shell"');
    expect(mktHtml).toContain("<h1>Pricing</h1>");

    const appHtml = await (await app.request("http://localhost/projects/apollo")).text();
    expect(appHtml).toContain('class="app-shell"');
    expect(appHtml).toContain('class="projects-subshell"');
    expect(appHtml).not.toContain('class="marketing-shell"');
    expect(appHtml).toContain("apollo");
  });

  it("throws a clear error when two `(group)` routes collide on the same URL pattern", () => {
    expect(() =>
      buildRoutes([
        { file: "(marketing)/about.tsx", component: () => "A" },
        { file: "(app)/about.tsx", component: () => "B" },
      ]),
    ).toThrow(/Ambiguous duplicate route pattern "\/about"/);
  });
});
