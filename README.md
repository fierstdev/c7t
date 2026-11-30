# c7t ("Construct" — `@fierst/c7t`)

**c7t** is the full-stack meta-framework built on **`@fierst/blokd`**, **Hono**, and **Vite+ (`vp`)**.

It collapses route loaders, server actions, `<Suspense>` wrappers, `$` compiler sigils, and SSE boilerplate into standard TypeScript generators (`function*` / `async function*`), deterministic **State Receipts**, dual-protocol **`server()`** callables, and bidirectional **NDJSON streaming**.

## Key Capabilities

- **Dual-Protocol `server()` Callables (Single-File or `*.server.ts`):**
  - Use `yield* getTasks(params.id)` in route/component generators for **SSR execution + deterministic State Receipt recording + 0-microtask synchronous client revival**.
  - Use `await createTask(input)` inside event handlers (`onSubmit`, `onClick`) for typed `POST /_c7t/rpc/:id` mutations.
  - Validate inputs with any **Standard Schema v1** library (Valibot, Zod, ArkType) via `server(Schema, fn)`.
  - Colocate `server(...)` directly inside `.tsx` route files—`@fierst/c7t/vite` (powered by `oxc-parser`) replaces server bodies with client stubs and strips dead server-only imports automatically.
- **Zero-Ceremony Live Views (`return () => <JSX />`):**
  - Local `let` variables + `bind:value` / `bind:checked` flush compiled DOM slots automatically before and after `await` boundaries for effortless optimistic UI and rollback.
  - Shared cross-component state uses Blokd's callable `signal()` + `provide()` / `useContext()`.
- **Bidirectional Streaming Server Workflows (`async function*`):**
  - Export `async function*` from `*.server.ts` or pass `async function*` to `server(...)`.
  - Consume on the client with `for await (const step of streamFn())`—compiled DOM slots update automatically as NDJSON frames arrive, and unmounting/navigating away aborts the HTTP stream so backend `finally` blocks run deterministically.
- **Typed Request Context & Nested Persistent Layouts:**
  - Access `req` (`req.user`, `req.headers`, `req.env`) and `cookies` anywhere on the server via `AsyncLocalStorage`.
  - Parent `layout.tsx` components stay mounted across child `<c7t-outlet>` navigations, preserving local `let` and `Context` state.
