// @fierst/c7t — Hierarchical State Receipts ($ref Deduplication, Request Memoization, & 0-Tick Revival)

import {
  _setReceiptResolver,
  _setStepCacheResolver,
  type ClaimReceipt,
  type RecordedStepResult,
} from "@fierst/blokd";
import type { ReceiptCollector } from "@fierst/blokd/ssr";

export interface EncodedReceiptStore {
  /** Shared value pool referenced by `{ "$ref": index }` pointers */
  p: EncodedValue[];
  /** Receipt table keyed by island receipt ID (`r0`, `r1`, ...) */
  r: Record<string, EncodedReceiptEntry>;
}

export interface EncodedReceiptEntry {
  s: EncodedStep[];
  y?: number;
}

export type EncodedStep = { i: string; v: EncodedValue } | { i: string; e: EncodedValue };

export type EncodedValue =
  | null
  | boolean
  | number
  | string
  | { $undef: 1 }
  | { $date: string }
  | { $query: string }
  | { $ref: number }
  | EncodedValue[]
  | { [key: string]: EncodedValue };

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const DEFAULT_MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const receiptEncoder = new TextEncoder();

export interface CreateReceiptCollectorOptions {
  /** Maximum UTF-8 byte size for serialized receipt scripts (default: 2 MiB). */
  maxBytes?: number;
}

function nonceAttr(nonce?: string): string {
  if (nonce === undefined) return "";
  const escaped = nonce.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return ` nonce="${escaped}"`;
}

function stableArgsKey(args: readonly unknown[]): string {
  try {
    return JSON.stringify(args, (_k, val) => {
      if (val && typeof val === "object" && !Array.isArray(val) && !(val instanceof Date)) {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(val as Record<string, unknown>).sort()) {
          sorted[key] = (val as Record<string, unknown>)[key];
        }
        return sorted;
      }
      return val;
    });
  } catch {
    return String(Math.random());
  }
}

const RESERVED_KEYS = new Set(["$undef", "$date", "$query", "$ref"]);

/**
 * Create a per-request SSR ReceiptCollector that:
 * 1. Memoizes identical `(id, args)` step executions across the SSR component tree.
 * 2. Deduplicates repeated objects/arrays across components into a compact `$ref` pool.
 * 3. Emits both initial shell `<script>` and out-of-order streaming `<script>` receipt chunks.
 */
export function createReceiptCollector(
  options: CreateReceiptCollectorOptions = {},
): ReceiptCollector & {
  getSnapshot(): EncodedReceiptStore;
} {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RECEIPT_BYTES;
  let nextReceiptNum = 0;
  const pool: EncodedValue[] = [];
  let flushedPoolCursor = 0;
  const objToPoolIdx = new Map<object, number>();
  const jsonToPoolIdx = new Map<string, number>();
  const receipts: Record<string, EncodedReceiptEntry> = {};
  const flushedReceipts = new Set<string>();
  const memoCache = new Map<string, unknown>();

  function assertSizeWithinLimit(serializedPayload: string): void {
    const bytes = receiptEncoder.encode(serializedPayload).byteLength;
    if (bytes > maxBytes) {
      throw new RangeError(
        `[c7t receipts] State Receipt payload (${bytes} bytes) exceeded maxBytes (${maxBytes}). Paginate data or omit oversized payloads from initial SSR.`,
      );
    }
  }

  function encodeRaw(
    val: unknown,
    topLevelStep = false,
    ancestors = new Set<object>(),
    path = "$",
    allowErrorInstance = false,
  ): EncodedValue {
    if (val === undefined) return { $undef: 1 };
    if (val === null || typeof val === "boolean" || typeof val === "string") return val;
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (typeof val === "bigint" || typeof val === "symbol" || typeof val === "function") {
      throw new TypeError(
        `[c7t receipts] Unsupported type "${typeof val}" in State Receipt at "${path}".`,
      );
    }
    if (val instanceof Date) return { $date: val.toISOString() };
    if (val instanceof URLSearchParams) return { $query: val.toString() };

    if (typeof val === "object") {
      if (ancestors.has(val)) {
        throw new TypeError(`[c7t receipts] Cannot serialize cyclic value at "${path}".`);
      }

      const existingIdx = objToPoolIdx.get(val);
      if (existingIdx !== undefined) {
        return { $ref: existingIdx };
      }

      const isArr = Array.isArray(val);
      if (!isArr) {
        const proto = Object.getPrototypeOf(val);
        if (proto !== null && proto !== Object.prototype) {
          if (allowErrorInstance && val instanceof Error) {
            return {
              name: val.name,
              message: val.message,
            };
          }
          const ctorName =
            (proto as { constructor?: { name?: string } })?.constructor?.name || "Object";
          throw new TypeError(
            `[c7t receipts] Unsupported class instance "${ctorName}" in State Receipt at "${path}". Serialize plain data only.`,
          );
        }
      }

      ancestors.add(val);
      let encoded: EncodedValue;
      try {
        if (isArr) {
          encoded = val.map((item, idx) =>
            encodeRaw(item, false, ancestors, `${path}[${idx}]`, allowErrorInstance),
          );
        } else {
          const out: Record<string, EncodedValue> = {};
          for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
            const safeKey = RESERVED_KEYS.has(k) ? `$lit:${k}` : k;
            out[safeKey] = encodeRaw(v, false, ancestors, `${path}.${k}`, allowErrorInstance);
          }
          encoded = out;
        }
      } finally {
        ancestors.delete(val);
      }

      // Deduplicate top-level step payloads and repeated structural values in the pool
      const serialized = JSON.stringify(encoded);
      const structuralMatch = jsonToPoolIdx.get(serialized);
      if (structuralMatch !== undefined) {
        objToPoolIdx.set(val, structuralMatch);
        return { $ref: structuralMatch };
      }

      if (topLevelStep || serialized.length >= 32) {
        const idx = pool.length;
        pool.push(encoded);
        objToPoolIdx.set(val, idx);
        jsonToPoolIdx.set(serialized, idx);
        return { $ref: idx };
      }

      return encoded;
    }

    return null;
  }

  function encodeEntry(entry: ClaimReceipt): EncodedReceiptEntry {
    const s: EncodedStep[] = entry.steps.map((step) => {
      if ("error" in step && step.error !== undefined) {
        return { i: step.id, e: encodeRaw(step.error, false, new Set(), `$.${step.id}`, true) };
      }
      return { i: step.id, v: encodeRaw(step.value, true, new Set(), `$.${step.id}`, false) };
    });
    return entry.skipYields ? { s, y: entry.skipYields } : { s };
  }

  return {
    record(entry: ClaimReceipt): string {
      const rid = `r${nextReceiptNum++}`;
      receipts[rid] = encodeEntry(entry);
      return rid;
    },

    memoize<T>(id: string, args: readonly unknown[], run: () => T | Promise<T>): T | Promise<T> {
      const key = `${id}::${stableArgsKey(args)}`;
      if (memoCache.has(key)) {
        return memoCache.get(key) as T | Promise<T>;
      }
      const res = run();
      if (res && typeof (res as PromiseLike<T>).then === "function") {
        const tracked = Promise.resolve(res).catch((err) => {
          memoCache.delete(key);
          throw err;
        });
        memoCache.set(key, tracked);
        return tracked;
      }
      memoCache.set(key, res);
      return res;
    },

    emitInitialScript(nonce?: string): string {
      const initialR: Record<string, EncodedReceiptEntry> = {};
      let count = 0;
      for (const [rid, entry] of Object.entries(receipts)) {
        initialR[rid] = entry;
        flushedReceipts.add(rid);
        count++;
      }
      const initialPool = pool.slice(0);
      flushedPoolCursor = pool.length;
      if (count === 0 && initialPool.length === 0) return "";
      const payload: EncodedReceiptStore = { p: initialPool, r: initialR };
      const encodedPayload = escapeScriptJson(payload);
      assertSizeWithinLimit(encodedPayload);
      return `<script id="__C7T_RECEIPTS__"${nonceAttr(nonce)}>window.__C7T_R=${encodedPayload};</script>`;
    },

    emitStreamScript(rid: string, entry: ClaimReceipt, nonce?: string): string {
      if (!(rid in receipts)) {
        receipts[rid] = encodeEntry(entry);
      }
      const encodedEntry = receipts[rid];
      flushedReceipts.add(rid);
      const newPoolSlice = pool.slice(flushedPoolCursor);
      const startIdx = flushedPoolCursor;
      flushedPoolCursor = pool.length;

      let poolAssignJs = "";
      for (let i = 0; i < newPoolSlice.length; i++) {
        poolAssignJs += `s.p[${startIdx + i}]=${escapeScriptJson(newPoolSlice[i])};`;
      }
      const serializedEntry = escapeScriptJson(encodedEntry);
      assertSizeWithinLimit(poolAssignJs + serializedEntry);
      return (
        `<script${nonceAttr(nonce)}>(function(w){` +
        `var s=w.__C7T_R||(w.__C7T_R={p:[],r:{}});` +
        `${poolAssignJs}` +
        `s.r[${escapeScriptJson(rid)}]=${serializedEntry};` +
        `var c=document.currentScript;if(c)c.remove();` +
        `})(window)</script>`
      );
    },

    getSnapshot(): EncodedReceiptStore {
      return { p: [...pool], r: { ...receipts } };
    },
  };
}

/**
 * Decode an `EncodedReceiptStore` entry synchronously in 0 microtasks.
 * Preserves shared reference identity across `$ref` pool pointers!
 */
export function createReceiptDecoder(getStore?: () => EncodedReceiptStore | undefined) {
  const decodedPool = new Map<number, unknown>();

  function resolveStore(): EncodedReceiptStore | undefined {
    if (getStore) return getStore();
    if (typeof window !== "undefined")
      return (window as any).__C7T_R as EncodedReceiptStore | undefined;
    return undefined;
  }

  const MALFORMED_RECEIPT = Symbol("c7t.malformedReceipt");

  function decodeVal(
    val: EncodedValue,
    pool: EncodedValue[],
    visitingRefs = new Set<number>(),
  ): unknown {
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map((item) => decodeVal(item, pool, visitingRefs));

    if ("$undef" in val && val.$undef === 1 && Object.keys(val).length === 1) return undefined;
    if ("$date" in val && typeof val.$date === "string" && Object.keys(val).length === 1) {
      return new Date(val.$date);
    }
    if ("$query" in val && typeof val.$query === "string" && Object.keys(val).length === 1) {
      return new URLSearchParams(val.$query);
    }
    if ("$ref" in val && typeof val.$ref === "number" && Object.keys(val).length === 1) {
      const idx = val.$ref;
      if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length || visitingRefs.has(idx)) {
        throw MALFORMED_RECEIPT;
      }
      if (decodedPool.has(idx)) return decodedPool.get(idx);
      visitingRefs.add(idx);
      try {
        const decoded = decodeVal(pool[idx], pool, visitingRefs);
        decodedPool.set(idx, decoded);
        return decoded;
      } finally {
        visitingRefs.delete(idx);
      }
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      const realKey = k.startsWith("$lit:") ? k.slice(5) : k;
      out[realKey] = decodeVal(v, pool, visitingRefs);
    }
    return out;
  }

  return function resolveIslandReceipt(el: Element): ClaimReceipt | undefined {
    const rid = el.getAttribute("data-blokd-rid");
    if (!rid) return undefined;
    const store = resolveStore();
    if (
      !store ||
      typeof store !== "object" ||
      !Array.isArray(store.p) ||
      !store.r ||
      typeof store.r !== "object" ||
      !(rid in store.r)
    ) {
      return undefined;
    }
    const rawEntry = store.r[rid];
    delete store.r[rid];
    if (!rawEntry || typeof rawEntry !== "object" || !Array.isArray(rawEntry.s)) {
      return undefined;
    }

    try {
      const steps: RecordedStepResult[] = [];
      for (const s of rawEntry.s) {
        if (!s || typeof s !== "object" || typeof s.i !== "string") {
          return undefined;
        }
        if ("e" in s) {
          steps.push({ id: s.i, error: decodeVal(s.e, store.p) });
        } else {
          steps.push({ id: s.i, value: decodeVal(s.v, store.p) });
        }
      }
      return rawEntry.y ? { steps, skipYields: rawEntry.y } : { steps };
    } catch {
      return undefined;
    }
  };
}

/** Install the global 0-tick receipt resolver into `@fierst/blokd` on the client. */
export function installReceiptResolver(
  getStore?: () => EncodedReceiptStore | undefined,
): () => void {
  const resolver = createReceiptDecoder(getStore);
  _setReceiptResolver(resolver);
  return () => _setReceiptResolver(null);
}

/**
 * Decode all recorded steps inside a static `__c7t.json` sidecar store and activate
 * synchronous 0-tick step resolution while `fn()` mounts a prerendered SSG route on the client.
 */
export function runWithStaticReceiptSidecar<R>(
  store: EncodedReceiptStore | null | undefined,
  fn: () => R,
): R {
  if (!store || !store.r || Object.keys(store.r).length === 0) {
    return fn();
  }
  const clone: EncodedReceiptStore = { p: store.p, r: { ...store.r } };
  const decoder = createReceiptDecoder(() => clone);
  const queuesByStepId = new Map<string, RecordedStepResult[]>();

  for (const rid of Object.keys(clone.r)) {
    const fakeEl = {
      getAttribute: (attr: string) => (attr === "data-blokd-rid" ? rid : null),
    } as unknown as Element;
    const decoded = decoder(fakeEl);
    if (!decoded) continue;
    for (const step of decoded.steps) {
      let q = queuesByStepId.get(step.id);
      if (!q) {
        q = [];
        queuesByStepId.set(step.id, q);
      }
      q.push(step);
    }
  }

  _setStepCacheResolver((id) => {
    const q = queuesByStepId.get(id);
    if (!q || q.length === 0) return undefined;
    const step = q.shift()!;
    if ("error" in step && step.error !== undefined) {
      return { hit: true, error: step.error };
    }
    return { hit: true, value: step.value };
  });

  try {
    return fn();
  } finally {
    _setStepCacheResolver(null);
  }
}
