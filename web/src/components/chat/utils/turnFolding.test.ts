import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatMessage } from '../types/types';

import { isAssistantResultText, splitTurns, stabilizeTurns } from './turnFolding';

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

test('stabilizeTurns 复用未变 turn，只替换内容变化的末尾 turn', () => {
  const history = [
    user({ id: 'u1', content: '问题一' }),
    assistant('a1', '回答一'),
    user({ id: 'u2', content: '问题二' }),
    assistant('a2', '回答二'),
  ];
  const first = splitTurns(history);
  // 模拟流式 tick：末尾消息换成新对象，其余消息引用不变。
  const streaming = [
    ...history.slice(0, 3),
    assistant('a2', '回答二（更新中）'),
  ];
  const second = splitTurns(streaming);

  const stabilized = stabilizeTurns(first, second);
  assert.equal(stabilized[0], first[0]);
  assert.notEqual(stabilized[1], first[1]);
  assert.deepEqual(stabilized[1].result.map(m => m.content), ['回答二（更新中）']);
});

test('stabilizeTurns 在 turn 数量变化时按 key 复用未变历史', () => {
  const base = [
    user({ id: 'u1', content: '问题一' }),
    assistant('a1', '回答一'),
  ];
  const first = splitTurns(base);
  const extended = [
    ...base,
    user({ id: 'u2', content: '问题二' }),
    assistant('a2', '回答二'),
  ];
  const second = splitTurns(extended);

  const stabilized = stabilizeTurns(first, second);
  assert.equal(stabilized.length, 2);
  assert.equal(stabilized[0], first[0]);
  assert.equal(stabilized[1], second[1]);
});
