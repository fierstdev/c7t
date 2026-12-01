// @fierst/c7t ("Construct") — Isomorphic Core Entry Point

import { defineEnv, type DefineEnvOptions, type EnvSchemaMap } from "./env.ts";
import { head, type HeadConfig, type HeadMetaTag } from "./head.ts";
import {
  HttpStatusError,
  RedirectSignal,
  ValidationError,
  all,
  createServerCall,
  forbidden,
  httpError,
  isStandardSchema,
  notFound,
  redirect,
  unauthorized,
  validateSchema,
  type InferCallValue,
  type RpcWireResponse,
  type ServerCall,
  type StandardSchemaV1,
  type StreamWireFrame,
} from "./protocol.ts";
import {
  Outlet,
  buildApiRoutes,
  buildMatchedRouteView,
  buildRoutes,
  c7tRouteContext,
  installClientRouter,
  matchNestedRoutes,
  navigate,
  useRoute,
  type ApiRouteHandler,
  type BuildRoutesOptions,
  type C7tRouteInfo,
  type CompiledApiRoute,
  type CompiledRoute,
  type CsrMode,
  type ExtractRouteParams,
  type HttpMethod,
  type MatchedSegment,
  type NestedRouteMatch,
  type RouteModuleEntry,
  type RouteProps,
} from "./router.ts";
import { searchParam, type SearchParamOptions } from "./search-params.ts";

// Re-export core Blokd primitives so single-file routes only need `@fierst/c7t` if desired
export {
  signal,
  createContext,
  provide,
  useContext,
  Provider,
  ErrorBoundary,
  type Signal,
  type Ctx,
  type Context,
  type View,
  type ComponentFn,
} from "@fierst/blokd";

export {
  all,
  defineEnv,
  head,
  searchParam,
  redirect,
  notFound,
  unauthorized,
  forbidden,
  httpError,
  RedirectSignal,
  HttpStatusError,
  ValidationError,
  Outlet,
  navigate,
  useRoute,
  c7tRouteContext,
  buildRoutes,
  buildApiRoutes,
  matchNestedRoutes,
  buildMatchedRouteView,
  installClientRouter,
  type DefineEnvOptions,
  type EnvSchemaMap,
  type HeadConfig,
  type HeadMetaTag,
  type SearchParamOptions,
  type ServerCall,
  type InferCallValue,
  type StandardSchemaV1,
  type RpcWireResponse,
  type StreamWireFrame,
  type RouteProps,
  type ExtractRouteParams,
  type RouteModuleEntry,
  type BuildRoutesOptions,
  type CsrMode,
  type CompiledRoute,
  type CompiledApiRoute,
  type HttpMethod,
  type ApiRouteHandler,
  type NestedRouteMatch,
  type MatchedSegment,
  type C7tRouteInfo,
};

let fallbackSeq = 0;

function isAsyncGenFn(fn: (...args: any[]) => any): boolean {
  return fn?.constructor?.name === "AsyncGeneratorFunction";
}

/**
 * Define a server boundary function or `async function*` streaming workflow.
 *
 * - **Inside components (`function*` / `async function*`):** `const data = yield* myFn(arg)`
 *   executes on the server during SSR, records a deterministic State Receipt, and revives
 *   synchronously in **0 microtasks** on the client!
 * - **Inside event handlers (`onSubmit`, `onClick`):** `const saved = await myFn(arg)`
 *   invokes `POST /_c7t/rpc/:id` directly!
 * - **Streaming workflows (`async function*`):** `for await (const chunk of myStream(arg))`
 *   streams NDJSON chunks and aborts automatically on unmount!
 *
 * When built with `@fierst/c7t/vite`, server bodies and server-only imports are automatically
 * stripped from client bundles and replaced with tiny RPC/stream stubs.
 */
export function server<TArgs extends unknown[], TYield, TReturn = void>(
  fn: (...args: TArgs) => AsyncGenerator<TYield, TReturn, any>,
): (...args: TArgs) => AsyncGenerator<TYield, TReturn, void>;

export function server<TSchema extends StandardSchemaV1, TYield, TReturn = void>(
  schema: TSchema,
  fn: (input: StandardSchemaV1.InferOutput<TSchema>) => AsyncGenerator<TYield, TReturn, any>,
): (input: StandardSchemaV1.InferInput<TSchema>) => AsyncGenerator<TYield, TReturn, void>;

export function server<TSchema extends StandardSchemaV1, TReturn>(
  schema: TSchema,
  fn: (input: StandardSchemaV1.InferOutput<TSchema>) => TReturn | Promise<TReturn>,
): (input: StandardSchemaV1.InferInput<TSchema>) => ServerCall<Awaited<TReturn>>;

export function server<TArgs extends unknown[], TReturn>(
  fn: (...args: TArgs) => TReturn | Promise<TReturn>,
): (...args: TArgs) => ServerCall<Awaited<TReturn>>;

export function server(
  schemaOrFn: StandardSchemaV1 | ((...args: any[]) => any),
  maybeFn?: (...args: any[]) => any,
): (...args: any[]) => any {
  const hasSchema = isStandardSchema(schemaOrFn);
  const schema = hasSchema ? schemaOrFn : undefined;
  const rawFn = (hasSchema ? maybeFn : schemaOrFn) as (...args: any[]) => any;
  const localId = `c7t_local_${++fallbackSeq}_${rawFn?.name || "anon"}`;

  if (isAsyncGenFn(rawFn)) {
    return async function* (...args: any[]) {
      const finalArgs = schema ? [await validateSchema(schema, args[0])] : args;
      return yield* rawFn(...finalArgs);
    };
  }

  return (...args: any[]): ServerCall<any> =>
    createServerCall(localId, args, async () => {
      const finalArgs = schema ? [await validateSchema(schema, args[0])] : args;
      return rawFn(...finalArgs);
    });
}
