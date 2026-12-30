# 对话历史导航条（消息刻度导航）迁移设计

**日期**：2026-12-30
**状态**：已确认（方案 A：纯函数 + React Hook + 展示组件三层迁移）
**来源**：`sophclaw-intranet-web` 的 `docs/chat-history-rail-spec.md`（`ChatHistoryRail.vue` / `useChatHistoryRail.ts` / `chatHistoryRailUtils.ts` / `chatHistoryRailPreference.ts` / `chat-history-rail.scss`）
**范围**：Lovdex 聊天页 `ChatInterface` / `ChatMessagesPane`。不改后端接口。

## 行为

- 长对话消息区右侧显示一列可点击刻度，每条对应用户提问（最多最近 20 条）。
- 悬停/聚焦刻度显示问题与回答摘要浮层；点击平滑跳转到对应消息并高亮约 2.4 秒。
- 滚动时按阅读中线高亮当前激活刻度；滚动到底部（距底 ≤ 60px）激活最后一条。
- 容器宽度 < 280px 或容器高度 ≤ 0 时不显示（移动端也显示，刻度热区放大到 24×16px，贴右边缘，消息区保留 28px 内边距）。
- 支持键盘 `ArrowUp` / `ArrowDown` / `Home` / `End` / `Escape`，roving tabindex。
- 不做 UI 开关（用户已确认）；默认开启，读取 `localStorage: openclaw.chat-history-rail.v1`（值 `"false"` 时隐藏），读写异常降级为默认开启。

## 与源项目的适配差异

| 源项目 | Lovdex 适配 |
| --- | --- |
| Vue 组件/composable | React 组件 + Hook + 纯函数 |
| 消息字段 `role` | `ChatMessage.type === 'user'` / `'assistant'` |
| 压缩标记 `isCompactionMarker` | `isCompactSummary` |
| 特殊 `messageKind` / 系统提示 | `isLocalCommand` / `isLocalCommandStdout` / `isToolUse` / `isThinking` / `isInteractivePrompt` / `isTaskNotification` 均不生成刻度 |
| 图片/附件独立字段 | 图片在 `images`；文件附件在 `content` 前置 `[附件: path]` 行。摘要前剥离附件行，剥完为空时显示「（附件）」 |
| 身份键 `transcriptMessageId` 等 | 优先 `ChatMessage.id`，兜底 `type + timestamp + content 前 80 字符 + 下标` |
| 回答摘要按 `runId` 过滤 | Lovdex 无 `runId`，收集区间内所有 assistant 文本（排除 thinking/tool/交互提示/task notification/压缩摘要） |
| `.msg-group[data-display-index]` | `.chat-message[data-display-index]`，由 `ChatMessagesPane` 按 `visibleMessages` 下标注入 |
| 右侧快捷栏 + `right: 76px` | Lovdex 无右侧快捷栏，导航条 `right: 16px`，显示时消息区增加右侧内边距 |
| 消息视图菜单开关 | 不做 UI 开关，仅读取 localStorage |

## 架构

### 1. 纯函数层 `web/src/components/chat/utils/chatHistoryRail.ts`

- `buildChatHistoryRailItems(messages)`：过滤、去重、问题/回答摘要，保留最近 20 条；`displayIndex` 为消息在传入数组中的下标。
- `summarizeRailText(raw)`：去 `<think>` 与 Markdown 标记，合并空白，按 grapheme 截断 200 字符（输入先截 12000 字符）。
- `computeRailCapacity({ width, height, isMobile })`：桌面 `floor(height * 0.7 / 11)`、移动端 `floor(height * 0.7 / 16)`，clamp 到 `[3, 20]`；宽度 < 280 或高度 ≤ 0 返回 0。
- `resolveActiveRailItemIndex(...)`：距底 ≤ 60px 返回最后一条；否则找 `displayIndex <= readingDisplayIndex` 的最后一条，找不到返回 0。

### 2. 偏好层 `web/src/components/chat/utils/chatHistoryRailPreference.ts`

- `CHAT_HISTORY_RAIL_STORAGE_KEY = 'openclaw.chat-history-rail.v1'`
- `readChatHistoryRailPreference()` / `writeChatHistoryRailPreference(enabled)`，异常吞掉并回退 `true`。

### 3. 状态层 `web/src/components/chat/hooks/useChatHistoryRail.ts`

- 入参：`{ messages, containerRef, sessionKey, isMobile, onBeforeJump? }`，`messages` 传当前渲染的 `visibleMessages`。
- 监听容器滚动（passive、120ms 节流）、`ResizeObserver`、窗口 `resize`、消息列表变化（120ms 节流）、会话切换（清空预览并立即刷新）。
- 点击刻度：清预览 → `onBeforeJump()`（Lovdex 里 `setIsUserScrolledUp(true)` 停止自动跟底）→ 等待一帧 → 按 `data-display-index` 查找 `.chat-message` → 平滑滚动到 `targetTop - clientHeight * 0.2` → 加 `chat-history-rail-highlight`，2.4 秒后移除。
- 卸载时清理所有监听器、观察器和定时器，并移除残留高亮。

### 4. 展示层 `web/src/components/chat/view/subcomponents/ChatHistoryRail.tsx`

- 渲染刻度按钮、预览浮层（280px，问题 2 行、回答 3 行，`pointer-events: none`）、键盘与 roving tabindex。
- 样式追加到 `web/src/index.css`，颜色使用主题 HSL 变量以兼容暗色模式；高亮使用 `--chart-6`（紫色）淡底 + outline。

### 5. 接入

- `MessageComponent` / `ToolGroupContainer` 增加 `displayIndex?: number` 并渲染到根节点 `data-display-index`；`ChatMessagesPane` 基于 `visibleMessages` 建 `WeakMap` 下标映射（工具组取组内最后一条消息下标）。
- `ChatInterface` 在 `ChatMessagesPane` 外包一层 `relative flex min-h-0 flex-1 flex-col` 容器，导航条绝对定位其中（不随滚动内容滚走），并传 `historyRailVisible` 给 `ChatMessagesPane` 增加右侧内边距。
- `MainContent` 把已有 `isMobile` 传给 `ChatInterface`（新增可选 prop）。
- 全局 Escape 中止会话的监听器忽略来自 `.chat-history-rail` 内的事件，避免按 Escape 关预览时误中止正在运行的会话。

## 已知边界

- 只基于当前渲染的 `visibleMessages` 生成刻度，不包含未加载/未展开的更早消息。
- 最多保留最近 20 条用户提问；窄容器按容量取最后 N 条。
- 无完整历史搜索、无独立阅读模式、无 UI 开关。
- 依赖 `.chat-message` 根节点上的 `data-display-index`。

## 测试

- `web/src/components/chat/utils/chatHistoryRail.test.ts`：过滤/排除/去重、附件兜底与摘要、Markdown/think 剥离、grapheme 截断、回答区间、20 条上限、容量边界、激活刻度、偏好读写与异常回退。
- `web/src/components/chat/view/subcomponents/ChatHistoryRail.test.tsx`：`renderToStaticMarkup` 验证刻度数量、激活态、预览内容、aria/roving tabindex。
- 接入后跑 `npm run typecheck` 与相关 `node:test`，确认零新增错误。
