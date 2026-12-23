import type BetterSqlite3 from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

export type ReefTodoLinkRow = {
  task_id: string;
  todo_id: string;
  last_payload_hash: string;
  archive_month: string | null;
  updated_at: string;
};

export type ReefTodoLinksDb = {
  get(taskId: string): ReefTodoLinkRow | null;
  upsert(taskId: string, todoId: string, hash: string, archiveMonth: string | null): void;
  remove(taskId: string): void;
};

/** DI factory: production uses the shared connection; tests pass an in-memory DB. */
export function createReefTodoLinksDb(connection?: BetterSqlite3.Database): ReefTodoLinksDb {
  const db = connection ?? getConnection();
  return {
    get(taskId: string): ReefTodoLinkRow | null {
      const row = db.prepare('SELECT * FROM reef_todo_links WHERE task_id = ?').get(taskId) as
        | ReefTodoLinkRow
        | undefined;
      return row ?? null;
    },
    upsert(taskId: string, todoId: string, hash: string, archiveMonth: string | null): void {
      db.prepare(
        `INSERT INTO reef_todo_links (task_id, todo_id, last_payload_hash, archive_month, updated_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(task_id) DO UPDATE SET
           todo_id = excluded.todo_id,
           last_payload_hash = excluded.last_payload_hash,
           archive_month = excluded.archive_month,
           updated_at = CURRENT_TIMESTAMP`,
      ).run(taskId, todoId, hash, archiveMonth);
    },
    remove(taskId: string): void {
      db.prepare('DELETE FROM reef_todo_links WHERE task_id = ?').run(taskId);
    },
  };
}
