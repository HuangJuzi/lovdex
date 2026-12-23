import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { tasksDb } from '@/modules/database/repositories/tasks.db.js';
import type { TaskRow } from '@/shared/types.js';
import { createTasksService } from '../services/tasks.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'task-reef-hook-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test('onTaskUpserted fires on create, status change and update', async () => {
  await withIsolatedDatabase(async () => {
    projectsDb.createProjectPath('/tmp/hook-repo');
    const seen: Array<{ id: string; status: string; priority: string }> = [];
    const svc = createTasksService(tasksDb, {
      broadcast: () => {},
      onTaskUpserted: (task: TaskRow) => seen.push({ id: task.task_id, status: task.status, priority: task.priority }),
    });
    const created = await svc.createTask({ title: 't', projectPath: '/tmp/hook-repo', executorProvider: 'claude' });
    svc.applyStatusChange(created.task_id, 'in_progress', 'user');
    await svc.updateTask(created.task_id, { priority: 'P0' });
    assert.equal(seen.length, 3);
    assert.equal(seen[0].status, 'todo');
    assert.equal(seen[1].status, 'in_progress');
    assert.equal(seen[2].priority, 'P0');
  });
});

test('a throwing onTaskUpserted hook does not break task creation', async () => {
  await withIsolatedDatabase(async () => {
    projectsDb.createProjectPath('/tmp/hook-repo2');
    const svc = createTasksService(tasksDb, {
      broadcast: () => {},
      onTaskUpserted: () => {
        throw new Error('boom');
      },
    });
    const created = await svc.createTask({ title: 't', projectPath: '/tmp/hook-repo2', executorProvider: 'claude' });
    assert.equal(created.status, 'todo');
  });
});
