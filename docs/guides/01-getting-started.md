# 01. Getting Started with c7t ("Construct")

`@fierst/c7t` turns a single directory of `.tsx` files into a streaming SSR + SSG full-stack application with zero client bootstrap boilerplate, zero hydration waterfall, and end-to-end TypeScript safety.

---

## 1. Scaffold a New Project

```bash
npx @fierst/c7t my-app
cd my-app
npm install
npm run dev
```

Open `http://localhost:5173`. Edit `src/routes/index.tsx`—Blokd's in-place HMR updates generator components without losing local `let` state, while `@fierst/c7t/vite` hot-reloads `server()` handlers on the fly.

---

## 2. Project Anatomy

A minimal `c7t` project requires **no `index.html`**, **no client `main.tsx`**, and **no custom `server.ts`** unless you want custom Hono middleware:

```text
my-app/
├── src/
│   ├── styles.css             # Automatically linked in <head> (zero FOUC!)
│   └── routes/
│       ├── layout.tsx         # Persistent root shell (<nav>, theme, footer)
│       ├── index.tsx          # "/" — Full-stack page + colocated server() RPCs
│       ├── about.tsx          # "/about" — Static SSG page (export const prerender = true)
│       └── 404.tsx            # Custom HTTP 404 page rendered inside layout.tsx
├── vite.config.ts             # Single plugin: c7t()
├── tsconfig.json              # jsxImportSource: "@fierst/blokd"
└── package.json
```

### `vite.config.ts`

```ts
import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";

export default defineConfig({
  plugins: [c7t()],
  lint: {
    ignorePatterns: ["node_modules/**", "dist/**", ".vercel/**"],
    rules: {
      "require-yield": "off",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
```

---

## 3. Your First Full-Stack Route

Create `src/routes/index.tsx`. Notice how server queries, mutations, `<head>` metadata, local `let` state, and reactive JSX live cohesively in one file:

```tsx
import { head, server } from "@fierst/c7t";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

// In-memory store for illustration — swap for SQLite, Postgres, Drizzle, or Cloudflare D1!
const todos: Todo[] = [{ id: "1", title: "Ship Construct v1.0", done: false }];

export const listTodos = server(async () => [...todos]);

export const addTodo = server(async (title: string) => {
  const item: Todo = { id: crypto.randomUUID(), title: title.trim(), done: false };
  todos.unshift(item);
  return item;
});

export default function* HomePage() {
  // 1. Runs directly on the server during SSR; replays in 0 ticks on client revival!
  let items = yield* listTodos();
  let draft = "";
  let saving = false;

  head({
    title: "Tasks — Construct",
    description: "Zero-VDOM full-stack task tracker",
  });

  // 2. Live reactive view closure — plain `let` mutations automatically patch compiled DOM slots!
  return () => (
    <main>
      <h1>Tasks ({items.filter((t) => !t.done).length} remaining)</h1>

      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!draft.trim() || saving) return;
          saving = true;
          try {
            const created = await addTodo(draft);
            items = [created, ...items];
            draft = "";
          } finally {
            saving = false;
          }
        }}
      >
        <input bind:value={draft} placeholder="Add a task…" />
        <button type="submit" disabled={saving || !draft.trim()}>
          {saving ? "Saving…" : "Add"}
        </button>
      </form>

      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <label>
              <input type="checkbox" bind:checked={item.done} />
              <span>{item.title}</span>
            </label>
          </li>
        ))}
      </ul>
    </main>
  );
}
```

### What Happened Under the Hood?

1. **Zero Client Secret Leakage:** During the browser build, `@fierst/c7t/vite` parses `src/routes/index.tsx` with Rust Oxc, replaces `server(...)` bodies with lightweight `createRpcStub("c7t_<sha256>")` stubs, and strips any imports referenced only inside `server(...)` (such as database drivers, `node:fs`, or schema libraries).
2. **Zero Hydration Waterfall:** On `GET /`, Hono streams the HTML with `<link rel="stylesheet">` already in `<head>` and embeds a deduplicated **State Receipt** (`<script id="__C7T_RECEIPTS__">`). Zero framework JavaScript executes on page load until the user actually focuses or clicks inside `<HomePage />`.
3. **0-Tick Lazy Revival:** On first interaction, Blokd loads the component chunk, replays `yield* listTodos()` synchronously from the State Receipt (**0 network requests**), claims the existing DOM nodes in-place without losing typed input, and replays the event.

---

## 4. Development, Checking, and Production Builds

```bash
# Start Vite+ dev server with SSR + HMR
npm run dev

# Run formatting, Oxlint, and TypeScript type-checking
npm run check

# Run the 3-stage production pipeline (Client -> SSR Bundle -> SSG Prerender + Adapter)
npm run build

# Boot the standalone Node production server on http://localhost:3000
npm start
```

What `c7t build` produces in `dist/`:

- `dist/client/` — Content-hashed JS islands, extracted CSS stylesheets, `c7t-manifest.json`, and any prerendered SSG `.html` + `__c7t.json` sidecar files.
- `dist/server/entry.mjs` — Self-contained Hono SSR + RPC server bundle with inline asset & stylesheet manifests (runs with zero filesystem reads on edge or serverless runtimes).
- `dist/server/start.mjs` — Ready-to-run Node HTTP server serving `dist/client` with `Cache-Control: immutable` on `/assets/*` and streaming SSR/RPCs for dynamic routes.
