# Lovdex 任务同步到 REEF 待办（含 REEF 登录）设计

日期：2026-12-23
状态：已确认设计，待实现

## 背景

`delivery-skills-hub/skills/other/reef/assistant-records` 是一个个人小助理记录 skill：数据只存在 REEF 文档库
`/users/<用户名>/personal-assistant/todos/todos.json`（结构化 JSON），通过 REEF MCP JSON-RPC
（`POST <REEF_ISSUER>/mcp/rpc`，`tools/call`）读写，登录票据 `X-MCP-TGT` 来自本地会话 JSON
（`reef-session.json` 或 `~/.reef-tgt-sophgo.json`）。

本功能让 Lovdex 任务自动镜像成 REEF 待办：创建任务时新建待办，任务字段/状态变化时更新待办，完成时标为已完成；
同时提供一个 REEF 登录界面。未登录 REEF 时所有同步静默跳过，Lovdex 原始功能不受任何影响。

## 范围

做：
- 后端 TS 直连 REEF（不依赖本机 python / skill 目录），读写与 skill 相同的 `todos.json`。
- 任务创建/字段变更/状态变化/标题回填 → 待办的 create/update。
- 设置页新增「REEF」Tab：登录状态、登录（含 2FA）、退出登录。
- 会话文件与 skill 共用 `~/.reef-tgt-sophgo.json`（0600）。

不做：
- 定时任务（`source_schedule_id` 非空）的运行任务不镜像：同一 schedule_id 每轮都会生成一条新任务，
  逐条镜像会在待办里堆出「每 30 分钟一条」的噪音（2026-12-23 修订；已有定时来源待办已清理）。
- 删除 Lovdex 任务时删除/取消待办。
- 回填登录前已存在的历史任务。
- `cron_status.json`（定时任务记录）不动。
- skill 脚本本身不改。

## 架构

### 1. `backend/server/modules/reef/reef-client.ts`

移植 `assistant.py` 的协议（纯 fetch，无第三方依赖）：

- `reefRpc(method, params, tgt?)` / `reefCall(tool, args, tgt?)`：JSON-RPC `tools/call`，`isError` 抛 `ReefError`，返回解析后的 JSON 文本。
- `reefRead(path)`：`apiafile.docs.download` → 下载 URL → 校验 `content_sha256` → 返回 `{ content, version }`；文档不存在返回 `{ content: null, version: null }`（识别「文档不存在」/`NOT_FOUND`/`not found`）。
- `reefWrite(path, text, baseVersion?)`：`apiafile.docs.upload_begin`（`path/content_sha256/size/base_version?`）→ `mode=instant` 直接结束；`mode=single` PUT 上传 → `upload_commit`；顺带确保目录存在（`apiafile.docs.mkdir`，忽略「已存在」）。
- `reefLogin({ user, password, challengeId?, verifyCode? })`：`sso_login`；返回 `need_2fa` 时透传 `challengeId`；成功拿到 `tgt` 后写会话文件 `{ user, tgt, logged_at, subject: 'sophgo', issuer }`，chmod 0600。
- `reefWhoami()`：对当前会话调 `sso_whoami` 验证有效性。
- `readReefSession()` / `clearReefSession()`。
- 配置：`REEF_ISSUER` 默认 `https://reef-public.appia.cn`，会话路径固定 `~/.reef-tgt-sophgo.json`（测试用 `REEF_SESSION_PATH` / 注入 seam）。

### 2. `backend/server/modules/reef/reef-todo-sync.service.ts`

- 远程路径：`/users/<user>/personal-assistant/todos/todos.json`，`user` 取会话 JSON 的 `user`（可由 `ASSISTANT_REEF_BASE` 覆盖根目录，与 skill 对齐）。
- 月度归档（与 skill 变更需求 `delivery-skills-hub/.../assistant-records/CHANGE-REQUEST-todo-archive.md` 对齐）：
  - 活跃待办只留在 `todos/todos.json`；状态变为 `已完成`（含 Lovdex 的 `done` 与 `archived`）时，从 `todos.json` 移除并追加进 `todos/archive/<完成月份>.json`（结构 `{ schema: 1, month, updated_at, todos: [...] }`，条目字段不变，`id`/`history` 保留）。
  - 同一待办已在归档文件里则按 `id` 覆盖更新，不重复追加。
  - `next_todo_id` 取活跃 + 全部归档文件的最大 `T` 编号 + 1。
  - 归档文件读写同样带 `base_version` + sha256 校验。
- `todos.json` 顶层 `{ schema: 1, updated_at, todos: [...] }`，条目字段与 skill 完全一致：`id/title/status/priority/due/tags/created/updated/detail/history`；状态白名单 `待办/进行中/阻塞/已完成/已取消`，优先级 `高/中/低`，ID `T001` 递增。
- 同步逻辑：
  - 未登录（会话文件无 `tgt`）→ 直接 no-op，不发任何网络请求。
  - 会话文件存在但票据已过期/无效（REEF 报错）→ 本次同步记 warn 后放弃，不自动重登、不影响任务操作。
  - 模块级串行队列：所有同步串行执行，避免两次任务变更并发读改写互相覆盖。
  - 若 `upload_commit`/版本冲突失败 → 重新读取 `todos.json` 重试一次，仍失败只记日志。
  - 远程待办被删（`todo-update` 找不到 id）→ 重新 `todo-add` 并更新关联。
- 关联表 `reef_todo_links(task_id TEXT PRIMARY KEY, todo_id TEXT NOT NULL, last_payload_hash TEXT NOT NULL, updated_at TEXT)`（在 `initializeDatabase()` 之后初始化，遵循新表初始化约定）。
- 幂等：把映射后的待办字段序列化求 hash，与 `last_payload_hash` 相同则不写（`task_upserted` 会多次 emit，避免重复打 REEF）。
- 不传 `progress`：skill 的 todo-update 自身会在 history 里记录状态/优先级/标题/截止/标签变化；Lovdex 同步时按同样规则追加 history。

### 3. 字段映射（纯函数 `mapTaskToTodo`）

| Lovdex | REEF 待办 |
|---|---|
| `title` | `项目名 · 任务标题`（项目名取 `projects.custom_project_name`，回退项目路径末段） |
| `detail` | 单行拼接：描述、备注 remark、项目路径、截止 deadline、会话 id、AI 判定摘要（有则带） |
| `priority` | P0/P1→高；P2→中；P3→低 |
| `status` | `todo`→待办；`in_progress`→进行中（`sub_status` 为 `blocked`/`failed`→阻塞）；`in_review`→进行中；`done`→已完成；`archived`→已完成 |
| `due` | `deadline`（无则空） |
| `tags` | `label` |
| `progress` | 仅状态变化时：`[状态 旧→新]` + AI 摘要/备注说明（skill 格式） |

说明：
- 归档（archived）表示「已完成」而非「已取消」。被「忽略」的失败归档同样按归档写「已完成」。
- AI 判定 done 但任务仍在 `in_review`（待你验收）→ 待办保持「进行中」，摘要写进 detail。
- 待办标题/状态/优先级等字段变更走 `todo-update`；首次同步走 `todo-add`。

### 4. 同步触发点

在 `tasks.service` 的 `emit()` 中，`task_upserted` 分支增加可选回调
`opts.onTaskUpserted?.(event.task, event.actor)`（try/catch 包裹，fire-and-forget）。
覆盖全部任务变更路径：创建、`applyStatusChange`、`updateTask`、`moveTask`、`writeSummary`、
`applyGeneratedTitle`（标题 LLM 回填）、`transferTaskProject`、`setTaskContextResult`。
生产环境在 `server/index.js` 里接线到 `reefTodoSync.syncTask(task)`；未登录时它直接 no-op。
测试不注入该回调时行为不变。

### 5. HTTP API（`/api/reef`，需 JWT 登录）

- `GET /api/reef/status` → `{ loggedIn, user, identity? }`：无会话或 `sso_whoami` 失败 → `loggedIn: false`。
- `POST /api/reef/login` `{ user, password }` → `{ need2fa: false, user }` 或 `{ need2fa: true, challengeId }`；密码不落盘、不回显、不写日志。
- `POST /api/reef/login/verify` `{ user, password, challengeId, code }` → 同上完成登录。
- `POST /api/reef/logout` → 删除会话文件，`{ loggedIn: false }`。

### 6. 前端（设置页「REEF」Tab）

- `settingsTabs.ts` 增加 `reef` 项（「REEF」），`SettingsPage` 渲染新的 `ReefSettingsSection`。
- 已登录：显示用户名与登录状态、whoami 摘要，「退出登录」按钮。
- 未登录：用户名 + 密码表单（密码仅组件内 state，不进 localStorage），提交后若 `need2fa` 则切换为验证码输入，
  带着同一份 `user/password/challengeId/code` 提交完成登录。
- 前端 api 客户端新增 `api.reef.status/login/loginVerify/logout`。

### 7. 错误处理与约束

- REEF 网络/协议/版本冲突错误：在同步服务内吞掉并 `console.warn`，绝不影响任务创建/更新接口返回。
- 登录失败（密码错、网络错）返回 400/502 并带可读错误消息。
- 密码不走 query/URL，只在 POST body 中一次性使用。
- 新表在 `initializeDatabase()` 之后实例化（参考 notifications 教训）。

## 测试

- `reef-client.test.ts`：注入假 fetch —— 读校验 sha256、文档不存在返回 null、`instant` / `single` 上传、带 `base_version`、
  `sso_login` 直接成功 / `need_2fa`、会话文件 0600 写入与清理、whoami 失败。
- `map-task-to-todo.test.ts`：状态映射（含 archived→已完成、in_progress+blocked→阻塞、in_review→进行中）、
  优先级映射、标题带项目名、detail 单行拼接、due/tags。
- `reef-todo-sync.service.test.ts`：内存假 store —— 未登录不写；首次同步创建 `T001` 并建 link；
  同内容重复 emit 不重复写；改优先级/状态更新同一 id 且 history 记变化；远程待办丢失时重建；
  并发排队串行；版本冲突重试。
- `reef.routes.test.ts`：status/login/2FA/logout 状态流转。
- 前端：`settingsTabs.test.ts` 加上 reef tab 的存在校验（或在 `ReefSettingsSection` 附纯函数测试）。
- 后端 typecheck/lint 与现 baseline 比较，零新增。
