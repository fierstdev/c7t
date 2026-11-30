// @fierst/c7t/vite — Oxc Compiler Transform (Colocated `server()` + `*.server.ts` + Dead-Import Stripping) & Vite+ Plugin

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync, visitorKeys, type Node, type Program } from "oxc-parser";
import blokd, { type BlokdPluginOptions } from "@fierst/blokd/vite";

export interface CompileC7tOptions {
  /** Module path relative to project root (e.g. '/src/routes/projects/[id].tsx') */
  moduleUrl: string;
  /** True when compiling for SSR / Node / Edge server; false when compiling for Browser */
  ssr: boolean;
  /** Hash RPC IDs with SHA-256 instead of readable paths (default: true in production builds) */
  hashIds?: boolean;
}

export interface DiscoveredRpc {
  readonly name: string;
  readonly id: string;
  readonly isStream: boolean;
}

export interface CompileC7tResult {
  readonly code: string;
  readonly rpcs: readonly DiscoveredRpc[];
}

export function computeRpcId(
  moduleUrl: string,
  exportName: string,
  index: number,
  hashIds = false,
): string {
  const norm = moduleUrl.replace(/\\/g, "/");
  const raw = `${norm}#${exportName}`;
  if (!hashIds) return raw;
  const digest = createHash("sha256").update(`${raw}#${index}`).digest("hex").slice(0, 12);
  return `c7t_${digest}`;
}

function isServerModulePath(cleanId: string): boolean {
  return /\.server\.(ts|tsx|js|jsx|mts|mjs)$/.test(cleanId);
}

function parseProgram(code: string, filename: string): Program {
  const lang = filename.endsWith(".tsx")
    ? "tsx"
    : filename.endsWith(".jsx")
      ? "jsx"
      : filename.endsWith(".ts") || filename.endsWith(".mts")
        ? "ts"
        : "js";
  const parsed = parseSync(filename, code, { lang });
  if (parsed.errors.length > 0) {
    throw new SyntaxError(parsed.errors[0].codeframe ?? parsed.errors[0].message);
  }
  return parsed.program;
}

function unwrapExpr(node: Node | null | undefined): Node | null {
  let cur = node ?? null;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression")
  ) {
    cur = (cur as any).expression ?? null;
  }
  return cur;
}

function isGeneratorFnNode(node: Node | null | undefined): boolean {
  const target = unwrapExpr(node);
  if (!target) return false;
  return (
    (target.type === "FunctionExpression" || target.type === "FunctionDeclaration") &&
    Boolean((target as any).generator)
  );
}

interface TextEdit {
  start: number;
  end: number;
  replacement: string;
}

function applyEdits(source: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return source;
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) continue;
    out += source.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  out += source.slice(cursor);
  return out;
}

/**
 * Compile a `*.server.ts` module or a `.tsx`/`.ts` module containing colocated `server(...)` calls.
 * Returns `null` if no transformation is required.
 */
export function compileC7tModule(
  code: string,
  options: CompileC7tOptions,
): CompileC7tResult | null {
  const cleanUrl = options.moduleUrl.split("?")[0].replace(/\\/g, "/");
  const isServerFile = isServerModulePath(cleanUrl);
  const hashIds = options.hashIds ?? false;

  if (
    !isServerFile &&
    !code.includes("server") &&
    !code.includes("@fierst/c7t/server") &&
    !code.includes("prerender")
  ) {
    return null;
  }

  const program = parseProgram(code, cleanUrl);

  // ---------------------------------------------------------------------------
  // Path A: Dedicated `*.server.ts` Module Boundary
  // ---------------------------------------------------------------------------
  if (isServerFile) {
    const rpcs: DiscoveredRpc[] = [];
    const serverEdits: TextEdit[] = [];
    const serverFooterRegistrations: string[] = [];

    // Find any local alias for `server` imported from `@fierst/c7t` or `@fierst/c7t/server`
    const serverHelperLocals = new Set<string>();
    for (const stmt of program.body) {
      if (stmt.type !== "ImportDeclaration") continue;
      const src = stmt.source.value;
      if (src === "@fierst/c7t" || src === "@fierst/c7t/server") {
        for (const spec of stmt.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "server"
          ) {
            serverHelperLocals.add(spec.local.name);
          }
        }
      }
    }

    let idx = 0;
    for (const stmt of program.body) {
      if (stmt.type !== "ExportNamedDeclaration" || stmt.exportKind === "type") continue;
      const decl = stmt.declaration;

      // 1. `export async function getTasks(...) { ... }` or `export async function* importCsv(...) { ... }`
      if (decl?.type === "FunctionDeclaration" && decl.id) {
        const exportName = decl.id.name;
        const id = computeRpcId(cleanUrl, exportName, idx++, hashIds);
        const isStream = Boolean(decl.generator);
        rpcs.push({ name: exportName, id, isStream });

        if (options.ssr) {
          const internalName = `__c7t_orig_${exportName}`;
          // Strip `export ` prefix, rename internal declaration, and export registered wrapper
          serverEdits.push({
            start: stmt.start,
            end: decl.start,
            replacement: "",
          });
          serverEdits.push({
            start: decl.id.start,
            end: decl.id.end,
            replacement: internalName,
          });
          serverFooterRegistrations.push(
            `export const ${exportName} = __c7tReg(${JSON.stringify(id)}, ${internalName});`,
          );
        }
        continue;
      }

      // 2. `export const createTask = server(Schema, async (...) => ...)` or `export const fn = async (...) => ...`
      if (decl?.type === "VariableDeclaration") {
        for (const item of decl.declarations) {
          if (item.id.type !== "Identifier" || !item.init) continue;
          const exportName = item.id.name;
          const init = unwrapExpr(item.init);
          if (!init) continue;

          if (
            init.type === "CallExpression" &&
            init.callee.type === "Identifier" &&
            serverHelperLocals.has(init.callee.name)
          ) {
            const lastArg = init.arguments.at(-1) as Node | undefined;
            const isStream = isGeneratorFnNode(lastArg);
            const id = computeRpcId(cleanUrl, exportName, idx++, hashIds);
            rpcs.push({ name: exportName, id, isStream });

            if (options.ssr && init.arguments.length > 0) {
              const firstArg = init.arguments[0] as Node;
              serverEdits.push({
                start: init.start,
                end: firstArg.start,
                replacement: `__c7tReg(${JSON.stringify(id)}, `,
              });
            }
          } else if (
            init.type === "ArrowFunctionExpression" ||
            init.type === "FunctionExpression"
          ) {
            const isStream = Boolean((init as any).generator);
            const id = computeRpcId(cleanUrl, exportName, idx++, hashIds);
            rpcs.push({ name: exportName, id, isStream });

            if (options.ssr) {
              serverEdits.push({
                start: item.init.start,
                end: item.init.end,
                replacement: `__c7tReg(${JSON.stringify(id)}, ${code.slice(item.init.start, item.init.end)})`,
              });
            }
          }
        }
      }
    }

    if (!options.ssr) {
      // Client build: emit a 100% pure stub module with zero server imports or bodies!
      const lines: string[] = [];
      const needRpc = rpcs.some((r) => !r.isStream);
      const needStream = rpcs.some((r) => r.isStream);
      const specifiers: string[] = [];
      if (needRpc) specifiers.push("createRpcStub as __c7tRpc");
      if (needStream) specifiers.push("createStreamStub as __c7tStream");
      if (specifiers.length > 0) {
        lines.push(`import { ${specifiers.join(", ")} } from '@fierst/c7t/client';`);
      }
      for (const rpc of rpcs) {
        const helper = rpc.isStream ? "__c7tStream" : "__c7tRpc";
        lines.push(`export const ${rpc.name} = ${helper}(${JSON.stringify(rpc.id)});`);
      }
      return { code: lines.join("\n") + "\n", rpcs };
    }

    if (rpcs.length === 0) return null;
    const transformed = applyEdits(code, serverEdits);
    const out =
      `import { registerServerFn as __c7tReg } from '@fierst/c7t/server';\n` +
      transformed +
      (serverFooterRegistrations.length > 0
        ? "\n" + serverFooterRegistrations.join("\n") + "\n"
        : "");
    return { code: out, rpcs };
  }

  // ---------------------------------------------------------------------------
  // Path B: Colocated `server(...)` Calls in `.tsx` / `.ts` Route/Component Files
  // ---------------------------------------------------------------------------
  const serverLocalNames = new Set<string>();
  let hasServerSubpathImport = false;

  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    const src = stmt.source.value;
    if (src === "@fierst/c7t/server") {
      hasServerSubpathImport = true;
    }
    if (src === "@fierst/c7t" || src === "@fierst/c7t/server") {
      for (const spec of stmt.specifiers) {
        if (
          spec.type === "ImportSpecifier" &&
          spec.importKind !== "type" &&
          spec.imported.type === "Identifier" &&
          spec.imported.name === "server"
        ) {
          serverLocalNames.add(spec.local.name);
        }
      }
    }
  }

  // Detect build-time `export const prerender = () => ...` / `export async function prerender()`
  // so client builds replace the generator function with `true` and prune server-only imports (`node:fs`, `db`)!
  const prerenderFnEdits: TextEdit[] = [];
  const prerenderStrippedRanges: (readonly [number, number])[] = [];
  if (!options.ssr) {
    for (const stmt of program.body) {
      if (stmt.type !== "ExportNamedDeclaration" || stmt.exportKind === "type") continue;
      const decl = stmt.declaration;
      if (decl?.type === "FunctionDeclaration" && decl.id?.name === "prerender") {
        prerenderFnEdits.push({
          start: stmt.start,
          end: stmt.end,
          replacement: "export const prerender = true;",
        });
        prerenderStrippedRanges.push([stmt.start, stmt.end]);
      } else if (decl?.type === "VariableDeclaration") {
        for (const item of decl.declarations) {
          if (item.id.type === "Identifier" && item.id.name === "prerender" && item.init) {
            const unwrapped = unwrapExpr(item.init);
            if (
              unwrapped?.type === "ArrowFunctionExpression" ||
              unwrapped?.type === "FunctionExpression"
            ) {
              prerenderFnEdits.push({
                start: item.init.start,
                end: item.init.end,
                replacement: "true",
              });
              prerenderStrippedRanges.push([item.init.start, item.init.end]);
            }
          }
        }
      }
    }
  }

  if (
    serverLocalNames.size === 0 &&
    prerenderFnEdits.length === 0 &&
    (!hasServerSubpathImport || options.ssr)
  ) {
    return null;
  }

  interface ColocatedCall {
    callNode: Node;
    name: string;
    id: string;
    isStream: boolean;
  }

  const colocatedCalls: ColocatedCall[] = [];
  let callIndex = 0;

  function findCalls(node: Node, assignedName?: string) {
    if (!node?.type || node.type.startsWith("TS")) return;

    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      serverLocalNames.has(node.callee.name) &&
      node.arguments.length >= 1
    ) {
      const name = assignedName ?? `anon_${callIndex}`;
      const lastArg = node.arguments.at(-1) as Node;
      const isStream = isGeneratorFnNode(lastArg);
      const id = computeRpcId(cleanUrl, name, callIndex++, hashIds);
      colocatedCalls.push({ callNode: node, name, id, isStream });
      // Do not recurse inside `server(...)` body for nested `server(...)` declarations
      return;
    }

    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      findCalls(node.init, node.id.name);
      return;
    }

    const fields = node as unknown as Record<string, Node | Node[] | null>;
    for (const key of visitorKeys[node.type] ?? []) {
      const field = fields[key];
      if (Array.isArray(field)) {
        for (const item of field) if (item?.type) findCalls(item);
      } else if (field?.type) {
        findCalls(field);
      }
    }
  }

  findCalls(program);

  if (colocatedCalls.length === 0 && prerenderFnEdits.length === 0) {
    if (!options.ssr && hasServerSubpathImport) {
      throw new Error(
        `[c7t] "${cleanUrl}" imports server-only module "@fierst/c7t/server" in client code outside a server(...) block.`,
      );
    }
    return null;
  }

  const rpcs: DiscoveredRpc[] = colocatedCalls.map((c) => ({
    name: c.name,
    id: c.id,
    isStream: c.isStream,
  }));

  if (options.ssr) {
    if (colocatedCalls.length === 0) return null;
    const edits: TextEdit[] = colocatedCalls.map((c) => {
      const firstArg = (c.callNode as any).arguments[0] as Node;
      return {
        start: c.callNode.start,
        end: firstArg.start,
        replacement: `__c7tReg(${JSON.stringify(c.id)}, `,
      };
    });
    const out =
      `import { registerServerFn as __c7tReg } from '@fierst/c7t/server';\n` +
      applyEdits(code, edits);
    return { code: out, rpcs };
  }

  // Client Build for Colocated File:
  // 1. Replace every `server(...)` call with `__c7tRpc(id)` / `__c7tStream(id)` & `prerender = fn` with `true`
  // 2. Collect runtime identifiers referenced OUTSIDE stripped ranges
  // 3. Prune dead server-only imports (`db`, `valibot`, `node:fs`, `req`, `cookies`, `server`)!
  const strippedRanges: (readonly [number, number])[] = [
    ...colocatedCalls.map((c) => [c.callNode.start, c.callNode.end] as const),
    ...prerenderStrippedRanges,
  ];
  const isInsideStripped = (pos: number) => strippedRanges.some(([s, e]) => pos >= s && pos < e);

  const usedRuntimeIds = new Set<string>();

  function collectUsedIds(node: Node, parent?: Node, propKey?: string) {
    if (!node?.type) return;
    if (isInsideStripped(node.start)) return;
    if (node.type === "ImportDeclaration") return;
    if (node.type.startsWith("TS")) return;

    if (node.type === "Identifier") {
      // Skip non-reference property keys (`obj.prop` where `computed === false`) and declaration names
      if (
        parent?.type === "MemberExpression" &&
        propKey === "property" &&
        !(parent as any).computed
      ) {
        return;
      }
      if (
        parent?.type === "Property" &&
        propKey === "key" &&
        !(parent as any).computed &&
        !(parent as any).shorthand
      ) {
        return;
      }
      if (
        (parent?.type === "FunctionDeclaration" ||
          parent?.type === "FunctionExpression" ||
          parent?.type === "ClassDeclaration") &&
        propKey === "id"
      ) {
        return;
      }
      if (
        parent?.type === "JSXAttribute" ||
        parent?.type === "JSXOpeningElement" ||
        parent?.type === "JSXClosingElement"
      ) {
        if (propKey === "name" && /^[a-z]/.test(node.name)) return;
      }
      usedRuntimeIds.add(node.name);
      return;
    }

    if (node.type === "JSXIdentifier") {
      if (/^[A-Z]/.test(node.name)) {
        usedRuntimeIds.add(node.name);
      }
      return;
    }

    const fields = node as unknown as Record<string, Node | Node[] | null>;
    for (const key of visitorKeys[node.type] ?? []) {
      // Skip function parameter declarations as references unless default value expression
      const field = fields[key];
      if (Array.isArray(field)) {
        for (const item of field) if (item?.type) collectUsedIds(item, node, key);
      } else if (field?.type) {
        collectUsedIds(field, node, key);
      }
    }
  }

  collectUsedIds(program);

  const edits: TextEdit[] = [
    ...colocatedCalls.map((c) => ({
      start: c.callNode.start,
      end: c.callNode.end,
      replacement: `${c.isStream ? "__c7tStream" : "__c7tRpc"}(${JSON.stringify(c.id)})`,
    })),
    ...prerenderFnEdits,
  ];

  for (const stmt of program.body) {
    if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type") continue;
    if (stmt.specifiers.length === 0) continue; // preserve side-effect imports like `import './styles.css'`

    const keptSpecs = stmt.specifiers.filter((spec) => {
      if ((spec as any).exportKind === "type" || (spec as any).importKind === "type") return true;
      return usedRuntimeIds.has(spec.local.name);
    });

    if (stmt.source.value === "@fierst/c7t/server") {
      const runtimeKept = keptSpecs.filter((s) => (s as any).importKind !== "type");
      if (runtimeKept.length > 0) {
        const leaked = runtimeKept.map((s) => s.local.name).join(", ");
        throw new Error(
          `[c7t] "${cleanUrl}" references server-only import(s) (${leaked}) from "@fierst/c7t/server" in client code outside server(...).`,
        );
      }
    }

    if (keptSpecs.length === 0) {
      let end = stmt.end;
      if (code[end] === "\r") end++;
      if (code[end] === "\n") end++;
      edits.push({ start: stmt.start, end, replacement: "" });
    } else if (keptSpecs.length < stmt.specifiers.length) {
      const defaultSpec = keptSpecs.find((s) => s.type === "ImportDefaultSpecifier");
      const nsSpec = keptSpecs.find((s) => s.type === "ImportNamespaceSpecifier");
      const namedSpecs = keptSpecs.filter((s) => s.type === "ImportSpecifier");

      const parts: string[] = [];
      if (defaultSpec) parts.push(defaultSpec.local.name);
      if (nsSpec) parts.push(`* as ${nsSpec.local.name}`);
      if (namedSpecs.length > 0) {
        const namedStr = namedSpecs.map((s) => code.slice(s.start, s.end)).join(", ");
        parts.push(`{ ${namedStr} }`);
      }
      edits.push({
        start: stmt.start,
        end: stmt.end,
        replacement: `import ${parts.join(", ")} from ${code.slice(stmt.source.start, stmt.source.end)};`,
      });
    }
  }

  const needRpc = colocatedCalls.some((c) => !c.isStream);
  const needStream = colocatedCalls.some((c) => c.isStream);
  const clientSpecs: string[] = [];
  if (needRpc) clientSpecs.push("createRpcStub as __c7tRpc");
  if (needStream) clientSpecs.push("createStreamStub as __c7tStream");

  const header =
    clientSpecs.length > 0
      ? `import { ${clientSpecs.join(", ")} } from '@fierst/c7t/client';\n`
      : "";
  return {
    code: header + applyEdits(code, edits),
    rpcs,
  };
}

// =============================================================================
// Vite+ (`vp`) Full-Stack Plugin (`c7t()`)
// =============================================================================
export interface C7tPluginOptions {
  /** Directory containing file-system routes relative to Vite root (default: 'src/routes') */
  routesDir?: string;
  /** Server Hono entry module relative to Vite root for `vp dev` (e.g. 'src/server.ts') */
  serverEntry?: string;
  /** Hash RPC IDs in production builds (default: true when `command === 'build'`) */
  hashIds?: boolean;
  /** Forwarded options to `@fierst/blokd/vite` */
  blokd?: BlokdPluginOptions;
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function inspectRouteModuleExports(fullPath: string): {
  hasDefault: boolean;
  httpMethods: string[];
  hasPrerender: boolean;
  hasCsr: boolean;
} {
  try {
    const src = readFileSync(fullPath, "utf-8");
    const prog = parseProgram(src, fullPath);
    let hasDefault = false;
    let hasPrerender = false;
    let hasCsr = false;
    const httpMethods: string[] = [];

    for (const stmt of prog.body) {
      if (stmt.type === "ExportDefaultDeclaration") {
        hasDefault = true;
        continue;
      }
      if (stmt.type !== "ExportNamedDeclaration" || stmt.exportKind === "type") continue;
      const decl = stmt.declaration;
      if (decl?.type === "FunctionDeclaration" && decl.id) {
        const name = decl.id.name;
        if (HTTP_METHODS.has(name)) httpMethods.push(name);
        if (name === "prerender") hasPrerender = true;
      } else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) {
          if (d.id.type === "Identifier") {
            const name = d.id.name;
            if (HTTP_METHODS.has(name)) httpMethods.push(name);
            if (name === "prerender") hasPrerender = true;
            if (name === "csr") hasCsr = true;
          }
        }
      }
      for (const spec of stmt.specifiers) {
        if ((spec as any).exportKind === "type") continue;
        const exported =
          spec.exported.type === "Identifier" ? spec.exported.name : spec.exported.value;
        if (exported === "default") hasDefault = true;
        if (HTTP_METHODS.has(exported)) httpMethods.push(exported);
        if (exported === "prerender") hasPrerender = true;
        if (exported === "csr") hasCsr = true;
      }
    }
    return { hasDefault, httpMethods, hasPrerender, hasCsr };
  } catch {
    return { hasDefault: true, httpMethods: [], hasPrerender: false, hasCsr: false };
  }
}

function scanRouteFiles(absRoutesDir: string): string[] {
  if (!existsSync(absRoutesDir)) return [];
  const results: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        /\.(tsx|ts|jsx|js)$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts") &&
        !isServerModulePath(entry.name) &&
        !entry.name.includes(".test.")
      ) {
        results.push(full);
      }
    }
  }
  walk(absRoutesDir);
  results.sort();
  return results;
}

function importsCreateServerFromC7t(code: string, cleanId: string): boolean {
  if (!code.includes("createServer") || !code.includes("@fierst/c7t/server")) return false;
  try {
    const program = parseProgram(code, cleanId);
    for (const stmt of program.body) {
      if (
        stmt.type === "ImportDeclaration" &&
        stmt.importKind !== "type" &&
        stmt.source.value === "@fierst/c7t/server"
      ) {
        for (const spec of stmt.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.importKind !== "type" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "createServer"
          ) {
            return true;
          }
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function shouldBypassDevSsr(urlPath: string): boolean {
  if (
    urlPath.startsWith("/@") ||
    urlPath.startsWith("/__vitest") ||
    urlPath.startsWith("/node_modules/")
  ) {
    return true;
  }
  const clean = urlPath.split("?")[0];
  return /\.(js|mjs|ts|tsx|jsx|css|json|map|svg|png|jpg|jpeg|gif|webp|ico|woff|woff2)$/.test(clean);
}

export function c7t(options: C7tPluginOptions = {}): any[] {
  const routesDirRel = options.routesDir ?? "src/routes";
  const virtualRoutesId = "virtual:c7t/routes";
  const resolvedVirtualRoutesId = "\0" + virtualRoutesId;
  const virtualClientEntryId = "virtual:c7t/client-entry";
  const resolvedVirtualClientEntryId = "\0" + virtualClientEntryId;
  const virtualDefaultServerId = "virtual:c7t/default-server";
  const resolvedVirtualDefaultServerId = "\0" + virtualDefaultServerId;
  const devClientRevivalUrl = `/@id/__x00__${virtualClientEntryId}`;

  let rootDir = "";
  let isBuild = false;

  function toRelUrl(absId: string): string {
    const norm = absId.replace(/\\/g, "/");
    if (rootDir && norm.startsWith(rootDir)) {
      const rel = norm.slice(rootDir.length);
      return rel.startsWith("/") ? rel : "/" + rel;
    }
    return norm;
  }

  function resolveServerEntryPath(): string | null {
    if (options.serverEntry) return options.serverEntry;
    const base = rootDir || process.cwd();
    for (const candidate of ["src/server.ts", "src/server.tsx", "src/app.ts"]) {
      if (existsSync(join(base, candidate))) {
        return "/" + candidate;
      }
    }
    if (existsSync(join(base, routesDirRel))) {
      return virtualDefaultServerId;
    }
    return null;
  }

  const c7tCompilerPlugin = {
    name: "c7t:compiler",
    enforce: "pre" as const,
    configResolved(config: { root?: string; command?: string }) {
      rootDir = (config.root ?? process.cwd()).replace(/\\/g, "/").replace(/\/$/, "");
      isBuild = config.command === "build";
    },
    resolveId(id: string) {
      if (id === virtualRoutesId) return resolvedVirtualRoutesId;
      if (id === virtualClientEntryId) return resolvedVirtualClientEntryId;
      if (id === virtualDefaultServerId) return resolvedVirtualDefaultServerId;
    },
    load(id: string, loadOpts?: { ssr?: boolean }) {
      if (id === resolvedVirtualClientEntryId) {
        return (
          `import { routes } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { installC7t } from '@fierst/c7t/client';\n` +
          `export function installRevival(runtimeUrl) {\n` +
          `  return installC7t({ runtimeUrl, routes });\n` +
          `}\n`
        );
      }
      if (id === resolvedVirtualDefaultServerId) {
        return (
          `import { routeEntries } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { _setDefaultRoutes, createServer } from '@fierst/c7t/server';\n` +
          `_setDefaultRoutes(routeEntries, ${JSON.stringify(devClientRevivalUrl)});\n` +
          `export default createServer({ routes: routeEntries });\n`
        );
      }
      if (id !== resolvedVirtualRoutesId) return null;
      const isSsrLoad = Boolean(loadOpts?.ssr);
      const absRoutes = join(rootDir || process.cwd(), routesDirRel);
      const files = scanRouteFiles(absRoutes);
      const imports: string[] = [];
      const entries: string[] = [];
      let modIdx = 0;

      for (const fullPath of files) {
        const meta = inspectRouteModuleExports(fullPath);
        // Never bundle server-only HTTP API endpoints (`GET`, `POST`, etc. without UI `default`) into the browser!
        if (!isSsrLoad && !meta.hasDefault) continue;

        const i = modIdx++;
        const relFromRoutes = relative(absRoutes, fullPath).replace(/\\/g, "/");
        const viteUrl = toRelUrl(fullPath);
        imports.push(`import * as _r${i} from ${JSON.stringify(viteUrl)};`);

        const propParts = [`file: ${JSON.stringify(relFromRoutes)}`];
        if (meta.hasDefault) {
          propParts.push(`component: _r${i}.default`);
          propParts.push(`load: () => import(${JSON.stringify(viteUrl)})`);
        }
        if (meta.hasPrerender) {
          propParts.push(
            isSsrLoad ? `prerender: _r${i}.prerender` : `prerender: Boolean(_r${i}.prerender)`,
          );
        }
        if (meta.hasCsr) {
          propParts.push(`csr: _r${i}.csr`);
        }
        if (isSsrLoad && meta.httpMethods.length > 0) {
          const methodList = meta.httpMethods.map((m) => `${m}: _r${i}.${m}`).join(", ");
          propParts.push(`handlers: { ${methodList} }`);
        }
        entries.push(`  { ${propParts.join(", ")} }`);
      }

      return (
        `import { buildRoutes } from '@fierst/c7t';\n` +
        imports.join("\n") +
        `\nexport const routeEntries = [\n${entries.join(",\n")}\n];\n` +
        `export const routes = buildRoutes(routeEntries);\n` +
        `export default routes;\n`
      );
    },
    transform(code: string, id: string, transformOpts?: { ssr?: boolean }) {
      const cleanId = id.split("?")[0].replace(/\\/g, "/");
      if (cleanId.includes("/node_modules/") || cleanId.startsWith("\0")) return null;
      if (!/\.(tsx|ts|jsx|js|mts|mjs)$/.test(cleanId) || cleanId.endsWith(".d.ts")) return null;

      const ssr = Boolean(transformOpts?.ssr);
      let workingCode = code;
      let autoWiredRoutes = false;

      // Auto-wire discovered `src/routes/**` into user SSR server entries importing `createServer`
      // (skipping test files that construct isolated programmatic servers)
      const isTestFile = /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(cleanId);
      if (
        ssr &&
        !isTestFile &&
        importsCreateServerFromC7t(workingCode, cleanId) &&
        existsSync(join(rootDir || process.cwd(), routesDirRel))
      ) {
        const revivalTarget = isBuild ? undefined : devClientRevivalUrl;
        workingCode =
          `import { routeEntries as __c7tAutoRoutes } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { _setDefaultRoutes as __c7tSetDefaultRoutes } from '@fierst/c7t/server';\n` +
          `__c7tSetDefaultRoutes(__c7tAutoRoutes, ${JSON.stringify(revivalTarget)});\n` +
          workingCode;
        autoWiredRoutes = true;
      }

      const result = compileC7tModule(workingCode, {
        moduleUrl: toRelUrl(cleanId),
        ssr,
        hashIds: options.hashIds ?? isBuild,
      });
      if (!result) {
        return autoWiredRoutes ? { code: workingCode, map: null } : null;
      }
      return { code: result.code, map: null };
    },
    configureServer(viteServer: any) {
      if (!options.serverEntry && viteServer.config?.mode === "test") return;
      return () => {
        viteServer.middlewares.use(async (nodeReq: any, nodeRes: any, next: any) => {
          const rawUrl: string = nodeReq.url || "/";
          if (!rawUrl.startsWith("/_c7t/") && shouldBypassDevSsr(rawUrl)) {
            return next();
          }
          const targetEntry = resolveServerEntryPath();
          if (!targetEntry) return next();

          try {
            const mod = await viteServer.ssrLoadModule(targetEntry);
            const app = mod.default;
            if (!app || typeof app.fetch !== "function") return next();

            const protocol = nodeReq.socket?.encrypted ? "https" : "http";
            const host = nodeReq.headers.host || "localhost";
            const url = `${protocol}://${host}${nodeReq.url || "/"}`;
            const method = nodeReq.method || "GET";
            const hasBody = method !== "GET" && method !== "HEAD";

            const abortController = new AbortController();
            nodeRes.on("close", () => {
              if (!nodeRes.writableEnded) abortController.abort();
            });

            const webReq = new Request(url, {
              method,
              headers: nodeReq.headers as HeadersInit,
              body: hasBody ? nodeReq : undefined,
              signal: abortController.signal,
              ...(hasBody ? { duplex: "half" } : {}),
            } as RequestInit);

            const webRes: Response = await app.fetch(webReq);
            nodeRes.statusCode = webRes.status;
            webRes.headers.forEach((v, k) => nodeRes.setHeader(k, v));

            if (!webRes.body) {
              nodeRes.end();
              return;
            }
            const reader = webRes.body.getReader();
            nodeRes.on("close", () => {
              if (!nodeRes.writableEnded) void reader.cancel();
            });
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              nodeRes.write(value);
            }
            nodeRes.end();
          } catch (err) {
            viteServer.ssrFixStacktrace?.(err);
            next(err);
          }
        });
      };
    },
  };

  return [c7tCompilerPlugin, blokd(options.blokd)];
}

export default c7t;
