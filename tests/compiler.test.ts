import { describe, expect, it } from "vite-plus/test";
import { compileC7tModule } from "../src/vite.ts";

describe("@fierst/c7t/vite Oxc compiler transforms", () => {
  it("replaces *.server.ts modules on client with pure RPC & stream stubs (zero server imports)", () => {
    const src = `
      import * as v from 'valibot';
      import { server } from '@fierst/c7t';
      import { req } from '@fierst/c7t/server';
      import { db } from '../lib/db';

      export async function getTasks(projectId: string) {
        return db.tasks.where({ projectId, user: req.user.id });
      }

      export const createTask = server(v.string(), async (title) => {
        return db.tasks.insert({ title });
      });

      export async function* streamLogs(projectId: string) {
        yield { line: projectId };
      }
    `;

    const clientOut = compileC7tModule(src, {
      moduleUrl: "/src/server/tasks.server.ts",
      ssr: false,
      hashIds: false,
    })!;

    expect(clientOut.rpcs).toEqual([
      { name: "getTasks", id: "/src/server/tasks.server.ts#getTasks", isStream: false },
      { name: "createTask", id: "/src/server/tasks.server.ts#createTask", isStream: false },
      { name: "streamLogs", id: "/src/server/tasks.server.ts#streamLogs", isStream: true },
    ]);
    expect(clientOut.code).not.toContain("valibot");
    expect(clientOut.code).not.toContain("../lib/db");
    expect(clientOut.code).not.toContain("@fierst/c7t/server");
    expect(clientOut.code).toContain("export const getTasks = __c7tRpc(");
    expect(clientOut.code).toContain("export const createTask = __c7tRpc(");
    expect(clientOut.code).toContain("export const streamLogs = __c7tStream(");

    const serverOut = compileC7tModule(src, {
      moduleUrl: "/src/server/tasks.server.ts",
      ssr: true,
      hashIds: false,
    })!;
    expect(serverOut.code).toContain(
      "import { registerServerFn as __c7tReg } from '@fierst/c7t/server';",
    );
    expect(serverOut.code).toContain('__c7tReg("/src/server/tasks.server.ts#getTasks"');
    expect(serverOut.code).toContain('__c7tReg("/src/server/tasks.server.ts#createTask"');
    expect(serverOut.code).toContain('__c7tReg("/src/server/tasks.server.ts#streamLogs"');
  });

  it("transforms colocated server() calls inside .tsx routes and prunes dead server-only imports", () => {
    const routeSrc = `
      import * as v from 'valibot';
      import { server, signal } from '@fierst/c7t';
      import { req } from '@fierst/c7t/server';
      import { db, type TaskRecord } from '../../lib/db';
      import { Badge } from '../../components/Badge';

      const loadTasks = server(async (id: string): Promise<TaskRecord[]> => {
        return db.tasks.forUser(req.user.id, id);
      });

      const addTask = server(v.string(), async (title) => {
        return db.tasks.add(title);
      });

      const watchProgress = server(async function* (id: string) {
        yield { id, pct: 50 };
      });

      export default function* Page(props: { id: string }) {
        const count = signal(0);
        const items: TaskRecord[] = yield* loadTasks(props.id);
        return () => (
          <div>
            <Badge count={count()} />
            <button onClick={() => addTask('hello')}>{items.length}</button>
          </div>
        );
      }
    `;

    const clientOut = compileC7tModule(routeSrc, {
      moduleUrl: "/src/routes/projects/[id].tsx",
      ssr: false,
      hashIds: true,
    })!;

    // Hashed production IDs hide internal file paths!
    expect(clientOut.rpcs).toHaveLength(3);
    expect(clientOut.rpcs[0].id).toMatch(/^c7t_[0-9a-f]{12}$/);
    expect(clientOut.rpcs[2].isStream).toBe(true);

    // Server-only runtime imports stripped; client imports (`signal`, `Badge`, `type TaskRecord`) preserved!
    expect(clientOut.code).not.toContain("valibot");
    expect(clientOut.code).not.toContain("@fierst/c7t/server");
    expect(clientOut.code).not.toContain("db.tasks");
    expect(clientOut.code).toContain("signal");
    expect(clientOut.code).toContain("Badge");
    expect(clientOut.code).toContain("__c7tRpc(");
    expect(clientOut.code).toContain("__c7tStream(");
  });

  it("throws a build error when @fierst/c7t/server is referenced in client code outside server()", () => {
    const leakySrc = `
      import { req } from '@fierst/c7t/server';
      export default function LeakyComponent() {
        return <div>{req.url}</div>;
      }
    `;

    expect(() =>
      compileC7tModule(leakySrc, {
        moduleUrl: "/src/routes/leaky.tsx",
        ssr: false,
      }),
    ).toThrow(/server-only/i);
  });
});
