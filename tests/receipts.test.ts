import { describe, expect, it, vi } from "vite-plus/test";
import { createReceiptCollector, createReceiptDecoder } from "../src/receipts.ts";

describe("Hierarchical State Receipts ($ref deduplication & memoization)", () => {
  it("deduplicates repeated objects across multiple islands via $ref pool and preserves reference identity", () => {
    const collector = createReceiptCollector();
    const sharedUser = { id: "u-1", name: "Ada Lovelace", roles: ["admin", "editor"] };

    const r0 = collector.record({
      steps: [{ id: "auth#user", value: sharedUser }],
    });
    const r1 = collector.record({
      steps: [{ id: "auth#user", value: { ...sharedUser } }],
    });

    const snapshot = collector.getSnapshot();
    expect(r0).toBe("r0");
    expect(r1).toBe("r1");
    // Stored only ONCE in the shared pool!
    expect(snapshot.p).toHaveLength(1);
    expect(snapshot.r.r0.s[0]).toEqual({ i: "auth#user", v: { $ref: 0 } });
    expect(snapshot.r.r1.s[0]).toEqual({ i: "auth#user", v: { $ref: 0 } });

    const decode = createReceiptDecoder(() => snapshot);
    const fakeEl0 = { getAttribute: (k: string) => (k === "data-blokd-rid" ? "r0" : null) } as any;
    const fakeEl1 = { getAttribute: (k: string) => (k === "data-blokd-rid" ? "r1" : null) } as any;

    const decoded0 = decode(fakeEl0)!;
    const decoded1 = decode(fakeEl1)!;
    expect(decoded0.steps[0].value).toEqual(sharedUser);
    // Exact same decoded object reference in memory!
    expect(decoded0.steps[0].value).toBe(decoded1.steps[0].value);
  });

  it("round-trips Date, URLSearchParams, undefined, skipYields, and reserved keys ($ref)", () => {
    const collector = createReceiptCollector();
    const payload = {
      when: new Date("2026-11-29T12:00:00.000Z"),
      query: new URLSearchParams("filter=open&sort=asc"),
      optional: undefined,
      $ref: "literal-dollar-ref-key",
    };

    const rid = collector.record({
      steps: [{ id: "complex", value: payload }],
      skipYields: 2,
    });
    const snapshot = collector.getSnapshot();
    const decode = createReceiptDecoder(() => snapshot);
    const el = { getAttribute: (k: string) => (k === "data-blokd-rid" ? rid : null) } as any;

    const restored = decode(el)!;
    expect(restored.skipYields).toBe(2);
    const val = restored.steps[0].value as typeof payload;
    expect(val.when).toBeInstanceOf(Date);
    expect(val.when.toISOString()).toBe("2026-11-29T12:00:00.000Z");
    expect(val.query).toBeInstanceOf(URLSearchParams);
    expect(val.query.get("filter")).toBe("open");
    expect(val.optional).toBeUndefined();
    expect(val.$ref).toBe("literal-dollar-ref-key");
  });

  it("memoizes identical (id, args) calls within a single SSR request", async () => {
    const collector = createReceiptCollector();
    const query = vi.fn(async (opts: { b: number; a: number }) => ({ sum: opts.a + opts.b }));

    const [first, second] = await Promise.all([
      collector.memoize!("math#sum", [{ a: 1, b: 2 }], () => query({ a: 1, b: 2 })),
      collector.memoize!("math#sum", [{ b: 2, a: 1 }], () => query({ b: 2, a: 1 })),
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ sum: 3 });
    expect(second).toEqual({ sum: 3 });
  });
});
