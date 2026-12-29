import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CommonSQL } from './types';

export function nativeSQL(filename: string): CommonSQL {
  return {
    open({ chunkSize, onReady, onError }) {
      try {
        mkdirSync(dirname(filename), { recursive: true });
        const db = new DatabaseSync(filename, { allowExtension: false });
        db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF');
        const cursors = new Set<() => void>();
        onReady({
          prepareSQL: parts => parts.join(' ? '),
          query(query) {
            try {
              // Node 22 has no SQLite authorizer. Keep file operations and
              // connection-wide configuration out of the script API.
              const sql = query.sqlExpr.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
              if (!/^(select|with|values|insert|update|delete|replace|create|alter|drop|begin|commit|end|rollback|savepoint|release|explain|analyze|reindex)\b/i.test(sql))
                throw Error('Unsupported SQLite operation');
              const statement = db.prepare(query.sqlExpr);
              statement.setReturnArrays(true);
              const columns = statement.columns().map(column => column.name);
              const params = query.params.map(value => typeof value === 'boolean' ? Number(value) : value);
              const iterator = statement.iterate(...params);
              const abort = () => {
                if (cursors.delete(abort)) iterator.return?.();
              };
              cursors.add(abort);
              query.onReady(() => {
                if (!cursors.has(abort)) return;
                try {
                  const rows: (string | number | Uint8Array | null)[][] = [];
                  while (rows.length < Math.max(1, chunkSize)) {
                    const row = iterator.next();
                    if (row.done) {
                      abort();
                      break;
                    }
                    rows.push(row.value);
                  }
                  if (rows.length) query.onRows(columns, rows);
                  if (!cursors.has(abort)) query.onDone();
                } catch (error) {
                  abort();
                  query.onError(error as Error);
                }
              }, () => {
                if (!cursors.has(abort)) return;
                abort();
                query.onDone();
              });
            } catch (error) {
              query.onError(error as Error);
            }
          },
          close(callback) {
            try {
              for (const abort of cursors) abort();
              db.close();
              callback.onSuccess();
            } catch (error) {
              callback.onError(error as Error);
            }
          },
        });
      } catch (error) {
        onError(error as Error);
      }
    },
  };
}
