import assert from 'node:assert/strict';
import test from 'node:test';

import type { TaskRow } from '@/shared/types.js';
import { mapTaskPriority, mapTaskStatus, mapTaskToTodo } from '../task-to-todo.js';

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: 't1',
    project_path: '/work/lovdex',
    title: '修复登录',
    description: '登录偶发 401',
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

test('status mapping covers all columns, blocked/failed, and archived→已完成', () => {
  assert.equal(mapTaskStatus({ status: 'todo', sub_status: null }), '待办');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'running' }), '进行中');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'blocked' }), '阻塞');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'failed' }), '阻塞');
  assert.equal(mapTaskStatus({ status: 'in_review', sub_status: 'done' }), '进行中');
  assert.equal(mapTaskStatus({ status: 'done', sub_status: null }), '已完成');
  assert.equal(mapTaskStatus({ status: 'archived', sub_status: null }), '已完成');
});

test('priority mapping P0/P1→高, P2→中, P3→低', () => {
  assert.equal(mapTaskPriority('P0'), '高');
  assert.equal(mapTaskPriority('P1'), '高');
  assert.equal(mapTaskPriority('P2'), '中');
  assert.equal(mapTaskPriority('P3'), '低');
});

test('title prefixes project name; detail is one-line joined; due/tags mapped', () => {
  const mapped = mapTaskToTodo(
    task({ priority: 'P1', deadline: '2026-12-31', remark: '需要回归', ai_summary: '已修复\n并验证' }),
    'Lovdex',
  );
  assert.equal(mapped.title, 'Lovdex · 修复登录');
  assert.equal(mapped.status, '待办');
  assert.equal(mapped.priority, '高');
  assert.equal(mapped.due, '2026-12-31');
  assert.equal(mapped.tags, 'bug');
  assert.match(mapped.detail, /登录偶发 401/);
  assert.match(mapped.detail, /备注：需要回归/);
  assert.match(mapped.detail, /项目：\/work\/lovdex/);
  assert.match(mapped.detail, /截止：2026-12-31/);
  assert.match(mapped.detail, /AI 摘要：已修复 并验证/);
  assert.ok(!mapped.detail.includes('\n'));
});

test('empty project name → bare title; archived adds 归档 tag', () => {
  const mapped = mapTaskToTodo(task({ status: 'archived', title: '' }), '');
  assert.equal(mapped.title, '（无标题）');
  assert.equal(mapped.status, '已完成');
  assert.equal(mapped.tags, 'bug 归档');
});

test('session id and description are omitted from detail when absent', () => {
  const mapped = mapTaskToTodo(task({ description: null, session_id: null }), 'P');
  assert.equal(mapped.detail, '项目：/work/lovdex');
});
