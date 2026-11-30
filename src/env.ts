// @fierst/c7t — Unified Environment Schema Validator (`defineEnv`) Across Node, Cloudflare Workers, & Vite

import type { StandardSchemaV1 } from "./protocol.ts";

export type EnvSchemaMap = Record<string, StandardSchemaV1<any, any>>;

export type InferEnvMap<TMap extends EnvSchemaMap> = {
  readonly [K in keyof TMap]: StandardSchemaV1.InferOutput<TMap[K]>;
};

export interface DefineEnvOptions<
  TServer extends EnvSchemaMap = {},
  TPublic extends EnvSchemaMap = {},
> {
  /** Server-only secrets (throws immediately if accessed in browser code!) */
  server?: TServer;
  /** Public configuration accessible on both server and client */
  public?: TPublic;
  /** Optional explicit source dictionary (overrides `req.env` / `process.env` / `import.meta.env`) */
  runtimeEnv?: Record<string, unknown>;
}

type ServerRequestEnvReader = () => Record<string, unknown> | undefined;

let requestEnvReader: ServerRequestEnvReader | null = null;

/** @internal Registered by `@fierst/c7t/server` to expose Cloudflare Workers per-request `c.env` bindings. */
export function _setRequestEnvReader(reader: ServerRequestEnvReader | null): void {
  requestEnvReader = reader;
}

function validateSyncOrThrow<T>(key: string, schema: StandardSchemaV1<any, T>, rawVal: unknown): T {
  const result = schema["~standard"].validate(rawVal);
  if (result && typeof (result as PromiseLike<unknown>).then === "function") {
    throw new TypeError(`[c7t env] Environment schema for "${key}" must be synchronous.`);
  }
  const syncResult = result as StandardSchemaV1.Result<T>;
  if (syncResult.issues) {
    const details = syncResult.issues.map((i) => i.message).join("; ");
    throw new Error(`[c7t env] Invalid environment variable "${key}": ${details}`);
  }
  return syncResult.value;
}

function readRawEnvValue(key: string, explicit?: Record<string, unknown>): unknown {
  if (explicit && key in explicit) return explicit[key];
  const cfEnv = requestEnvReader?.();
  if (cfEnv && key in cfEnv) return cfEnv[key];
  if (typeof process !== "undefined" && process.env && key in process.env) {
    return process.env[key];
  }
  const metaEnv =
    typeof import.meta !== "undefined"
      ? (import.meta as unknown as { env?: Record<string, unknown> }).env
      : undefined;
  if (metaEnv) {
    if (key in metaEnv) return metaEnv[key];
    if (`VITE_${key}` in metaEnv) return metaEnv[`VITE_${key}`];
  }
  return undefined;
}

/**
 * Define and validate environment variables across Node (`process.env`),
 * Cloudflare Workers (`req.env` bindings), and Vite (`import.meta.env`) using Standard Schema v1.
 *
 * Accessing any `server` variable inside browser code throws an immediate security error.
 */
export function defineEnv<TServer extends EnvSchemaMap = {}, TPublic extends EnvSchemaMap = {}>(
  options: DefineEnvOptions<TServer, TPublic>,
): InferEnvMap<TServer> & InferEnvMap<TPublic> & { validateAll(): void } {
  const serverSchemas: EnvSchemaMap = options.server ?? {};
  const publicSchemas: EnvSchemaMap = options.public ?? {};

  const isBrowserRuntime = () => typeof window !== "undefined" && typeof document !== "undefined";

  function readValidated(key: string): unknown {
    if (key in serverSchemas) {
      if (isBrowserRuntime()) {
        throw new Error(
          `[c7t env] Cannot access server-only environment variable "${key}" in browser code.`,
        );
      }
      const raw = readRawEnvValue(key, options.runtimeEnv);
      return validateSyncOrThrow(key, serverSchemas[key], raw);
    }
    if (key in publicSchemas) {
      const raw = readRawEnvValue(key, options.runtimeEnv);
      return validateSyncOrThrow(key, publicSchemas[key], raw);
    }
    return undefined;
  }

  function validateAll(): void {
    for (const key of Object.keys(publicSchemas)) {
      readValidated(key);
    }
    if (!isBrowserRuntime()) {
      for (const key of Object.keys(serverSchemas)) {
        readValidated(key);
      }
    }
  }

  return new Proxy({ validateAll } as any, {
    get(target, prop: string | symbol) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "validateAll") return target.validateAll;
      return readValidated(prop);
    },
    has(_target, prop: string | symbol) {
      if (typeof prop === "symbol") return false;
      return prop === "validateAll" || prop in serverSchemas || prop in publicSchemas;
    },
  });
}
