# 04. Routing, Nested Layouts, URL State, and Webhooks

`c7t` discovers routes automatically from `src/routes/**` (configurable via `c7t({ routesDir })`). Standard HTML `<a href="/...">` tags drive client-side navigation with View Transitions—no `<Link>` wrapper component needed.

---

## 1. File-System Route Mapping

| File in `src/routes/`       | Matched URL Pattern                         | Notes                                                        |
| --------------------------- | ------------------------------------------- | ------------------------------------------------------------ |
| `index.tsx`                 | `/`                                         | Root home page                                               |
| `pricing.tsx`               | `/pricing`                                  | Static segment (score `100` per segment)                     |
| `projects/index.tsx`        | `/projects`                                 | Directory index                                              |
| `projects/[id].tsx`         | `/projects/:id`                             | Dynamic parameter (`props.params.id`, score `10`)            |
| `docs/[...slug].tsx`        | `/docs/*`                                   | Catch-all parameter (`props.params.slug`, score `1`)         |
| `layout.tsx`                | Wraps `/` and all descendants               | Persistent root layout (`props.children`)                    |
| `(marketing)/layout.tsx`    | Pathless layout group                       | Wraps `(marketing)/*` without adding `/marketing` to the URL |
| `(app)/dashboard/index.tsx` | `/dashboard`                                | Inherits both root `layout.tsx` and `(app)/layout.tsx`       |
| `404.tsx`                   | Any unmatched route (or `throw notFound()`) | Rendered with HTTP `404` inside root `layout.tsx`            |
| `error.tsx`                 | Root `<ErrorBoundary>` fallback             | Catches uncaught SSR & client errors (`{ error, reset }`)    |
| `api/stripe.ts`             | `/api/stripe`                               | Server-only HTTP verb endpoint (`POST`, `GET`, etc.)         |

> **Duplicate Route Protection:** If `(marketing)/about.tsx` and `(app)/about.tsx` both resolve to `/about`, `buildRoutes()` throws a clear build-time collision error naming both files.

---

## 2. Zero-Codegen Typed Route Params (`RouteProps<Path>`)

Use `RouteProps<"/projects/[id]/tasks/[taskId]">` to infer `props.params` purely at the TypeScript type level with zero generated `.d.ts` files:

```tsx
import { useRoute, type RouteProps } from "@fierst/c7t";

export default function* TaskDetailPage(props: RouteProps<"/projects/[id]/tasks/[taskId]">) {
  // TypeScript infers: props.params = { id: string; taskId: string }
  return () => (
    <article>
      <h1>
        Project {props.params.id} — Task #{props.params.taskId}
      </h1>
      <p>Pathname: {props.pathname}</p>
    </article>
  );
}

// Deep child components can also read route state via `useRoute()`
export function Breadcrumb() {
  const route = useRoute();
  return <nav aria-label="Breadcrumb">Current path: {route.pathname}</nav>;
}
```

---

## 3. Persistent Nested & Pathless Group Layouts

Layouts render `{props.children}` inside a `<c7t-outlet>` boundary. When navigating from `/projects/alpha` to `/projects/beta`:

- **Shared ancestor layouts (`layout.tsx`, `projects/layout.tsx`) stay mounted**, preserving local `let` variables (e.g. sidebar filter text, scroll position, audio player state) and `provide()` context!
- **Outgoing child page generators dispose cleanly** (`ctx.signal` aborts in-flight requests and `finally` blocks run) before the incoming page mounts.
- **Cascading `prerender` & `csr` Subtree Defaults:** Any `layout.tsx` (including pathless `(marketing)/layout.tsx` groups!) can export `prerender = true | false` and `csr = "auto" | "islands" | true | false` to set defaults for every route in its folder without repeating exports per page.

```tsx
// src/routes/(app)/layout.tsx
import type { RouteProps } from "@fierst/c7t";

export default function* AppShellLayout(props: RouteProps) {
  let sidebarCollapsed = false;

  return () => (
    <div class="workspace-grid" class:collapsed={sidebarCollapsed}>
      <aside>
        <button onClick={() => (sidebarCollapsed = !sidebarCollapsed)}>
          {sidebarCollapsed ? "Expand" : "Collapse"}
        </button>
        <nav>
          <a href="/dashboard">Dashboard</a>
          <a href="/settings">Settings</a>
        </nav>
      </aside>
      <div class="workspace-content">{props.children}</div>
    </div>
  );
}
```

---

## 4. Custom `404.tsx` and `error.tsx` Boundaries

Create `src/routes/404.tsx` and `src/routes/error.tsx` to handle missing routes and unexpected runtime exceptions automatically:

```tsx
// src/routes/404.tsx
import { head } from "@fierst/c7t";

export default function NotFoundPage(props: { pathname: string }) {
  head({ title: "404 — Page Not Found" });
  return (
    <section>
      <h1>Page not found</h1>
      <p>
        We couldn't find <code>{props.pathname}</code>.
      </p>
      <a href="/">Back to Dashboard</a>
    </section>
  );
}
```

```tsx
// src/routes/error.tsx
export default function GlobalErrorFallback(props: { error: unknown; reset: () => void }) {
  const message = props.error instanceof Error ? props.error.message : "Unexpected error";

  return (
    <section role="alert" class="error-panel">
      <h2>Something went wrong</h2>
      <p>{message}</p>
      <button onClick={props.reset}>Try Again</button>
    </section>
  );
}
```

---

## 5. Isomorphic Document Metadata (`head()`)

Call `head(...)` inline inside layouts and pages. During SSR, metadata merges outer-to-inner (child pages override parent layouts by `name` or `property`) and flushes inside `<head>` before `<body>` streams; during client navigation, `head()` updates `document.title` and `<meta>` / `<link rel="canonical">` tags in-place:

```tsx
import { head } from "@fierst/c7t";

export default function* BlogPostPage() {
  const post = yield* getPost();

  head({
    title: `${post.title} — Fierst Engineering`,
    description: post.summary,
    canonical: `https://example.com/blog/${post.slug}`,
    meta: [
      { property: "og:title", content: post.title },
      { property: "og:type", content: "article" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  });

  return () => (
    <article>
      <h1>{post.title}</h1>
    </article>
  );
}
```

---

## 6. Bindable URL Search Params (`searchParam()`)

`searchParam(key, defaultValue, opts?)` returns a reactive Blokd `Signal<T>` (`string`, `number`, or `boolean`) backed directly by the URL query string on both SSR and the client—so it plugs straight into `bind:value` and `bind:checked`!

- Writing its default value automatically **removes** the query key to keep URLs clean (`?q=` disappears when cleared!).
- Defaults to `replace: true` so typing into a search box doesn't spam browser Back history; pass `{ replace: false }` for discrete pagination steps.

```tsx
import { searchParam } from "@fierst/c7t";

export default function* DirectoryFilter() {
  const q = searchParam("q", "");
  const page = searchParam("page", 1, { replace: false });
  const activeOnly = searchParam("active", false);

  return () => (
    <section>
      {/* Two-way bound straight to `?q=...` and `?active=true`! */}
      <input bind:value={q} placeholder="Filter members…" />
      <label>
        <input type="checkbox" bind:checked={activeOnly} />
        Active only
      </label>

      <p>
        Showing query "{q()}" (page {page()})
      </p>
      <button onClick={() => page.update((n) => n + 1)}>Next Page</button>
    </section>
  );
}
```

---

## 7. Hover / Focus Preloading & Escape Attributes

Out of the box, hovering (`pointerenter`) or tabbing (`focusin`) onto any internal `<a href="/...">` link preloads the destination route's JS module—and if the target route is SSG-prerendered, preloads its `/__c7t.json` receipt sidecar too—making click navigation instantaneous.

Control link behavior with native HTML attributes:

- `data-c7t-preload="off"` — Disable hover/focus preloading on a specific `<a href>` (e.g. a sign-out link).
- `data-c7t-reload` — Bypass the client router and perform a full browser document load.
- Native links with `download`, non-`_self` `target` (`_blank`), modifier keys, external origins, or same-page `#hash` fragments retain standard browser navigation automatically.

Programmatic navigation is also available via `import { navigate } from "@fierst/c7t"`:

```ts
await navigate("/projects/alpha", { replace: false, transition: true });
```

---

## 8. File-System HTTP API & Webhook Endpoints

Export named HTTP verb functions (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS`) from any file in `src/routes/**` to create raw Hono endpoints for Stripe/GitHub webhooks, OAuth callbacks, health checks, or RSS/XML feeds.

Files without a `default` UI component export are **100% excluded from the client browser bundle**:

```ts
// src/routes/api/webhooks/stripe.ts
import type { Context } from "hono";
import { cookies } from "@fierst/c7t/server";

export async function POST(c: Context) {
  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return c.json({ error: "Missing signature" }, 400);
  }
  const rawBody = await c.req.text();
  // Verify webhook signature & process event...
  return c.json({ received: true, bytes: rawBody.length });
}

export function GET(c: Context) {
  const sid = cookies.get("sid") ?? null;
  return c.json({ status: "healthy", authenticated: Boolean(sid) });
}
```
