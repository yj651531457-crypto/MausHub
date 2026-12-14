import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';
import { drizzle as drizzleBetterSqlite } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import { runMigrations } from './migrations.js';

export type DrizzleDb = BaseSQLiteDatabase<'sync', unknown, typeof schema>;

export interface MausHubDb {
  db: DrizzleDb;
  raw: DatabaseSync;
  transaction<T>(fn: () => T): T;
  backupTo(destPath: string): Promise<void>;
  close(): void;
}

function createBetterSqliteShim(native: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = native.prepare(sql);
      let rawMode = false;
      const bindParams = (args: unknown[]): SQLInputValue[] => {
        if (args.length === 1 && Array.isArray(args[0])) {
          return args[0] as SQLInputValue[];
        }
        return args as SQLInputValue[];
      };
      const api = {
        raw(enable = true) {
          rawMode = enable;
          return api;
        },
        get(...args: unknown[]) {
          const params = bindParams(args);
          if (rawMode) {
            const rows = api.all(...args) as unknown[][];
            return rows[0];
          }
          return stmt.get(...params);
        },
        all(...args: unknown[]) {
          const params = bindParams(args);
          const rows = stmt.all(...params) as Record<string, unknown>[];
          if (!rawMode) return rows;
          return rows.map((r) => Object.values(r));
        },
        run(...args: unknown[]) {
          const params = bindParams(args);
          return stmt.run(...params);
        },
      };
      return api;
    },
    exec(sql: string) {
      native.exec(sql);
    },
    close() {
      native.close();
    },
  };
}

export function openDatabase(dbPath: string): MausHubDb {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA synchronous = NORMAL;');
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec('PRAGMA busy_timeout = 5000;');

  runMigrations(raw);

  // Use drizzle-orm/better-sqlite3 with our synchronous node:sqlite shim.
  const shim = createBetterSqliteShim(raw);
  const db = drizzleBetterSqlite(shim as never, { schema }) as unknown as DrizzleDb;

  let txDepth = 0;

  return {
    db,
    raw,
    transaction<T>(fn: () => T): T {
      const isOuter = txDepth === 0;
      const savepoint = `sp_${txDepth}`;
      txDepth += 1;
      raw.exec(isOuter ? 'BEGIN IMMEDIATE;' : `SAVEPOINT ${savepoint};`);
      try {
        const result = fn();
        raw.exec(isOuter ? 'COMMIT;' : `RELEASE SAVEPOINT ${savepoint};`);
        return result;
      } catch (err) {
        try {
          raw.exec(isOuter ? 'ROLLBACK;' : `ROLLBACK TO SAVEPOINT ${savepoint};`);
        } catch {
          // Ignore rollback failure if connection is already closed.
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    async backupTo(destPath: string): Promise<void> {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
      const escaped = destPath.replace(/'/g, "''");
      raw.exec(`VACUUM INTO '${escaped}';`);
    },
    close(): void {
      raw.close();
    },
  };
}
