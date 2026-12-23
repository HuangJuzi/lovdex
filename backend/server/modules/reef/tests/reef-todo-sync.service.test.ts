import assert from 'node:assert/strict';
import test from 'node:test';

import type { TaskRow } from '@/shared/types.js';
import { createReefTodoSyncService } from '../reef-todo-sync.service.js';
import type { ReefClient, ReefDocMeta, ReefSession } from '../reef-client.js';
import type { ReefTodoLinksDb, ReefTodoLinkRow } from '../reef-todo-links.db.js';

function makeFakeClient(opts: { session?: ReefSession | null } = {}) {
  const docs = new Map<string, { content: string; version: number }>();
  const writes: string[] = [];
  let session: ReefSession | null = opts.session === undefined ? { user: 'alice', tgt: 'TGT' } : opts.session;
  const client: ReefClient = {
    issuer: 'https://reef.test',
    sessionPath: '/tmp/fake',
    readSession: () => session,
    saveSession: (u, t) => {
      session = { user: u, tgt: t };
    },
    clearSession: () => {
      session = null;
    },
    readDoc: async (p: string): Promise<ReefDocMeta> => {
      const d = docs.get(p);
      return d ? { content: d.content, version: d.version } : { content: null, version: null };
    },
    writeDoc: async (p: string, text: string, baseVersion?: number | null) => {
      const cur = docs.get(p);
      if (baseVersion != null && cur && cur.version !== baseVersion) throw new Error('VERSION_CONFLICT');
      docs.set(p, { content: text, version: (cur?.version ?? 0) + 1 });
      writes.push(p);
    },
    tree: async (dir: string) => {
      const prefix = `${dir}/`;
      const entries: Array<{ name: string; path: string; type: string }> = [];
      for (const p of docs.keys()) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          entries.push({ name: p.slice(prefix.length), path: p, type: 'doc' });
        }
      }
      return entries;
    },
    login: async () => ({ status: 'ok' }),
    whoami: async () => ({ user: 'alice' }),
  };
  return { client, docs, writes };
}

function makeLinks() {
  const map = new Map<string, ReefTodoLinkRow>();
  const links: ReefTodoLinksDb = {
    get: (id) => map.get(id) ?? null,
    upsert: (taskId, todoId, hash, archiveMonth) => {
      map.set(taskId, {
        task_id: taskId,
        todo_id: todoId,
        last_payload_hash: hash,
        archive_month: archiveMonth,
        updated_at: '',
      });
    },
    remove: (id) => {
      map.delete(id);
    },
  };
  return { links, map };
}

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: 't1',
    project_path: '/work/p',
    title: '修复登录',
    description: 'd',
    status: 'todo',
    sub_status: null,
    executor_provider: 'claude',
    executor_model: null,
    position: 1,
    session_id: null,
    source_schedule_id: null,
    permission_mode: 'default',
    started_at: null,
    completed_at: null,
    created_at: '2026-12-23T01:00:00.000Z',
    updated_at: '2026-12-23T01:00:00.000Z',
    ai_summary: null,
    verdict_reason: null,
    verdict_at: null,
    priority: 'P2',
    deadline: null,
    is_operator: 0,
    label: 'bug',
    remark: null,
    context_summary: null,
    context_source_session_id: null,
    context_mode: 'none',
    context_status: null,
    context_raw: null,
    ...overrides,
  } as TaskRow;
}

const fixedNow = () => new Date('2026-12-23T02:00:00Z'); // 10:00 Asia/Shanghai

function setup(opts: { session?: ReefSession | null } = {}) {
  const fake = makeFakeClient(opts);
  const { links, map } = makeLinks();
  const svc = createReefTodoSyncService({
    client: fake.client,
    links,
    getProjectName: () => 'Lovdex',
    now: fixedNow,
  });
  const todosPath = '/users/alice/personal-assistant/todos/todos.json';
  const readTodos = () => JSON.parse(fake.docs.get(todosPath)?.content ?? '{"todos":[]}').todos;
  const readArchive = (month: string) =>
    JSON.parse(fake.docs.get(`/users/alice/personal-assistant/todos/archive/${month}.json`)?.content ?? '{"todos":[]}').todos;
  return { ...fake, map, svc, todosPath, readTodos, readArchive };
}

test('not logged in → no network reads or writes', async () => {
  const { svc, writes, docs } = setup({ session: null });
  await svc.syncTask(task());
  assert.equal(writes.length, 0);
  assert.equal(docs.size, 0);
});

test('first sync creates T001 in todos.json with mapped fields and saves link', async () => {
  const { svc, map, readTodos, writes } = setup();
  await svc.syncTask(task({ priority: 'P1', deadline: '2026-12-31' }));
  const todos = readTodos();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].id, 'T001');
  assert.equal(todos[0].title, 'Lovdex · 修复登录');
  assert.equal(todos[0].status, '待办');
  assert.equal(todos[0].priority, '高');
  assert.equal(todos[0].due, '2026-12-31');
  assert.equal(todos[0].tags, 'bug');
  assert.equal(todos[0].created, '2026-12-23 10:00:00');
  assert.deepEqual(todos[0].history, ['2026-12-23 10:00:00 [新建] 状态=待办']);
  assert.equal(map.get('t1')?.todo_id, 'T001');
  assert.equal(writes.length, 1);
});

test('unchanged payload does not write again', async () => {
  const { svc, writes } = setup();
  await svc.syncTask(task());
  const count = writes.length;
  await svc.syncTask(task());
  assert.equal(writes.length, count);
});

test('priority change updates the same todo and records history', async () => {
  const { svc, readTodos } = setup();
  await svc.syncTask(task());
  await svc.syncTask(task({ priority: 'P0' }));
  const todos = readTodos();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].priority, '高');
  assert.match(todos[0].history.at(-1), /\[更新\] 修改了 优先级/);
});

test('done moves todo out of todos.json into archive/<month>.json', async () => {
  const { svc, readTodos, readArchive } = setup();
  await svc.syncTask(task({ status: 'in_progress', sub_status: 'running' }));
  await svc.syncTask(task({ status: 'done', sub_status: null }));
  assert.equal(readTodos().length, 0);
  const archived = readArchive('2026-12');
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, 'T001');
  assert.equal(archived[0].status, '已完成');
  assert.match(archived[0].history.at(-1), /\[状态 进行中→已完成\]/);
});

test('archived also becomes 已完成 and adds 归档 tag', async () => {
  const { svc, readArchive } = setup();
  await svc.syncTask(task({ status: 'archived' }));
  const archived = readArchive('2026-12');
  assert.equal(archived[0].status, '已完成');
  assert.equal(archived[0].tags, 'bug 归档');
});

test('reopening a done task moves it back from archive to todos.json', async () => {
  const { svc, readTodos, readArchive } = setup();
  await svc.syncTask(task({ status: 'done' }));
  await svc.syncTask(task({ status: 'todo' }));
  assert.equal(readArchive('2026-12').length, 0);
  const active = readTodos();
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'T001');
  assert.equal(active[0].status, '待办');
  assert.match(active[0].history.at(-1), /\[状态 已完成→待办\]/);
});

test('next id accounts for archived todos (T002 after archived T001)', async () => {
  const { svc, readTodos } = setup();
  await svc.syncTask(task({ task_id: 't1', status: 'done' }));
  await svc.syncTask(task({ task_id: 't2', title: '新任务' }));
  const active = readTodos();
  assert.equal(active[0].id, 'T002');
});

test('concurrent syncs are serialized (second sees first write, no lost update)', async () => {
  const { svc, readTodos } = setup();
  await Promise.all([
    svc.syncTask(task({ task_id: 't1', title: 'A' })),
    svc.syncTask(task({ task_id: 't2', title: 'B' })),
  ]);
  const active = readTodos();
  assert.equal(active.length, 2);
  assert.deepEqual(
    active.map((t: { id: string }) => t.id).sort(),
    ['T001', 'T002'],
  );
});

test('scheduled-task runs (source_schedule_id set) are never mirrored', async () => {
  const { svc, writes, docs, map } = setup();
  await svc.syncTask(task({ task_id: 's1', source_schedule_id: 'sched-1' }));
  await svc.syncTask(task({ task_id: 's2', source_schedule_id: 'sched-1', status: 'done' }));
  assert.equal(writes.length, 0);
  assert.equal(docs.size, 0);
  assert.equal(map.size, 0);
});

test('scheduled-task run that already had a link is skipped too', async () => {
  const { svc, map, writes } = setup();
  map.set('s1', {
    task_id: 's1',
    todo_id: 'T011',
    last_payload_hash: 'stale',
    archive_month: null,
    updated_at: '',
  });
  await svc.syncTask(task({ task_id: 's1', source_schedule_id: 'sched-1', status: 'done' }));
  assert.equal(writes.length, 0);
});
