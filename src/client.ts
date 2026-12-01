// @fierst/c7t/client — Client RPC Stubs, NDJSON Streaming Consumer, & Lazy Revival Bootstrap

import { _getActiveOwner, type ComponentFn } from "@fierst/blokd";
import { installRevival } from "@fierst/blokd/revive";
import {
  HttpStatusError,
  RedirectSignal,
  ValidationError,
  createServerCall,
  type RpcWireResponse,
  type ServerCall,
  type StreamWireFrame,
} from "./protocol.ts";
import { containsBinaryData, encodeMultipartRpcArgs } from "./multipart.ts";
import { installReceiptResolver, type EncodedReceiptStore } from "./receipts.ts";
import { installClientRouter, navigate, type CompiledRoute } from "./router.ts";
import { _notifySearchParamsChanged } from "./search-params.ts";

export { installReceiptResolver, type EncodedReceiptStore };

export interface C7tClientConfig {
  /** Base endpoint prefix for RPC calls (default: '/_c7t/rpc') */
  rpcBase?: string;
  /** Custom fetch implementation (useful in tests or custom edge environments) */
  fetch?: typeof globalThis.fetch;
}

let clientConfig: C7tClientConfig = {};

export function configureClient(config: C7tClientConfig): void {
  clientConfig = { ...clientConfig, ...config };
}

function getRpcUrl(fnId: string): string {
  const base = (clientConfig.rpcBase ?? "/_c7t/rpc").replace(/\/$/, "");
  return `${base}/${encodeURIComponent(fnId)}`;
}

function getFetch(): typeof globalThis.fetch {
  return clientConfig.fetch ?? globalThis.fetch.bind(globalThis);
}

function reconstructWireError(
  errPayload: NonNullable<Extract<RpcWireResponse, { ok: false }>["error"]>,
): Error {
  if (errPayload.name === "ValidationError" && errPayload.issues) {
    return new ValidationError(errPayload.issues, errPayload.message);
  }
  if (errPayload.status !== undefined) {
    return new HttpStatusError(errPayload.status, errPayload.message, errPayload.data);
  }
  const err = new Error(errPayload.message);
  err.name = errPayload.name || "ServerError";
  return err;
}

/**
 * Create a lightweight client RPC stub for a `server(...)` or `*.server.ts` function.
 * Supports both `yield* stub(...args)` (0-tick SSR receipt revival + live fallback)
 * and `await stub(...args)` (live HTTP POST RPC).
 */
export function createRpcStub<TArgs extends unknown[], TReturn>(
  fnId: string,
): (...args: TArgs) => ServerCall<TReturn> {
  return (...args: TArgs): ServerCall<TReturn> => {
    const callerOwner = _getActiveOwner();
    return createServerCall<TReturn>(fnId, args, async (stepSignal) => {
      const signal = stepSignal ?? callerOwner?.signal;
      const isMultipart = containsBinaryData(args);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "X-C7T-RPC": "1",
      };
      if (!isMultipart) {
        headers["Content-Type"] = "application/json";
      }

      const res = await getFetch()(getRpcUrl(fnId), {
        method: "POST",
        headers,
        credentials: "same-origin",
        body: isMultipart ? encodeMultipartRpcArgs(args) : JSON.stringify({ args }),
        signal,
      });

      const payload = (await res.json()) as RpcWireResponse<TReturn>;
      if (!payload.ok) {
        if (payload.redirect) {
          void navigate(payload.redirect.location, { replace: payload.redirect.status === 303 });
          throw new RedirectSignal(
            payload.redirect.location,
            payload.redirect.status as 301 | 302 | 303 | 307 | 308,
          );
        }
        if (payload.error) {
          throw reconstructWireError(payload.error);
        }
        throw new HttpStatusError(res.status || 500, `RPC ${fnId} failed`);
      }

      return payload.value;
    });
  };
}

/**
 * Create a lightweight client streaming stub for an `async function*` server workflow.
 * Consumed via `for await (const chunk of streamStub(...args))`:
 * - Streams `application/x-ndjson` frames over standard `fetch()`.
 * - Automatically schedules compiled DOM slot patches on the calling component after each chunk!
 * - Aborts the HTTP stream automatically on component unmount OR `break`/`return` out of `for await`,
 *   triggering Hono's `onAbort` -> server `gen.return()` -> backend `finally` cleanup!
 */
export function createStreamStub<TArgs extends unknown[], TYield, TReturn = void>(
  fnId: string,
): (...args: TArgs) => AsyncGenerator<TYield, TReturn, void> {
  return function (...args: TArgs): AsyncGenerator<TYield, TReturn, void> {
    const callerOwner = _getActiveOwner();
    const ac = new AbortController();
    const onOwnerAbort = () => ac.abort();
    if (callerOwner?.signal.aborted) {
      ac.abort();
    } else {
      callerOwner?.signal.addEventListener("abort", onOwnerAbort, { once: true });
    }

    async function* streamGenerator(): AsyncGenerator<TYield, TReturn, void> {
      let yieldedOnce = false;
      try {
        const res = await getFetch()(getRpcUrl(fnId), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/x-ndjson",
            "X-C7T-RPC": "stream",
          },
          credentials: "same-origin",
          body: JSON.stringify({ args }),
          signal: ac.signal,
        });

        if (!res.ok && !res.headers.get("content-type")?.includes("application/x-ndjson")) {
          let errBody: RpcWireResponse | null = null;
          try {
            errBody = (await res.json()) as RpcWireResponse;
          } catch {
            // Non-JSON error body
          }
          if (errBody && !errBody.ok && errBody.error) {
            throw reconstructWireError(errBody.error);
          }
          throw new HttpStatusError(res.status, `Stream RPC ${fnId} failed (${res.status})`);
        }

        if (!res.body) {
          return undefined as TReturn;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        async function* consumeFrameLine(
          rawLine: string,
        ): AsyncGenerator<TYield, TReturn | undefined, void> {
          const line = rawLine.trim();
          if (!line) return undefined;
          let frame: StreamWireFrame<TYield, TReturn>;
          try {
            frame = JSON.parse(line) as StreamWireFrame<TYield, TReturn>;
          } catch {
            throw new Error("[c7t stream] Malformed NDJSON frame received from server stream");
          }
          if (frame.type === "yield") {
            yieldedOnce = true;
            yield frame.value;
          } else if (frame.type === "return") {
            if (yieldedOnce && !callerOwner?.signal.aborted) {
              callerOwner?.schedule();
            }
            return frame.value;
          } else if (frame.type === "error") {
            if (frame.redirect) {
              void navigate(frame.redirect.location);
              throw new RedirectSignal(
                frame.redirect.location,
                frame.redirect.status as 301 | 302 | 303 | 307 | 308,
              );
            }
            if (frame.name === "ValidationError" && frame.issues) {
              throw new ValidationError(frame.issues, frame.message);
            }
            if (frame.status !== undefined) {
              throw new HttpStatusError(frame.status, frame.message);
            }
            const err = new Error(frame.message);
            err.name = frame.name || "StreamError";
            throw err;
          }
          return undefined;
        }

        try {
          while (true) {
            if (yieldedOnce && !callerOwner?.signal.aborted) {
              callerOwner?.schedule();
            }
            const { done, value } = await reader.read();
            if (done) {
              buffer += decoder.decode();
              break;
            }
            buffer += decoder.decode(value, { stream: true });

            let newlineIdx: number;
            while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
              const rawLine = buffer.slice(0, newlineIdx);
              buffer = buffer.slice(newlineIdx + 1);
              const lineGen = consumeFrameLine(rawLine);
              while (true) {
                const step = await lineGen.next();
                if (step.done) {
                  if (step.value !== undefined) return step.value;
                  break;
                }
                yield step.value;
              }
            }
          }

          if (buffer.trim().length > 0) {
            const lineGen = consumeFrameLine(buffer);
            while (true) {
              const step = await lineGen.next();
              if (step.done) {
                if (step.value !== undefined) return step.value;
                break;
              }
              yield step.value;
            }
          }
        } finally {
          ac.abort();
          try {
            await reader.cancel();
          } catch {
            // Stream already closed
          }
        }

        return undefined as TReturn;
      } finally {
        ac.abort();
        callerOwner?.signal.removeEventListener("abort", onOwnerAbort);
        if (yieldedOnce && !callerOwner?.signal.aborted) {
          callerOwner?.schedule();
        }
      }
    }

    return streamGenerator();
  };
}

export interface InstallC7tOptions {
  runtimeUrl?: string;
  routes?: readonly CompiledRoute[];
  errorComponent?: ComponentFn<{ error: unknown; reset: () => void }>;
  rootElement?: Element;
  initialUrl?: string;
  transitions?: boolean;
  receiptStore?: () => EncodedReceiptStore | undefined;
  rpcBase?: string;
  fetch?: typeof globalThis.fetch;
}

/**
 * Bootstrap c7t on the client:
 * 1. Installs 0-tick `$ref` State Receipt decoding into `@fierst/blokd`.
 * 2. Installs event-delegated Lazy Revival (`installRevival`).
 * 3. Optionally installs persistent nested `<c7t-outlet>` client routing.
 */
export function installC7t(options: InstallC7tOptions = {}): () => void {
  if (options.rpcBase || options.fetch) {
    configureClient({ rpcBase: options.rpcBase, fetch: options.fetch });
  }
  const defaultRuntimeUrl =
    typeof document !== "undefined" && document.querySelector('script[type="importmap"]')
      ? "@fierst/blokd"
      : "/@id/@fierst/blokd";
  const uninstallReceipts = installReceiptResolver(options.receiptStore);
  const uninstallRevival =
    typeof document !== "undefined"
      ? installRevival(options.runtimeUrl ?? defaultRuntimeUrl)
      : () => {};
  const uninstallRouter = options.routes
    ? installClientRouter({
        routes: options.routes,
        errorComponent: options.errorComponent,
        rootElement: options.rootElement,
        initialUrl: options.initialUrl,
        transitions: options.transitions,
        fetch: getFetch(),
        onNavigate: _notifySearchParamsChanged,
      })
    : () => {};

  return () => {
    uninstallRouter();
    uninstallRevival();
    uninstallReceipts();
  };
}
