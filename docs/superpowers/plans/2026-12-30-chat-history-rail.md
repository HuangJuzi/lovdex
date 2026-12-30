# 对话历史导航条（Chat History Rail）迁移实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 sophclaw-intranet-web 的「对话历史导航条」迁移到 Lovdex 聊天页：按用户提问生成右侧刻度，支持悬停预览、点击平滑跳转并高亮、滚动联动激活、键盘操作与响应式容量。

**Architecture:** 三层迁移——纯函数层 `chatHistoryRail.ts`（过滤/去重/摘要/容量/激活计算，无 DOM 依赖）、React Hook `useChatHistoryRail.ts`（容器测量、滚动/尺寸监听、跳转高亮、偏好读取）、展示组件 `ChatHistoryRail.tsx`（刻度与预览浮层，roving tabindex）。消息行通过 `.chat-message[data-display-index]` 暴露锚点，刻度基于当前渲染的 `visibleMessages` 生成。不做 UI 开关。

**Tech Stack:** React 18 + TypeScript + Tailwind/Vite；测试用 `node:test` + `tsx`（纯函数），组件测试用 `react-dom/server` 的 `renderToStaticMarkup`（沿用 `MessageComponent.test.tsx` 模式）。

**Commit note:** 仓库规则要求提交前获得用户明确同意；执行各任务的 commit 步骤前先确认，未确认则保留改动并汇报。

**Spec:** `docs/superpowers/specs/2026-12-30-chat-history-rail-design.md`

---

## File Structure

- Create `web/src/components/chat/utils/chatHistoryRail.ts` — 纯函数：构建刻度条目、摘要纯文本化、容量与激活计算。
- Create `web/src/components/chat/utils/chatHistoryRail.test.ts` — 纯函数单测。
- Create `web/src/components/chat/utils/chatHistoryRailPreference.ts` — localStorage 偏好读写。
- Create `web/src/components/chat/utils/chatHistoryRailPreference.test.ts` — 偏好单测。
- Create `web/src/components/chat/view/subcomponents/ChatHistoryRail.tsx` — 展示组件。
- Create `web/src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx` — SSR 渲染测试。
- Create `web/src/components/chat/hooks/useChatHistoryRail.ts` — 状态 Hook。
- Modify `web/src/index.css` — 导航条、预览浮层、高亮、消息区留白样式。
- Modify `web/src/components/chat/view/subcomponents/MessageComponent.tsx` — `displayIndex` prop → `data-display-index`。
- Modify `web/src/components/chat/view/subcomponents/ToolGroupContainer.tsx` — `displayIndex` prop → `data-display-index`。
- Modify `web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx` — 计算并传入 `displayIndex`、`withHistoryRail` 留白。
- Modify `web/src/components/chat/view/ChatInterface.tsx` — 调用 Hook、渲染导航条、Escape 守卫、接收 `isMobile`。
- Modify `web/src/components/chat/types/types.ts` — `ChatInterfaceProps` 增加 `isMobile?: boolean`。
- Modify `web/src/components/main-content/view/MainContent.tsx` — 把 `isMobile` 传给 `ChatInterface`。

---

### Task 1: 纯函数工具层

**Files:**
- Create: `web/src/components/chat/utils/chatHistoryRail.ts`
- Test: `web/src/components/chat/utils/chatHistoryRail.test.ts`

- [ ] **Step 1: Write the failing test**

Create `web/src/components/chat/utils/chatHistoryRail.test.ts`:

```ts
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildChatHistoryRailItems,
  computeRailCapacity,
  resolveActiveRailItemIndex,
  summarizeRailText,
  type RailSourceMessage,
} from './chatHistoryRail';

const user = (over: Partial<RailSourceMessage> = {}): RailSourceMessage => ({
  id: `u-${Math.random().toString(36).slice(2)}`,
  type: 'user',
  content: '问题',
  timestamp: '2026-12-30T00:00:00.000Z',
  ...over,
});

test('只收集有内容的用户消息，排除系统/命令/压缩摘要/工具/思考消息', () => {
  const messages: RailSourceMessage[] = [
    user({ id: 'u1', content: '第一个问题' }),
    { id: 'a1', type: 'assistant', content: '回答一', timestamp: '2026-12-30T00:00:01Z' },
    { id: 'n1', type: 'notice', content: '系统提示', timestamp: '2026-12-30T00:00:02Z' },
    { id: 'e1', type: 'error', content: '错误', timestamp: '2026-12-30T00:00:03Z' },
    user({ id: 'u2', content: '   ', images: [] }),
    user({ id: 'u3', content: '/model claude', isLocalCommand: true }),
    user({ id: 'u4', content: '压缩摘要', isCompactSummary: true }),
    user({ id: 'u5', content: '工具输入', isToolUse: true }),
    user({ id: 'u6', content: '思考', isThinking: true }),
    user({ id: 'u7', content: '第二个问题' }),
  ];

  const items = buildChatHistoryRailItems(messages);
  assert.deepEqual(items.map(item => item.question), ['第一个问题', '第二个问题']);
  assert.deepEqual(items.map(item => item.displayIndex), [0, 9]);
});

test('只有图片或附件行时问题摘要显示为（附件）', () => {
  const messages: RailSourceMessage[] = [
    user({ id: 'img', content: '', images: [{ name: 'a.png' }] }),
    user({ id: 'file', content: '[附件: /tmp/a.pdf]\n\n' }),
    user({ id: 'mixed', content: '[附件: /tmp/a.pdf]\n\n看下这个文件' }),
  ];

  const items = buildChatHistoryRailItems(messages);
  assert.deepEqual(items.map(item => item.question), ['（附件）', '（附件）', '看下这个文件']);
});

test('摘要去掉 think 块与 Markdown 标记并截断到 200 字素', () => {
  const long = '😀'.repeat(220);
  assert.equal(summarizeRailText('<think>内部思考</think>**加粗** `code` [链接](http://x) ![图](a.png)\n# 标题'), '加粗 code 链接 图 标题');
  assert.equal(Array.from(summarizeRailText(long)).length, 200);
});

test('回答摘要取到下一条用户消息为止，跳过思考/工具/压缩摘要', () => {
  const messages: RailSourceMessage[] = [
    user({ id: 'u1', content: '问1' }),
    { id: 'a1', type: 'assistant', content: '答1a', timestamp: '2026-12-30T00:00:01Z' },
    { id: 't1', type: 'assistant', content: '隐藏思考', isThinking: true, timestamp: '2026-12-30T00:00:02Z' },
    { id: 'tool1', type: 'assistant', content: '工具内容', isToolUse: true, timestamp: '2026-12-30T00:00:03Z' },
    { id: 'c1', type: 'assistant', content: '压缩摘要内容', isCompactSummary: true, timestamp: '2026-12-30T00:00:04Z' },
    { id: 'a2', type: 'assistant', content: '答1b', timestamp: '2026-12-30T00:00:05Z' },
    user({ id: 'u2', content: '问2' }),
    { id: 'a3', type: 'assistant', content: '答2', timestamp: '2026-12-30T00:00:06Z' },
  ];

  const items = buildChatHistoryRailItems(messages);
  assert.equal(items[0].reply, '答1a 答1b');
  assert.equal(items[1].reply, '答2');
});

test('相同 id 只保留第一条，最多保留最近 20 条', () => {
  const duplicate = buildChatHistoryRailItems([
    user({ id: 'same', content: '第一条' }),
    user({ id: 'same', content: '第二条' }),
  ]);
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].question, '第一条');

  const many = Array.from({ length: 25 }, (_, index) =>
    user({ id: `u${index}`, content: `问题${index}` }),
  );
  const items = buildChatHistoryRailItems(many);
  assert.equal(items.length, 20);
  assert.equal(items[0].question, '问题5');
  assert.equal(items[19].question, '问题24');
});

test('computeRailCapacity 按容器尺寸与移动端限制容量', () => {
  assert.equal(computeRailCapacity({ width: 800, height: 800, isMobile: false }), 20);
  assert.equal(computeRailCapacity({ width: 800, height: 200, isMobile: false }), 12);
  assert.equal(computeRailCapacity({ width: 800, height: 10, isMobile: false }), 3);
  assert.equal(computeRailCapacity({ width: 800, height: 0, isMobile: false }), 0);
  assert.equal(computeRailCapacity({ width: 511, height: 800, isMobile: false }), 0);
  assert.equal(computeRailCapacity({ width: 800, height: 800, isMobile: true }), 0);
});

test('resolveActiveRailItemIndex 按底部阈值与阅读中线定位激活刻度', () => {
  const items = buildChatHistoryRailItems([
    user({ id: 'u1', content: 'q1' }),
    { id: 'a1', type: 'assistant', content: 'r1', timestamp: '2026-12-30T00:00:01Z' },
    user({ id: 'u2', content: 'q2' }),
    { id: 'a2', type: 'assistant', content: 'r2', timestamp: '2026-12-30T00:00:02Z' },
    user({ id: 'u3', content: 'q3' }),
  ]);
  // displayIndex: 0, 2, 4
  assert.equal(
    resolveActiveRailItemIndex({ items, scrollTop: 400, scrollHeight: 1000, clientHeight: 600, readingDisplayIndex: 0 }),
    2,
  );
  assert.equal(
    resolveActiveRailItemIndex({ items, scrollTop: 0, scrollHeight: 1000, clientHeight: 600, readingDisplayIndex: 1 }),
    0,
  );
  assert.equal(
    resolveActiveRailItemIndex({ items, scrollTop: 0, scrollHeight: 1000, clientHeight: 600, readingDisplayIndex: 3 }),
    1,
  );
  assert.equal(
    resolveActiveRailItemIndex({ items, scrollTop: 0, scrollHeight: 1000, clientHeight: 600, readingDisplayIndex: -1 }),
    0,
  );
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/chatHistoryRail.test.ts
```
Expected: FAIL — `Cannot find module './chatHistoryRail'`。

- [ ] **Step 3: Implement the pure utilities**

Create `web/src/components/chat/utils/chatHistoryRail.ts`:

```ts
export interface RailSourceMessage {
  id?: string;
  type?: string;
  content?: string;
  displayText?: string;
  timestamp?: string | number | Date;
  images?: Array<{ name?: string }>;
  isCompactSummary?: boolean;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isThinking?: boolean;
  isToolUse?: boolean;
  isInteractivePrompt?: boolean;
  isTaskNotification?: boolean;
}

export interface ChatHistoryRailItem {
  id: string;
  displayIndex: number;
  question: string;
  reply: string;
}

const MAX_RAIL_ITEMS = 20;
const MAX_SUMMARY_CHARS = 200;
const MAX_SUMMARY_INPUT_CHARS = 12_000;
const RAIL_ITEM_HEIGHT = 11;
const RAIL_HEIGHT_RATIO = 0.7;
const MIN_CAPACITY = 3;
const BOTTOM_THRESHOLD_PX = 60;
const ATTACHMENT_LINE_RE = /^\[附件:[^\]]*\]$/;

function normalizeIdentityPart(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function stripAttachmentLines(content: string): string {
  return String(content || '')
    .split('\n')
    .filter(line => !ATTACHMENT_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
}

function hasAttachmentLine(content: string): boolean {
  return String(content || '')
    .split('\n')
    .some(line => ATTACHMENT_LINE_RE.test(line.trim()));
}

function getMessageIdentityKey(msg: RailSourceMessage, index: number): string {
  const id = normalizeIdentityPart(msg.id);
  if (id) return `id:${id}`;
  const parsed = msg.timestamp instanceof Date
    ? msg.timestamp.getTime()
    : typeof msg.timestamp === 'number'
      ? msg.timestamp
      : Date.parse(String(msg.timestamp ?? ''));
  const timestamp = Number.isFinite(parsed) ? parsed : '';
  return `fallback:${normalizeIdentityPart(msg.type)}:${timestamp}:${normalizeIdentityPart(msg.content).slice(0, 80)}:${index}`;
}

function isExcludedUserMessage(msg: RailSourceMessage): boolean {
  if (normalizeIdentityPart(msg.type) !== 'user') return true;
  if (msg.isCompactSummary) return true;
  if (msg.isLocalCommand || msg.isLocalCommandStdout) return true;
  if (msg.isThinking || msg.isToolUse || msg.isInteractivePrompt || msg.isTaskNotification) {
    return true;
  }
  return false;
}

function hasRenderableUserContent(msg: RailSourceMessage): boolean {
  const content = String(msg.content || '');
  const hasImages = Array.isArray(msg.images) && msg.images.length > 0;
  return Boolean(stripAttachmentLines(content) || hasAttachmentLine(content) || hasImages);
}

function stripThinkBlocks(text: string): string {
  return text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
}

function markdownToPlainText(text: string): string {
  let result = stripThinkBlocks(text);
  result = result.replace(/```[\s\S]*?```/g, ' ');
  result = result.replace(/`([^`\n]+)`/g, '$1');
  result = result.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  result = result.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  result = result.replace(/<[^>]+>/g, ' ');
  result = result.replace(/^#{1,6}\s+/gm, '');
  result = result.replace(/^\s*>\s?/gm, '');
  result = result.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '');
  result = result.replace(/(\*\*|__)(.*?)\1/g, '$2');
  result = result.replace(/(\*|_)(.*?)\1/g, '$2');
  result = result.replace(/~~(.*?)~~/g, '$1');
  result = result.replace(/\s+/g, ' ').trim();
  return result;
}

function sliceGraphemes(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const Segmenter = (
    Intl as unknown as {
      Segmenter?: new () => {
        segment(input: string): Iterable<{ segment: string }>;
      };
    }
  ).Segmenter;
  if (typeof Segmenter === 'function') {
    let result = '';
    for (const part of new Segmenter().segment(text)) {
      if (result.length + part.segment.length > maxLength) break;
      result += part.segment;
    }
    return result;
  }
  let result = '';
  for (const ch of Array.from(text)) {
    if (result.length + ch.length > maxLength) break;
    result += ch;
  }
  return result;
}

export function summarizeRailText(raw: string): string {
  const source = String(raw || '').slice(0, MAX_SUMMARY_INPUT_CHARS);
  return sliceGraphemes(markdownToPlainText(source), MAX_SUMMARY_CHARS);
}

function buildReplySummary(messages: readonly RailSourceMessage[], userIndex: number): string {
  const parts: string[] = [];
  for (let i = userIndex + 1; i < messages.length; i++) {
    const candidate = messages[i];
    if (normalizeIdentityPart(candidate?.type) === 'user') break;
    if (candidate?.isCompactSummary) continue;
    if (normalizeIdentityPart(candidate?.type) !== 'assistant') continue;
    if (
      candidate.isThinking ||
      candidate.isToolUse ||
      candidate.isInteractivePrompt ||
      candidate.isTaskNotification
    ) {
      continue;
    }
    const content = String(candidate.content || '');
    if (!content.trim()) continue;
    parts.push(content);
  }
  return summarizeRailText(parts.join('\n'));
}

export function buildChatHistoryRailItems(
  messages: readonly RailSourceMessage[],
): ChatHistoryRailItem[] {
  const seen = new Set<string>();
  const items: ChatHistoryRailItem[] = [];
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (isExcludedUserMessage(msg)) continue;
    if (!hasRenderableUserContent(msg)) continue;
    const identity = getMessageIdentityKey(msg, index);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const content = String(msg.content || '');
    const question = summarizeRailText(stripAttachmentLines(content)) || '（附件）';
    items.push({
      id: identity,
      displayIndex: index,
      question,
      reply: buildReplySummary(messages, index),
    });
  }
  return items.slice(-MAX_RAIL_ITEMS);
}

export function computeRailCapacity(params: {
  width: number;
  height: number;
  isMobile: boolean;
}): number {
  if (params.isMobile) return 0;
  if (!Number.isFinite(params.width) || params.width < 512) return 0;
  if (!Number.isFinite(params.height) || params.height <= 0) return 0;
  const fitted = Math.floor((params.height * RAIL_HEIGHT_RATIO) / RAIL_ITEM_HEIGHT);
  return Math.min(MAX_RAIL_ITEMS, Math.max(MIN_CAPACITY, fitted));
}

export function resolveActiveRailItemIndex(params: {
  items: readonly ChatHistoryRailItem[];
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  readingDisplayIndex: number;
}): number {
  const { items, scrollTop, scrollHeight, clientHeight, readingDisplayIndex } = params;
  if (!items.length) return -1;
  const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
  if (distanceFromBottom <= BOTTOM_THRESHOLD_PX) return items.length - 1;
  let active = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].displayIndex <= readingDisplayIndex) active = i;
    else break;
  }
  return active >= 0 ? active : 0;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/chatHistoryRail.test.ts
```
Expected: 7 tests pass。

- [ ] **Step 5: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/utils/chatHistoryRail.ts web/src/components/chat/utils/chatHistoryRail.test.ts
git commit -m "feat(chat): add chat history rail pure utilities"
```

---

### Task 2: 偏好读写

**Files:**
- Create: `web/src/components/chat/utils/chatHistoryRailPreference.ts`
- Test: `web/src/components/chat/utils/chatHistoryRailPreference.test.ts`

- [ ] **Step 1: Write the failing test**

Create `web/src/components/chat/utils/chatHistoryRailPreference.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/chatHistoryRailPreference.test.ts
```
Expected: FAIL — `Cannot find module './chatHistoryRailPreference'`。

- [ ] **Step 3: Implement preference module**

Create `web/src/components/chat/utils/chatHistoryRailPreference.ts`:

```ts
export const CHAT_HISTORY_RAIL_STORAGE_KEY = 'openclaw.chat-history-rail.v1';

export function readChatHistoryRailPreference(): boolean {
  try {
    const raw = localStorage.getItem(CHAT_HISTORY_RAIL_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function writeChatHistoryRailPreference(enabled: boolean): void {
  try {
    localStorage.setItem(CHAT_HISTORY_RAIL_STORAGE_KEY, String(enabled));
  } catch {
    // Preference failure must not block chat; in-memory state still applies.
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/chatHistoryRailPreference.test.ts
```
Expected: 2 tests pass。

- [ ] **Step 5: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/utils/chatHistoryRailPreference.ts web/src/components/chat/utils/chatHistoryRailPreference.test.ts
git commit -m "feat(chat): add chat history rail preference helper"
```

---

### Task 3: 展示组件 ChatHistoryRail

**Files:**
- Create: `web/src/components/chat/view/subcomponents/ChatHistoryRail.tsx`
- Test: `web/src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `web/src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx`:

```tsx
import test from 'node:test';
import assert from 'node:assert/strict';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import ChatHistoryRail from './ChatHistoryRail';
import type { ChatHistoryRailItem } from '../../utils/chatHistoryRail';

const items: ChatHistoryRailItem[] = [
  { id: 'u1', displayIndex: 0, question: '第一个问题', reply: '第一个回答' },
  { id: 'u2', displayIndex: 3, question: '第二个问题', reply: '' },
];

const render = (over: Partial<React.ComponentProps<typeof ChatHistoryRail>> = {}) =>
  renderToStaticMarkup(
    React.createElement(ChatHistoryRail, {
      items,
      activeItemId: 'u2',
      previewItem: null,
      top: 120,
      onSelect: () => {},
      onPreview: () => {},
      ...over,
    }),
  );

test('渲染每条刻度的按钮、激活态与 roving tabindex', () => {
  const html = render();
  assert.equal((html.match(/aria-label="定位到第/g) || []).length, 2);
  assert.ok(html.includes('aria-label="对话历史导航"'));
  assert.ok(html.includes('chat-history-rail__tick--active'));
  assert.ok(html.includes('aria-current="location"'));
  // 激活的是第二条（activeItemId=u2），它应为唯一 tabindex=0
  assert.ok(html.includes('aria-label="定位到第 2 条提问" tabindex="0"'));
  assert.ok(html.includes('aria-label="定位到第 1 条提问" tabindex="-1"'));
});

test('悬停预览项存在时渲染问题与回答摘要', () => {
  const html = render({ previewItem: items[0] });
  assert.ok(html.includes('chat-history-rail__preview'));
  assert.ok(html.includes('第一个问题'));
  assert.ok(html.includes('第一个回答'));
  assert.ok(html.includes('aria-describedby="chat-history-rail-preview"'));
});

test('预览问题为空时显示（无文字内容）兜底，无回答时不渲染回答行', () => {
  const html = render({
    previewItem: { id: 'empty', displayIndex: 0, question: '', reply: '' },
  });
  assert.ok(html.includes('（无文字内容）'));
  assert.ok(!html.includes('chat-history-rail__preview-reply'));
});

test('无条目时不渲染导航', () => {
  assert.equal(render({ items: [] }), '');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx
```
Expected: FAIL — `Cannot find module './ChatHistoryRail'`。

- [ ] **Step 3: Implement the component**

Create `web/src/components/chat/view/subcomponents/ChatHistoryRail.tsx`:

```tsx
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import type { ChatHistoryRailItem } from '../../utils/chatHistoryRail';

interface ChatHistoryRailProps {
  items: ChatHistoryRailItem[];
  activeItemId: string | null;
  previewItem: ChatHistoryRailItem | null;
  top: number;
  onSelect: (item: ChatHistoryRailItem) => void;
  onPreview: (itemId: string | null) => void;
}

export default function ChatHistoryRail({
  items,
  activeItemId,
  previewItem,
  top,
  onSelect,
  onPreview,
}: ChatHistoryRailProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [focusedIndex, setFocusedIndex] = useState(-1);

  useEffect(() => {
    if (focusedIndex >= items.length) {
      setFocusedIndex(items.length > 0 ? items.length - 1 : -1);
    }
  }, [items.length, focusedIndex]);

  const tabbableIndex = useMemo(() => {
    if (!items.length) return 0;
    if (focusedIndex >= 0 && focusedIndex < items.length) return focusedIndex;
    const activeIndex = items.findIndex(item => item.id === activeItemId);
    return activeIndex >= 0 ? activeIndex : 0;
  }, [items, focusedIndex, activeItemId]);

  const moveFocus = useCallback(
    (index: number) => {
      if (!items.length) return;
      const next = Math.min(Math.max(index, 0), items.length - 1);
      setFocusedIndex(next);
      const item = items[next];
      if (item) onPreview(item.id);
      const focusNext = () => buttonRefs.current[next]?.focus();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(focusNext);
      } else {
        focusNext();
      }
    },
    [items, onPreview],
  );

  const handleKeydown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveFocus(items.length - 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onPreview(null);
    }
  };

  if (!items.length) return null;

  return (
    <nav
      className="chat-history-rail"
      aria-label="对话历史导航"
      style={{ top: `${top}px` }}
    >
      <div className="chat-history-rail__track">
        {items.map((item, index) => (
          <button
            key={item.id}
            ref={el => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            className={`chat-history-rail__tick${item.id === activeItemId ? ' chat-history-rail__tick--active' : ''}`}
            tabIndex={index === tabbableIndex ? 0 : -1}
            aria-current={item.id === activeItemId ? 'location' : undefined}
            aria-label={`定位到第 ${index + 1} 条提问`}
            aria-describedby={previewItem ? 'chat-history-rail-preview' : undefined}
            onClick={() => onSelect(item)}
            onMouseEnter={() => onPreview(item.id)}
            onMouseLeave={() => onPreview(null)}
            onFocus={() => {
              setFocusedIndex(index);
              onPreview(item.id);
            }}
            onBlur={() => onPreview(null)}
            onKeyDown={event => handleKeydown(event, index)}
          >
            <span className="chat-history-rail__tick-line" />
          </button>
        ))}
      </div>
      {previewItem && (
        <div
          id="chat-history-rail-preview"
          className="chat-history-rail__preview"
          role="tooltip"
        >
          <div className="chat-history-rail__preview-question">
            {previewItem.question || '（无文字内容）'}
          </div>
          {previewItem.reply && (
            <div className="chat-history-rail__preview-reply">{previewItem.reply}</div>
          )}
        </div>
      )}
    </nav>
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx
```
Expected: 4 tests pass。

- [ ] **Step 5: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/view/subcomponents/ChatHistoryRail.tsx web/src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx
git commit -m "feat(chat): add ChatHistoryRail component"
```

---

### Task 4: 状态 Hook useChatHistoryRail

**Files:**
- Create: `web/src/components/chat/hooks/useChatHistoryRail.ts`

- [ ] **Step 1: Implement the hook**

Create `web/src/components/chat/hooks/useChatHistoryRail.ts`:

```ts
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import {
  buildChatHistoryRailItems,
  computeRailCapacity,
  resolveActiveRailItemIndex,
  type ChatHistoryRailItem,
  type RailSourceMessage,
} from '../utils/chatHistoryRail';
import { readChatHistoryRailPreference } from '../utils/chatHistoryRailPreference';

const ITEMS_THROTTLE_MS = 120;
const SCROLL_THROTTLE_MS = 120;
const HIGHLIGHT_DURATION_MS = 2400;
const HIGHLIGHT_CLASS = 'chat-history-rail-highlight';
const ROW_SELECTOR = '.chat-message[data-display-index]';

export interface UseChatHistoryRailOptions {
  messages: readonly RailSourceMessage[];
  containerRef: RefObject<HTMLElement | null>;
  sessionKey: string;
  isMobile: boolean;
  onBeforeJump?: () => Promise<void> | void;
}

export function useChatHistoryRail({
  messages,
  containerRef,
  sessionKey,
  isMobile,
  onBeforeJump,
}: UseChatHistoryRailOptions) {
  const [enabled] = useState(() => readChatHistoryRailPreference());
  const [allItems, setAllItems] = useState<ChatHistoryRailItem[]>(() =>
    buildChatHistoryRailItems(messages),
  );
  const [capacity, setCapacity] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const [railTopPx, setRailTopPx] = useState(0);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const onBeforeJumpRef = useRef(onBeforeJump);
  onBeforeJumpRef.current = onBeforeJump;

  const displayedItems = useMemo(
    () => (capacity > 0 ? allItems.slice(-capacity) : []),
    [allItems, capacity],
  );
  const displayedItemsRef = useRef(displayedItems);
  displayedItemsRef.current = displayedItems;

  const activeItemId =
    activeIndex >= 0 ? (displayedItems[activeIndex]?.id ?? null) : null;
  const previewItem =
    displayedItems.find(item => item.id === previewItemId) ?? null;
  const railAvailable = capacity > 0;
  const showRail = enabled && railAvailable && displayedItems.length > 0;

  const itemsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastItemsAtRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);

  const updateActiveItem = useCallback(() => {
    const el = containerRef.current;
    const items = displayedItemsRef.current;
    if (!el || !items.length) {
      setActiveIndex(-1);
      return;
    }
    const rect = el.getBoundingClientRect();
    const midline = rect.top + rect.height / 2;
    let readingIndex = -1;
    const rows = el.querySelectorAll<HTMLElement>(ROW_SELECTOR);
    for (const row of Array.from(rows)) {
      const idx = Number(row.dataset.displayIndex);
      if (!Number.isFinite(idx)) continue;
      if (row.getBoundingClientRect().top <= midline) {
        readingIndex = idx;
      } else {
        break;
      }
    }
    setActiveIndex(
      resolveActiveRailItemIndex({
        items,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        readingDisplayIndex: readingIndex,
      }),
    );
  }, [containerRef]);

  const scheduleActiveUpdate = useCallback(() => {
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      updateActiveItem();
    }, SCROLL_THROTTLE_MS);
  }, [updateActiveItem]);

  const refreshItems = useCallback(() => {
    setAllItems(buildChatHistoryRailItems(messagesRef.current));
  }, []);

  const scheduleItemsRefresh = useCallback(
    (immediate = false) => {
      const now = Date.now();
      if (immediate || now - lastItemsAtRef.current >= ITEMS_THROTTLE_MS) {
        lastItemsAtRef.current = now;
        refreshItems();
        return;
      }
      if (itemsTimerRef.current) return;
      itemsTimerRef.current = setTimeout(
        () => {
          itemsTimerRef.current = null;
          lastItemsAtRef.current = Date.now();
          refreshItems();
        },
        Math.max(0, ITEMS_THROTTLE_MS - (now - lastItemsAtRef.current)),
      );
    },
    [refreshItems],
  );

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) {
      setCapacity(0);
      setRailTopPx(0);
      return;
    }
    const rect = el.getBoundingClientRect();
    const width = rect.width || el.clientWidth;
    const height = rect.height || el.clientHeight;
    setCapacity(
      computeRailCapacity({
        width,
        height,
        isMobile: isMobileRef.current,
      }),
    );
    const parent = el.offsetParent as HTMLElement | null;
    if (parent) {
      const parentRect = parent.getBoundingClientRect();
      setRailTopPx(Math.max(0, rect.top - parentRect.top + rect.height / 2));
    } else {
      setRailTopPx(rect.top + rect.height / 2);
    }
    updateActiveItem();
  }, [containerRef, updateActiveItem]);

  // 绑定滚动与尺寸监听；sessionKey 变化时重新绑定（应对容器挂载/切换会话）。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      setCapacity(0);
      return;
    }
    const onScroll = () => scheduleActiveUpdate();
    el.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(el);
    }
    measure();
    return () => {
      el.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [containerRef, measure, scheduleActiveUpdate, sessionKey]);

  useEffect(() => {
    scheduleItemsRefresh();
  }, [messages, scheduleItemsRefresh]);

  useEffect(() => {
    setPreviewItemId(null);
    scheduleItemsRefresh(true);
    scheduleActiveUpdate();
  }, [sessionKey, scheduleItemsRefresh, scheduleActiveUpdate]);

  useEffect(() => {
    if (previewItemId && !displayedItems.some(item => item.id === previewItemId)) {
      setPreviewItemId(null);
    }
    scheduleActiveUpdate();
  }, [displayedItems, previewItemId, scheduleActiveUpdate]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);

  useEffect(
    () => () => {
      if (itemsTimerRef.current) clearTimeout(itemsTimerRef.current);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (highlightedElRef.current) {
        highlightedElRef.current.classList.remove(HIGHLIGHT_CLASS);
      }
    },
    [],
  );

  const setPreview = useCallback((itemId: string | null) => {
    if (itemId && !displayedItemsRef.current.some(item => item.id === itemId)) {
      setPreviewItemId(null);
      return;
    }
    setPreviewItemId(itemId);
  }, []);

  const selectItem = useCallback(
    async (item: ChatHistoryRailItem) => {
      setPreviewItemId(null);
      await onBeforeJumpRef.current?.();
      const waitFrame = () =>
        new Promise<void>(resolve => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => resolve());
          } else {
            setTimeout(resolve, 0);
          }
        });
      await waitFrame();
      const container = containerRef.current;
      if (!container) return false;
      const selector = `.chat-message[data-display-index="${item.displayIndex}"]`;
      let target = container.querySelector<HTMLElement>(selector);
      if (!target) {
        await waitFrame();
        target = container.querySelector<HTMLElement>(selector);
      }
      if (!target) return false;
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop = targetRect.top - containerRect.top + container.scrollTop;
      const nextScrollTop = Math.max(0, targetTop - container.clientHeight * 0.2);
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: nextScrollTop, behavior: 'smooth' });
      } else {
        container.scrollTop = nextScrollTop;
      }
      if (highlightedElRef.current && highlightedElRef.current !== target) {
        highlightedElRef.current.classList.remove(HIGHLIGHT_CLASS);
      }
      highlightedElRef.current = target;
      target.classList.add(HIGHLIGHT_CLASS);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        target.classList.remove(HIGHLIGHT_CLASS);
        if (highlightedElRef.current === target) highlightedElRef.current = null;
        highlightTimerRef.current = null;
      }, HIGHLIGHT_DURATION_MS);
      return true;
    },
    [containerRef],
  );

  return {
    items: displayedItems,
    activeItemId,
    previewItem,
    railTopPx,
    railAvailable,
    showRail,
    enabled,
    selectItem,
    setPreview,
  };
}
```

- [ ] **Step 2: Typecheck**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
npm run typecheck
```
Expected: 不因新文件引入新的错误（仓库存在既有基线错误，记下改动前后错误数对比）。

- [ ] **Step 3: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/hooks/useChatHistoryRail.ts
git commit -m "feat(chat): add useChatHistoryRail hook"
```

---

### Task 5: 样式

**Files:**
- Modify: `web/src/index.css`

- [ ] **Step 1: Append rail styles to `web/src/index.css`**

在文件末尾追加：

```css
/* 对话历史导航条（ChatHistoryRail） */
.chat-history-rail {
  position: absolute;
  right: 16px;
  z-index: 25;
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 20px;
  color: hsl(var(--foreground));
  transform: translateY(-50%);
}

.chat-history-rail__track {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.chat-history-rail__tick {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 11px;
  padding: 0;
  cursor: pointer;
  background: transparent;
  border: 0;
  outline: none;
}

.chat-history-rail__tick-line {
  display: block;
  width: 12px;
  height: 2px;
  background: currentcolor;
  border-radius: 999px;
  opacity: 0.18;
  transition:
    width 0.15s ease,
    opacity 0.15s ease;
}

.chat-history-rail__tick--active .chat-history-rail__tick-line {
  opacity: 0.3;
}

.chat-history-rail__tick:hover .chat-history-rail__tick-line,
.chat-history-rail__tick:focus-visible .chat-history-rail__tick-line {
  width: 16px;
  opacity: 0.5;
}

.chat-history-rail__tick--active:hover .chat-history-rail__tick-line,
.chat-history-rail__tick--active:focus-visible .chat-history-rail__tick-line {
  width: 20px;
  opacity: 1;
}

.chat-history-rail__preview {
  position: absolute;
  top: 50%;
  right: calc(100% + 10px);
  width: 280px;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.45;
  color: hsl(var(--foreground));
  pointer-events: none;
  background: hsl(var(--card) / 0.98);
  border: 1px solid hsl(var(--border));
  border-radius: 10px;
  box-shadow: 0 10px 28px rgb(15 23 42 / 14%);
  transform: translateY(-50%);
}

.chat-history-rail__preview-question {
  display: -webkit-box;
  overflow: hidden;
  font-weight: 600;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.chat-history-rail__preview-reply {
  display: -webkit-box;
  margin-top: 6px;
  overflow: hidden;
  color: hsl(var(--muted-foreground));
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}

@media (min-width: 769px) {
  .chat-messages-pane--with-history-rail {
    padding-right: 42px;
  }
}

.chat-message.chat-history-rail-highlight {
  background: hsl(var(--chart-6) / 0.06);
  border-radius: 10px;
  outline: 2px solid hsl(var(--chart-6) / 0.45);
  outline-offset: 2px;
  transition:
    background 0.2s ease,
    outline-color 0.2s ease;
}
```

- [ ] **Step 2: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/index.css
git commit -m "feat(chat): add chat history rail styles"
```

---

### Task 6: 消息行锚点 `data-display-index` 与消息区留白

**Files:**
- Modify: `web/src/components/chat/view/subcomponents/MessageComponent.tsx`
- Modify: `web/src/components/chat/view/subcomponents/ToolGroupContainer.tsx`
- Modify: `web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx`

- [ ] **Step 1: Add `displayIndex` to MessageComponent**

在 `MessageComponentProps` 中 `showThinking?: boolean;` 后加：

```ts
  displayIndex?: number;
```

在组件解构参数中加入 `displayIndex`（放在 `showThinking` 后）：

```ts
const MessageComponent = memo(({ message, prevMessage, createDiff, onFileOpen, showRawParameters, showThinking, displayIndex, selectedProject, provider, getWorkflowState, onWorkflowEdit, onWorkflowRerun, onWorkflowResume }: MessageComponentProps) => {
```

在根 `<div>` 上（`data-message-timestamp` 附近）加：

```tsx
      data-message-timestamp={message.timestamp || undefined}
      data-display-index={displayIndex}
```

- [ ] **Step 2: Add `displayIndex` to ToolGroupContainer**

在 `ToolGroupContainerProps` 中 `showThinking?: boolean;` 后加：

```ts
  displayIndex?: number;
```

解构参数中 `showThinking` 后加入 `displayIndex`，根 `<div>` 改为：

```tsx
    <div
      className="chat-message tool px-3 sm:px-0"
      data-message-timestamp={group.timestamp || undefined}
      data-display-index={displayIndex}
    >
```

- [ ] **Step 3: Wire ChatMessagesPane**

在 `ChatMessagesPaneProps` 中 `showThinking?: boolean;` 后加：

```ts
  historyRailVisible?: boolean;
```

解构参数中 `showThinking` 后加 `historyRailVisible,`。

在 `groupedVisibleMessages` 的 `useMemo` 之后添加下标映射：

```ts
  const displayIndexByMessage = useMemo(() => {
    const map = new WeakMap<ChatMessage, number>();
    visibleMessages.forEach((message, index) => map.set(message, index));
    return map;
  }, [visibleMessages]);
```

在 `ToolGroupContainer` 的 props 中加：

```tsx
                    displayIndex={displayIndexByMessage.get(item.messages[item.messages.length - 1])}
```

在 `MessageComponent` 的 props 中加：

```tsx
                  displayIndex={displayIndexByMessage.get(item)}
```

根滚动容器 `className` 增加条件类：

```tsx
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ${
        historyRailVisible ? 'chat-messages-pane--with-history-rail' : ''
      } ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
```

- [ ] **Step 4: Run existing chat tests + typecheck**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/view/subcomponents/MessageComponent.test.tsx src/components/chat/hooks/useChatMessages.test.ts
npm run typecheck
```
Expected: 现有测试通过；typecheck 无新增错误。

- [ ] **Step 5: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/view/subcomponents/MessageComponent.tsx web/src/components/chat/view/subcomponents/ToolGroupContainer.tsx web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx
git commit -m "feat(chat): expose message display index for history rail"
```

---

### Task 7: ChatInterface 接入与 isMobile 透传

**Files:**
- Modify: `web/src/components/chat/types/types.ts`
- Modify: `web/src/components/chat/view/ChatInterface.tsx`
- Modify: `web/src/components/main-content/view/MainContent.tsx`

- [ ] **Step 1: Add `isMobile` to ChatInterfaceProps**

在 `web/src/components/chat/types/types.ts` 的 `ChatInterfaceProps` 中 `sendByCtrlEnter?: boolean;` 前加：

```ts
  isMobile?: boolean;
```

- [ ] **Step 2: Wire ChatInterface**

在 `ChatInterface.tsx` 顶部导入：

```ts
import { useChatHistoryRail } from '../hooks/useChatHistoryRail';
import ChatHistoryRail from './subcomponents/ChatHistoryRail';
```

解构 props 中加入 `isMobile = false,`（放在 `sendByCtrlEnter` 附近）。

在 `useChatSessionState` 解构之后、`if (!selectedProject)` 早返回之前调用 Hook：

```ts
  const historyRail = useChatHistoryRail({
    messages: visibleMessages,
    containerRef: scrollContainerRef,
    sessionKey: `${selectedProject?.projectId ?? ''}:${currentSessionId ?? selectedSession?.id ?? ''}`,
    isMobile,
    onBeforeJump: () => {
      setIsUserScrolledUp(true);
    },
  });
```

在全局 Escape 中止监听中忽略来自导航条的事件：

```ts
    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) {
        return;
      }
      const target = event.target as Element | null;
      if (target && typeof target.closest === 'function' && target.closest('.chat-history-rail')) {
        return;
      }

      event.preventDefault();
      handleAbortSession();
    };
```

把 `<ChatMessagesPane ... />` 包在相对定位容器中，并在显示时渲染导航条：

```tsx
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ChatMessagesPane
            ...原有 props...
            historyRailVisible={historyRail.showRail}
          />
          {historyRail.showRail && (
            <ChatHistoryRail
              items={historyRail.items}
              activeItemId={historyRail.activeItemId}
              previewItem={historyRail.previewItem}
              top={historyRail.railTopPx}
              onSelect={item => {
                void historyRail.selectItem(item);
              }}
              onPreview={historyRail.setPreview}
            />
          )}
        </div>
```

（`ChatMessagesPane` 原 JSX 直接替换为上面的包裹结构，原有 props 原样保留。）

- [ ] **Step 3: Pass `isMobile` from MainContent**

在 `web/src/components/main-content/view/MainContent.tsx` 的 `<ChatInterface ... />` 中，`sendByCtrlEnter={sendByCtrlEnter}` 前加：

```tsx
                  isMobile={isMobile}
```

- [ ] **Step 4: Run tests + typecheck**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test \
  src/components/chat/utils/chatHistoryRail.test.ts \
  src/components/chat/utils/chatHistoryRailPreference.test.ts \
  src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx
npm run typecheck
```
Expected: 新增测试全部通过；typecheck 无新增错误。

- [ ] **Step 5: Commit (only after user approval)**

```bash
cd /mnt/b/workdir/github/lovdex
git add web/src/components/chat/types/types.ts web/src/components/chat/view/ChatInterface.tsx web/src/components/main-content/view/MainContent.tsx
git commit -m "feat(chat): mount chat history rail in chat interface"
```

---

### Task 8: 最终验证

- [ ] **Step 1: Run all new tests and typecheck**

```bash
cd /mnt/b/workdir/github/lovdex/web
env -u TSX_TSCONFIG_PATH npx tsx --test \
  src/components/chat/utils/chatHistoryRail.test.ts \
  src/components/chat/utils/chatHistoryRailPreference.test.ts \
  src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx
npm run typecheck
```
Expected: 所有新增测试 PASS；typecheck 相对基线零新增错误。

- [ ] **Step 2: Browser sanity check (dev server, optional but recommended)**

启动/复用前端 dev server（`http://<lan-ip>:5188`，先确认是否已有进程，勿随意重启后端）后，在长会话中确认：
- 右侧出现刻度；悬停显示问题/回答摘要；点击滚动到目标并高亮约 2.4 秒；
- 滚动时激活刻度跟随阅读位置；滚到底部激活最后一条；
- 键盘上下/Home/End/Escape 生效；
- 窄容器/移动端不显示；消息区右侧留白避免遮挡。

- [ ] **Step 3: Report**

汇报改动文件、测试结果与任何未完成项；未获用户明确同意前不要 commit 或重启服务。
