import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHAT_HISTORY_RAIL_STORAGE_KEY,
  readChatHistoryRailPreference,
  writeChatHistoryRailPreference,
} from './chatHistoryRailPreference';

test('没有值时默认开启', () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage;
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, value); },
  };
  try {
    assert.equal(readChatHistoryRailPreference(), true);
    writeChatHistoryRailPreference(false);
    assert.equal(store.get(CHAT_HISTORY_RAIL_STORAGE_KEY), 'false');
    assert.equal(readChatHistoryRailPreference(), false);
    writeChatHistoryRailPreference(true);
    assert.equal(readChatHistoryRailPreference(), true);
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = original;
  }
});

test('localStorage 不可用时降级为默认开启', () => {
  const original = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: () => { throw new Error('denied'); },
    setItem: () => { throw new Error('denied'); },
  };
  try {
    assert.equal(readChatHistoryRailPreference(), true);
    assert.doesNotThrow(() => writeChatHistoryRailPreference(false));
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = original;
  }
});
