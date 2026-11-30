// @fierst/c7t/router — Nested File-System Router, Template-Literal RouteProps, & Persistent <c7t-outlet>

import {
  _comp,
  _slot,
  _tpl,
  mountComponent,
  provide,
  createContext,
  useContext,
  type ComponentFn,
  type ComponentHandle,
  type View,
} from "@fierst/blokd";

// =============================================================================
// 1. Zero-Codegen Type-Level Route Parameter Inference (`RouteProps<'/projects/[id]'>`)
// =============================================================================
type ExtractSegmentParam<Seg extends string> = Seg extends `[...${infer Rest}]`
  ? { [K in Rest]: string }
  : Seg extends `[${infer Param}]`
    ? { [K in Param]: string }
    : Seg extends `:${infer ColonParam}`
      ? { [K in ColonParam]: string }
      : {};

type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type ExtractRouteParams<Path extends string> = Path extends `${infer Head}/${infer Tail}`
  ? Simplify<ExtractSegmentParam<Head> & ExtractRouteParams<Tail>>
  : Simplify<ExtractSegmentParam<Path>>;

export interface RouteProps<Path extends string = string> {
  params: ExtractRouteParams<Path>;
  search: URLSearchParams;
  pathname: string;
  children?: View;
}

// =============================================================================
// 2. Route Definitions & File-System Path Conventions (`src/routes/**`)
// =============================================================================
export interface RouteModuleEntry {
  /** Route file path relative to routes root (e.g. 'layout.tsx', 'index.tsx', 'projects/[id].tsx') */
  readonly file: string;
  readonly component: ComponentFn<any>;
  readonly load?: () => Promise<{ default: ComponentFn<any> }>;
}

export interface CompiledRoute {
  readonly id: string;
  readonly pattern: string;
  readonly regex: RegExp;
  readonly paramNames: readonly string[];
  readonly score: number;
  readonly layouts: readonly LayoutEntry[];
  readonly page: ComponentFn<any>;
  readonly pageLoad?: () => Promise<{ default: ComponentFn<any> }>;
}

export interface LayoutEntry {
  readonly id: string;
  readonly prefix: string;
  readonly component: ComponentFn<any>;
  readonly load?: () => Promise<{ default: ComponentFn<any> }>;
}

export interface MatchedSegment {
  readonly kind: "layout" | "page";
  readonly id: string;
  readonly instanceKey: string;
  readonly component: ComponentFn<any>;
}

export interface NestedRouteMatch {
  readonly pathname: string;
  readonly search: URLSearchParams;
  readonly params: Record<string, string>;
  readonly stack: readonly MatchedSegment[];
}

export interface C7tRouteInfo {
  pathname: string;
  search: URLSearchParams;
  params: Record<string, string>;
}

export const c7tRouteContext = createContext<C7tRouteInfo>({
  pathname: "/",
  search: new URLSearchParams(),
  params: {},
});

export function useRoute(): C7tRouteInfo {
  return useContext(c7tRouteContext);
}

function normalizeRouteFile(file: string): string {
  return file
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^src\/routes\//, "")
    .replace(/^routes\//, "")
    .replace(/\.(tsx|ts|jsx|js)$/, "");
}

function compilePattern(segments: readonly string[]): {
  pattern: string;
  regex: RegExp;
  paramNames: string[];
  score: number;
} {
  if (segments.length === 0) {
    return { pattern: "/", regex: /^\/$/, paramNames: [], score: 1000 };
  }
  const paramNames: string[] = [];
  let score = 0;
  const regexParts: string[] = [];
  const patternParts: string[] = [];

  for (const seg of segments) {
    const catchAll = /^\[\.\.\.([A-Za-z_]\w*)\]$/.exec(seg);
    if (catchAll) {
      paramNames.push(catchAll[1]);
      regexParts.push("(.*)");
      patternParts.push(`*`);
      score += 1;
      continue;
    }
    const dynamic = /^\[([A-Za-z_]\w*)\]$/.exec(seg) ?? /^:([A-Za-z_]\w*)$/.exec(seg);
    if (dynamic) {
      paramNames.push(dynamic[1]);
      regexParts.push("([^/]+)");
      patternParts.push(`:${dynamic[1]}`);
      score += 10;
      continue;
    }
    const escaped = seg.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    regexParts.push(escaped);
    patternParts.push(seg);
    score += 100;
  }

  return {
    pattern: "/" + patternParts.join("/"),
    regex: new RegExp(`^/${regexParts.join("/")}/?$`),
    paramNames,
    score,
  };
}

function isGroupSegment(seg: string): boolean {
  return /^\([^/]+\)$/.test(seg);
}

/**
 * Compile a list of route module entries (`layout.tsx`, `(group)/layout.tsx`, `index.tsx`, `projects/[id].tsx`, `[...all].tsx`)
 * into a specificity-ordered nested route table.
 */
export function buildRoutes(entries: readonly RouteModuleEntry[]): CompiledRoute[] {
  const layoutMap = new Map<string, LayoutEntry>();
  const pageEntries: {
    cleanPath: string;
    dirParts: string[];
    routeSegments: string[];
    entry: RouteModuleEntry;
  }[] = [];

  for (const entry of entries) {
    const clean = normalizeRouteFile(entry.file);
    const parts = clean.split("/").filter(Boolean);
    const base = parts.at(-1) ?? "";
    const dirParts = parts.slice(0, -1);

    if (base === "layout" || base === "_layout") {
      const prefix = dirParts.length === 0 ? "/" : "/" + dirParts.join("/");
      layoutMap.set(prefix, {
        id: `layout:${prefix}`,
        prefix,
        component: entry.component,
        load: entry.load,
      });
      continue;
    }

    const rawSegments = base === "index" ? dirParts : [...dirParts, base];
    const routeSegments = rawSegments.filter((seg) => !isGroupSegment(seg));
    pageEntries.push({ cleanPath: clean, dirParts, routeSegments, entry });
  }

  const seenStaticOrShapePatterns = new Map<string, string>();

  const compiled: CompiledRoute[] = pageEntries.map(
    ({ cleanPath, dirParts, routeSegments, entry }) => {
      const { pattern, regex, paramNames, score } = compilePattern(routeSegments);

      const canonicalShape = routeSegments
        .map((s) =>
          s.startsWith("[...") ? "*" : s.startsWith("[") || s.startsWith(":") ? ":param" : s,
        )
        .join("/");
      const conflictFile = seenStaticOrShapePatterns.get(canonicalShape);
      if (conflictFile !== undefined) {
        throw new Error(
          `[c7t] Ambiguous duplicate route pattern "${pattern}" defined by both "${conflictFile}" and "${entry.file}".`,
        );
      }
      seenStaticOrShapePatterns.set(canonicalShape, entry.file);

      // Collect ancestor layouts from root ('/') down to deepest directory (including `(group)` folders!)
      const layouts: LayoutEntry[] = [];
      const rootLayout = layoutMap.get("/");
      if (rootLayout) layouts.push(rootLayout);
      let accum = "";
      for (const part of dirParts) {
        accum += "/" + part;
        const l = layoutMap.get(accum);
        if (l) layouts.push(l);
      }

      return {
        id: `page:${cleanPath}`,
        pattern,
        regex,
        paramNames,
        score,
        layouts,
        page: entry.component,
        pageLoad: entry.load,
      };
    },
  );

  compiled.sort((a, b) => b.score - a.score || a.pattern.localeCompare(b.pattern));
  return compiled;
}

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function matchNestedRoutes(
  routes: readonly CompiledRoute[],
  urlStr: string,
): NestedRouteMatch | null {
  const parsed = new URL(urlStr, "http://c7t.local");
  const pathname = parsed.pathname || "/";

  for (const route of routes) {
    const m = pathname.match(route.regex);
    if (!m) continue;

    const params: Record<string, string> = {};
    for (let i = 0; i < route.paramNames.length; i++) {
      params[route.paramNames[i]] = decodeParam(m[i + 1] ?? "");
    }

    const stack: MatchedSegment[] = [
      ...route.layouts.map((l) => ({
        kind: "layout" as const,
        id: l.id,
        instanceKey: l.id,
        component: l.component,
      })),
      {
        kind: "page" as const,
        id: route.id,
        instanceKey: `${route.id}::${pathname}${parsed.search}`,
        component: route.page,
      },
    ];

    return {
      pathname,
      search: parsed.searchParams,
      params,
      stack,
    };
  }

  return null;
}

// =============================================================================
// 3. `<Outlet>` Route Boundary Component (`__blokdBoundary`)
// =============================================================================
const outletSsrTpl = _tpl("<c7t-outlet data-blokd-a0><!--blokd:1--></c7t-outlet>", [
  { kind: "attr", name: "data-c7t-depth", path: [0] },
  { kind: "node", path: [0, 0] },
]);

const outletClaimTpl = _tpl("<c7t-outlet data-blokd-a0></c7t-outlet>", [
  { kind: "attr", name: "data-c7t-depth", path: [0] },
]);

export function Outlet(props: { depth: number; children?: View }): View {
  // On SSR or fresh full-branch client mount, render children inside `<c7t-outlet>`.
  // On lazy revival of an ancestor layout (`props.children === undefined` via `__blokdBoundary`),
  // claim `<c7t-outlet>` with 0 child bindings so SSR child route DOM remains untouched!
  if (props.children !== undefined) {
    return _slot(outletSsrTpl, [String(props.depth), props.children]);
  }
  return _slot(outletClaimTpl, [String(props.depth)]);
}
(Outlet as any).__blokdBoundary = true;
(Outlet as any).__blokdOwnerSrc = "@fierst/c7t/router#Outlet";

function RouteContextBridge(props: { info: C7tRouteInfo; children: View }): View {
  provide(c7tRouteContext, props.info);
  return props.children;
}

/** Build the nested SSR or client VDOM tree from `depth` downward. */
export function buildMatchedRouteView(match: NestedRouteMatch, startDepth = 0): View {
  function buildAt(depth: number): View {
    const seg = match.stack[depth];
    if (!seg) return null;
    const isLast = depth === match.stack.length - 1;
    const routeProps = {
      params: match.params,
      search: match.search,
      pathname: match.pathname,
      ...(isLast
        ? {}
        : {
            children: _comp(Outlet, {
              depth,
              children: buildAt(depth + 1),
            }),
          }),
    };
    return _comp(seg.component, routeProps, seg.instanceKey);
  }

  const info: C7tRouteInfo = {
    pathname: match.pathname,
    search: match.search,
    params: match.params,
  };
  return _comp(RouteContextBridge, { info, children: buildAt(startDepth) });
}

// =============================================================================
// 4. Client Persistent Nested Navigation Controller (`navigate` & `installRouter`)
// =============================================================================
let activeNavigator:
  | ((to: string, opts?: { replace?: boolean; transition?: boolean }) => Promise<void>)
  | null = null;

export async function navigate(
  to: string,
  opts: { replace?: boolean; transition?: boolean } = {},
): Promise<void> {
  if (activeNavigator) {
    await activeNavigator(to, opts);
    return;
  }
  if (typeof window !== "undefined") {
    if (opts.replace) window.location.replace(to);
    else window.location.assign(to);
  }
}

export interface ClientRouterOptions {
  routes: readonly CompiledRoute[];
  rootElement?: Element;
  initialUrl?: string;
  transitions?: boolean;
  wakeIsland?: (island: Element) => Promise<boolean>;
}

/**
 * Install client-side nested layout navigation.
 * Keeps unchanged parent layouts (`RootLayout`) mounted with local `let` & `Context` state intact,
 * while tearing down outgoing child route generators (`finally` + `AbortSignal`) and mounting the new leaf.
 */
export function installClientRouter(options: ClientRouterOptions): () => void {
  const { routes, transitions = true } = options;
  const rootEl =
    options.rootElement ??
    (typeof document !== "undefined" ? (document.getElementById("app") ?? document.body) : null);
  if (!rootEl) return () => {};

  const initialUrl =
    options.initialUrl ??
    (typeof window !== "undefined" ? window.location.pathname + window.location.search : "/");

  let currentMatch = matchNestedRoutes(routes, initialUrl);
  const dynamicHandles = new Map<number, ComponentHandle>();
  const ac = new AbortController();

  function disposeFromDepth(depth: number) {
    for (const [d, handle] of Array.from(dynamicHandles.entries())) {
      if (d >= depth) {
        dynamicHandles.delete(d);
        handle.dispose();
      }
    }
  }

  async function applyNavigation(nextUrl: string, useTransition: boolean) {
    const nextMatch = matchNestedRoutes(routes, nextUrl);
    if (!nextMatch) return;

    // Find first depth where route segment identity diverges
    let divergeDepth = 0;
    if (currentMatch) {
      const minLen = Math.min(currentMatch.stack.length, nextMatch.stack.length);
      while (
        divergeDepth < minLen &&
        currentMatch.stack[divergeDepth].instanceKey === nextMatch.stack[divergeDepth].instanceKey
      ) {
        divergeDepth++;
      }
      // Identical route & URL: nothing to remount
      if (divergeDepth === currentMatch.stack.length && divergeDepth === nextMatch.stack.length) {
        return;
      }
    }

    // If keeping an outer SSR layout that hasn't revived yet, wake it first so its Context is live!
    if (divergeDepth > 0) {
      const outletEl = rootEl!.querySelector(`c7t-outlet[data-c7t-depth="${divergeDepth - 1}"]`);
      const dormantAncestor = outletEl?.closest?.("[data-blokd-src]") as any;
      if (dormantAncestor && !dormantAncestor.__blokdCtx && options.wakeIsland) {
        await options.wakeIsland(dormantAncestor);
      }
    }

    const commit = () => {
      disposeFromDepth(divergeDepth);

      const container: Element | null =
        divergeDepth === 0
          ? rootEl
          : rootEl!.querySelector(`c7t-outlet[data-c7t-depth="${divergeDepth - 1}"]`);

      if (!container) return;

      const ancestorIsland = container.closest?.("[data-blokd-src]") as any;
      const parentCtx: Record<symbol, any> | null = ancestorIsland?.__blokdCtx ?? null;

      container.innerHTML = "";
      const subView = buildMatchedRouteView(nextMatch, divergeDepth);
      const handle = mountComponent(
        () => subView,
        {},
        container,
        null,
        undefined,
        undefined,
        nextMatch.stack[divergeDepth].instanceKey,
        parentCtx,
      );
      dynamicHandles.set(divergeDepth, handle);
      currentMatch = nextMatch;
    };

    if (
      useTransition &&
      typeof document !== "undefined" &&
      typeof (document as any).startViewTransition === "function"
    ) {
      await (document as any).startViewTransition(commit).finished.catch(() => {});
    } else {
      commit();
    }
  }

  activeNavigator = async (to, navOpts = {}) => {
    if (typeof window !== "undefined") {
      const parsed = new URL(to, window.location.origin);
      const nextUrl = parsed.pathname + parsed.search;
      if (
        window.location.pathname + window.location.search !== nextUrl &&
        window.location.protocol !== "about:"
      ) {
        try {
          if (navOpts.replace) window.history.replaceState(null, "", nextUrl);
          else window.history.pushState(null, "", nextUrl);
        } catch {
          // Ignore History API security restrictions in synthetic/iframe test documents
        }
      }
      await applyNavigation(nextUrl, navOpts.transition ?? transitions);
    }
  };

  if (typeof window !== "undefined") {
    const onPop = () => {
      void applyNavigation(window.location.pathname + window.location.search, transitions);
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target || a.hasAttribute("download") || a.hasAttribute("data-c7t-reload")) return;
      const href = a.getAttribute("href");
      if (!href || !href.startsWith("/") || href.startsWith("//")) return;
      if (!matchNestedRoutes(routes, href)) return;
      e.preventDefault();
      void activeNavigator!(href, { transition: transitions });
    };

    window.addEventListener("popstate", onPop, { signal: ac.signal });
    rootEl.ownerDocument.addEventListener("click", onClick, { signal: ac.signal });
  }

  return () => {
    ac.abort();
    disposeFromDepth(0);
    activeNavigator = null;
  };
}
