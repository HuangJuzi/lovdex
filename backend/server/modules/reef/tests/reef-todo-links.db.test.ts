import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { REEF_TODO_LINKS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';
import { createReefTodoLinksDb } from '../reef-todo-links.db.js';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(REEF_TODO_LINKS_TABLE_SCHEMA_SQL);
  return createReefTodoLinksDb(db);
}

test('upsert inserts then updates hash and archive month', () => {
  const links = makeDb();
  assert.equal(links.get('t1'), null);
  links.upsert('t1', 'T001', 'h1', null);
  assert.equal(links.get('t1')?.todo_id, 'T001');
  assert.equal(links.get('t1')?.last_payload_hash, 'h1');
  assert.equal(links.get('t1')?.archive_month, null);
  links.upsert('t1', 'T001', 'h2', '2026-12');
  const row = links.get('t1');
  assert.equal(row?.last_payload_hash, 'h2');
  assert.equal(row?.archive_month, '2026-12');
});

test('remove deletes the link', () => {
  const links = makeDb();
  links.upsert('t1', 'T001', 'h1', null);
  links.remove('t1');
  assert.equal(links.get('t1'), null);
});
