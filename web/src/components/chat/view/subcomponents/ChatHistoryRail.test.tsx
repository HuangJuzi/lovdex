import test from 'node:test';
import assert from 'node:assert/strict';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ChatHistoryRailItem } from '../../utils/chatHistoryRail';

import ChatHistoryRail from './ChatHistoryRail';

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
  // 属性顺序随 React 渲染而定，逐按钮独立断言
  const buttonTags = html.match(/<button[^>]*>/g) || [];
  assert.equal(buttonTags.length, 2);
  const firstButton = buttonTags.find(tag => tag.includes('aria-label="定位到第 1 条提问"')) || '';
  const secondButton = buttonTags.find(tag => tag.includes('aria-label="定位到第 2 条提问"')) || '';
  assert.ok(secondButton.includes('tabindex="0"'));
  assert.ok(firstButton.includes('tabindex="-1"'));
  assert.equal((html.match(/tabindex="0"/g) || []).length, 1);
});

test('悬停预览项存在时渲染问题与回答摘要', () => {
  const html = render({ previewItem: items[0] });
  assert.ok(html.includes('chat-history-rail__preview'));
  assert.ok(html.includes('第一个问题'));
  assert.ok(html.includes('第一个回答'));
  assert.ok(html.includes('aria-describedby="chat-history-rail-preview"'));
  // 只有与预览项匹配的那条刻度才关联 tooltip
  const buttonTags = html.match(/<button[^>]*>/g) || [];
  const firstButton = buttonTags.find(tag => tag.includes('aria-label="定位到第 1 条提问"')) || '';
  const secondButton = buttonTags.find(tag => tag.includes('aria-label="定位到第 2 条提问"')) || '';
  assert.ok(firstButton.includes('aria-describedby="chat-history-rail-preview"'));
  assert.ok(!secondButton.includes('aria-describedby'));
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
