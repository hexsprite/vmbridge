/** A value SQLite can bind. No booleans: Durable Object SQL does not take them. */
export type SqlValue = string | number | bigint | null | Uint8Array;

/**
 * The synchronous SQLite access the server core uses. Bun implements it with bun:sqlite (see bun/sqlite.ts); a
 * Durable Object can implement it with `ctx.storage.sql`, which allows at most 100 bound values per statement.
 */
export interface Sql {
  all<T>(sql: string, ...binds: SqlValue[]): T[];
  /** The first row, or undefined when there is none. */
  one<T>(sql: string, ...binds: SqlValue[]): T | undefined;
  /** Runs one statement. Returns how many rows it changed. */
  run(sql: string, ...binds: SqlValue[]): number;
  /** Runs a script of one or more statements without bound values, such as a migration. */
  exec(sql: string): void;
  /** Runs `fn` atomically and returns its result. A throw rolls everything back. */
  transaction<T>(fn: () => T): T;
  /**
   * Runs `fn`, whose writes need not reach the disk before it returns. A crash of VM Bridge loses none of them, but a
   * power cut can undo the latest. Only for frequent writes that VMs report again, never for the only record of something,
   * such as a VM's ID or a sign-in. The next write outside of this takes the earlier ones to the disk with it.
   */
  unsynced<T>(fn: () => T): T;
}
