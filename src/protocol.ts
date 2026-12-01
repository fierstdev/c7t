// @fierst/c7t — Universal Protocol, Standard Schema v1, Control Flow, & Dual ServerCall<T>

import { STEP, type StepEffect } from "@fierst/blokd";

// =============================================================================
// 1. Standard Schema v1 Specification (Valibot, Zod, ArkType, etc. — 0 deps)
// =============================================================================
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1.Props<Input, Output>;
}

export declare namespace StandardSchemaV1 {
  export interface Props<Input = unknown, Output = Input> {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => Result<Output> | Promise<Result<Output>>;
    readonly types?: Types<Input, Output> | undefined;
  }

  export type Result<Output> = SuccessResult<Output> | FailureResult;

  export interface SuccessResult<Output> {
    readonly value: Output;
    readonly issues?: undefined;
  }

  export interface FailureResult {
    readonly issues: ReadonlyArray<Issue>;
  }

  export interface Issue {
    readonly message: string;
    readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined;
  }

  export interface PathSegment {
    readonly key: PropertyKey;
  }

  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }

  export type InferInput<Schema extends StandardSchemaV1> = NonNullable<
    Schema["~standard"]["types"]
  >["input"];

  export type InferOutput<Schema extends StandardSchemaV1> = NonNullable<
    Schema["~standard"]["types"]
  >["output"];
}

export function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(
    val &&
    (typeof val === "object" || typeof val === "function") &&
    "~standard" in (val as object) &&
    typeof (val as StandardSchemaV1)["~standard"]?.validate === "function",
  );
}

export async function validateSchema<TSchema extends StandardSchemaV1>(
  schema: TSchema,
  input: unknown,
): Promise<StandardSchemaV1.InferOutput<TSchema>> {
  const result = await schema["~standard"].validate(input);
  if (result.issues) {
    throw new ValidationError(result.issues);
  }
  return result.value as StandardSchemaV1.InferOutput<TSchema>;
}

// =============================================================================
// 2. Structured Errors & Isomorphic Control Flow (Redirect, 404, Validation)
// =============================================================================
export class RedirectSignal extends Error {
  readonly __c7tControlFlow = true;
  readonly location: string;
  readonly status: 301 | 302 | 303 | 307 | 308;

  constructor(location: string, status: 301 | 302 | 303 | 307 | 308 = 302) {
    super(`Redirect to ${location}`);
    this.name = "RedirectSignal";
    this.location = location;
    this.status = status;
  }
}

export function redirect(
  location: string,
  status: 301 | 302 | 303 | 307 | 308 = 302,
): RedirectSignal {
  return new RedirectSignal(location, status);
}

export class HttpStatusError extends Error {
  readonly __c7tControlFlow: boolean;
  readonly status: number;
  readonly data?: unknown;

  constructor(status: number, message?: string, data?: unknown, isControlFlow = false) {
    super(message ?? `HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.data = data;
    this.__c7tControlFlow = isControlFlow;
  }
}

export function httpError(status: number, message?: string, data?: unknown): HttpStatusError {
  return new HttpStatusError(status, message, data, false);
}

export function notFound(message = "Not Found"): HttpStatusError {
  return new HttpStatusError(404, message, undefined, true);
}

export function unauthorized(message = "Unauthorized"): HttpStatusError {
  return new HttpStatusError(401, message, undefined, false);
}

export function forbidden(message = "Forbidden"): HttpStatusError {
  return new HttpStatusError(403, message, undefined, false);
}

function formatIssuePath(path: StandardSchemaV1.Issue["path"]): string {
  if (!path || path.length === 0) return "_root";
  return path
    .map((seg) =>
      seg !== null && typeof seg === "object" && "key" in seg ? String(seg.key) : String(seg),
    )
    .join(".");
}

export class ValidationError extends Error {
  readonly status = 400;
  readonly issues: readonly StandardSchemaV1.Issue[];
  #fields?: Record<string, string>;

  constructor(issues: readonly StandardSchemaV1.Issue[], message?: string) {
    super(message ?? issues.map((i) => i.message).join("; ") ?? "Validation failed");
    this.name = "ValidationError";
    this.issues = issues;
  }

  /**
   * Flat map of field dot-paths to their first validation message
   * (e.g. `{ title: "Title must be at least 2 characters" }`, or `_root` for top-level issues).
   */
  get fields(): Record<string, string> {
    if (!this.#fields) {
      const map: Record<string, string> = {};
      for (const issue of this.issues) {
        const key = formatIssuePath(issue.path);
        if (!(key in map)) {
          map[key] = issue.message;
        }
      }
      this.#fields = map;
    }
    return this.#fields;
  }
}

// =============================================================================
// 3. Wire Envelopes (JSON RPC + Cancellable NDJSON Server Streaming)
// =============================================================================
export type RpcWireResponse<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly redirect?: { readonly location: string; readonly status: number };
      readonly error?: {
        readonly name: string;
        readonly message: string;
        readonly status?: number;
        readonly data?: unknown;
        readonly issues?: readonly StandardSchemaV1.Issue[];
      };
    };

export type StreamWireFrame<TYield = unknown, TReturn = unknown> =
  | { readonly type: "yield"; readonly value: TYield }
  | { readonly type: "return"; readonly value: TReturn }
  | {
      readonly type: "error";
      readonly name: string;
      readonly message: string;
      readonly status?: number;
      readonly issues?: readonly StandardSchemaV1.Issue[];
      readonly redirect?: { readonly location: string; readonly status: number };
    };

// =============================================================================
// 4. Dual-Protocol `ServerCall<T>` (`yield*` Checkpoint + `await` PromiseLike)
// =============================================================================
export const CALL_META: unique symbol = Symbol.for("c7t.callMeta") as any;

export interface ServerCallMeta<T = unknown> {
  readonly id: string;
  readonly args: readonly unknown[];
  readonly execute: (signal?: AbortSignal) => T | Promise<T>;
}

export interface ServerCall<T> extends PromiseLike<T> {
  readonly [CALL_META]: ServerCallMeta<T>;
  [Symbol.iterator](): Generator<StepEffect<T>, T, any>;
  [Symbol.asyncIterator](): AsyncGenerator<StepEffect<T>, T, any>;
  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<T | TResult>;
  finally(onfinally?: (() => void) | null): Promise<T>;
}

export function createServerCall<T>(
  id: string,
  args: readonly unknown[],
  execute: (signal?: AbortSignal) => T | Promise<T>,
): ServerCall<T> {
  let inflight: Promise<T> | null = null;
  const toPromise = (): Promise<T> => {
    if (!inflight) {
      inflight = Promise.resolve().then(() => execute());
    }
    return inflight;
  };

  const meta: ServerCallMeta<T> = { id, args, execute };

  return {
    [CALL_META]: meta,
    *[Symbol.iterator](): Generator<StepEffect<T>, T, any> {
      return (yield {
        [STEP]: {
          id,
          args,
          run: (sig) => execute(sig),
        },
      }) as T;
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<StepEffect<T>, T, any> {
      return (yield {
        [STEP]: {
          id,
          args,
          run: (sig) => execute(sig),
        },
      }) as T;
    },
    // oxlint-disable-next-line unicorn/no-thenable
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return toPromise().then(onfulfilled, onrejected);
    },
    catch<TResult = never>(
      onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
    ): Promise<T | TResult> {
      return toPromise().catch(onrejected);
    },
    finally(onfinally?: (() => void) | null): Promise<T> {
      return toPromise().finally(onfinally);
    },
  };
}

export type InferCallValue<C> =
  C extends ServerCall<infer T> ? T : C extends PromiseLike<infer P> ? P : never;

/**
 * Execute multiple `ServerCall` steps concurrently (`Promise.all` on SSR / live navigation)
 * while recording a single deterministic tuple receipt that revives in 0 ticks on the client.
 */
export function all<const TCalls extends readonly ServerCall<any>[]>(
  calls: TCalls,
): ServerCall<{ -readonly [K in keyof TCalls]: InferCallValue<TCalls[K]> }> {
  type ResultTuple = { -readonly [K in keyof TCalls]: InferCallValue<TCalls[K]> };
  const combinedId = `$all(${calls.map((c) => c[CALL_META].id).join(",")})`;
  const combinedArgs = calls.map((c) => c[CALL_META].args);
  return createServerCall<ResultTuple>(combinedId, combinedArgs, async (signal) => {
    const results = await Promise.all(calls.map((c) => c[CALL_META].execute(signal)));
    return results as ResultTuple;
  });
}
