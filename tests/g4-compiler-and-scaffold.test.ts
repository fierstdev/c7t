import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { SourceMap } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { scaffoldProject } from "../bin/create.mjs";
import { compileC7tModule } from "../src/vite.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selfPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

describe("C7T-001 Scaffold, Compiler Boundaries, Re-Exports, SourceMaps & Sentinel Secret Isolation", () => {
  it("supports CLI --help/--version and scaffolds default, sqlite, postgres, and d1 presets cleanly", () => {
    const cli = path.join(ROOT, "bin/c7t.mjs");
    const ver = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
    expect(ver).toBe(selfPkg.version);

    const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
    expect(help).toContain("--db=sqlite|postgres|d1");
    expect(help).toContain("--install");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "c7t-g4-scaffold-"));
    try {
      for (const preset of [undefined, "sqlite", "postgres", "d1"] as const) {
        const dir = path.join(tmp, `app-${preset ?? "default"}`);
        scaffoldProject(dir, preset ? { db: preset } : {});

        const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
        expect(pkg.dependencies["@fierst/blokd"]).toBe(selfPkg.dependencies["@fierst/blokd"]);
        expect(pkg.dependencies["@fierst/c7t"]).toBe(`^${selfPkg.version}`);
        expect(pkg.scripts.build).toBe("c7t build");
        expect(pkg.scripts.start).toBe("c7t start");

        const tsconfig = JSON.parse(fs.readFileSync(path.join(dir, "tsconfig.json"), "utf8"));
        expect(tsconfig.compilerOptions.jsxImportSource).toBe("@fierst/blokd");
        expect(fs.existsSync(path.join(dir, "src/routes/index.tsx"))).toBe(true);
        expect(fs.existsSync(path.join(dir, "src/routes/layout.tsx"))).toBe(true);
        expect(fs.existsSync(path.join(dir, ".gitignore"))).toBe(true);
        expect(fs.existsSync(path.join(dir, "llms.txt"))).toBe(true);

        if (preset) {
          expect(fs.existsSync(path.join(dir, "src/db/index.ts"))).toBe(true);
          expect(fs.existsSync(path.join(dir, "src/db/schema.ts"))).toBe(true);
          expect(fs.existsSync(path.join(dir, "drizzle.config.ts"))).toBe(true);
          if (preset === "d1") {
            const wrangler = JSON.parse(fs.readFileSync(path.join(dir, "wrangler.jsonc"), "utf8"));
            expect(wrangler.compatibility_flags).toContain("nodejs_als");
            expect(wrangler.d1_databases[0].binding).toBe("DB");
          }
        }
      }

      // Reject unknown presets and non-empty directory without --force
      expect(() => scaffoldProject(path.join(tmp, "bad"), { db: "mysql" as any })).toThrow(
        /Unsupported/,
      );
      expect(() => scaffoldProject(path.join(tmp, "app-default"))).toThrow(/already exists/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("compiles .server.ts aliases/re-exports, strips sentinel secrets from client code + sourcemaps, and emits V3 sourcemaps", () => {
    const sentinel = "SENTINEL_SERVER_SECRET_9941_DO_NOT_LEAK";
    const serverSrc = [
      `import { server as rpc } from '@fierst/c7t';`,
      `import { req } from '@fierst/c7t/server';`,
      `export { helperQuery as sharedQuery, type SharedDto } from './sub.server';`,
      `const internalSecret = "${sentinel}";`,
      `function formatInternal(tag: string) { return internalSecret + ':' + tag + ':' + req.method; }`,
      `export const readWithAlias = rpc(async <T extends string>(tag: T): Promise<string> => {`,
      `  return formatInternal(tag) satisfies string;`,
      `});`,
      `export const arrowFn = async (n: number) => n * 2;`,
    ].join("\n");

    const clientOut = compileC7tModule(serverSrc, {
      moduleUrl: "src\\server\\combo.server.ts",
      ssr: false,
      hashIds: true,
    })!;
    expect(clientOut.code).not.toContain(sentinel);
    expect(clientOut.code).not.toContain("SENTINEL_");
    expect(clientOut.code).not.toContain("@fierst/c7t/server");
    expect(clientOut.code).toContain("export { helperQuery as sharedQuery } from './sub.server';");
    expect(clientOut.code).toContain("export const readWithAlias = __c7tRpc(");
    expect(clientOut.code).toContain("export const arrowFn = __c7tRpc(");
    expect(clientOut.map.version).toBe(3);

    const serverOut = compileC7tModule(serverSrc, {
      moduleUrl: "src\\server\\combo.server.ts",
      ssr: true,
      hashIds: true,
    })!;
    expect(serverOut.code).toContain(sentinel);
    expect(serverOut.code).toContain("__c7tReg(");
    const ssrSm = new SourceMap(serverOut.map as any);
    const serverLines = serverOut.code.split("\n");
    const helperLine = serverLines.findIndex((l) => l.includes("formatInternal("));
    expect(helperLine).toBeGreaterThan(-1);
    const entry = ssrSm.findEntry(helperLine, serverLines[helperLine].indexOf("formatInternal"));
    expect("originalLine" in entry ? entry.originalLine : -1).toBeGreaterThanOrEqual(3);
  });

  it("strips colocated server() bodies + secrets and maps client JSX expressions via V3 SourceMap", () => {
    const sentinel = "COLOCATED_SECRET_XYZ_778";
    const routeSrc = [
      `import { server, head } from '@fierst/c7t';`,
      `import { cookies } from '@fierst/c7t/server';`,
      `const runSecretJob = server(async (name: string) => {`,
      `  const token = "${sentinel}" + (cookies.get('sid') ?? '');`,
      `  return name + ':' + token.length;`,
      `});`,
      `export default function* SecretPage() {`,
      `  const status = yield* runSecretJob('alpha');`,
      `  head({ title: 'Colocated' });`,
      `  return () => <main data-marker="ui-visible">{status}</main>;`,
      `}`,
    ].join("\n");

    const clientOut = compileC7tModule(routeSrc, {
      moduleUrl: "/src/routes/secret-page.tsx",
      ssr: false,
      hashIds: true,
    })!;
    expect(clientOut.code).not.toContain(sentinel);
    expect(clientOut.code).not.toContain("cookies");
    expect(clientOut.code).toContain("ui-visible");

    const sm = new SourceMap(clientOut.map as any);
    const lines = clientOut.code.split("\n");
    const jsxLine = lines.findIndex((l) => l.includes("ui-visible"));
    expect(jsxLine).toBeGreaterThan(-1);
    const entry = sm.findEntry(jsxLine, lines[jsxLine].indexOf("ui-visible"));
    expect("originalLine" in entry ? entry.originalLine : -1).toBe(9);
  });

  it("rejects non-function value exports from *.server.ts and client leaks of @fierst/c7t/server", () => {
    expect(() =>
      compileC7tModule(`export const LEAKED_SECRET = "sk_live_secret";`, {
        moduleUrl: "/src/server/keys.server.ts",
        ssr: false,
      }),
    ).toThrow(/cannot export non-function value "LEAKED_SECRET"/);

    expect(() =>
      compileC7tModule(`export default { apiKey: "secret" };`, {
        moduleUrl: "/src/server/default.server.ts",
        ssr: false,
      }),
    ).toThrow(/cannot export non-function value "default"/);

    expect(() =>
      compileC7tModule(
        `import { cookies } from '@fierst/c7t/server'; export function Bad() { return cookies.get('a'); }`,
        { moduleUrl: "/src/routes/bad.tsx", ssr: false },
      ),
    ).toThrow(/server-only/);
  });

  it("excludes tests and secrets in npm pack --dry-run and keeps every export target built cleanly", () => {
    const pack = JSON.parse(
      process.platform === "win32"
        ? execFileSync("cmd.exe", ["/d", "/s", "/c", "npm pack --dry-run --json"], {
            cwd: ROOT,
            encoding: "utf8",
          })
        : execFileSync("npm", ["pack", "--dry-run", "--json"], {
            cwd: ROOT,
            encoding: "utf8",
          }),
    )[0];
    const paths = (pack.files as { path: string }[]).map((f) => f.path);
    expect(paths).toContain("LICENSE");
    expect(paths).toContain("README.md");
    expect(paths).toContain("llms.txt");
    expect(paths.some((p) => p.startsWith("tests/"))).toBe(false);
    expect(paths.some((p) => p.startsWith("examples/"))).toBe(false);
    expect(paths.some((p) => p.endsWith(".env"))).toBe(false);

    for (const target of Object.values(selfPkg.exports as Record<string, any>)) {
      if (typeof target === "string") {
        expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
      } else {
        if (target.import) expect(fs.existsSync(path.join(ROOT, target.import))).toBe(true);
        if (target.types) expect(fs.existsSync(path.join(ROOT, target.types))).toBe(true);
      }
    }

    const llms = fs.readFileSync(path.join(ROOT, "llms.txt"), "utf8");
    expect(llms).toContain(`# c7t (Construct — @fierst/c7t) ${selfPkg.version}`);
    expect(llms).toContain("Cancellable NDJSON Server Streams");
    expect(llms).toContain("maxReceiptBytes");
    expect(llms).toContain("trustProxy");
  }, 20_000);
});
