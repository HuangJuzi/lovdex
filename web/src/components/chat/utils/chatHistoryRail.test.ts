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

  const SegmenterCtor = (Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      options?: { granularity?: 'grapheme' },
    ) => { segment(input: string): Iterable<{ segment: string }> };
  }).Segmenter;
  assert.ok(SegmenterCtor, '测试环境需要 Intl.Segmenter');
  const segmenter = new SegmenterCtor(undefined, { granularity: 'grapheme' });
  const countGraphemes = (text: string) => Array.from(segmenter.segment(text)).length;

  const combining = 'é'.repeat(220);
  const combiningResult = summarizeRailText(combining);
  assert.equal(countGraphemes(combiningResult), 200);
  assert.equal(combiningResult, 'é'.repeat(200));
  assert.ok(
    Array.from(segmenter.segment(combiningResult)).every(part => part.segment === 'é'),
    '不得留下悬空组合符',
  );

  const family = '👨‍👩‍👧‍👦';
  const zwjResult = summarizeRailText(family.repeat(220));
  assert.equal(countGraphemes(zwjResult), 200);
  assert.equal(zwjResult, family.repeat(200));
  assert.ok(
    Array.from(segmenter.segment(zwjResult)).every(part => part.segment === family),
    '不得在 ZWJ 处截断',
  );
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

test('回答摘要跳过 assistant 类型的本地命令输出', () => {
  const messages: RailSourceMessage[] = [
    user({ id: 'u1', content: '问1' }),
    { id: 'a1', type: 'assistant', content: '答1', timestamp: '2026-12-30T00:00:01Z' },
    {
      id: 'stdout',
      type: 'assistant',
      content: '输出',
      isLocalCommandStdout: true,
      timestamp: '2026-12-30T00:00:02Z',
    },
    user({ id: 'u2', content: '问2' }),
  ];

  const items = buildChatHistoryRailItems(messages);
  assert.equal(items[0].reply, '答1');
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
  assert.equal(computeRailCapacity({ width: 279, height: 800, isMobile: false }), 0);
  assert.equal(computeRailCapacity({ width: 390, height: 844, isMobile: true }), 20);
  assert.equal(computeRailCapacity({ width: 390, height: 200, isMobile: true }), 8);
  assert.equal(computeRailCapacity({ width: 390, height: 0, isMobile: true }), 0);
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
