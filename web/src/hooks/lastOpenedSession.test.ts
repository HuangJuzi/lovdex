import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LAST_OPENED_SESSION_KEY,
  readLastOpenedSessionId,
  writeLastOpenedSessionId,
  clearLastOpenedSessionId,
  findProjectSessionById,
  shouldRestoreLastSession,
} from './lastOpenedSession';
import type { Project } from '../types/app';

test('storage helpers round-trip through localStorage', () => {
  const store = new Map<string, string>();
  // node:test 环境没有浏览器 localStorage，注入一个假实现。
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; },
  };

  assert.equal(readLastOpenedSessionId(), null);
  writeLastOpenedSessionId('sess-1');
  assert.equal(store.get(LAST_OPENED_SESSION_KEY), 'sess-1');
  assert.equal(readLastOpenedSessionId(), 'sess-1');
  clearLastOpenedSessionId();
  assert.equal(readLastOpenedSessionId(), null);
});

test('findProjectSessionById returns the owning project and session', () => {
  const session = { id: 's1' };
  const project = {
    projectId: 'p1',
    sessions: [{ id: 's1' }, { id: 's2' }],
  } as unknown as Project;
  const match = findProjectSessionById([project], 's1');
  assert.equal(match?.project, project);
  assert.equal(match?.session.id, 's1');
});

test('findProjectSessionById returns null when missing', () => {
  const project = { projectId: 'p1', sessions: [{ id: 's1' }] } as unknown as Project;
  assert.equal(findProjectSessionById([project], 'nope'), null);
  assert.equal(findProjectSessionById([], 's1'), null);
});

const restoreBase = {
  hasUrlSessionId: false,
  projectCount: 2,
  alreadyRestored: false,
  hasInitialProjectPath: false,
  userHasSelected: false,
};

test('shouldRestoreLastSession is true on a clean mount with projects loaded', () => {
  assert.equal(shouldRestoreLastSession(restoreBase), true);
});

test('shouldRestoreLastSession waits until projects have loaded', () => {
  assert.equal(shouldRestoreLastSession({ ...restoreBase, projectCount: 0 }), false);
});

test('shouldRestoreLastSession skips when the URL already targets a session', () => {
  assert.equal(shouldRestoreLastSession({ ...restoreBase, hasUrlSessionId: true }), false);
});

test('shouldRestoreLastSession skips when a deep-link project path is present', () => {
  assert.equal(shouldRestoreLastSession({ ...restoreBase, hasInitialProjectPath: true }), false);
});

test('shouldRestoreLastSession skips after it has already restored once', () => {
  assert.equal(shouldRestoreLastSession({ ...restoreBase, alreadyRestored: true }), false);
});

test('shouldRestoreLastSession never clobbers an explicit user selection', () => {
  // Regression: an early manual project click must not be overwritten when the
  // projects payload arrives a moment later and re-runs the restore effect.
  assert.equal(shouldRestoreLastSession({ ...restoreBase, userHasSelected: true }), false);
});
