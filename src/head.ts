// @fierst/c7t — Isomorphic Inline `<head>` Metadata (`head({ title, description, canonical, meta })`)

export interface HeadConfig {
  /** Sets `<title>` on SSR and `document.title` on client navigation */
  title?: string;
  /** Shorthand for `<meta name="description" content="...">` */
  description?: string;
  /** Canonical URL `<link rel="canonical" href="...">` */
  canonical?: string;
  /**
   * Key-value `<meta>` tags.
   * Keys starting with `og:`, `article:`, `book:`, `profile:`, `music:`, or `video:` emit `property="..."`;
   * all other keys (e.g. `twitter:card`, `theme-color`, `robots`) emit `name="..."`.
   * Passing `null` or `undefined` removes a previously set tag.
   */
  meta?: Record<string, string | null | undefined>;
}

export interface CollectedHeadState {
  title?: string;
  canonical?: string;
  meta: Map<string, { attr: "name" | "property"; content: string }>;
}

type ServerHeadHook = (config: HeadConfig) => boolean;

let serverHeadHook: ServerHeadHook | null = null;

/** @internal Installed by `@fierst/c7t/server` to capture `head()` calls per SSR request via AsyncLocalStorage. */
export function _setServerHeadHook(hook: ServerHeadHook | null): void {
  serverHeadHook = hook;
}

const PROPERTY_PREFIXES = ["og:", "article:", "book:", "profile:", "music:", "video:"];

export function metaAttrKind(key: string): "name" | "property" {
  return PROPERTY_PREFIXES.some((p) => key.startsWith(p)) ? "property" : "name";
}

export function applyHeadToState(state: CollectedHeadState, config: HeadConfig): void {
  if (config.title !== undefined) {
    state.title = config.title;
  }
  if (config.canonical !== undefined) {
    state.canonical = config.canonical;
  }
  if (config.description !== undefined) {
    state.meta.set("description", { attr: "name", content: config.description });
  }
  if (config.meta) {
    for (const [key, val] of Object.entries(config.meta)) {
      if (val === null || val === undefined) {
        state.meta.delete(key);
      } else {
        state.meta.set(key, { attr: metaAttrKind(key), content: val });
      }
    }
  }
}

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderCollectedHeadTags(state: CollectedHeadState): string {
  const parts: string[] = [];
  for (const [key, { attr, content }] of state.meta.entries()) {
    parts.push(`<meta ${attr}="${escapeHtmlAttr(key)}" content="${escapeHtmlAttr(content)}" />`);
  }
  if (state.canonical) {
    parts.push(`<link rel="canonical" href="${escapeHtmlAttr(state.canonical)}" />`);
  }
  return parts.join("");
}

function upsertClientMeta(key: string, val: string | null | undefined): void {
  const attr = metaAttrKind(key);
  const selector = `meta[${attr}=${JSON.stringify(key)}]`;
  const existing = document.head.querySelector<HTMLMetaElement>(selector);
  if (val === null || val === undefined) {
    existing?.remove();
    return;
  }
  if (existing) {
    if (existing.content !== val) existing.content = val;
    return;
  }
  const meta = document.createElement("meta");
  meta.setAttribute(attr, key);
  meta.content = val;
  document.head.appendChild(meta);
}

/**
 * Set page `<title>`, `<meta>`, and `<link rel="canonical">` inline inside any layout or route generator.
 * - **During SSR:** Merges outer-to-inner across matched layouts and routes into `<head>`.
 * - **On Client Navigation:** Updates `document.title` and `<head>` tags in place.
 */
export function head(config: HeadConfig): void {
  if (serverHeadHook?.(config)) {
    return;
  }
  if (typeof document === "undefined") return;

  if (config.title !== undefined && document.title !== config.title) {
    document.title = config.title;
  }
  if (config.description !== undefined) {
    upsertClientMeta("description", config.description);
  }
  if (config.canonical !== undefined) {
    let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!link) {
      link = document.createElement("link");
      link.rel = "canonical";
      document.head.appendChild(link);
    }
    if (link.href !== config.canonical) {
      link.setAttribute("href", config.canonical);
    }
  }
  if (config.meta) {
    for (const [k, v] of Object.entries(config.meta)) {
      upsertClientMeta(k, v);
    }
  }
}
