// @fierst/c7t/server — ORM-Agnostic Lazy Database & Edge Binding Proxy (`defineDb()`)

export interface DefineDbOptions {
  /**
   * Instance caching strategy:
   * - `'auto'` (default): caches per unique request `env` object (`WeakMap`) when request bindings exist
   *   (e.g. Cloudflare Workers `env.DB` D1 or `env.HYPERDRIVE`), and reuses a module singleton when running
   *   against `process.env` (Node.js, Bun, Vercel).
   * - `'singleton'`: always reuse a single client instance across the process.
   * - `'request'`: create/memoize at most one client instance per active HTTP/SSR request.
   */
  scope?: "auto" | "singleton" | "request";
}

export type DbInstance<TDb extends object> = TDb & {
  /** Underlying initialized database client (useful for `instanceof` checks or raw driver APIs). */
  readonly $client: TDb;
};

interface ActiveDbContext {
  readonly requestKey: object;
  readonly requestEnv: Record<string, unknown> | undefined;
}

let activeDbContextReader: (() => ActiveDbContext | null) | null = null;

/** @internal Wired by `@fierst/c7t/server` to read the active Hono `AsyncLocalStorage` store. */
export function _setDbContextReader(reader: (() => ActiveDbContext | null) | null): void {
  activeDbContextReader = reader;
}

function buildMergedEnv(requestEnv: Record<string, unknown> | undefined): Record<string, any> {
  const procEnv: Record<string, unknown> =
    typeof process !== "undefined" && process.env ? process.env : {};
  if (!requestEnv) return procEnv;
  return new Proxy(requestEnv, {
    get(target, prop: string | symbol) {
      if (typeof prop === "symbol") return Reflect.get(target, prop);
      if (prop in target && target[prop] !== undefined) return target[prop];
      return procEnv[prop];
    },
    has(target, prop: string | symbol) {
      return prop in target || (typeof prop === "string" && prop in procEnv);
    },
  });
}

function hasRequestBindings(
  requestEnv: Record<string, unknown> | undefined,
): requestEnv is Record<string, unknown> {
  if (!requestEnv || typeof requestEnv !== "object") return false;
  for (const _k in requestEnv) return true;
  return false;
}

/**
 * Create a lazy, request-aware database proxy that works identically across Node.js/Bun connection pools
 * (`process.env.DATABASE_URL`) and Cloudflare Workers per-request bindings (`req.env.DB` D1 / Hyperdrive).
 *
 * Works with Drizzle, Kysely, `node:sqlite`, `Bun.sql`, LibSQL/Turso, Neon, or any database client.
 */
export function defineDb<TDb extends object>(
  factory: (env: Record<string, any>) => TDb,
  options: DefineDbOptions = {},
): DbInstance<TDb> {
  const scope = options.scope ?? "auto";
  let singleton: TDb | undefined;
  const scopedCache = new WeakMap<object, TDb>();

  function resolveClient(): TDb {
    const ctx = activeDbContextReader?.() ?? null;
    const mergedEnv = buildMergedEnv(ctx?.requestEnv);

    if (scope === "singleton") {
      if (singleton === undefined) {
        singleton = factory(mergedEnv);
      }
      return singleton;
    }

    if (scope === "request") {
      if (!ctx) {
        return factory(mergedEnv);
      }
      let hit = scopedCache.get(ctx.requestKey);
      if (hit === undefined) {
        hit = factory(mergedEnv);
        scopedCache.set(ctx.requestKey, hit);
      }
      return hit;
    }

    // `scope === "auto"`:
    // Use WeakMap keyed on Cloudflare's `c.env` object when per-request bindings exist;
    // otherwise reuse a module-level singleton pool (`process.env`).
    if (ctx && hasRequestBindings(ctx.requestEnv)) {
      const cacheKey = ctx.requestEnv;
      let hit = scopedCache.get(cacheKey);
      if (hit === undefined) {
        hit = factory(mergedEnv);
        scopedCache.set(cacheKey, hit);
      }
      return hit;
    }

    if (singleton === undefined) {
      singleton = factory(mergedEnv);
    }
    return singleton;
  }

  return new Proxy({} as DbInstance<TDb>, {
    get(_target, prop, _receiver) {
      if (prop === "$client") return resolveClient();
      // Never masquerade as a Promise/Thenable when returned from async functions
      if (prop === "then") return undefined;
      const client = resolveClient();
      const val = Reflect.get(client, prop, client);
      return typeof val === "function" ? val.bind(client) : val;
    },
    set(_target, prop, value) {
      const client = resolveClient();
      return Reflect.set(client, prop, value, client);
    },
    has(_target, prop) {
      if (prop === "$client") return true;
      return prop in resolveClient();
    },
    ownKeys() {
      return Reflect.ownKeys(resolveClient());
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Object.getOwnPropertyDescriptor(resolveClient(), prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
  });
}
