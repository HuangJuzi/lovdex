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
