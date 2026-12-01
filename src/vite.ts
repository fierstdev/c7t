// @fierst/c7t/vite — Oxc Compiler Transform (Colocated `server()` + `*.server.ts` + Dead-Import Stripping) & Vite+ Plugin

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { parseSync, visitorKeys, type Node, type Program } from "oxc-parser";
import blokd, { type BlokdPluginOptions } from "@fierst/blokd/vite";
import type { CsrMode } from "./router.ts";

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

export interface SourceMapPayload {
  readonly version: 3;
  readonly file: string;
  readonly sources: readonly string[];
  readonly sourcesContent: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

export interface CompileC7tResult {
  readonly code: string;
  readonly rpcs: readonly DiscoveredRpc[];
  readonly map: SourceMapPayload;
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

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(starts: readonly number[], offset: number): [number, number] {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  const line = Math.max(0, hi);
  return [line, offset - starts[line]];
}

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
  let v = value < 0 ? (-value << 1) + 1 : value << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += VLQ_CHARS[digit];
  } while (v > 0);
  return out;
}

function countLinesAndLastCol(text: string): [number, number] {
  let lines = 0;
  let lastNl = -1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
      lastNl = i;
    }
  }
  return [lines, text.length - lastNl - 1];
}

function applyEditsWithMap(
  source: string,
  edits: readonly TextEdit[],
  sourceFile: string,
  header = "",
  footer = "",
): { code: string; map: SourceMapPayload } {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const srcStarts = computeLineStarts(source);

  const mappingsByLine: string[][] = [[]];
  let prevOutCol = 0;
  let prevSrcLine = 0;
  let prevSrcCol = 0;
  let outCol = 0;

  const pushNewLine = () => {
    mappingsByLine.push([]);
    outCol = 0;
    prevOutCol = 0;
  };

  const emitUnmapped = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) pushNewLine();
      else outCol++;
    }
  };

  const emitAnchor = (genCol: number, srcLine: number, srcCol: number) => {
    const seg =
      encodeVlq(genCol - prevOutCol) +
      encodeVlq(0) +
      encodeVlq(srcLine - prevSrcLine) +
      encodeVlq(srcCol - prevSrcCol);
    mappingsByLine[mappingsByLine.length - 1].push(seg);
    prevOutCol = genCol;
    prevSrcLine = srcLine;
    prevSrcCol = srcCol;
  };

  const emitUnchanged = (startOffset: number, endOffset: number) => {
    if (endOffset <= startOffset) return;
    let [srcLine, srcCol] = offsetToLineCol(srcStarts, startOffset);
    emitAnchor(outCol, srcLine, srcCol);
    for (let i = startOffset; i < endOffset; i++) {
      const ch = source.charCodeAt(i);
      if (ch === 10) {
        pushNewLine();
        srcLine++;
        srcCol = 0;
        if (i + 1 < endOffset) {
          emitAnchor(0, srcLine, 0);
        }
      } else {
        outCol++;
        srcCol++;
        if (ch === 32 || ch === 9 || ch === 40 || ch === 46 || ch === 59 || ch === 61) {
          if (i + 1 < endOffset && source.charCodeAt(i + 1) !== 10) {
            emitAnchor(outCol, srcLine, srcCol);
          }
        }
      }
    }
  };

  emitUnmapped(header);
  let out = header;
  let cursor = 0;

  for (const edit of sorted) {
    if (edit.start < cursor) continue;
    emitUnchanged(cursor, edit.start);
    out += source.slice(cursor, edit.start);

    const [origLine, origCol] = offsetToLineCol(srcStarts, edit.start);
    emitAnchor(outCol, origLine, origCol);
    emitUnmapped(edit.replacement);
    out += edit.replacement;
    cursor = edit.end;
  }

  emitUnchanged(cursor, source.length);
  out += source.slice(cursor);
  emitUnmapped(footer);
  out += footer;

  const mappings = mappingsByLine.map((segs) => segs.join(",")).join(";");
  return {
    code: out,
    map: {
      version: 3,
      file: sourceFile,
      sources: [sourceFile],
      sourcesContent: [source],
      names: [],
      mappings,
    },
  };
}

function buildStubMap(source: string, generatedCode: string, sourceFile: string): SourceMapPayload {
  const [lineCount] = countLinesAndLastCol(generatedCode);
  return {
    version: 3,
    file: sourceFile,
    sources: [sourceFile],
    sourcesContent: [source],
    names: [],
    mappings: lineCount > 0 ? ";".repeat(lineCount) : "",
  };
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
    const clientReExports: string[] = [];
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
      if (stmt.type === "ExportDefaultDeclaration") {
        if ((stmt as any).exportKind === "type") continue;
        const decl = unwrapExpr(stmt.declaration as Node);
        const isFn =
          decl?.type === "FunctionDeclaration" ||
          decl?.type === "FunctionExpression" ||
          decl?.type === "ArrowFunctionExpression" ||
          (decl?.type === "CallExpression" &&
            decl.callee.type === "Identifier" &&
            serverHelperLocals.has(decl.callee.name));
        if (!isFn) {
          throw new Error(
            `[c7t] "${cleanUrl}" cannot export non-function value "default" from a *.server.ts module. Keep secrets module-private and export only server functions.`,
          );
        }
        const id = computeRpcId(cleanUrl, "default", idx++, hashIds);
        const isStream = isGeneratorFnNode(decl);
        rpcs.push({ name: "default", id, isStream });
        if (options.ssr && decl) {
          const origCode = code.slice(stmt.declaration.start, stmt.declaration.end);
          serverEdits.push({
            start: stmt.start,
            end: stmt.end,
            replacement: `export default __c7tReg(${JSON.stringify(id)}, ${origCode});`,
          });
        }
        continue;
      }

      if (stmt.type === "ExportAllDeclaration") {
        if (stmt.exportKind === "type") continue;
        const fromSource = stmt.source.value;
        if (!/\.server(\.[a-z]+)?$/.test(fromSource)) {
          throw new Error(
            `[c7t] "${cleanUrl}" cannot re-export non-server module "${fromSource}" via \`export *\` in *.server.ts.`,
          );
        }
        clientReExports.push(`export * from ${code.slice(stmt.source.start, stmt.source.end)};`);
        continue;
      }

      if (stmt.type !== "ExportNamedDeclaration" || stmt.exportKind === "type") continue;
      const decl = stmt.declaration;

      // Re-exports (`export { a, b as c } from "./other.server"`)
      if (!decl && stmt.source) {
        const runtimeSpecs = stmt.specifiers.filter((s) => (s as any).exportKind !== "type");
        if (runtimeSpecs.length > 0) {
          const specList = runtimeSpecs.map((s) => code.slice(s.start, s.end)).join(", ");
          clientReExports.push(
            `export { ${specList} } from ${code.slice(stmt.source.start, stmt.source.end)};`,
          );
        }
        continue;
      }

      // 1. `export async function getTasks(...) { ... }` or `export async function* importCsv(...) { ... }`
      if (decl?.type === "FunctionDeclaration" && decl.id) {
        const exportName = decl.id.name;
        const id = computeRpcId(cleanUrl, exportName, idx++, hashIds);
        const isStream = Boolean(decl.generator);
        rpcs.push({ name: exportName, id, isStream });

        if (options.ssr) {
          const internalName = `__c7t_orig_${exportName}`;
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

      if (decl?.type === "ClassDeclaration") {
        const className = decl.id?.name ?? "class";
        throw new Error(
          `[c7t] "${cleanUrl}" cannot export class "${className}" from a *.server.ts module. Export only server functions.`,
        );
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
          } else if (init.type === "CallExpression" && !isGeneratorFnNode(init)) {
            // Allow server-only factory exports (`createSession(...)`, `defineDb(...)`, schemas) in `*.server.ts`;
            // keep intact for SSR/server imports and omit completely from client RPC stubs!
            continue;
          } else {
            throw new Error(
              `[c7t] "${cleanUrl}" cannot export non-function value "${exportName}" from a *.server.ts module. Keep secrets module-private and export only server functions.`,
            );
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
      for (const reExportLine of clientReExports) {
        lines.push(reExportLine);
      }
      for (const rpc of rpcs) {
        const helper = rpc.isStream ? "__c7tStream" : "__c7tRpc";
        if (rpc.name === "default") {
          lines.push(`export default ${helper}(${JSON.stringify(rpc.id)});`);
        } else {
          lines.push(`export const ${rpc.name} = ${helper}(${JSON.stringify(rpc.id)});`);
        }
      }
      const clientCode = lines.join("\n") + "\n";
      return { code: clientCode, rpcs, map: buildStubMap(code, clientCode, cleanUrl) };
    }

    if (rpcs.length === 0) return null;
    const header = `import { registerServerFn as __c7tReg } from '@fierst/c7t/server';\n`;
    const footer =
      serverFooterRegistrations.length > 0
        ? "\n" + serverFooterRegistrations.join("\n") + "\n"
        : "";
    const out = applyEditsWithMap(code, serverEdits, cleanUrl, header, footer);
    return { code: out.code, rpcs, map: out.map };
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
    const out = applyEditsWithMap(
      code,
      edits,
      cleanUrl,
      `import { registerServerFn as __c7tReg } from '@fierst/c7t/server';\n`,
    );
    return { code: out.code, rpcs, map: out.map };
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
  const out = applyEditsWithMap(code, edits, cleanUrl, header);
  return {
    code: out.code,
    rpcs,
    map: out.map,
  };
}

// =============================================================================
// Vite+ (`vp`) Full-Stack Plugin (`c7t()`)
// =============================================================================
export type C7tAdapterOption =
  | "node"
  | "cloudflare"
  | "vercel"
  | "bun"
  | "static"
  | {
      readonly name: "node" | "cloudflare" | "vercel" | "bun" | "static";
      readonly options?: Record<string, any>;
    };

export interface C7tPluginOptions {
  /** Directory containing file-system routes relative to Vite root (default: 'src/routes') */
  routesDir?: string;
  /** Server Hono entry module relative to Vite root for `vp dev` & `c7t build` (e.g. 'src/server.ts') */
  serverEntry?: string;
  /** Hash RPC IDs in production builds (default: true when `command === 'build'`) */
  hashIds?: boolean;
  /** Target deployment adapter for `c7t build` (default: `'node'`) */
  adapter?: C7tAdapterOption;
  /**
   * Static prerender policy:
   * - `'marked'` (default on server adapters): prerenders routes/layouts exporting `prerender = true | fn`.
   * - `true` or `'all'` (default on `staticAdapter()`): prerenders all static routes unless opted out via `export const prerender = false`.
   * - `false`: disables build-time prerendering.
   */
  prerender?: boolean | "marked" | "all";
  /**
   * Default client-side JavaScript mode inherited by routes (`'auto'` by default):
   * - `'auto'`: 0 `<script>` tags when 0 islands render; lazy revival + SPA router when 1+ islands render.
   * - `'islands'`: 0 `<script>` tags when 0 islands render; islands-only loader (no SPA router) when 1+ islands render.
   * - `true` | `false`: force SPA router + revival on or force strict 0-JS HTML.
   */
  csr?: CsrMode;
  /** Forwarded options to `@fierst/blokd/vite` */
  blokd?: BlokdPluginOptions;
}

export interface C7tBuildManifestFile {
  manifest: Record<string, string>;
  styles: string[];
}

interface ActiveSsrBuildContext {
  manifest: Record<string, string>;
  styles: readonly string[];
  adapterName: "node" | "cloudflare" | "vercel" | "bun" | "static";
}

let activeSsrBuildCtx: ActiveSsrBuildContext | null = null;

/** @internal Used by `buildApp()` to pass Stage 1 client manifest & adapter target into Stage 2 SSR build. */
export function _setActiveSsrBuildContext(ctx: ActiveSsrBuildContext | null): void {
  activeSsrBuildCtx = ctx;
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

function collectDevStylesFromGraph(viteServer: any): string[] {
  const styles: string[] = [];
  const maps: (Map<string, any> | undefined)[] = [
    viteServer?.moduleGraph?.idToModuleMap,
    viteServer?.environments?.ssr?.moduleGraph?.idToModuleMap,
  ];
  const seen = new Set<string>();
  for (const idMap of maps) {
    if (!idMap) continue;
    for (const mod of idMap.values()) {
      const url: string | undefined = mod?.url;
      if (!url || typeof url !== "string") continue;
      const clean = url.split("?")[0];
      if (!clean.endsWith(".css")) continue;
      const directHref = url.includes("?") ? `${url}&direct` : `${url}?direct`;
      if (seen.has(directHref)) continue;
      seen.add(directHref);
      styles.push(directHref);
    }
  }
  return styles;
}

export function c7t(options: C7tPluginOptions = {}): any[] {
  const routesDirRel = options.routesDir ?? "src/routes";
  const virtualRoutesId = "virtual:c7t/routes";
  const resolvedVirtualRoutesId = "\0" + virtualRoutesId;
  const virtualClientEntryId = "virtual:c7t/client-entry";
  const resolvedVirtualClientEntryId = "\0" + virtualClientEntryId;
  const virtualIslandsEntryId = "virtual:c7t/islands-entry";
  const resolvedVirtualIslandsEntryId = "\0" + virtualIslandsEntryId;
  const virtualDefaultServerId = "virtual:c7t/default-server";
  const resolvedVirtualDefaultServerId = "\0" + virtualDefaultServerId;
  const virtualSsrEntryId = "virtual:c7t/ssr-entry";
  const resolvedVirtualSsrEntryId = "\0" + virtualSsrEntryId;
  const devClientRevivalUrl = `/@id/__x00__${virtualClientEntryId}`;
  const devIslandsRevivalUrl = `/@id/__x00__${virtualIslandsEntryId}`;

  let rootDir = "";
  let base = "/";
  let isBuild = false;
  let isSsrBuild = false;
  const clientChunkRefs = new Map<string, string>();

  function toRelUrl(absId: string): string {
    const norm = absId.replace(/\\/g, "/");
    if (rootDir && norm.startsWith(rootDir)) {
      const rel = norm.slice(rootDir.length);
      return rel.startsWith("/") ? rel : "/" + rel;
    }
    return norm;
  }

  function resolveServerEntryPath(): string | null {
    if (options.serverEntry) {
      return options.serverEntry.startsWith("/") ? options.serverEntry : "/" + options.serverEntry;
    }
    const baseDir = rootDir || process.cwd();
    for (const candidate of ["src/server.ts", "src/server.tsx", "src/app.ts"]) {
      if (existsSync(join(baseDir, candidate))) {
        return "/" + candidate;
      }
    }
    if (existsSync(join(baseDir, routesDirRel))) {
      return virtualDefaultServerId;
    }
    return null;
  }

  function resolveProdBuildAssets(): {
    manifest: Record<string, string> | null;
    styles: readonly string[];
  } {
    if (activeSsrBuildCtx) {
      return {
        manifest: activeSsrBuildCtx.manifest,
        styles: activeSsrBuildCtx.styles,
      };
    }
    if (isBuild) {
      const diskPath = join(rootDir || process.cwd(), "dist", "client", "c7t-manifest.json");
      if (existsSync(diskPath)) {
        try {
          const parsed = JSON.parse(readFileSync(diskPath, "utf-8")) as C7tBuildManifestFile;
          return {
            manifest: parsed.manifest ?? null,
            styles: parsed.styles ?? [],
          };
        } catch {
          // Ignore unreadable manifest
        }
      }
    }
    return { manifest: null, styles: [] };
  }

  function resolveConfiguredAdapterName(): "node" | "cloudflare" | "vercel" | "bun" | "static" {
    if (activeSsrBuildCtx) return activeSsrBuildCtx.adapterName;
    if (!options.adapter) return "node";
    return typeof options.adapter === "string" ? options.adapter : options.adapter.name;
  }

  function resolveRouteDefaults(): { prerender?: boolean; csr?: CsrMode } {
    const adapterName = resolveConfiguredAdapterName();
    const prerenderDefault =
      options.prerender === true || options.prerender === "all" || adapterName === "static"
        ? true
        : undefined;
    const out: { prerender?: boolean; csr?: CsrMode } = {};
    if (prerenderDefault !== undefined) out.prerender = prerenderDefault;
    if (options.csr !== undefined) out.csr = options.csr;
    return out;
  }

  const c7tCompilerPlugin = {
    name: "c7t:compiler",
    enforce: "pre" as const,
    __c7tOptions: options,
    config(userConfig: any, env: { command?: string; mode?: string; isSsrBuild?: boolean }) {
      const cfgRoot = userConfig.root ?? process.cwd();
      const hasIndexHtml = existsSync(join(cfgRoot, "index.html"));
      const mode = userConfig.mode ?? env.mode;
      const patch: Record<string, any> = {
        resolve: {
          dedupe: ["@fierst/blokd", "@fierst/c7t"],
        },
      };
      if (mode !== "test" && !hasIndexHtml && !userConfig.appType) {
        patch.appType = "custom";
      }
      if (env.command === "serve" && mode !== "test") {
        const prebundle = ["@fierst/blokd", "@fierst/blokd/revive"];
        if (existsSync(join(cfgRoot, "node_modules", "@fierst", "c7t", "package.json"))) {
          prebundle.push("@fierst/c7t", "@fierst/c7t/client", "@fierst/c7t/router");
        }
        patch.optimizeDeps = {
          include: prebundle,
        };
      }
      if (env.command === "build" && !env.isSsrBuild && !userConfig.build?.ssr) {
        const hasInput = Boolean(userConfig.build?.rollupOptions?.input);
        if (!hasInput && !hasIndexHtml) {
          patch.build = {
            rollupOptions: {
              input: virtualClientEntryId,
            },
          };
        }
      }
      return patch;
    },
    configResolved(config: { root?: string; base?: string; command?: string; build?: any }) {
      rootDir = (config.root ?? process.cwd()).replace(/\\/g, "/").replace(/\/$/, "");
      base = config.base ?? "/";
      isBuild = config.command === "build";
      isSsrBuild = Boolean(config.build?.ssr);
    },
    resolveId(id: string) {
      if (id === virtualRoutesId) return resolvedVirtualRoutesId;
      if (id === virtualClientEntryId) return resolvedVirtualClientEntryId;
      if (id === virtualIslandsEntryId) return resolvedVirtualIslandsEntryId;
      if (id === virtualDefaultServerId) return resolvedVirtualDefaultServerId;
      if (id === virtualSsrEntryId) return resolvedVirtualSsrEntryId;
    },
    load(id: string, loadOpts?: { ssr?: boolean }) {
      if (id === resolvedVirtualClientEntryId) {
        return (
          `import { routes, specialRoutes } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { installC7t } from '@fierst/c7t/client';\n` +
          `export function installRevival(runtimeUrl) {\n` +
          `  return installC7t({ runtimeUrl, routes, errorComponent: specialRoutes.error });\n` +
          `}\n`
        );
      }
      if (id === resolvedVirtualIslandsEntryId) {
        return (
          `import { installReceiptResolver } from '@fierst/c7t/client';\n` +
          `import { installRevival as installBlokdRevival } from '@fierst/blokd/revive';\n` +
          `export function installRevival(runtimeUrl) {\n` +
          `  const disposeReceipts = installReceiptResolver();\n` +
          `  const disposeRevival = installBlokdRevival(runtimeUrl);\n` +
          `  return () => {\n` +
          `    disposeRevival();\n` +
          `    disposeReceipts();\n` +
          `  };\n` +
          `}\n`
        );
      }
      if (id === resolvedVirtualDefaultServerId) {
        const { manifest: prodManifest, styles: prodStyles } = isBuild
          ? resolveProdBuildAssets()
          : { manifest: null, styles: [] };
        const revivalUrl = isBuild ? null : devClientRevivalUrl;
        const islandsUrl = isBuild ? null : devIslandsRevivalUrl;
        const routeDefaults = resolveRouteDefaults();
        return (
          `import { routeEntries } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { _setDefaultRoutes, createServer } from '@fierst/c7t/server';\n` +
          `_setDefaultRoutes(routeEntries, ${JSON.stringify(revivalUrl)}, ${JSON.stringify(prodManifest)}, ${JSON.stringify(prodStyles)}, ${JSON.stringify(routeDefaults)}, ${JSON.stringify(islandsUrl)});\n` +
          `export { routeEntries };\n` +
          `export default createServer({ routes: routeEntries });\n`
        );
      }
      if (id === resolvedVirtualSsrEntryId) {
        const target = resolveServerEntryPath() ?? virtualDefaultServerId;
        const adapterName = resolveConfiguredAdapterName();
        const adapterExport =
          adapterName === "node"
            ? `export { serveNode, createNodeHandler } from '@fierst/c7t/node';\n`
            : adapterName === "bun"
              ? `export { serveBun, createBunFetchHandler } from '@fierst/c7t/bun';\n`
              : adapterName === "cloudflare"
                ? `export { cloudflareAdapter } from '@fierst/c7t/cloudflare';\n`
                : "";
        return (
          `import app from ${JSON.stringify(target)};\n` +
          `import { routeEntries } from ${JSON.stringify(virtualRoutesId)};\n` +
          adapterExport +
          `export { app, routeEntries };\n` +
          `export default app;\n`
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
          propParts.push(`load: () => Promise.resolve(_r${i})`);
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

      const routeDefaults = resolveRouteDefaults();
      return (
        `import { buildRoutes, extractSpecialRoutes } from '@fierst/c7t/router';\n` +
        imports.join("\n") +
        `\nexport const routeEntries = [\n${entries.join(",\n")}\n];\n` +
        `export const routes = buildRoutes(routeEntries, ${JSON.stringify(routeDefaults)});\n` +
        `export const specialRoutes = extractSpecialRoutes(routeEntries);\n` +
        `export default routes;\n`
      );
    },
    transform(code: string, id: string, transformOpts?: { ssr?: boolean }) {
      const cleanId = id.split("?")[0].replace(/\\/g, "/");
      if (cleanId.includes("/node_modules/") || cleanId.startsWith("\0")) return null;
      if (!/\.(tsx|ts|jsx|js|mts|mjs)$/.test(cleanId) || cleanId.endsWith(".d.ts")) return null;

      const ssr = Boolean(transformOpts?.ssr);
      let autoWireHeader = "";

      // Auto-wire discovered `src/routes/**` into user SSR server entries importing `createServer`
      // (skipping test files that construct isolated programmatic servers)
      const isTestFile = /\.(test|spec)\.(ts|tsx|js|jsx)$/.test(cleanId);
      if (
        ssr &&
        !isTestFile &&
        importsCreateServerFromC7t(code, cleanId) &&
        existsSync(join(rootDir || process.cwd(), routesDirRel))
      ) {
        const revivalTarget = isBuild ? null : devClientRevivalUrl;
        const islandsTarget = isBuild ? null : devIslandsRevivalUrl;
        const routeDefaults = resolveRouteDefaults();
        const { manifest: prodManifest, styles: prodStyles } = isBuild
          ? resolveProdBuildAssets()
          : { manifest: null, styles: [] };
        autoWireHeader =
          `import { routeEntries as __c7tAutoRoutes } from ${JSON.stringify(virtualRoutesId)};\n` +
          `import { _setDefaultRoutes as __c7tSetDefaultRoutes } from '@fierst/c7t/server';\n` +
          `__c7tSetDefaultRoutes(__c7tAutoRoutes, ${JSON.stringify(revivalTarget)}, ${JSON.stringify(prodManifest)}, ${JSON.stringify(prodStyles)}, ${JSON.stringify(routeDefaults)}, ${JSON.stringify(islandsTarget)});\n`;
      }

      const relUrl = toRelUrl(cleanId);
      const result = compileC7tModule(code, {
        moduleUrl: relUrl,
        ssr,
        hashIds: options.hashIds ?? isBuild,
      });
      if (!result) {
        if (!autoWireHeader) return null;
        const out = applyEditsWithMap(code, [], relUrl, autoWireHeader);
        return { code: out.code, map: out.map };
      }
      if (!autoWireHeader) {
        return { code: result.code, map: result.map };
      }
      return {
        code: autoWireHeader + result.code,
        map: {
          ...result.map,
          mappings: ";;;" + result.map.mappings,
        },
      };
    },
    configureServer(viteServer: any) {
      if (!options.serverEntry && viteServer.config?.mode === "test") return;

      // Invalidate virtual route manifests whenever route files are added or removed in dev
      const absRoutesPrefix = join(rootDir || process.cwd(), routesDirRel).replace(/\\/g, "/");
      const invalidateVirtualRoutes = (filePath: string) => {
        const norm = filePath.replace(/\\/g, "/");
        if (!norm.startsWith(absRoutesPrefix)) return;
        for (const graph of [
          viteServer.moduleGraph,
          viteServer.environments?.ssr?.moduleGraph,
          viteServer.environments?.client?.moduleGraph,
        ]) {
          if (!graph || typeof graph.getModuleById !== "function") continue;
          for (const vid of [resolvedVirtualRoutesId, resolvedVirtualDefaultServerId]) {
            const mod = graph.getModuleById(vid);
            if (mod) graph.invalidateModule(mod);
          }
        }
        viteServer.ws?.send?.({ type: "full-reload" });
      };
      viteServer.watcher?.on?.("add", invalidateVirtualRoutes);
      viteServer.watcher?.on?.("unlink", invalidateVirtualRoutes);

      return () => {
        viteServer.middlewares.use(async (nodeReq: any, nodeRes: any, next: any) => {
          const reqUrl: string = nodeReq.originalUrl || nodeReq.url || "/";
          if (!reqUrl.startsWith("/_c7t/") && shouldBypassDevSsr(reqUrl)) {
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
            const url = `${protocol}://${host}${reqUrl}`;
            const method = nodeReq.method || "GET";
            const hasBody = method !== "GET" && method !== "HEAD";

            const abortController = new AbortController();
            nodeRes.on("close", () => {
              if (!nodeRes.writableEnded) abortController.abort();
            });

            const reqHeaders = new Headers(nodeReq.headers as HeadersInit);
            const devStyles = collectDevStylesFromGraph(viteServer);
            if (devStyles.length > 0) {
              reqHeaders.set("x-c7t-dev-styles", JSON.stringify(devStyles));
            }
            const cleanBase = base.endsWith("/") ? base : base + "/";
            reqHeaders.set("x-c7t-dev-vite-client", `${cleanBase}@vite/client`);

            const webReq = new Request(url, {
              method,
              headers: reqHeaders,
              body: hasBody ? nodeReq : undefined,
              signal: abortController.signal,
              ...(hasBody ? { duplex: "half" } : {}),
            } as RequestInit);

            const webRes: Response = await app.fetch(webReq);
            nodeRes.statusCode = webRes.status;
            webRes.headers.forEach((v, k) => {
              if (k.toLowerCase() === "set-cookie") return;
              nodeRes.setHeader(k, v);
            });
            const setCookies =
              typeof webRes.headers.getSetCookie === "function"
                ? webRes.headers.getSetCookie()
                : [];
            if (setCookies.length > 0) {
              nodeRes.setHeader("Set-Cookie", setCookies);
            }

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

  const c7tManifestPlugin = {
    name: "c7t:manifest",
    enforce: "post" as const,
    buildStart(this: any) {
      clientChunkRefs.clear();
      if (!isBuild || isSsrBuild || typeof this?.emitFile !== "function") return;
      clientChunkRefs.set(
        "@fierst/c7t/client-entry",
        this.emitFile({
          type: "chunk",
          id: virtualClientEntryId,
          preserveSignature: "allow-extension",
        }),
      );
      clientChunkRefs.set(
        "@fierst/c7t/islands-entry",
        this.emitFile({
          type: "chunk",
          id: virtualIslandsEntryId,
          preserveSignature: "allow-extension",
        }),
      );
      clientChunkRefs.set(
        "@fierst/c7t/router",
        this.emitFile({
          type: "chunk",
          id: "@fierst/c7t/router",
          preserveSignature: "allow-extension",
        }),
      );
    },
    generateBundle(this: any, _outputOptions: any, bundle: Record<string, any>) {
      if (!isBuild || isSsrBuild || typeof this?.emitFile !== "function") return;

      const cleanBase = base.endsWith("/") ? base : base + "/";
      const blokdManifestName = options.blokd?.manifestFile ?? "blokd-manifest.json";
      const blokdAsset = bundle[blokdManifestName];
      let manifest: Record<string, string> = {};
      if (blokdAsset && blokdAsset.type === "asset" && typeof blokdAsset.source === "string") {
        try {
          manifest = JSON.parse(blokdAsset.source) as Record<string, string>;
        } catch {
          manifest = {};
        }
      }

      for (const [specifier, ref] of clientChunkRefs) {
        manifest[specifier] = cleanBase + this.getFileName(ref);
      }

      const styles: string[] = [];
      for (const item of Object.values(bundle)) {
        if (
          item.type === "asset" &&
          typeof item.fileName === "string" &&
          item.fileName.endsWith(".css")
        ) {
          styles.push(`${cleanBase}${item.fileName}`);
        }
      }

      styles.sort();
      const sortedManifest: Record<string, string> = {};
      for (const k of Object.keys(manifest).sort()) {
        sortedManifest[k] = manifest[k];
      }

      if (blokdAsset && blokdAsset.type === "asset") {
        blokdAsset.source = JSON.stringify(sortedManifest, null, 2) + "\n";
      }

      const payload: C7tBuildManifestFile = { manifest: sortedManifest, styles };
      this.emitFile({
        type: "asset",
        fileName: "c7t-manifest.json",
        source: JSON.stringify(payload, null, 2) + "\n",
      });
    },
  };

  return [c7tCompilerPlugin, blokd(options.blokd), c7tManifestPlugin];
}

export { buildApp, type BuildAppOptions, type BuildAppResult } from "./build.ts";
export default c7t;
