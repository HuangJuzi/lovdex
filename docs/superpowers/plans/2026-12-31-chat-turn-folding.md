# 按对话折叠（Turn Folding）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 聊天区按用户提问切分 turn，默认展示全部提问，每个 turn 只显示「问题 + 最终结果」，把 thinking/工具调用/中间文本等执行过程折叠成一行摘要条（可展开）；移除 20 条分页窗口和 Load more / Load earlier / Load all UI。

**Architecture:** 新增纯函数层 `turnFolding.ts`（`splitTurns` 切分 turn、拆分 process/result、计算步数/工具调用数/进行中状态），新增展示组件 `TurnGroup.tsx`（问题 → 过程折叠条 → 结果），`ChatMessagesPane` 按 turn 渲染并管理手动展开状态；`useChatSessionState` 改为初始全量加载并删除分页状态与 UI；`ChatInterface` 精简透传；`chatHistoryRail.ts` 导出共享的用户提问判定 `isRealUserQuestionMessage`。

**Tech Stack:** React 18 + TypeScript + Tailwind/Vite；测试用 `node:test` + `tsx`（纯函数），组件测试用 `react-dom/server` 的 `renderToStaticMarkup`（沿用 `MessageComponent.test.tsx` 模式）。

**Commit note:** 仓库规则要求提交前获得用户明确同意；执行各任务的 commit 步骤前先确认，未确认则保留改动并汇报。工作区存在大量并发 WIP 文件，只 stage 本功能文件。

**Spec:** `docs/superpowers/specs/2026-12-31-chat-turn-folding-design.md`

---

## File Structure

- Modify `web/src/components/chat/utils/chatHistoryRail.ts` — 导出 `isRealUserQuestionMessage`，rail 构建复用。
- Create `web/src/components/chat/utils/turnFolding.ts` — `TurnGroup` 类型、`isAssistantResultText`、`splitTurns`。
- Create `web/src/components/chat/utils/turnFolding.test.ts` — 纯函数单测。
- Create `web/src/components/chat/view/subcomponents/TurnGroup.tsx` — turn 展示组件（问题/过程折叠条/结果）。
- Create `web/src/components/chat/view/subcomponents/TurnGroup.test.tsx` — SSR 渲染测试。
- Modify `web/src/i18n/locales/en/chat.json` — 新增 `turn.process` / `turn.steps` / `turn.toolCalls`。
- Modify `web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx` — 按 turn 渲染、移除分页 UI、管理展开状态。
- Modify `web/src/components/chat/hooks/useChatSessionState.ts` — 初始全量加载、删除分页状态与逻辑。
- Modify `web/src/components/chat/view/ChatInterface.tsx` — 精简 props 透传与导航条 `onBeforeJump`。

---

### Task 1: 共享用户提问判定 + 纯函数 turn 切分

**Files:**
- Modify: `web/src/components/chat/utils/chatHistoryRail.ts`
- Create: `web/src/components/chat/utils/turnFolding.ts`
- Test: `web/src/components/chat/utils/turnFolding.test.ts`

- [ ] **Step 1: 在 `chatHistoryRail.ts` 导出共享判定**

在 `isExcludedUserMessage` / `hasRenderableUserContent` 定义之后新增：

```ts
/** 真实用户提问：用户消息、非命令/压缩摘要/交互提示等，且有文字、图片或附件行。 */
export function isRealUserQuestionMessage(msg: RailSourceMessage): boolean {
  return !isExcludedUserMessage(msg) && hasRenderableUserContent(msg);
}
```

把 `buildChatHistoryRailItems` 循环里的两行：

```ts
    if (isExcludedUserMessage(msg)) continue;
    if (!hasRenderableUserContent(msg)) continue;
```

替换为：

```ts
    if (!isRealUserQuestionMessage(msg)) continue;
```

- [ ] **Step 2: 写失败测试 `turnFolding.test.ts`**

```ts
import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatMessage } from '../types/types';

import { isAssistantResultText, splitTurns } from './turnFolding';

const user = (over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `u-${Math.random().toString(36).slice(2)}`,
  type: 'user',
  content: '问题',
  timestamp: '2026-12-31T00:00:00.000Z',
  ...over,
});

const assistant = (id: string, content: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  type: 'assistant',
  content,
  timestamp: '2026-12-31T00:00:01.000Z',
  ...over,
});

const thinking = (id: string): ChatMessage => assistant(id, '思考', { isThinking: true });

const toolUse = (id: string, toolResult: ChatMessage['toolResult'] = { content: 'ok' }): ChatMessage =>
  assistant(id, '', { isToolUse: true, toolName: 'Bash', toolId: `t-${id}`, toolResult });

test('真实用户提问开启 turn；命令/压缩摘要/空消息/附件与图片处理', () => {
  const turns = splitTurns([
    thinking('pre1'),
    assistant('a0', '前导回答'),
    user({ id: 'u1', content: '第一个问题' }),
    assistant('a1', '回答一'),
    user({ id: 'cmd', content: '/model claude', isLocalCommand: true }),
    user({ id: 'compact', content: '压缩摘要', isCompactSummary: true }),
    user({ id: 'empty', content: '   ' }),
    user({ id: 'file', content: '[附件: /tmp/a.pdf]\n\n' }),
    user({ id: 'img', content: '', images: [{ name: 'a.png' }] }),
    assistant('a2', '回答二'),
  ]);

  assert.deepEqual(
    turns.map(t => t.question?.id ?? null),
    [null, 'u1', 'file', 'img'],
  );
  // 前导组（无提问）包含 pre1 + a0；第一个 turn 的 process 含命令/压缩摘要/空用户消息
  assert.deepEqual(turns[0].process.map(m => m.id), ['pre1']);
  assert.deepEqual(turns[0].result.map(m => m.id), ['a0']);
  assert.deepEqual(turns[1].process.map(m => m.id), ['cmd', 'compact', 'empty']);
  assert.deepEqual(turns[1].result.map(m => m.id), ['a1']);
});

test('过程与结果拆分：末尾 assistant 文本为结果，中间文本/thinking/工具为过程', () => {
  const turns = splitTurns([
    user({ id: 'u1' }),
    thinking('th1'),
    toolUse('tu1'),
    assistant('mid', '中间说明'),
    toolUse('tu2'),
    thinking('th2'),
    assistant('final', '最终回答'),
  ]);

  assert.equal(turns.length, 1);
  const turn = turns[0];
  assert.equal(turn.question?.id, 'u1');
  assert.deepEqual(turn.process.map(m => m.id), ['th1', 'tu1', 'mid', 'tu2', 'th2']);
  assert.deepEqual(turn.result.map(m => m.id), ['final']);
  assert.equal(turn.stepCount, 5);
  assert.equal(turn.toolCallCount, 2);
});

test('过程末尾连续的 assistant 文本都算结果；无过程时取最后一条 assistant 文本', () => {
  const turns = splitTurns([
    user({ id: 'u1' }),
    toolUse('tu1'),
    assistant('r1', '第一段'),
    assistant('r2', '第二段'),
    user({ id: 'u2' }),
    assistant('only1', '回答1'),
    assistant('only2', '回答2'),
  ]);

  assert.deepEqual(turns[0].result.map(m => m.id), ['r1', 'r2']);
  assert.deepEqual(turns[0].process.map(m => m.id), ['tu1']);
  assert.deepEqual(turns[1].result.map(m => m.id), ['only2']);
  assert.deepEqual(turns[1].process.map(m => m.id), ['only1']);
});

test('error 始终进入结果区不折叠', () => {
  const turns = splitTurns([
    user({ id: 'u1' }),
    { id: 'err', type: 'error', content: 'boom', timestamp: '2026-12-31T00:00:02Z' },
    toolUse('tu1'),
    assistant('final', '最终回答'),
  ]);

  assert.deepEqual(turns[0].result.map(m => m.id), ['err', 'final']);
  assert.deepEqual(turns[0].process.map(m => m.id), ['tu1']);
});

test('过滤 No response requested. 噪声，回退到上一条真实文本', () => {
  const turns = splitTurns([
    user({ id: 'u1' }),
    assistant('real', '真正的回答'),
    toolUse('tu1'),
    assistant('noise', 'No response requested.'),
  ]);

  assert.deepEqual(turns[0].result.map(m => m.id), ['real']);
  assert.deepEqual(turns[0].process.map(m => m.id), ['tu1']);
  assert.ok(!turns[0].process.some(m => m.id === 'noise'));
});

test('isAssistantResultText 排除工具/思考/交互提示/任务通知/压缩摘要/命令输出', () => {
  assert.equal(isAssistantResultText(assistant('a', '文本')), true);
  assert.equal(isAssistantResultText(assistant('a', '文本', { isStreaming: true })), true);
  assert.equal(isAssistantResultText(assistant('a', '   ')), false);
  assert.equal(isAssistantResultText(toolUse('t')), false);
  assert.equal(isAssistantResultText(thinking('th')), false);
  assert.equal(isAssistantResultText(assistant('i', 'x', { isInteractivePrompt: true })), false);
  assert.equal(isAssistantResultText(assistant('n', 'x', { isTaskNotification: true })), false);
  assert.equal(isAssistantResultText(assistant('c', 'x', { isCompactSummary: true })), false);
  assert.equal(isAssistantResultText(assistant('s', 'x', { isLocalCommandStdout: true })), false);
  assert.equal(isAssistantResultText(user({ content: 'x' })), false);
});

test('进行中判定：isProcessing / 流式文本 / 未完成工具调用只作用于最后一个 turn', () => {
  const base: ChatMessage[] = [
    user({ id: 'u1' }),
    toolUse('tu1'),
    assistant('a1', '回答1'),
    user({ id: 'u2' }),
    assistant('a2', '流式中', { isStreaming: true }),
  ];

  const processing = splitTurns(base, { isProcessing: true });
  assert.equal(processing[0].isActive, false);
  assert.equal(processing[1].isActive, true);

  const streaming = splitTurns(base);
  assert.equal(streaming[1].isActive, true);

  const pendingTool = splitTurns([
    user({ id: 'u1' }),
    toolUse('tu1', null),
  ]);
  assert.equal(pendingTool[0].isActive, true);

  const done = splitTurns([user({ id: 'u1' }), toolUse('tu1', { content: 'ok' }), assistant('a1', '完')]);
  assert.equal(done[0].isActive, false);
});

test('turn key 基于问题消息 intrinsic key 且稳定', () => {
  const messages: ChatMessage[] = [user({ id: 'q1' }), assistant('a1', '答'), user({ id: 'q2' }), assistant('a2', '答2')];
  const first = splitTurns(messages);
  const second = splitTurns(messages);
  assert.equal(first[0].key, second[0].key);
  assert.notEqual(first[0].key, first[1].key);
  assert.ok(first[0].key.includes('q1'));
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `cd /mnt/b/workdir/github/lovdex/web && env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/turnFolding.test.ts`
Expected: FAIL（`Cannot find module './turnFolding'`）

- [ ] **Step 4: 实现 `turnFolding.ts`**

```ts
import type { ChatMessage } from '../types/types';
import { isRealUserQuestionMessage } from './chatHistoryRail';
import { getIntrinsicMessageKey } from './messageKeys';

export interface TurnGroup {
  /** 稳定的 turn 标识（问题消息 intrinsic key + 起始下标），用于手动展开状态。 */
  key: string;
  /** 开启该 turn 的用户提问；首条提问之前的孤立消息为 null。 */
  question: ChatMessage | null;
  /** 折叠的执行过程消息（thinking / 工具 / 中间文本 / notice 等）。 */
  process: ChatMessage[];
  /** 始终展示的结果消息（末尾 assistant 文本 + error）。 */
  result: ChatMessage[];
  /** 过程消息条数。 */
  stepCount: number;
  /** 过程中的工具调用次数。 */
  toolCallCount: number;
  /** 是否为进行中的 turn（默认展开过程）。 */
  isActive: boolean;
}

const NOISE_ASSISTANT_TEXTS = new Set(['No response requested.']);

/** 是否是可作为「最终结果」展示的 assistant 文本。 */
export function isAssistantResultText(message: ChatMessage): boolean {
  if (message.type !== 'assistant') return false;
  if (
    message.isToolUse ||
    message.isThinking ||
    message.isInteractivePrompt ||
    message.isTaskNotification ||
    message.isCompactSummary ||
    message.isLocalCommand ||
    message.isLocalCommandStdout
  ) {
    return false;
  }
  return String(message.content || '').trim().length > 0;
}

function isNoiseAssistantText(message: ChatMessage): boolean {
  return NOISE_ASSISTANT_TEXTS.has(String(message.content || '').trim());
}

function splitTurnBody(body: ChatMessage[]): { process: ChatMessage[]; result: ChatMessage[] } {
  if (body.length === 0) return { process: [], result: [] };

  const resultIndexes = new Set<number>();
  let lastNonResult = -1;

  for (let i = 0; i < body.length; i++) {
    const message = body[i];
    const isCandidate = message.type === 'error' || isAssistantResultText(message);
    if (!isCandidate) lastNonResult = i;
    if (message.type === 'error') resultIndexes.add(i);
  }

  const trailing: number[] = [];
  for (let i = lastNonResult + 1; i < body.length; i++) {
    const message = body[i];
    if (isAssistantResultText(message) && !isNoiseAssistantText(message)) trailing.push(i);
  }

  if (trailing.length > 0) {
    trailing.forEach(index => resultIndexes.add(index));
  } else {
    for (let i = body.length - 1; i >= 0; i--) {
      const message = body[i];
      if (isAssistantResultText(message) && !isNoiseAssistantText(message)) {
        resultIndexes.add(i);
        break;
      }
    }
  }

  const process: ChatMessage[] = [];
  const result: ChatMessage[] = [];
  body.forEach((message, index) => {
    if (isNoiseAssistantText(message)) return;
    if (resultIndexes.has(index)) result.push(message);
    else process.push(message);
  });
  return { process, result };
}

/**
 * 按真实用户提问把消息切成 turn。
 * 最后一个 turn 在 isProcessing、含流式消息或末尾为未完成工具调用时标记为进行中。
 */
export function splitTurns(
  messages: readonly ChatMessage[],
  options: { isProcessing?: boolean } = {},
): TurnGroup[] {
  const turns: TurnGroup[] = [];
  let question: ChatMessage | null = null;
  let body: ChatMessage[] = [];
  let startIndex = 0;
  let hasStreaming = false;
  let lastMessage: ChatMessage | null = null;

  const flush = (nextStart: number) => {
    if (question === null && body.length === 0) {
      startIndex = nextStart;
      return;
    }
    const { process, result } = splitTurnBody(body);
    const baseKey = question
      ? getIntrinsicMessageKey(question) ?? `turn-${startIndex}`
      : `turn-preamble-${startIndex}`;
    const pendingTool = Boolean(lastMessage?.isToolUse && !lastMessage.toolResult);
    turns.push({
      key: `${baseKey}-${startIndex}`,
      question,
      process,
      result,
      stepCount: process.length,
      toolCallCount: process.filter(message => message.isToolUse).length,
      isActive: hasStreaming || pendingTool,
    });
    question = null;
    body = [];
    startIndex = nextStart;
    hasStreaming = false;
    lastMessage = null;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (isRealUserQuestionMessage(message)) {
      if (question !== null || body.length > 0) flush(i);
      question = message;
      startIndex = i;
      lastMessage = message;
      if (message.isStreaming) hasStreaming = true;
    } else {
      if (question === null && body.length === 0) startIndex = i;
      body.push(message);
      lastMessage = message;
      if (message.isStreaming) hasStreaming = true;
    }
  }
  flush(messages.length);

  // 只有最后一个 turn 可能处于进行中；历史 turn 里残留的未完成工具调用不应默认展开。
  turns.forEach((turn, index) => {
    if (index < turns.length - 1) turn.isActive = false;
  });
  if (turns.length > 0 && options.isProcessing) {
    turns[turns.length - 1].isActive = true;
  }

  return turns;
}
```

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /mnt/b/workdir/github/lovdex/web && env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/turnFolding.test.ts src/components/chat/utils/chatHistoryRail.test.ts`
Expected: PASS（全部）

- [ ] **Step 6: Commit（需用户明确同意）**

```bash
git add web/src/components/chat/utils/chatHistoryRail.ts web/src/components/chat/utils/turnFolding.ts web/src/components/chat/utils/turnFolding.test.ts
git commit -m "feat(chat): add turn folding helpers"
```

---

### Task 2: TurnGroup 展示组件与 i18n

**Files:**
- Create: `web/src/components/chat/view/subcomponents/TurnGroup.tsx`
- Test: `web/src/components/chat/view/subcomponents/TurnGroup.test.tsx`
- Modify: `web/src/i18n/locales/en/chat.json`

- [ ] **Step 1: 写失败测试 `TurnGroup.test.tsx`**

```tsx
import test from 'node:test';
import assert from 'node:assert/strict';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// 组件调用 useTranslation，先把共享 i18n 实例初始化好。
import '../../../../i18n/config.js';

import type { TurnGroup as TurnGroupData } from '../../utils/turnFolding';

import TurnGroup from './TurnGroup';

const baseTurn = (over: Partial<TurnGroupData> = {}): TurnGroupData => ({
  key: 'turn-1',
  question: null,
  process: [],
  result: [],
  stepCount: 0,
  toolCallCount: 0,
  isActive: false,
  ...over,
});

const render = (
  turn: TurnGroupData,
  props: Partial<React.ComponentProps<typeof TurnGroup>> = {},
) =>
  renderToStaticMarkup(
    React.createElement(
      TurnGroup,
      {
        turn,
        expanded: false,
        onToggle: () => {},
        question: <div data-testid="question">问题节点</div>,
        result: <div data-testid="result">结果节点</div>,
        children: <div data-testid="process">过程节点</div>,
        ...props,
      } as React.ComponentProps<typeof TurnGroup>,
    ),
  );

test('折叠态渲染摘要条与 aria-expanded=false，不渲染过程内容', () => {
  const html = render(baseTurn({ stepCount: 12, toolCallCount: 5 }));
  assert.ok(html.includes('data-turn-key="turn-1"'));
  assert.ok(html.includes('aria-expanded="false"'));
  assert.ok(html.includes('Execution process'));
  assert.ok(html.includes('12 steps'));
  assert.ok(html.includes('5 tool calls'));
  assert.ok(html.includes('问题节点'));
  assert.ok(html.includes('结果节点'));
  assert.ok(!html.includes('过程节点'));
});

test('展开态渲染过程内容', () => {
  const html = render(baseTurn({ stepCount: 3, toolCallCount: 1 }), { expanded: true });
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.includes('过程节点'));
});

test('无工具调用时不渲染 tool calls，无过程时不渲染折叠条', () => {
  const noTools = render(baseTurn({ stepCount: 2, toolCallCount: 0 }));
  assert.ok(noTools.includes('2 steps'));
  assert.ok(!noTools.includes('tool calls'));

  const noProcess = render(baseTurn({ stepCount: 0, toolCallCount: 0 }));
  assert.ok(!noProcess.includes('aria-expanded'));
  assert.ok(!noProcess.includes('Execution process'));
  assert.ok(noProcess.includes('结果节点'));
});

test('进行中的 turn 透传 expanded 由调用方决定（默认 true 时渲染过程）', () => {
  const html = render(baseTurn({ isActive: true, stepCount: 4, toolCallCount: 2 }), { expanded: true });
  assert.ok(html.includes('aria-expanded="true"'));
  assert.ok(html.includes('过程节点'));
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd /mnt/b/workdir/github/lovdex/web && env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/view/subcomponents/TurnGroup.test.tsx`
Expected: FAIL（`Cannot find module './TurnGroup'`）

- [ ] **Step 3: 实现 `TurnGroup.tsx`**

```tsx
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';

import type { TurnGroup as TurnGroupData } from '../../utils/turnFolding';

interface TurnGroupProps {
  turn: TurnGroupData;
  expanded: boolean;
  onToggle: () => void;
  question?: ReactNode;
  result?: ReactNode;
  children?: ReactNode;
}

export default function TurnGroup({
  turn,
  expanded,
  onToggle,
  question,
  result,
  children,
}: TurnGroupProps) {
  const { t } = useTranslation('chat');
  const hasProcess = turn.stepCount > 0;

  return (
    <div className="chat-turn space-y-3 sm:space-y-4" data-turn-key={turn.key}>
      {question}
      {hasProcess && (
        <div>
          <button
            type="button"
            className="group flex w-full items-center gap-2 border-l-2 border-border rounded-r-md bg-muted/25 px-3 py-2 text-left transition-colors hover:bg-muted/40 dark:bg-muted/10 dark:hover:bg-muted/20"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <ChevronRight
              className={`h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-90' : ''}`}
              aria-hidden
            />
            <span className="min-w-0 flex-shrink-0 text-xs font-medium text-foreground">
              {t('turn.process', { defaultValue: 'Execution process' })}
            </span>
            <span className="flex-shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
              {t('turn.steps', { steps: turn.stepCount, defaultValue: '{{steps}} steps' })}
            </span>
            {turn.toolCallCount > 0 && (
              <>
                <span className="text-3xs text-muted-foreground/40">/</span>
                <span className="min-w-0 truncate text-3xs text-muted-foreground">
                  {t('turn.toolCalls', { tools: turn.toolCallCount, defaultValue: '{{tools}} tool calls' })}
                </span>
              </>
            )}
          </button>
          {expanded && children ? (
            <div className="mt-2 space-y-3 sm:space-y-4">{children}</div>
          ) : null}
        </div>
      )}
      {result}
    </div>
  );
}
```

- [ ] **Step 4: 在 `web/src/i18n/locales/en/chat.json` 新增文案**

在 `"messageTypes": { ... },` 之后（顶层对象内）新增：

```json
  "turn": {
    "process": "Execution process",
    "steps": "{{steps}} steps",
    "toolCalls": "{{tools}} tool calls"
  },
```

- [ ] **Step 5: 运行测试确认通过**

Run: `cd /mnt/b/workdir/github/lovdex/web && env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/view/subcomponents/TurnGroup.test.tsx`
Expected: PASS

- [ ] **Step 6: Commit（需用户明确同意）**

```bash
git add web/src/components/chat/view/subcomponents/TurnGroup.tsx web/src/components/chat/view/subcomponents/TurnGroup.test.tsx web/src/i18n/locales/en/chat.json
git commit -m "feat(chat): add TurnGroup collapsible component"
```

---

### Task 3: `useChatSessionState` 改为全量加载并删除分页逻辑

**Files:**
- Modify: `web/src/components/chat/hooks/useChatSessionState.ts`

- [ ] **Step 1: 删除常量与分页 state/ref**

删除：

```ts
const MESSAGES_PER_PAGE = 20;
/** 点击「Load more」每次加载的更早消息条数。 */
const LOAD_MORE_PAGE_SIZE = 10;
const INITIAL_VISIBLE_MESSAGES = 20;
```

删除 state：`isLoadingMoreMessages`、`hasMoreMessages`、`totalMessages`、`visibleMessageCount`、`allMessagesLoaded`、`isLoadingAllMessages`、`loadAllJustFinished`、`showLoadAllOverlay`。

删除 ref：`wasNearTopRef`、`isLoadingMoreRef`、`allMessagesLoadedRef`、`pendingScrollRestoreRef`、`messagesOffsetRef`、`loadAllFinishedTimerRef`、`loadAllOverlayTimerRef`。保留 `historyRailJumpRef`、`pendingInitialScrollRef`、`scrollPositionRef`、`lastLoadedSessionKeyRef`、`previousNewSessionTriggerRef`、`activeSessionIdRef`、`searchScrollActiveRef`、`isLoadingSessionRef`。

- [ ] **Step 2: 清理 newSessionTrigger 重置 effect**

把其中对已删除 state/ref/定时器的重置删掉，保留：

```ts
    resetStreamingState();
    setCurrentSessionId(null);
    setPendingUserMessage(null);
    setTokenBudget(null);
    historyRailJumpRef.current = false;
    setViewHiddenCount(0);
    setSearchTarget(null);
    searchScrollActiveRef.current = false;
    pendingInitialScrollRef.current = true;
    lastLoadedSessionKeyRef.current = null;
```

- [ ] **Step 3: 删除 `scrollToBottomAndReset`、`loadOlderMessages`、`handleLoadMore`、`loadAllMessages`、`loadEarlierMessages`、`revealMessageAtIndex`，简化 `handleScroll`**

`handleScroll` 改为：

```ts
  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    // 导航条跳转期间不要用滚动事件把 isUserScrolledUp 翻回 false。
    if (historyRailJumpRef.current) return;
    setIsUserScrolledUp(!isNearBottom());
  }, [isNearBottom]);
```

删除 `pendingScrollRestoreRef` 的 `useLayoutEffect`。

- [ ] **Step 4: 清理会话切换 / 加载 effect**

`useEffect(..., [selectedProject?.projectId, selectedSession?.id])` 改为：

```ts
  useEffect(() => {
    if (!searchScrollActiveRef.current) {
      pendingInitialScrollRef.current = true;
    }
    setIsUserScrolledUp(false);
  }, [selectedProject?.projectId, selectedSession?.id]);
```

主加载 effect 中重置段删除已移除字段，保留 `setAllMessagesLoaded` 等全部删除后为：

```ts
    // Reset scroll state
    setViewHiddenCount(0);
    historyRailJumpRef.current = false;
    if (sessionChanged) {
      setTokenBudget(null);
    }

    setCurrentSessionId(selectedSessionId);
    subscribeToSelectedSession();
    lastLoadedSessionKeyRef.current = sessionKey;

    // 初始直接拉全量历史：按 turn 折叠后每轮只有少量行，不再需要分页窗口。
    setIsLoadingSessionMessages(true);
    sessionStore.fetchFromServer(selectedSessionId, {
      limit: null,
      offset: 0,
    }).then(slot => {
      if (slot?.tokenUsage) setTokenBudget(slot.tokenUsage as Record<string, unknown>);
      setIsLoadingSessionMessages(false);
    }).catch(() => {
      setIsLoadingSessionMessages(false);
    });
```

（原 `if (!selectedSession || !selectedProject)` 分支里的 `messagesOffsetRef` / `setHasMoreMessages` / `setTotalMessages` 也一并删掉。）

- [ ] **Step 5: 简化搜索跳转 effect**

把 `scrollToTarget` 开头整段替换为：

```ts
    const scrollToTarget = async () => {
      if (selectedSession && selectedProject) {
        const slot = sessionStore.getSessionSlot(selectedSession.id);
        if (slot?.hasMore) {
          try {
            await sessionStore.fetchFromServer(selectedSession.id, {
              limit: null,
              offset: 0,
            });
            await new Promise(resolve => setTimeout(resolve, 300));
          } catch {
            // Fall through and scroll in current messages
          }
        }
      }
```

并删除其后的 `setVisibleMessageCount(Infinity);`。

- [ ] **Step 6: 简化自动跟底 effect 与 `visibleMessages`**

自动跟底 effect 改为：

```ts
  useEffect(() => {
    if (!scrollContainerRef.current || chatMessages.length === 0) return;
    if (searchScrollActiveRef.current) return;
    if (historyRailJumpRef.current) return;

    if (!isUserScrolledUp) {
      setTimeout(() => scrollToBottom(), 50);
      return;
    }

    const container = scrollContainerRef.current;
    const prevHeight = scrollPositionRef.current.height;
    const prevTop = scrollPositionRef.current.top;
    const newHeight = container.scrollHeight;
    const heightDiff = newHeight - prevHeight;
    if (heightDiff > 0 && prevTop > 0) container.scrollTop = prevTop + heightDiff;
  }, [chatMessages.length, isUserScrolledUp, scrollToBottom]);
```

`visibleMessages` 改为：

```ts
  const visibleMessages = chatMessages;
```

- [ ] **Step 7: 精简 return**

return 对象删除 `isLoadingMoreMessages`、`hasMoreMessages`、`totalMessages`、`visibleMessageCount`、`loadEarlierMessages`、`loadAllMessages`、`revealMessageAtIndex`、`allMessagesLoaded`、`isLoadingAllMessages`、`loadAllJustFinished`、`showLoadAllOverlay`、`handleLoadMore`、`scrollToBottomAndReset`。保留其余字段（`chatMessages`、`addMessage`、`clearMessages`、`rewindMessages`、`sessionActivity`、`isProcessing`、`canAbortSession`、`currentSessionId`、`setCurrentSessionId`、`isLoadingSessionMessages`、`isUserScrolledUp`、`setIsUserScrolledUp`、`tokenBudget`、`setTokenBudget`、`visibleMessages`、`setHistoryRailJumpActive`、`createDiff`、`scrollContainerRef`、`scrollToBottom`、`isNearBottom`、`handleScroll`）。

- [ ] **Step 8: typecheck 记录预期错误（由 Task 5 修复调用方）**

Run: `cd /mnt/b/workdir/github/lovdex/web && npx tsc --noEmit -p tsconfig.json`
Expected: 报 `ChatInterface.tsx` 解构了已删除字段 —— 由 Task 5 处理，本任务先完成。

- [ ] **Step 9: Commit（需用户明确同意）**

```bash
git add web/src/components/chat/hooks/useChatSessionState.ts
git commit -m "refactor(chat): load full session history without pagination"
```

---

### Task 4: `ChatMessagesPane` 按 turn 渲染

**Files:**
- Modify: `web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx`

- [ ] **Step 1: 精简 props 与 imports**

删除 import：

```ts
import LoadAllMessagesOverlay from './LoadAllMessagesOverlay';
```

新增 import：

```ts
import { groupConsecutiveTools, isToolGroupItem } from '../../utils/toolGrouping';
import type { MessageListItem } from '../../utils/toolGrouping';
import { splitTurns } from '../../utils/turnFolding';
import TurnGroup from './TurnGroup';
```

（原有 `groupConsecutiveTools, isToolGroupItem` import 行合并为上面的形式。）

`ChatMessagesPaneProps` 删除：`isLoadingMoreMessages`、`hasMoreMessages`、`totalMessages`、`sessionMessagesCount`、`visibleMessageCount`、`visibleMessages`、`loadEarlierMessages`、`onLoadMore`、`loadAllMessages`、`allMessagesLoaded`、`isLoadingAllMessages`、`loadAllJustFinished`、`showLoadAllOverlay`。对应函数参数解构同步删除。

- [ ] **Step 2: 替换分组/下标/key 计算**

删除 `groupedVisibleMessages`、`displayIndexByMessage`、`messageKeyMap` 旧实现，替换为：

```ts
  const turns = useMemo(
    () => splitTurns(chatMessages, { isProcessing }),
    [chatMessages, isProcessing],
  );

  // 用户手动展开/折叠的覆盖状态；未覆盖时默认展开进行中的 turn。
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setExpandedOverrides({});
  }, [selectedSession?.id, currentSessionId]);
  // 手动覆盖绑定到具体 turn key：切走再切回时旧 key 已不存在，直接丢弃。
  const effectiveOverrides = useMemo(() => {
    const keys = new Set(turns.map(turn => turn.key));
    const filtered: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(expandedOverrides)) {
      if (keys.has(key)) filtered[key] = value;
    }
    return filtered;
  }, [expandedOverrides, turns]);

  const displayIndexByMessage = useMemo(() => {
    const map = new WeakMap<ChatMessage, number>();
    chatMessages.forEach((message, index) => map.set(message, index));
    return map;
  }, [chatMessages]);

  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const message of chatMessages) assign(message);
    return keys;
  }, [chatMessages]);
```

- [ ] **Step 3: 新增渲染辅助函数（在 `getMessageKey` 之后）**

```tsx
  const renderList = (items: MessageListItem[], initialPrev: ChatMessage | null) => {
    let prevMessage: ChatMessage | null = initialPrev;
    return items.map((item) => {
      if (isToolGroupItem(item)) {
        const groupPrevMessage = prevMessage;
        prevMessage = item.messages[item.messages.length - 1] || prevMessage;

        return (
          <ToolGroupContainer
            key={`tool-group-${getMessageKey(item.messages[0])}`}
            group={item}
            prevMessage={groupPrevMessage}
            createDiff={createDiff}
            getMessageKey={getMessageKey}
            onFileOpen={onFileOpen}
            onShowSettings={onShowSettings}
            onGrantToolPermission={onGrantToolPermission}
            showRawParameters={showRawParameters}
            showThinking={showThinking}
            displayIndex={displayIndexByMessage.get(item.messages[item.messages.length - 1])}
            selectedProject={selectedProject}
            provider={provider}
            getWorkflowState={getWorkflowState}
            onWorkflowEdit={onWorkflowEdit}
            onWorkflowRerun={onWorkflowRerun}
            onWorkflowResume={onWorkflowResume}
          />
        );
      }

      const messagePrevMessage = prevMessage;
      prevMessage = item;

      return (
        <MessageComponent
          key={getMessageKey(item)}
          message={item}
          prevMessage={messagePrevMessage}
          createDiff={createDiff}
          onFileOpen={onFileOpen}
          onShowSettings={onShowSettings}
          onGrantToolPermission={onGrantToolPermission}
          showRawParameters={showRawParameters}
          showThinking={showThinking}
          displayIndex={displayIndexByMessage.get(item)}
          selectedProject={selectedProject}
          provider={provider}
          getWorkflowState={getWorkflowState}
          onWorkflowEdit={onWorkflowEdit}
          onWorkflowRerun={onWorkflowRerun}
          onWorkflowResume={onWorkflowResume}
        />
      );
    });
  };
```

- [ ] **Step 4: 替换 JSX 中的分页 UI 与消息渲染**

删除：

- `isLoadingMoreMessages && ...` 加载提示块
- `hasMoreMessages && ...` 的 `showingOf` / Load more 块
- `<LoadAllMessagesOverlay ... />`
- `!hasMoreMessages && chatMessages.length > visibleMessageCount && ...` 的 `showingLast` / `loadEarlier` / `loadAll` 块
- 原 `(() => { let prevMessage... groupedVisibleMessages.map(...) })()` 整段

替换为：

```tsx
          {turns.map((turn) => {
            const expanded = effectiveOverrides[turn.key] ?? turn.isActive;
            const questionNode = turn.question ? renderList([turn.question], null) : null;
            const processItems = groupConsecutiveTools(turn.process, Boolean(showThinking));
            const resultItems = groupConsecutiveTools(turn.result, Boolean(showThinking));
            const lastProcessMessage = turn.process.length > 0
              ? turn.process[turn.process.length - 1]
              : null;

            return (
              <TurnGroup
                key={turn.key}
                turn={turn}
                expanded={expanded}
                onToggle={() =>
                  setExpandedOverrides((prev) => ({
                    ...prev,
                    [turn.key]: !(prev[turn.key] ?? turn.isActive),
                  }))
                }
                question={questionNode}
                result={resultItems.length > 0
                  ? renderList(resultItems, expanded ? (lastProcessMessage ?? turn.question) : turn.question)
                  : null}
              >
                {renderList(processItems, turn.question)}
              </TurnGroup>
            );
          })}
```

- [ ] **Step 5: Commit（需用户明确同意）**

```bash
git add web/src/components/chat/view/subcomponents/ChatMessagesPane.tsx
git commit -m "feat(chat): render conversation turns with collapsible process"
```

---

### Task 5: `ChatInterface` 精简透传并跑全量验证

**Files:**
- Modify: `web/src/components/chat/view/ChatInterface.tsx`

- [ ] **Step 1: 更新 `useChatSessionState` 解构**

删除：`isLoadingMoreMessages`、`hasMoreMessages`、`totalMessages`、`visibleMessageCount`、`loadEarlierMessages`、`loadAllMessages`、`revealMessageAtIndex`、`allMessagesLoaded`、`isLoadingAllMessages`、`loadAllJustFinished`、`showLoadAllOverlay`、`scrollToBottomAndReset`、`handleLoadMore`。

- [ ] **Step 2: 更新 `useChatHistoryRail` 的 `onBeforeJump`**

```ts
    onBeforeJump: () => {
      setHistoryRailJumpActive(true);
      setIsUserScrolledUp(true);
    },
```

- [ ] **Step 3: 更新 `<ChatMessagesPane ... />` props**

删除：`isLoadingMoreMessages`、`hasMoreMessages`、`totalMessages`、`sessionMessagesCount`、`visibleMessageCount`、`visibleMessages`、`loadEarlierMessages`、`onLoadMore`、`loadAllMessages`、`allMessagesLoaded`、`isLoadingAllMessages`、`loadAllJustFinished`、`showLoadAllOverlay`。

- [ ] **Step 4: 更新「回到底部」按钮 onClick**

`onClick={scrollToBottomAndReset}` 改为 `onClick={scrollToBottom}`。

- [ ] **Step 5: 全量验证**

Run:
```bash
cd /mnt/b/workdir/github/lovdex/web && npx tsc --noEmit -p tsconfig.json
cd /mnt/b/workdir/github/lovdex/web && env -u TSX_TSCONFIG_PATH npx tsx --test src/components/chat/utils/turnFolding.test.ts src/components/chat/utils/chatHistoryRail.test.ts src/components/chat/utils/chatHistoryRailPreference.test.ts src/components/chat/view/subcomponents/TurnGroup.test.tsx src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx src/components/chat/view/subcomponents/MessageComponent.test.tsx src/components/chat/hooks/useChatMessages.test.ts
```
Expected: typecheck 零新增错误（对照基线）；测试全部 PASS。

- [ ] **Step 6: Puppeteer 实测（dev server :5188 → 后端 :3188）**

用 `puppeteer-core`（`/home/zhijuhuang/.cursor-server/extensions/yzane.markdown-pdf-1.5.0-universal/node_modules/puppeteer-core`）+ Chrome（`/home/zhijuhuang/.cache/puppeteer/chrome/linux-149.0.7827.22/chrome-linux64/chrome`），脚本写到 `/tmp/railcheck/`：

1. 登录拿 token（`POST http://127.0.0.1:3188/api/auth/login`，zhiju.huang@sophgo.com / 888888），写入 `localStorage['auth-token']`。
2. 打开长会话 `6b6ce8da-0a71-4d42-be74-3b682e13f287?project=/mnt/b/workdir/github/lovdex`：
   - `.chat-message.user` 数量 = 7（全部提问可见，不再只有尾部 20 条）；
   - 每个 `.chat-turn` 默认 `.chat-turn button[aria-expanded="false"]`（最后进行中的 turn 若 `isProcessing` 可能为 true）；
   - 折叠态 `.chat-message.assistant` 只剩最终回答，不出现工具条 / thinking；
   - 点击折叠条后 `aria-expanded="true"`，`.chat-message.tool` 等过程节点出现；再点收起；
   - 右侧导航条刻度存在，点击某条刻度跳转到对应提问并高亮（`hlTop` 约在容器 20% 高度），不触发自动跟底；
   - 顶部不再出现 `Showing ...` / `Load more` / `Load earlier` / `Load all` 文案。
3. 短会话回归：消息正常显示，无折叠条时无多余 UI。
4. 手机视口 390×844：提问与结果可见，折叠条可点，导航条 24×16 热区仍工作。

- [ ] **Step 7: Commit（需用户明确同意）**

```bash
git add web/src/components/chat/view/ChatInterface.tsx
git commit -m "refactor(chat): drop pagination wiring from chat interface"
```

---

### Task 6: 清理未使用文件/导出（可选但推荐）

**Files:**
- Delete: `web/src/components/chat/view/subcomponents/LoadAllMessagesOverlay.tsx`
- Modify: `web/src/i18n/locales/en/chat.json`（删除不再使用的 `session.messages.showingOf` / `loadMore` / `showingLast` / `loadEarlier` / `loadAll` / `loadingAll` / `allLoaded` / `perfWarning` / `scrollToLoad` 中确认无引用者）

- [ ] **Step 1: 确认无引用**

Run: `cd /mnt/b/workdir/github/lovdex/web && grep -rn "LoadAllMessagesOverlay\|showingOf\|showingLast\|loadEarlier\|loadMore\|showLoadAllOverlay\|perfWarning\|scrollToLoad" src/`
Expected: 无引用（若仍有引用则保留对应项）

- [ ] **Step 2: 删除文件与无用 i18n key**

```bash
rm web/src/components/chat/view/subcomponents/LoadAllMessagesOverlay.tsx
```

删除 `chat.json` 中无引用的 `session.messages.*` key。

- [ ] **Step 3: 重新 typecheck**

Run: `cd /mnt/b/workdir/github/lovdex/web && npx tsc --noEmit -p tsconfig.json`
Expected: 零新增错误。

- [ ] **Step 4: Commit（需用户明确同意）**

```bash
git add -A web/src/components/chat/view/subcomponents/LoadAllMessagesOverlay.tsx web/src/i18n/locales/en/chat.json
git commit -m "chore(chat): remove obsolete load-all overlay and pagination copy"
```
