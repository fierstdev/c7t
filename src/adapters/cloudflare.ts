// @fierst/c7t/cloudflare — Cloudflare Workers (`workerd`) Adapter with Static Assets (`env.ASSETS`) Fallback

export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface CloudflareAssetsBinding {
  fetch(request: Request | URL | string): Promise<Response>;
}

export interface CloudflareAdapterOptions {
  /** Name of the Workers Static Assets binding on `env` (default: `'ASSETS'`) */
  assetsBinding?: string;
}

/**
 * Declarative adapter preset for `c7t({ adapter: cloudflarePreset() })` (or `adapter: 'cloudflare'`) in `vite.config.ts`.
 */
export function cloudflarePreset(options: CloudflareAdapterOptions = {}) {
  return { name: "cloudflare" as const, options };
}

/**
 * Wrap a `c7t` Hono application into a standard Cloudflare Workers module handler (`export default cloudflareAdapter(app)`).
 * Automatically serves prerendered SSG pages, `__c7t.json` receipt sidecars, and hashed bundles via `env.ASSETS`
 * when available before falling through to dynamic edge SSR and `/_c7t/rpc/*` streaming!
 */
export function cloudflareAdapter<TEnv extends Record<string, any> = Record<string, any>>(
  app: {
    fetch(
      request: Request,
      env?: TEnv,
      executionCtx?: CloudflareExecutionContext,
    ): Response | Promise<Response>;
  },
  options: CloudflareAdapterOptions = {},
) {
  const assetsKey = options.assetsBinding ?? "ASSETS";

  return {
    async fetch(request: Request, env: TEnv, ctx: CloudflareExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      const assets = env?.[assetsKey] as CloudflareAssetsBinding | undefined;

      if (
        assets &&
        typeof assets.fetch === "function" &&
        (request.method === "GET" || request.method === "HEAD") &&
        !url.pathname.startsWith("/_c7t/")
      ) {
        const assetRes = await assets.fetch(request);
        if (assetRes.status !== 404) {
          return assetRes;
        }
      }

      return app.fetch(request, env, ctx);
    },
  };
}

export default cloudflareAdapter;
