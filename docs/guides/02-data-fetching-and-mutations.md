# 02. Data Fetching, Validation, Optimistic UI, and File Uploads

In `c7t`, you never maintain separate REST controllers, route `loader` conventions, `useEffect` fetch hooks, or query-cache providers. Everything flows through one primitive: **`server()`**.

---

## 1. Dual-Protocol `server()` Callables (`yield*` + `await`)

Every function wrapped in `server(...)` returns a `ServerCall<T>` implementing **both** JavaScript's `Generator` protocol (`[Symbol.iterator]`) and `PromiseLike<T>` (`then()`):

| Calling Style                              | Where to Use It                                                        | Behavior                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `const data = yield* getProject(id)`       | Inside synchronous `function*` setup                                   | **SSR:** Calls the server function directly in-process and records a State Receipt.<br>**Client Revival:** Replays the recorded value synchronously in **0 microtasks** (0 network requests).<br>**Client SPA Navigation:** Suspends cleanly while fetching `/_c7t/rpc/:id` (or reads `__c7t.json` on SSG routes). |
| `const saved = await updateProject(patch)` | Inside DOM event handlers (`onClick`, `onSubmit`) or `async function*` | Sends `POST /_c7t/rpc/:id` with automatic CSRF verification, schema validation, and typed error/redirect propagation.                                                                                                                                                                                              |

---

## 2. Colocated `server()` vs Dedicated `*.server.ts` Files

Both styles compile to identical RPC endpoints and client stubs—pick whichever fits your module organization:

### Style A: Colocated Inside a `.tsx` Route

Ideal when queries/mutations belong to one route. Oxc automatically prunes server-only imports (`db`, `valibot`, `node:crypto`) from the client bundle:

```tsx
import { server } from "@fierst/c7t";
import { db } from "../lib/db"; // Automatically stripped from client bundle!

const getStats = server(async () => {
  return db.query("SELECT count(*) AS users FROM accounts");
});

export default function* Dashboard() {
  const stats = yield* getStats();
  return () => <p>Total users: {stats.users}</p>;
}
```

### Style B: Dedicated `*.server.ts` Module Boundary

Ideal when multiple routes share domain logic. Every exported `async function`, arrow function, `async function*`, or `server(...)` declaration in a `*.server.ts` file is automatically registered as an RPC, and the entire module compiles to lightweight stubs on the client:

```ts
// src/lib/invoices.server.ts
import { server, notFound } from "@fierst/c7t";
import * as v from "valibot";
import { db } from "./db";

// Plain exported async function — automatically becomes a Dual-Protocol ServerCall!
export async function getInvoice(id: string) {
  const row = await db.invoices.findUnique({ where: { id } });
  if (!row) throw notFound(`Invoice #${id} does not exist`);
  return row;
}

// Schema-validated mutation
export const markInvoicePaid = server(
  v.object({ invoiceId: v.pipe(v.string(), v.nonEmpty()) }),
  async ({ invoiceId }) => {
    return db.invoices.update({ where: { id: invoiceId }, data: { status: "paid" } });
  },
);
```

---

## 3. Parallel Queries with `all()` & Request Deduplication

Avoid sequential waterfalls when loading multiple independent queries by combining them with **`all([...])`**:

```tsx
import { all, type RouteProps } from "@fierst/c7t";
import { getProject, getProjectMembers, getRecentActivity } from "./projects.server";

export default function* ProjectOverview(props: RouteProps<"/projects/[id]">) {
  // Executes all 3 queries concurrently via Promise.all on SSR & SPA navigation,
  // and replays all 3 synchronously in 0 ticks on client revival!
  const [project, members, activity] = yield* all([
    getProject(props.params.id),
    getProjectMembers(props.params.id),
    getRecentActivity(props.params.id),
  ]);

  return () => (
    <section>
      <h1>{project.name}</h1>
      <p>
        {members.length} members · {activity.length} recent events
      </p>
    </section>
  );
}
```

### Automatic Per-Request Memoization, `$ref` Deduplication & Trust Model

- **Request Memoization:** If both `layout.tsx` and `index.tsx` call `yield* getCurrentUser()` during the same SSR request with identical arguments, `c7t` executes `getCurrentUser()` **once** and shares the result.
- **`$ref` Receipt Pool & Supported Types:** Repeated objects across islands are stored once in `window.__C7T_R.p` and referenced via `{"$ref": 0}`, preserving object identity (`a === b`) after revival while shrinking HTML payload size. Supported values are `null`, `undefined`, booleans, finite numbers, strings, `Date`, `URLSearchParams`, arrays, and plain objects; cyclic references and unsupported types (`Map`, `Set`, functions, custom class instances, `bigint`) throw explicit `TypeError` diagnostics with the property path. Serialized receipt scripts are capped at `2 MiB` by default (configurable via `maxReceiptBytes`).
- **Public Client-Visible Data:** Both inline `<script id="__C7T_RECEIPTS__">` payloads and static `__c7t.json` sidecars are embedded into client HTML/assets. Never return secrets inside SSR receipt values or treat client receipts as proof of authorization.

---

## 4. Standard Schema Input Validation & `err.fields`

Pass any **[Standard Schema v1](https://standardschema.dev)** validator (**Valibot**, **Zod 3.24+**, or **ArkType**) as the first argument to `server(Schema, fn)`. Invalid payloads are rejected at the HTTP boundary with **status `400`** before your handler executes, and reconstruct on the client as a typed `ValidationError` with a lazy **`err.fields`** map:

```tsx
import { server, ValidationError } from "@fierst/c7t";
import * as v from "valibot";

const InviteSchema = v.object({
  email: v.pipe(v.string(), v.email("Enter a valid work email")),
  role: v.picklist(["member", "admin"], "Choose member or admin"),
});

export const sendInvite = server(InviteSchema, async (input) => {
  // `input` is inferred as `{ email: string; role: "member" | "admin" }`
  return { id: crypto.randomUUID(), ...input };
});

export default function* InviteForm() {
  let email = "";
  let role: "member" | "admin" = "member";
  let fieldErrors: Record<string, string> = {};
  let sentTo: string | null = null;

  return () => (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        fieldErrors = {};
        try {
          const res = await sendInvite({ email, role });
          sentTo = res.email;
          email = "";
        } catch (err) {
          if (err instanceof ValidationError) {
            // Instant dot-path lookup: { email: "Enter a valid work email" }
            fieldErrors = err.fields;
            return;
          }
          throw err;
        }
      }}
    >
      <label>
        Work Email
        <input bind:value={email} type="email" aria-invalid={Boolean(fieldErrors.email)} />
      </label>
      {fieldErrors.email && <p class="error">{fieldErrors.email}</p>}

      <select bind:value={role}>
        <option value="member">Member</option>
        <option value="admin">Admin</option>
      </select>

      <button type="submit">Send Invite</button>
      {sentTo && <p>Invitation sent to {sentTo}!</p>}
    </form>
  );
}
```

---

## 5. Zero-Framework Optimistic UI + Automatic Rollback

Because local state in Blokd is ordinary JavaScript `let`, optimistic updates and error rollbacks require zero `useOptimistic` hooks—just save a snapshot, mutate `let` before `await`, and restore inside `catch` + `ctx.refresh()`:

```tsx
import type { Ctx } from "@fierst/blokd";
import { toggleTaskDone, type Task } from "./tasks.server";

export function* TaskItem(props: { task: Task }, ctx: Ctx<{ task: Task }>) {
  let done = props.task.done;
  let errorMsg = "";

  return () => (
    <li>
      <label>
        <input
          type="checkbox"
          checked={done}
          onChange={async () => {
            const previous = done;
            done = !done; // 1. Instant optimistic UI update!
            errorMsg = "";
            try {
              const updated = await toggleTaskDone(props.task.id, done);
              done = updated.done;
            } catch (err) {
              done = previous; // 2. Exact rollback on network/server failure
              errorMsg = (err as Error).message;
            } finally {
              ctx.refresh(); // 3. Patch DOM slots after async settlement
            }
          }}
        />
        <span>{props.task.title}</span>
      </label>
      {errorMsg && <small role="alert">{errorMsg}</small>}
    </li>
  );
}
```

---

## 6. Binary `File`, `Blob`, and `FormData` Uploads

Pass `File`, `Blob`, or `FormData` objects directly to any `server()` function—even nested inside plain objects or arrays! `c7t` automatically detects binary payloads, switches the wire transport from JSON to `multipart/form-data`, and reconstructs native `File` instances on the server:

```tsx
import { server, httpError } from "@fierst/c7t";
import { writeFile } from "node:fs/promises";

export const uploadAvatar = server(async (input: { displayName: string; avatar: File }) => {
  if (input.avatar.size > 5 * 1024 * 1024) {
    throw httpError(413, "Avatar must be smaller than 5 MB");
  }
  const bytes = new Uint8Array(await input.avatar.arrayBuffer());
  await writeFile(`./uploads/${crypto.randomUUID()}-${input.avatar.name}`, bytes);
  return { name: input.avatar.name, bytes: input.avatar.size };
});

export default function* AvatarUploader() {
  let displayName = "";
  let selectedFile: File | null = null;
  let uploadedInfo: { name: string; bytes: number } | null = null;

  return () => (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!selectedFile) return;
        uploadedInfo = await uploadAvatar({ displayName, avatar: selectedFile });
      }}
    >
      <input bind:value={displayName} placeholder="Display name" />
      <input
        type="file"
        accept="image/*"
        onChange={(e) => {
          selectedFile = e.currentTarget.files?.[0] ?? null;
        }}
      />
      <button type="submit" disabled={!selectedFile}>
        Upload
      </button>
      {uploadedInfo && (
        <p>
          Uploaded {uploadedInfo.name} ({uploadedInfo.bytes} bytes)
        </p>
      )}
    </form>
  );
}
```
