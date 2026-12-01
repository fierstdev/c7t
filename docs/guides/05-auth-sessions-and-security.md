# 05. Authentication, Sessions, Environment Variables, and Security

`c7t` treats security as a zero-config baseline: signed `httpOnly` Web-Crypto sessions, ambient request context across SSR and RPCs, build-time secret stripping, CSRF verification, and production error masking all ship built-in with zero third-party auth dependencies.

---

## 1. Ambient `req` & `cookies` (`AsyncLocalStorage`)

Import `req` and `cookies` from `@fierst/c7t/server` inside any `server()` function, `*.server.ts` module, Hono middleware, or file-system API handler—without prop-drilling `(req, res)` through helper functions:

```ts
import { server } from "@fierst/c7t";
import { cookies, req } from "@fierst/c7t/server";

export const getClientDiagnostics = server(async () => {
  const userAgent = req.headers.get("user-agent") ?? "unknown";
  const theme = cookies.get("theme") ?? "system";
  return { url: req.url, method: req.method, userAgent, theme };
});

export const setThemePreference = server(async (theme: "light" | "dark") => {
  cookies.set("theme", theme, {
    httpOnly: false,
    sameSite: "Lax",
    maxAge: 60 * 60 * 24 * 365,
  });
  return { theme };
});
```

---

## 2. Web-Crypto Signed Cookie Sessions (`createSession()`)

`createSession<T>()` uses the Web Standard `crypto.subtle` (`HMAC-SHA256`) API—running identically on Node.js, Cloudflare Workers, Vercel, and Bun with **zero npm dependencies**.

- Sets `httpOnly: true`, `sameSite: "Lax"`, and `secure: true` (automatically on `https://`) by default.
- Rejects tampered payloads or forged signatures in constant time via `crypto.subtle.verify()`.
- Supports **zero-downtime secret key rotation** by passing `secret: [currentSecret, previousSecret]`: new cookies sign with `currentSecret`, while existing user sessions signed with `previousSecret` continue verifying seamlessly until refreshed!

```ts
// src/lib/auth.server.ts
import { redirect, server, unauthorized } from "@fierst/c7t";
import { createSession } from "@fierst/c7t/server";
import * as v from "valibot";

export interface SessionData {
  userId: string;
  email: string;
  role: "admin" | "member";
}

export const authSession = createSession<SessionData>({
  name: "app_session",
  // Rotate secrets without logging anyone out: [newKey, oldKey]
  secret: [process.env.SESSION_SECRET ?? "dev-only-secret-at-least-32-chars-long!"],
  maxAge: 60 * 60 * 24 * 7, // 7 days
});

export const getCurrentUser = server(async () => {
  return authSession.get(); // SessionData | null
});

export const login = server(
  v.object({
    email: v.pipe(v.string(), v.email()),
    password: v.pipe(v.string(), v.minLength(8)),
  }),
  async ({ email, password }) => {
    // Replace with real password hash check (e.g. Scrypt / Argon2 / WebCrypto PBKDF2)
    if (password !== "correct-horse-battery") {
      throw unauthorized("Invalid email or password");
    }
    await authSession.set({
      userId: "usr_01",
      email,
      role: "admin",
    });
    return { email };
  },
);

export const logout = server(async () => {
  authSession.clear();
  throw redirect("/login", 303);
});
```

---

## 3. Inline Auth Gates vs `redirect()`

With `c7t`, you can protect routes in two complementary ways:

### Pattern A: HTTP Redirect (`throw redirect("/login")`)

When thrown before the first yield in a route component (or inside a `yield*` `server()` query), `createServer()` intercepts `RedirectSignal` and returns a genuine **HTTP `302` redirect** on SSR—or navigates via the client router when triggered from an RPC:

```tsx
import { redirect } from "@fierst/c7t";
import { getCurrentUser } from "../lib/auth.server";

export default function* BillingPage() {
  const user = yield* getCurrentUser();
  if (!user) throw redirect("/login");

  return () => <h1>Billing for {user.email}</h1>;
}
```

### Pattern B: Zero-Redirect Inline Auth Gate

Render `<LoginScreen />` directly at the protected URL (`return () => user ? <Dashboard /> : <LoginForm onSuccess={(u) => (user = u)} />`) so signing in transitions immediately to the dashboard without a round-trip redirect!

---

## 4. Custom Hono Middleware & `RequestContext` Augmentation

When you want global middleware (request logging, rate limiting, CORS, or populating `req.user` across **both** SSR page loads and `/_c7t/rpc/*` calls), add `src/server.ts`. `@fierst/c7t/vite` automatically wires your discovered `src/routes/**` into `createServer()`:

```ts
// src/server.ts
import { createServer, req } from "@fierst/c7t/server";
import { authSession, type SessionData } from "./lib/auth.server";

// Augment `RequestContext` once — `req.user` is now typed everywhere!
declare module "@fierst/c7t/server" {
  interface RequestContext {
    user: SessionData | null;
  }
}

export default createServer({
  middleware: [
    async (c, next) => {
      req.user = await authSession.get();
      await next();
    },
  ],
  configure(app) {
    // Optional raw Hono escape hatch (custom sub-apps, OpenAPI docs, metrics)
    app.get("/healthz", (c) => c.json({ ok: true }));
  },
});
```

---

## 5. Isomorphic Environment Validation (`defineEnv()`)

`defineEnv()` validates `server` and `public` schemas using Standard Schema v1 across **Cloudflare Workers per-request `req.env`**, **Node/Bun `process.env`**, and **Vite `import.meta.env`**—and throws immediately if client code ever touches a server secret:

```ts
// src/env.ts
import { defineEnv } from "@fierst/c7t";
import * as v from "valibot";

export const env = defineEnv({
  server: {
    DATABASE_URL: v.pipe(v.string(), v.url()),
    STRIPE_SECRET_KEY: v.pipe(v.string(), v.startsWith("sk_")),
  },
  public: {
    PUBLIC_APP_NAME: v.optional(v.string(), "Construct"),
  },
});

// Safe anywhere (SSR & Browser): env.PUBLIC_APP_NAME
// Safe on Server; throws "[c7t] Attempted to access server-only environment variable..." in Browser: env.STRIPE_SECRET_KEY
```

---

## 6. Built-In Security Protections & Trust Boundaries

1. **Explicit Authorization Inside Every `server()` Call:** `@fierst/c7t` compiles every exported or colocated `server()` function to a callable `POST /_c7t/rpc/:id` endpoint, and does **not** implicitly authenticate callers or enforce tenant ownership. Always verify session authentication (`req.user`) and object-level ownership (`doc.ownerId === req.user.id`) inside every sensitive handler.
2. **Cross-Site Request Forgery (CSRF) Guard & Method Lock:** RPC routes accept **only `POST`** (other methods return `405` with `Allow: POST`), block `Sec-Fetch-Site: cross-site`, reject mismatched or `"null"` `Origin` headers, reject HTML `<form>` `application/x-www-form-urlencoded` / `text/plain` bodies, and require `Origin` or `X-C7T-RPC` on multipart uploads (with optional strict `csrf: { requireOrigin: true }`).
3. **Request Body Limits, Timeouts & Correlation IDs:** `createServer()` caps JSON RPC bodies at `1 MiB` (`maxJsonBodyBytes`), multipart uploads at `10 MiB` (`maxMultipartBodyBytes`), supports per-RPC timeouts (`rpcTimeoutMs`, returning `504`), and emits `X-Request-Id` headers alongside `[reqId=...]` error logs.
4. **SHA-256 Production RPC Hashing & Error Masking:** During `c7t build`, RPC endpoint IDs are hashed (`/_c7t/rpc/c7t_...`) and when `NODE_ENV === "production"`, unexpected exceptions are logged server-side and masked as `"Internal Server Error"` (`500`).
5. **Compiler Server-Import Guard & Webhooks:** Importing runtime bindings from `@fierst/c7t/server` outside `server(...)` or exporting non-function values from `*.server.ts` fails client compilation immediately. Use raw file-system Hono `POST(c)` endpoints (`src/routes/api/webhook.ts`) with provider HMAC signature verification for external webhooks rather than RPC endpoints.
