export interface ScaffoldOptions {
  name?: string;
  force?: boolean;
}

export declare function scaffoldProject(targetDir: string, options?: ScaffoldOptions): string;
