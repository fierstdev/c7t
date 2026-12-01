// @fierst/c7t — Bindable URL Search Params (`searchParam('q', '')` -> `Signal<T>`)

import { _getActiveOwner, signal, type Signal } from "@fierst/blokd";
import { useRoute } from "./router.ts";

export interface SearchParamOptions<T> {
  /** Use `history.replaceState` (`true`, default) or `history.pushState` (`false`). */
  replace?: boolean;
  /** `'replace'` (default, ideal for typing/filtering) or `'push'` (creates browser Back entry) */
  history?: "replace" | "push";
  parse?: (raw: string) => T;
  serialize?: (value: T) => string;
}

const activeParamListeners = new Set<() => void>();
let popstateInstalled = false;

/** @internal Notify active `searchParam` signals when `navigate()` updates the URL. */
export function _notifySearchParamsChanged(): void {
  for (const listener of activeParamListeners) {
    listener();
  }
}

function coerceValue<T>(raw: string | null, defaultValue: T, parse?: (raw: string) => T): T {
  if (raw === null) return defaultValue;
  if (parse) return parse(raw);
  if (typeof defaultValue === "number") {
    const n = Number(raw);
    return (Number.isFinite(n) ? n : defaultValue) as T;
  }
  if (typeof defaultValue === "boolean") {
    return (raw === "true" || raw === "1") as T;
  }
  return raw as unknown as T;
}

function defaultSerialize<T>(value: T): string {
  return String(value);
}

/**
 * Create a reactive `Signal<T>` synchronized with a URL query parameter (`?key=...`).
 *
 * Works directly with Blokd two-way bindings (`<input bind:value={q} />`, `<input type="checkbox" bind:checked={done} />`)!
 * - **During SSR:** Reads initial value from the request URL search params.
 * - **On Client:** Updates reactive DOM slots immediately and syncs `window.location.search`
 *   cleanly (removing the parameter when equal to `defaultValue`).
 */
export function searchParam<T extends string | number | boolean>(
  key: string,
  defaultValue: T,
  options: SearchParamOptions<T> = {},
): Signal<T> {
  const route = useRoute();
  const getRawParam = (): string | null => {
    if (typeof window !== "undefined" && window.location.protocol !== "about:") {
      return new URLSearchParams(window.location.search).get(key);
    }
    return route.search.get(key);
  };

  const inner = signal<T>(coerceValue(getRawParam(), defaultValue, options.parse));

  if (typeof window !== "undefined") {
    if (!popstateInstalled) {
      popstateInstalled = true;
      window.addEventListener("popstate", () => _notifySearchParamsChanged());
    }
    const syncFromUrl = () => {
      const next = coerceValue(getRawParam(), defaultValue, options.parse);
      inner.set(next);
    };
    activeParamListeners.add(syncFromUrl);
    const owner = _getActiveOwner();
    owner?.signal.addEventListener("abort", () => activeParamListeners.delete(syncFromUrl), {
      once: true,
    });
  }

  function writeUrl(next: T) {
    if (typeof window === "undefined" || window.location.protocol === "about:") return;
    try {
      const url = new URL(window.location.href);
      if (Object.is(next, defaultValue) || next === ("" as unknown as T)) {
        url.searchParams.delete(key);
      } else {
        const serialized = (options.serialize ?? defaultSerialize)(next);
        url.searchParams.set(key, serialized);
      }
      const nextHref = url.pathname + url.search + url.hash;
      const curHref = window.location.pathname + window.location.search + window.location.hash;
      if (nextHref !== curHref) {
        const shouldPush = options.history ? options.history === "push" : options.replace === false;
        if (shouldPush) {
          window.history.pushState(null, "", nextHref);
        } else {
          window.history.replaceState(null, "", nextHref);
        }
      }
    } catch {
      // Ignore synthetic test environments where History API URLs are restricted
    }
  }

  function read(): T {
    return inner();
  }
  read.peek = () => inner.peek();
  read.set = (next: T) => {
    inner.set(next);
    writeUrl(next);
  };
  read.update = (fn: (prev: T) => T) => {
    const next = fn(inner.peek());
    read.set(next);
  };

  return read;
}
