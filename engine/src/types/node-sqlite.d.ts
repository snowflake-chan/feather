declare module 'node:sqlite' {
  export interface StatementSync {
    setReturnArrays(enabled: boolean): void;
    columns(): { name: string }[];
    iterate(...params: any[]): IterableIterator<(number | string | Uint8Array | null)[]>;
    run(...params: any[]): { changes: number; lastInsertRowid: number | bigint };
    get(...params: any[]): any;
    all(...params: any[]): any[];
  }

  export class DatabaseSync {
    constructor(
      path: string,
      options?: {
        open?: boolean;
        readOnly?: boolean;
        enableForeignKeyConstraints?: boolean;
        allowExtension?: boolean;
        timeout?: number;
      },
    );
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
