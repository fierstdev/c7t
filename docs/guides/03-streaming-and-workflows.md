# 03. Streaming SSR, NDJSON Server Streams, and `yield*` Workflows

JavaScript generators give `c7t` a superpower that non-generator frameworks have to bolt on with custom protocols: **one unified language construct (`yield`, `yield*`, `for await`) governs UI state, streaming HTML, real-time server streams, and multi-step user workflows.**

---

## 1. Out-of-Order Streaming SSR (`async function*`)

By default, `createServer()` runs in `ssrMode: "stream"`. Any `async function*` component can `yield` an immediate loading skeleton before awaiting slow data:

1. `c7t` flushes `<head>` (with `<title>`, meta tags, and `<link rel="stylesheet">`) plus the initial shell + skeleton HTML immediately for sub-10ms TTFB.
2. As each `async function*` resolves on the server—in whatever order it finishes—Blokd streams a self-cleaning `<template>` + `<script>` swap chunk and its State Receipt entry.

```tsx
import { server } from "@fierst/c7t";

const fetchSlowAnalytics = server(async (orgId: string) => {
  await new Promise((r) => setTimeout(r, 400));
  return { revenue: "$48,200", conversion: "4.8%" };
});

export async function* AnalyticsWidget(props: { orgId: string }) {
  // Flushed immediately in the first HTTP chunk!
  yield <div class="card skeleton">Loading revenue metrics…</div>;

  const metrics = await fetchSlowAnalytics(props.orgId);

  // Streamed out-of-order and swapped in-place as soon as ready
  return () => (
    <div class="card">
      <strong>{metrics.revenue}</strong> ({metrics.conversion} conversion)
    </div>
  );
}
```

---

## 2. Cancellable NDJSON Server Streams (`server(async function* ...)`)

Need to stream LLM tokens, CSV import progress, build logs, or live ticker updates from your server? Pass an **`async function*`** to `server(...)` (or export `async function*` from `*.server.ts`):

- **Wire Protocol:** Streams one-way server-to-client `application/x-ndjson` frames over standard HTTP `POST` + `fetch()` (working through CDNs, reverse proxies, Cloudflare Workers, and Node without WebSockets).
- **Automatic Client Refresh (`function*` vs `async function*`):** Inside a synchronous `function*` setup view component, DOM event handlers trigger automatic slot patching when each `await` / `for await` tick completes (`ctx.refresh()` is only needed for external timer/subscription callbacks). Inside `async function*` components waiting on `for await (props of ctx)` or background tasks, return `() => (<JSX />)` for interactive slots or mutate locals before yielding.
- **End-to-End Cancellation Teardown:** If the user clicks a "Cancel" button (`break`), navigates away, or closes the browser tab, `c7t` aborts the `fetch()` request, Hono aborts `req.signal`, and `c7t` invokes `gen.return()` on the backend generator—running your server's `finally` block immediately to release database cursors or upstream AI streams!

### Real-World Example: Cancellable AI Assistant Stream

```tsx
import { server } from "@fierst/c7t";
import { req } from "@fierst/c7t/server";

export const streamCompletion = server(async function* (prompt: string) {
  const upstream = await fetch("https://api.example.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.AI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ prompt, stream: true }),
    // Automatically aborts upstream LLM request when client breaks or unmounts!
    signal: req.signal,
  });

  try {
    // Simulated token chunks for illustration
    const tokens = ["Generators ", "make ", "streaming ", "effortless."];
    for (const token of tokens) {
      await new Promise((r) => setTimeout(r, 80));
      yield { token };
    }
    return { finishReason: "stop" as const };
  } finally {
    // Guaranteed to run on completion, error, OR client disconnect / `break`!
    console.log("Cleaned up AI stream resources");
  }
});

export default function* AiPlayground() {
  let prompt = "Why generators?";
  let answer = "";
  let streaming = false;
  let stopRequested = false;

  return () => (
    <section>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (streaming) return;
          answer = "";
          streaming = true;
          stopRequested = false;

          try {
            for await (const chunk of streamCompletion(prompt)) {
              answer += chunk.token; // Automatically updates DOM on every yielded token!
              if (stopRequested) {
                break; // Immediately aborts HTTP stream & triggers server `finally`!
              }
            }
          } finally {
            streaming = false;
          }
        }}
      >
        <input bind:value={prompt} disabled={streaming} />
        {!streaming ? (
          <button type="submit">Ask</button>
        ) : (
          <button type="button" onClick={() => (stopRequested = true)}>
            Stop Generating
          </button>
        )}
      </form>

      <output>{answer}</output>
    </section>
  );
}
```

---

## 3. Composable Multi-Step UI Workflows (`yield*`)

Combine Blokd's `yield*` UI sub-generators with `c7t` `server()` mutations to write complex multi-step user flows—confirmations, step-up 2FA prompts, or onboarding wizards—as linear, strongly typed functions with zero boolean-flag soup:

```tsx
import type { Ctx } from "@fierst/blokd";
import { server } from "@fierst/c7t";

const deleteWorkspace = server(async (workspaceId: string, totpCode: string) => {
  // Verify TOTP & delete workspace on server
  return { deletedId: workspaceId, verifiedWith: totpCode.length };
});

function* promptTotpCode(workspaceName: string): Generator<any, string | null, any> {
  let code = "";
  let decision: "confirm" | "cancel" | null = null;

  while (decision === null) {
    yield (
      <div class="danger-modal" role="alertdialog">
        <h3>Delete {workspaceName}?</h3>
        <p>Enter your 6-digit authenticator code to confirm permanent deletion.</p>
        <input bind:value={code} maxLength={6} placeholder="000000" />
        <div class="actions">
          <button type="button" onClick={() => (decision = "cancel")}>
            Cancel
          </button>
          <button
            type="button"
            disabled={code.length !== 6}
            onClick={() => (decision = "confirm")}
          >
            Permanently Delete
          </button>
        </div>
      </div>
    );
  }

  return decision === "confirm" ? code : null;
}

export function* DangerZone(
  props: { id: string; name: string },
  ctx: Ctx<{ id: string; name: string }>,
) {
  let confirming = false;
  let deleted = false;

  for (props of ctx) {
    if (deleted) {
      yield <p>Workspace deleted.</p>;
      return;
    }

    if (confirming) {
      // Delegates rendering to `promptTotpCode` and resumes here with `string | null`!
      const totp = yield* promptTotpCode(props.name);
      confirming = false;
      if (totp) {
        await deleteWorkspace(props.id, totp);
        deleted = true;
        continue;
      }
    }

    yield (
      <button class="danger" onClick={() => (confirming = true)}>
        Delete Workspace…
      </button>
    );
  }
}
```
