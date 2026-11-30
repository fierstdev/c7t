export type DbPreset = "sqlite" | "postgres" | "d1";

export interface ScaffoldOptions {
  name?: string;
  force?: boolean;
  db?: DbPreset;
}

export declare function scaffoldProject(targetDir: string, options?: ScaffoldOptions): string;
