import { createHash } from 'node:crypto';

import type { TaskRow } from '@/shared/types.js';
import type { ReefClient } from './reef-client.js';
import type { ReefTodoLinksDb } from './reef-todo-links.db.js';
import { mapTaskToTodo, type MappedTodo, type ReefTodo, type ReefTodoStatus } from './task-to-todo.js';

const TODO_STATUSES: readonly ReefTodoStatus[] = ['待办', '进行中', '阻塞', '已完成', '已取消'];

export type ReefTodoSyncDeps = {
  client: Pick<ReefClient, 'readSession' | 'readDoc' | 'writeDoc' | 'tree'>;
  links: ReefTodoLinksDb;
  getProjectName: (projectPath: string) => string;
  now?: () => Date;
  basePath?: string;
};

export type ReefTodoSyncService = {
  syncTask(task: TaskRow): Promise<void>;
};

type TodosDoc = { todos: ReefTodo[]; version: number | null };

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function formatShanghai(date: Date): string {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function nextTodoId(ids: string[]): string {
  let max = 0;
  for (const id of ids) {
    const m = /^T(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `T${String(max + 1).padStart(3, '0')}`;
}

const FIELD_NAMES: Record<string, string> = {
  title: '标题',
  status: '状态',
  priority: '优先级',
  due: '截止',
  tags: '标签',
  detail: '详情',
};

/** Mirrors assistant.py todo-update: mutates the item, appends history, returns whether anything changed. */
function applyTodoUpdate(item: ReefTodo, mapped: MappedTodo, ts: string): boolean {
  const notes: string[] = [];
  const changed: string[] = [];
  if (item.status !== mapped.status) notes.push(`[状态 ${item.status}→${mapped.status}]`);
  for (const key of ['title', 'due', 'tags', 'detail'] as const) {
    if (item[key] !== mapped[key]) {
      changed.push(FIELD_NAMES[key]);
      item[key] = mapped[key];
    }
  }
  if (item.priority !== mapped.priority) {
    changed.push(FIELD_NAMES.priority);
    item.priority = mapped.priority;
  }
  if (item.status !== mapped.status) {
    item.status = mapped.status;
    changed.push('状态');
  }
  if (!notes.length && !changed.length) return false;
  if (!notes.length) notes.push(`[更新] 修改了 ${changed.join('、')}`);
  item.updated = ts;
  item.history.push(`${ts} ${notes.join(' ')}`);
  return true;
}

function buildNewTodo(id: string, mapped: MappedTodo, ts: string): ReefTodo {
  return {
    id,
    title: mapped.title,
    status: mapped.status,
    priority: mapped.priority,
    due: mapped.due,
    tags: mapped.tags,
    created: ts,
    updated: ts,
    detail: mapped.detail,
    history: [`${ts} [新建] 状态=${mapped.status}`],
  };
}

export function createReefTodoSyncService(deps: ReefTodoSyncDeps): ReefTodoSyncService {
  const now = deps.now ?? (() => new Date());
  let queue: Promise<void> = Promise.resolve();

  function enqueue(fn: () => Promise<void>): Promise<void> {
    const run = queue.then(fn, fn).catch((err) => {
      console.warn('[reef-sync] 同步任务到 reef 失败', err instanceof Error ? err.message : err);
    });
    queue = run;
    return run;
  }

  function baseFor(user: string): string {
    const base = deps.basePath ?? process.env.ASSISTANT_REEF_BASE ?? `/users/${user}/personal-assistant`;
    return base.replace(/\/+$/, '');
  }

  async function readTodosDoc(docPath: string): Promise<TodosDoc> {
    const { content, version } = await deps.client.readDoc(docPath);
    if (content == null) return { todos: [], version };
    let data: unknown;
    try {
      data = JSON.parse(content);
    } catch {
      throw new Error(`${docPath} 解析失败`);
    }
    if (!data || typeof data !== 'object' || !Array.isArray((data as { todos?: unknown }).todos)) {
      throw new Error(`${docPath} 格式异常：应包含 todos 数组`);
    }
    return { todos: (data as { todos: ReefTodo[] }).todos, version };
  }

  async function writeTodosDoc(
    docPath: string,
    todos: ReefTodo[],
    version: number | null,
    ts: string,
    month?: string,
  ): Promise<void> {
    const doc: Record<string, unknown> = { schema: 1 };
    if (month) doc.month = month;
    doc.updated_at = ts;
    doc.todos = todos;
    await deps.client.writeDoc(docPath, JSON.stringify(doc, null, 2) + '\n', version);
  }

  async function collectArchiveIds(archiveDir: string): Promise<string[]> {
    let entries: Array<{ name: string; path: string; type: string }> = [];
    try {
      entries = await deps.client.tree(archiveDir);
    } catch {
      return [];
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.type !== 'doc' || !entry.name.endsWith('.json')) continue;
      const docPath = entry.path || `${archiveDir}/${entry.name}`;
      try {
        const doc = await readTodosDoc(docPath);
        for (const t of doc.todos) ids.push(t.id);
      } catch {
        // a broken archive file must not block id allocation
      }
    }
    return ids;
  }

  async function upsertArchive(archiveDir: string, month: string, item: ReefTodo, ts: string): Promise<void> {
    const archivePath = `${archiveDir}/${month}.json`;
    const doc = await readTodosDoc(archivePath);
    const idx = doc.todos.findIndex((t) => t.id === item.id);
    if (idx >= 0) doc.todos[idx] = item;
    else doc.todos.push(item);
    await writeTodosDoc(archivePath, doc.todos, doc.version, ts, month);
  }

  async function syncTaskNow(task: TaskRow): Promise<void> {
    // 定时任务的每次运行都会生成一条新 task（同一 source_schedule_id），逐条
    // 镜像会在待办里堆出「每 30 分钟一条」的噪音。定时运行不进 REEF 待办。
    if (task.source_schedule_id) return;
    const session = deps.client.readSession();
    if (!session?.tgt || !session.user) return;
    const base = baseFor(session.user);
    const todosPath = `${base}/todos/todos.json`;
    const archiveDir = `${base}/todos/archive`;

    const mapped = mapTaskToTodo(task, deps.getProjectName(task.project_path));
    if (!TODO_STATUSES.includes(mapped.status)) return;
    const hash = sha256(JSON.stringify(mapped));
    const link = deps.links.get(task.task_id);
    if (link && link.last_payload_hash === hash) return;

    const ts = formatShanghai(now());
    const month = ts.slice(0, 7);
    const isCompleted = mapped.status === '已完成' || mapped.status === '已取消';
    const activeDoc = await readTodosDoc(todosPath);

    if (isCompleted) {
      const todoId = link?.todo_id ?? null;
      const activeIdx = todoId ? activeDoc.todos.findIndex((t) => t.id === todoId) : -1;
      if (activeIdx >= 0) {
        const item = activeDoc.todos[activeIdx];
        applyTodoUpdate(item, mapped, ts);
        activeDoc.todos.splice(activeIdx, 1);
        // Archive first, then remove from active: a retry after a partial failure
        // finds the item still active and upserts the archive entry by id.
        await upsertArchive(archiveDir, month, item, ts);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        deps.links.upsert(task.task_id, item.id, hash, month);
        return;
      }
      const targetMonth = link?.archive_month || month;
      const archivePath = `${archiveDir}/${targetMonth}.json`;
      const archiveDoc = await readTodosDoc(archivePath);
      const archivedIdx = todoId ? archiveDoc.todos.findIndex((t) => t.id === todoId) : -1;
      if (archivedIdx >= 0) {
        const item = archiveDoc.todos[archivedIdx];
        applyTodoUpdate(item, mapped, ts);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, targetMonth);
        deps.links.upsert(task.task_id, item.id, hash, targetMonth);
        return;
      }
      const ids = [...activeDoc.todos.map((t) => t.id), ...(await collectArchiveIds(archiveDir))];
      const item = buildNewTodo(nextTodoId(ids), mapped, ts);
      if (targetMonth === month) {
        archiveDoc.todos.push(item);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, month);
      } else {
        await upsertArchive(archiveDir, month, item, ts);
      }
      deps.links.upsert(task.task_id, item.id, hash, month);
      return;
    }

    // Not completed: if it was archived before, move it back to todos.json.
    if (link?.archive_month) {
      const archivePath = `${archiveDir}/${link.archive_month}.json`;
      const archiveDoc = await readTodosDoc(archivePath);
      const archivedIdx = archiveDoc.todos.findIndex((t) => t.id === link.todo_id);
      if (archivedIdx >= 0) {
        const item = archiveDoc.todos[archivedIdx];
        applyTodoUpdate(item, mapped, ts);
        const activeIdx = activeDoc.todos.findIndex((t) => t.id === item.id);
        if (activeIdx >= 0) activeDoc.todos[activeIdx] = item;
        else activeDoc.todos.push(item);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        archiveDoc.todos.splice(archivedIdx, 1);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, link.archive_month);
        deps.links.upsert(task.task_id, item.id, hash, null);
        return;
      }
    }

    if (link) {
      const idx = activeDoc.todos.findIndex((t) => t.id === link.todo_id);
      if (idx >= 0) {
        const item = activeDoc.todos[idx];
        applyTodoUpdate(item, mapped, ts);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        deps.links.upsert(task.task_id, link.todo_id, hash, null);
        return;
      }
    }

    const ids = [...activeDoc.todos.map((t) => t.id), ...(await collectArchiveIds(archiveDir))];
    const item = buildNewTodo(nextTodoId(ids), mapped, ts);
    activeDoc.todos.push(item);
    await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
    deps.links.upsert(task.task_id, item.id, hash, null);
  }

  async function syncWithRetry(task: TaskRow): Promise<void> {
    try {
      await syncTaskNow(task);
    } catch {
      // Version conflict / transient read-write race: re-read and try once more.
      await syncTaskNow(task);
    }
  }

  return {
    syncTask(task: TaskRow): Promise<void> {
      return enqueue(() => syncWithRetry(task));
    },
  };
}
