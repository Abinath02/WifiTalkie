declare module 'node:sqlite' {
  export type SQLInputValue = null | number | bigint | string | Uint8Array;
  export interface StatementResultingChanges {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  }
  export interface StatementSync {
    run(...params: SQLInputValue[]): StatementResultingChanges;
    all(...params: SQLInputValue[]): Record<string, unknown>[];
  }
  export class DatabaseSync {
    constructor(location: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}

declare module 'node:fs' {
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array): void;
  export function existsSync(path: string): boolean;
  export default {
    mkdtempSync,
    rmSync,
    readFileSync,
    writeFileSync,
    existsSync,
  };
}

declare module 'node:os' {
  export function tmpdir(): string;
  export default {
    tmpdir,
  };
}

declare module 'node:path' {
  export function join(...paths: string[]): string;
  export default {
    join,
  };
}
