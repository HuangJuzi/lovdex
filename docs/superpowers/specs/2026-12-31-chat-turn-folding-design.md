# 按对话折叠（Turn Folding）设计

**日期**：2026-12-31
**状态**：已确认（方案 A：按 turn 折叠 + 默认全量历史）
**背景**：接续 `2026-12-30-chat-history-rail-design.md`。用户反馈会话里看不到之前问过的问题，聊天区被大量中间过程（thinking / 工具调用 / 工具结果）占满。参考主流工具做法（ChatGPT 的 `Thought for Ns` 折叠条、Claude Code 默认视图工具摘要 + Focus 模式只保留提问与最终答案、Perplexity `Steps` 折叠条、Cursor agent timeline）：过程默认折叠、答案优先、保留展开入口。

## 目标

- 聊天区展示会话里的**全部**用户提问（默认加载全量历史，不再只显示尾部 20 条）。
- 每条用户提问作为一个 turn 的起点；turn 内默认只显示「用户问题 + 最终结果」，中间执行过程折叠为一行摘要条，点击展开。
- 移除现有的消息分页/折叠 UI（Showing X of Y / Load more / Load earlier / Load all / 顶部加载浮层）。

## 行为

### Turn 划分

- 真实用户提问开启新 turn：`type === 'user'`，排除 `isLocalCommand`、`isLocalCommandStdout`、`isCompactSummary`、`isInteractivePrompt`、`isTaskNotification`；无文字、无图片、无 `[附件: ...]` 行时不算提问。
- turn 结束于下一条真实用户提问之前。
- 首条用户提问之前的孤立消息归入一个前导组（无问题气泡，过程与结果照常折叠/展示）。
- 最后一条用户提问之后的全部消息属于最后一个 turn（包括流式进行中的消息）。

### Turn 内三部分

1. **用户问题**：始终显示，沿用现有用户气泡渲染。
2. **执行过程**（可折叠）：turn 内除「问题」与「结果」之外的所有消息，包括：
   - thinking（`isThinking`）
   - 工具调用与结果（`isToolUse` / 工具消息）
   - 中间 assistant 文本（最终结果之前的 assistant 文本）
   - 交互提示（`isInteractivePrompt`）
   - 任务通知（`isTaskNotification`）
   - 自动审批 notice（`type === 'notice'`）
   - 本地命令输出（`isLocalCommandStdout`）、压缩摘要（`isCompactSummary`）
   - 默认折叠为一行摘要条：`执行过程 · N 步 · M 次工具调用`（无工具调用时只显示步数），点击展开/收起；展开后复用现有渲染（tool 分组、thinking 的 Reasoning 组件等）。
3. **结果**：turn 末尾的 assistant 文本：
   - 取过程列表末尾连续的 assistant 文本消息（最后一个过程消息之后的 assistant 文本）；若该 turn 没有过程消息，则取该 turn 最后一条 assistant 文本。
   - 过滤 CLI 合成的噪声文本 `No response requested.`。
   - `type === 'error'` 的消息不折叠，始终显示在结果区域（或过程之后），避免错误被藏进折叠条。

### 默认状态与交互

- 进行中的 turn（该 turn 包含流式消息 `isStreaming`，或 turn 末尾是正在进行的工具调用且会话处于 processing）默认展开过程；完成后默认折叠。
- 用户手动展开/折叠优先于默认值；切换会话时重置手动状态。
- 展开/收起使用按钮（`aria-expanded`），沿用 `ToolGroupContainer` 的折叠条视觉风格。

### 历史加载

- 初始 `fetchFromServer(selectedSessionId, { limit: null, offset: 0 })` 拉全量，不再先拉 20 条再静默补拉。
- `visibleMessages === chatMessages`，`visibleMessageCount` 固定为 `Infinity`；移除 `loadEarlierMessages` / `loadAllMessages` / `handleLoadMore` / `showLoadAllOverlay` / `LoadAllMessagesOverlay` 及 `scrollToBottomAndReset` 中的重置逻辑。
- 保留 `hasMoreMessages` / `totalMessages` 字段仅用于兼容（恒为 `false` / 总数），不再驱动 UI。
- 折叠后每轮只有 2~3 行，全量 DOM 渲染可接受；`content-visibility: auto` 继续生效。

### 导航条联动

- 导航条仍基于全量 `chatMessages`；点击定位到提问（提问始终渲染，`revealMessageAtIndex` 变为 no-op 可移除）。
- 保留 `historyRailJumpRef` 冻结自动跟底、`scrollend` 校正逻辑。
- 导航条仍保留最近 20 条上限（`MAX_RAIL_ITEMS`），聊天区展示全部提问。

### 移动端

- 沿用现有移动端布局；折叠条在窄屏下与 tool 分组条一致。

## 架构

### 1. 纯函数层 `web/src/components/chat/utils/turnFolding.ts`

- `splitTurns(messages)`：把 `ChatMessage[]` 切成 `TurnGroup[]`：
  ```ts
  interface TurnGroup {
    question: ChatMessage | null;      // 前导组为 null
    process: ChatMessage[];            // 折叠的过程消息
    result: ChatMessage[];             // 末尾结果（assistant 文本 / error）
    isActive: boolean;                 // 进行中（含 isStreaming 或末尾为未完成 toolUse）
  }
  ```
- `countTurnSteps(turn)`：过程步数（消息条数）与工具调用次数（`isToolUse` 计数）。
- 复用 `chatHistoryRail.ts` 中的用户消息过滤规则（可提取共享判定函数或保持两份一致并在测试中固定）。
- 处理 `No response requested.` 过滤。

### 2. 展示层 `web/src/components/chat/view/subcomponents/TurnGroup.tsx`

- Props：`turn: TurnGroup`、展开状态、渲染回调/透传现有 `MessageComponent` / `ToolGroupContainer` props。
- 渲染：用户问题 → 过程折叠条（默认展开/折叠由 `isActive` + 用户手动状态决定）→ 结果消息。
- 折叠条样式沿用 `ToolGroupContainer` 的左侧色条 + chevron 风格；文案走 i18n（`chat.json` 新增 `turn.process`、`turn.steps`、`turn.toolCalls` 等）。

### 3. `ChatMessagesPane.tsx`

- 用 `splitTurns(visibleMessages)`（此时等于全量）分组渲染 `TurnGroup`。
- 移除分页指示条、Load more、Load earlier/Load all、`LoadAllMessagesOverlay`。
- `displayIndex` 计算保持不变（绝对下标）；`ToolGroupContainer` / `MessageComponent` 不变。
- 维护 `expandedTurnKeys: Set<string>` 手动状态（按 turn 的稳定 key，如首个用户消息 key 或首条消息 key），会话切换清空。

### 4. `useChatSessionState.ts`

- 初始加载改为 `limit: null`；删除静默补拉全量分支。
- `visibleMessageCount` 恒为 `Infinity`（或直接 `visibleMessages = chatMessages`）；删除 `loadEarlierMessages`、`loadAllMessages`、`handleLoadMore`、`showLoadAllOverlay`、`isLoadingAllMessages`、`loadAllJustFinished`、`allMessagesLoaded` 相关 UI 状态及定时器；`scrollToBottomAndReset` 只滚动到底。
- 保留 `handleScroll`、自动跟底、搜索跳转、`historyRailJumpRef` 等逻辑。
- 返回给 `ChatInterface` 的字段相应精简。

### 5. `ChatInterface.tsx`

- 移除 `revealMessageAtIndex`、`loadEarlierMessages`、`loadAllMessages`、`handleLoadMore`、`LoadAllMessagesOverlay` 相关 props。
- `historyRail` 的 `onBeforeJump` 只设置冻结与 `setIsUserScrolledUp(true)`。
- `turns`（Branch/Rewind 用）保持不变。

## 边界与风险

- 长会话全量渲染：折叠后行数少；若出现性能问题再考虑虚拟滚动。
- 工具组内消息（`ToolGroupContainer` 内的嵌套 `MessageComponent`）无 `data-display-index`，保持现状。
- 流式过程中 `isActive` 判定：以 turn 内存在 `isStreaming` 消息或末尾未完成 `isToolUse` 为准；避免依赖外部 processing 状态导致闪烁。
- `No response requested.` 只过滤精确匹配的 assistant 文本。
- 切换会话、分支、rewind 时清空手动展开状态。

## 测试

- `web/src/components/chat/utils/turnFolding.test.ts`：turn 划分（真实用户/命令/压缩摘要/附件）、过程与结果拆分、错误保留、`No response requested.` 过滤、进行中判定、步数与工具调用计数、前导组。
- `web/src/components/chat/view/subcomponents/TurnGroup.test.tsx`（SSR）：默认折叠条文案与 `aria-expanded`、展开态渲染过程、进行中默认展开、结果渲染。
- 更新受影响测试（若有）；跑 `npx tsc --noEmit -p tsconfig.json` 与 `npx tsx --test`。
- Puppeteer 验证真实长会话（`6b6ce8da-...`）：全部 7 条提问可见、过程默认折叠、点击展开/收起、导航条跳转、短会话与手机视口回归。
