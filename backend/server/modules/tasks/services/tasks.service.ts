import os from 'node:os';
import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { isTaskEngine, isTaskStatus, TASK_STATUSES, tasksDb } from '@/modules/database/repositories/tasks.db.js';
import { getOperatorConfig } from '@/modules/operators/operator.config.js';
import {
  isTaskDeadline,
  isTaskLabel,
  isTaskPriority,
  type AiVerdict,
  type PersistedSubStatus,
  type SubStatus,
  type TaskLabel,
  type TaskPriority,
} from '@/shared/task-status.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';
import type { TaskEngine, TaskRow, TaskStatus } from '@/shared/types.js';
import { createTaskDedupGate, taskCreateDedupKey } from './task-create-dedup.js';
import { resolveGeneratedTitle, shouldApplyGeneratedTitle } from './task-title.js';

export const STATUS_ORDER: readonly TaskStatus[] = TASK_STATUSES;

function expandHome(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

export type TaskEvent =
  | {
      kind: 'task_upserted';
      task: TaskRow;
      actor: 'user' | 'engine';
      approval?: { pending: boolean };
      timestamp: string;
    }
  | { kind: 'task_deleted'; taskId: string; actor: 'user' | 'engine'; timestamp: string };

export type TaskBroadcast = (event: TaskEvent) => void;

export type TaskDbLike = Pick<
  typeof tasksDb,
  | 'createTask'
  | 'getTask'
  | 'getTaskBySessionId'
  | 'listTasks'
  | 'updateTask'
  | 'updateTaskStatus'
  | 'updateTaskSubStatus'
  | 'clearVerdictFields'
  | 'linkSession'
  | 'deleteTask'
  | 'moveTask'
  | 'writeSummary'
  | 'writeContextResult'
>;

const CONTEXT_MODES = ['none', 'summary', 'raw'] as const;
type ContextMode = (typeof CONTEXT_MODES)[number];

function isContextMode(value: unknown): value is ContextMode {
  return typeof value === 'string' && (CONTEXT_MODES as readonly string[]).includes(value);
}

/**
 * 「这条任务现在删不得」：任务还没结算地停在 in_progress 列，**或**它关联的会话仍在
 * 流式输出。
 *
 * 三个判据合起来才完整：
 * - status 会骗人（人工能把正在跑的任务标成 done），而会话是否在跑只有运行时知道；
 * - 反过来只看会话也不行 —— 没挂会话的 in_progress 任务（仅提醒/尚未启动）同样不能删；
 * - status 还会「骗」出另一个方向：失败的任务**留在 in_progress 列**、只持久化
 *   sub_status='failed'（两层状态，见 writeVerdict）。仅看 status 会把所有失败运行
 *   判成运行中，线上曾因此死锁 —— 失败运行永远删不掉，收件箱的失败提醒永远清不掉。
 *   失败 = 已结算，可删（与 scheduler 的 isRunActive「跑挂的放行」同一判据）；blocked /
 *   only_plan / needs_review 仍算等人工，继续挡。失败标签压不过 registry：会话真在
 *   写 transcript 时照样拒绝。
 *
 * 入参是**裸 DB 行**（getTask / listTasks），sub_status 是持久化子集，正是这里要看的。
 *
 * 抽成模块级函数是因为两条删除路径共用它：单条 `deleteTask`，以及删定时任务时的
 * 级联 `deleteTasksBySchedule`（后者要**先整批判、再动手**）。各写一遍迟早会漂，
 * 而漂掉的后果是级联删到一半才抛 409。
 *
 * 注意「没挂会话」的任务一律可删 —— 这是既有行为（守卫本来就只在 session_id 存在时
 * 生效），保持不变。
 */
export function isUndeletable(
  row: Pick<TaskRow, 'status' | 'sub_status' | 'session_id'>,
  isSessionRunning?: (sessionId: string) => boolean,
): boolean {
  if (!row.session_id) return false;
  if (isSessionRunning?.(row.session_id)) return true;
  return row.status === 'in_progress' && row.sub_status !== 'failed';
}

type CreateTaskInput = {
  projectPath: string;
  title: string;
  description?: string | null;
  status?: TaskStatus;
  executorProvider?: TaskEngine;
  executorModel?: string | null;
  sessionId?: string | null;
  priority?: TaskPriority;
  deadline?: string | null;
  isOperator?: boolean;
  label?: TaskLabel;
  remark?: string | null;
  sourceScheduleId?: string | null;
  /** Lovdex 权限模式，见 auto-approve-policy.ts 的 normalizePermissionMode。 */
  permissionMode?: string;
  /**
   * 可选：新建任务时引用一个历史会话，后台把该会话压缩成 context_summary
   * 注入首次执行。语义与 sessionId（任务执行的会话链接）不同——来源会话仅
   * 作为参考历史，不会挂到任务上，允许已被其它任务关联。
   */
  sourceSessionId?: string | null;
  /** 上下文处理方式；缺省时按「有来源→summary，无来源→none」推导。 */
  contextMode?: 'none' | 'summary' | 'raw';
  /**
   * 派生链：哪个任务通过 create_task 下发了这个子任务（null = 非派生）。
   */
  parentTaskId?: string | null;
  /**
   * 派生深度：根任务 0，其子任务 1，孙任务 2 …（非派生任务恒 0）。
   */
  dispatchDepth?: number;
  /**
   * 把「同一份创建意图」的重复提交合并成一次落库（判定见 task-create-dedup）。
   * 只有 HTTP 入口（tasks.routes.ts）会传：双击 / 两个标签页 / 客户端重试都属于
   * 同一个用户意图。程序化调用方（调度器、助手工具）不传 —— 它们本来就只该触发
   * 一次，而且定时任务需要能反复建同名任务。
   */
  dedupIdentical?: boolean;
};

/**
 * Broadcast payload before the server-generated `timestamp` is attached.
 * Kept as an explicit union so `emit` can stay type-safe across both kinds.
 */
type TaskEventInput =
  | {
      kind: 'task_upserted';
      task: TaskRow;
      actor: 'user' | 'engine';
      approval?: { pending: boolean };
    }
  | { kind: 'task_deleted'; taskId: string; actor: 'user' | 'engine' };

export function createTasksService(
  db: TaskDbLike,
  opts: {
    broadcast: TaskBroadcast;
    deps?: {
      projectsDb?: typeof projectsDb;
      sessionsDb?: typeof sessionsDb;
      deleteSessionHard?: (sessionId: string) => Promise<void>;
      /**
       * Returns true when the session's agent run is still live (chatRunRegistry).
       * Used by deleteTask to refuse hard-deleting a task whose linked session is
       * still streaming. Optional so unit tests that only exercise other paths
       * (and callers without the registry) are unaffected.
       */
      isSessionRunning?: (sessionId: string) => boolean;
      /**
       * Title generation: when `title` is blank, ask the model to distill one
       * from the description (task-title-llm). Injected so this module never
       * pulls in the SDK — unit tests pass a stub or nothing at all.
       *
       * Must resolve to a sanitized title or null; null means "fall back to the
       * local first-line derivation". Optional: without it, blank titles get the
       * local fallback and createTask never touches the network.
       */
      generateTitle?: (input: { description: string | null }) => Promise<string | null>;
    };
    /**
     * How long createTask waits for `generateTitle` before creating the task
     * with the local fallback title and leaving the model request running in the
     * background. Defaults to TITLE_BLOCKING_TIMEOUT_MS; exposed so unit tests
     * don't have to sit through the real 3s window.
     */
    titleBlockingMs?: number;
    /**
     * 「同一份创建意图」的合并窗口，默认 TASK_CREATE_DEDUP_WINDOW_MS；0 表示只合并
     * 在途（单测用，免得为「窗口过期」等真实时间）。
     */
    dedupWindowMs?: number;
    /**
     * Returns the app session ids that currently have a pending tool-approval
     * request, mapped to the toolName each is waiting on. Used to decorate task
     * rows with `approval_pending` + `pending_tool` so the board can reconstruct
     * its "等你回答/等你确认计划/等你批准" overlay on load/reconnect AND classify the
     * wait reason by tool, instead of relying solely on one-shot `task_upserted`
     * events that fire while the tab may be closed. Defaults to an empty map so
     * unit tests that don't care about approvals are unaffected.
     */
    getPendingApprovalSessions?: () => Map<string, string>;
    /**
     * 「等你批准」这条提醒从什么时候开始等（ISO 串）。由 chat run registry 提供，
     * 用来给审批等待态的任务行派生 `attention_since`。返回 null 表示该会话不在
     * 等待中、或时刻不可知（例如请求早于本进程启动）——此时不显示时间。
     * 与 getPendingApprovalSessions 一样可选，缺省不接线时审批行不带时刻。
     */
    getApprovalRequestedAt?: (sessionId: string) => string | null;
    /**
     * Fired after a linked session transitions to `completed` (after the
     * in_progress → in_review move). The auto-verdict trigger (T9) hooks here
     * to schedule a headless operator run that judges the session and writes a
     * summary + verdict. Optional so unit tests and installs without the
     * trigger are unaffected. `sessionId` may be null when the row has no
     * linked session, in which case the caller typically no-ops.
     */
    onTaskCompleted?: (taskId: string, title: string, sessionId: string | null) => void;
    /**
     * Fired right after a task is created with a `sourceSessionId`. Hook in
     * the background context-compression job here (task-context.service).
     * Optional so unit tests and callers without the compression wire are
     * unaffected. Fire-and-forget inside the hook — createTask itself is
     * synchronous and never awaits it.
     */
    onContextSourceProvided?: (taskId: string, sourceSessionId: string, mode: 'summary' | 'raw') => void;
    /**
     * Fired for every `task_upserted` broadcast (create, field update, status
     * change, verdict, title write-back, archive). Fire-and-forget: wrapped in
     * try/catch so a listener failure can never break a task mutation. Used by
     * the REEF todo mirror.
     */
    onTaskUpserted?: (task: TaskRow, actor: 'user' | 'engine') => void;
  },
) {
  const resolveDb = db;
  const resolveProject = opts.deps?.projectsDb ?? projectsDb;
  const resolveSession =
    opts.deps?.sessionsDb?.getSessionById
    ?? ((_sessionId: string) => null);

  /**
   * Hard-deletes a session row plus its transcript file. Production default is a
   * lazy import of sessionsService so unit tests (which inject a stub) never pull
   * in the websocket/chat-run-registry dependency chain.
   */
  const deleteSessionHard: (sessionId: string) => Promise<void> =
    opts.deps?.deleteSessionHard
    ?? (async (sessionId) => {
        const { sessionsService } = await import('@/modules/providers/services/sessions.service.js');
        await sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true });
      });
  const pendingApprovalSessions = opts.getPendingApprovalSessions ?? (() => new Map<string, string>());
  const approvalRequestedAt = opts.getApprovalRequestedAt ?? (() => null);

  /**
   * 重复提交闸门（仅 dedupIdentical 的调用方走它）。lookup 取的是**当前行**：
   * 窗口内命中时任务可能已被改名，返回旧快照会让调用方以为改名没生效。
   */
  const dedupGate = createTaskDedupGate({
    windowMs: opts.dedupWindowMs,
    lookup: (taskId) => {
      const row = resolveDb.getTask(taskId);
      return row ? decorate(row) : null;
    },
    onHit: (key, taskId) => {
      console.info('[tasks] 同一份创建意图在窗口内重复提交，复用已有任务', {
        key: key.slice(0, 8),
        taskId,
      });
    },
  });

  /**
   * Stamps the realtime approval flags onto a task row and derives the effective
   * layer-2 `sub_status` for the column the task sits in. `sub_status` on the raw
   * row is the persisted tag (failed / done / only_plan / needs_review / blocked)
   * or null; here it is refined per column so the board renders the right badge
   * whether it loaded fresh, reconnected after a WS drop, or received a live
   * upsert:
   * - `approval_pending` / `pending_tool`: the linked session has a pending
   *   tool-approval, classified by tool (AskUserQuestion / ExitPlanMode / other).
   * - `sub_status`: in_progress -> waiting_x/failed/running; in_review ->
   *   pending_acceptance/done. todo/done keep the persisted tag as-is.
   */
  function decorate(row: TaskRow): TaskRow {
    const pendingTool = row.session_id ? pendingApprovalSessions().get(row.session_id as string) ?? null : null;
    const approvalPending = Boolean(row.session_id) && pendingTool !== null;
    // The linked session row can be gone while the task's session_id still
    // points at it (e.g. the operator-workspace startup cleanup hard-deleted it).
    // Surface that so the detail page can render "会话被清理" instead of a
    // "打开会话" button that would land on a 404.
    const sessionDeleted = Boolean(row.session_id) && !resolveSession(row.session_id as string);
    // 「这条提醒什么时候产生的」。审批等待是纯实时的（不落库），只有 registry
    // 记着这段等待的起点；其余信号的 updated_at 就是进入该状态的时刻 —— 每次
    // 转移（verdict 写入 / in_review / waiting_* 持久化）都与它同一条 UPDATE 写入。
    const attentionSince = approvalPending && row.session_id
      ? approvalRequestedAt(row.session_id as string)
      : row.updated_at;
    let subStatus: SubStatus | null = row.sub_status;
    if (row.status === 'in_progress') {
      if (approvalPending) {
        subStatus = pendingTool === 'AskUserQuestion' ? 'waiting_answer'
          : (pendingTool === 'ExitPlanMode' || pendingTool === 'exit_plan_mode') ? 'waiting_plan'
          : 'waiting_approval';
      } else if (row.sub_status && row.sub_status !== 'done') {
        // failed/only_plan/needs_review/blocked are valid in_progress tags; a
        // stale 'done' (user dragged an AI-done task back) reads as running.
        subStatus = row.sub_status;
      } else {
        subStatus = 'running';
      }
    } else if (row.status === 'in_review') {
      subStatus = row.sub_status === 'done' ? 'done' : 'pending_acceptance';
    } else {
      // todo / done columns carry no tag — a stale persisted sub_status (e.g. a
      // task manually completed while tagged) must not surface on the board.
      subStatus = null;
    }
    return {
      ...row,
      approval_pending: approvalPending,
      pending_tool: pendingTool,
      sub_status: subStatus,
      session_deleted: sessionDeleted,
      attention_since: attentionSince,
    };
  }

  function emit(event: TaskEventInput): void {
    const timestamp = new Date().toISOString();
    if (event.kind === 'task_upserted') {
      opts.broadcast({ ...event, task: decorate(event.task), timestamp });
      try {
        opts.onTaskUpserted?.(event.task, event.actor);
      } catch (err) {
        console.warn('[tasks] onTaskUpserted hook failed', err instanceof Error ? err.message : err);
      }
    } else {
      opts.broadcast({ ...event, timestamp });
    }
  }

  /**
   * 同一个定时模板的后一次运行结算后，前一次还挂在 `needs_review` / `blocked` /
   * `only_plan` 的提醒就被新结果取代了 —— 归档掉，别让收件箱按「每半小时一轮」堆
   * 同一条。
   *
   * 为什么必须在这里做：这三类非 done 判定都会把任务压回 `in_progress`
   * (`writeSummary` 的非 done 分支)，而删除守卫 `isUndeletable` 把
   * `in_progress` + 非 failed 视为「还在等人工」，24h 清理定时任务又明确跳过
   * `in_progress` —— 一旦留下就人工不处理就永远清不掉。线上曾因只归档
   * `needs_review`、漏了 `blocked`，同一模板积了 96 条 blocked。
   *
   * 只归档「更早的」运行（created_at 不晚于本轮）；本轮以及未来运行不动。
   * 归档同时清掉 sub_status、隐藏关联会话，与用户点「忽略」的归档语义一致。
   * 失败不影响 verdict 写入（尽力而为）。
   */
  function archiveSupersededScheduledRuns(
    current: Pick<TaskRow, 'task_id' | 'source_schedule_id' | 'created_at'>,
  ): void {
    if (!current.source_schedule_id) return;
    let runs: TaskRow[];
    try {
      runs = resolveDb.listTasks({ sourceScheduleId: current.source_schedule_id });
    } catch (e) {
      console.warn('[tasks] list scheduled runs for supersede failed', { taskId: current.task_id, e });
      return;
    }
    const currentAt = current.created_at ? String(current.created_at) : '';
    const sessionDb = opts.deps?.sessionsDb ?? sessionsDb;
    for (const row of runs) {
      if (row.task_id === current.task_id) continue;
      // listTasks 已经按 source_schedule_id 过滤；这里再确认一次，避免注入的
      // db 实现忽略过滤条件时误伤别的模板（防御性，不改变生产路径）。
      if (row.source_schedule_id !== current.source_schedule_id) continue;
  if (row.status !== 'in_progress') continue;
      // 归档 needs_review / blocked / only_plan 这三类「已结算但压回 in_progress 等
      // 人工」的旧标签 —— 它们都会被新一轮结果取代，且删除守卫（in_progress + 非
      // failed）与 24h 清理（跳过 in_progress）都不碰，不归档就永久驻留收件箱。
  // failed 已是「可删」结算态（isUndeletable / isRunActive 的 `!== 'failed'`
      // 口径放行），交给删除守卫与清理处理，这里不碰。
      if (
        row.sub_status !== 'needs_review'
    && row.sub_status !== 'blocked'
        && row.sub_status !== 'only_plan'
  ) continue;
      // 只由「更晚的一轮」取代更早的；时间相同（同一秒）时按 task_id 排除自己即可。
      if (currentAt && row.created_at && String(row.created_at) > currentAt) continue;
      try {
        resolveDb.updateTaskStatus(row.task_id, 'archived');
        resolveDb.updateTaskSubStatus(row.task_id, null);
        if (row.session_id) {
          try {
            sessionDb.updateSessionIsArchived(row.session_id, true);
          } catch (e) {
            console.warn('[tasks] supersede: session archive skipped', { taskId: row.task_id, e });
          }
        }
        const updated = resolveDb.getTask(row.task_id);
        if (updated) emit({ kind: 'task_upserted', task: updated, actor: 'engine' });
      } catch (e) {
        console.warn('[tasks] supersede scheduled run failed', { taskId: row.task_id, e });
      }
    }
  }

  /**
   * Background write-back for a title that arrived after the blocking window.
   *
   * CAS on the placeholder we actually wrote (see shouldApplyGeneratedTitle): if
   * the user renamed the task, archived it, or it was deleted while the model was
   * thinking, the generated title yields. Broadcasts a second `task_upserted` so
   * an open board picks the new name up live.
   *
   * Never throws — this runs detached from createTask, and a DB hiccup here must
   * not surface as an unhandled rejection.
   */
  function applyGeneratedTitle(taskId: string, generated: string | null, placeholderTitle: string): void {
    try {
      if (!generated) return;
      const current = resolveDb.getTask(taskId);
      if (!shouldApplyGeneratedTitle(current, placeholderTitle)) return;
      const updated = resolveDb.updateTask(taskId, { title: generated });
      if (!updated) return;
      emit({ kind: 'task_upserted', task: updated, actor: 'engine' });
    } catch (error) {
      console.error('[tasks] title write-back failed', {
        taskId,
        error: error instanceof Error ? error.message : error,
      });
    }
  }

  /**
   * Resolves the title for a new task.
   *
   * A title the caller actually provided always wins and never reaches the model.
   * A blank one is derived locally from the description first line, then — only
   * when there IS a description worth reading — raced against the model for up to
   * `titleBlockingMs`. Returns the title to persist plus, when the model was too
   * slow, the still-in-flight request to write back later.
   *
   * Resolution runs after validation on purpose: a request that is going to 400
   * must not spend the blocking window on a model call.
   *
   * The skeleton itself lives in task-title.ts — the scheduler's template titles
   * share it verbatim.
   */
  async function resolveCreateTitle(
    input: CreateTaskInput,
  ): Promise<{ title: string; writeBack: Promise<string | null> | null }> {
    return resolveGeneratedTitle({
      title: input.title,
      description: input.description,
      generateTitle: opts.deps?.generateTitle,
      blockingMs: opts.titleBlockingMs,
    });
  }

  function applyStatusChange(taskId: string, status: TaskStatus, actor: 'user' | 'engine'): TaskRow | null {
    if (!isTaskStatus(status)) {
      throw new AppError(`invalid status: ${String(status)}`, { code: 'INVALID_STATUS', statusCode: 400 });
    }
    const row = resolveDb.getTask(taskId);
    if (!row) return null;
    // archived 是纯用户动作：done 能进，「已结算的失败运行」也能进 —— 收件箱失败
    // 条目的「忽略」= 归档（提醒消失、历史保留，见 spec 2026-09-24-inbox-ignore-action）。
    // 其余状态照旧拒绝；archived 只能出（回 done），引擎永不写入 archived（double guard）。
    // 取消归档回 done 而非 failed：失败标签已在归档转变时清掉，不复活（认账语义）。
    if (status === 'archived') {
      if (actor !== 'user') {
        throw new AppError('only a user can archive a task', { code: 'INVALID_STATUS', statusCode: 400 });
      }
      const failedSettled = row.status === 'in_progress' && row.sub_status === 'failed';
      if (row.status !== 'done' && !failedSettled) {
        throw new AppError(`only completed tasks can be archived (current: ${row.status})`, { code: 'INVALID_STATUS', statusCode: 400 });
      }
    } else if (row.status === 'archived') {
      if (status !== 'done') {
        throw new AppError(`an archived task can only return to done (target: ${status})`, { code: 'INVALID_STATUS', statusCode: 400 });
      }
    }
    const changed = row.status !== status;
    resolveDb.updateTaskStatus(taskId, status);
    // A manual status change re-positions the task, so a sub_status tag from the
    // previous state no longer applies — e.g. 标记完成 clears a stale AI tag.
    // Engine transitions manage sub_status explicitly (failed sets it,
    // running/completed/aborted clear it; writeSummary writes the verdict tag).
    if (changed && actor === 'user') {
      resolveDb.updateTaskSubStatus(taskId, null);
    }
    // 归档副作用：仅在归档转变（done→archived / archived→done）时隐藏 / 恢复关联
    // 会话，使「项目下不再显示该 session」成立（项目侧列表查询都以 isArchived = 0
    // 过滤，零改动）。守卫已保证这两个状态对只有上述转变；非归档转变（如用户拖到
    // done、引擎 completed→in_review）不写 session 表，否则会静默撤销用户对此会话
    // 的手动归档。无会话时静默跳过。
    const sessionDb = opts.deps?.sessionsDb ?? sessionsDb;
    if (changed && row.session_id && (status === 'archived' || row.status === 'archived')) {
      try {
        sessionDb.updateSessionIsArchived(row.session_id, status === 'archived');
      } catch (err) {
        // 会话可能已被硬删（悬空外键）；任务状态仍生效，不阻断。
        console.warn('[tasks] session archive side-effect skipped', { taskId, sessionId: row.session_id, err });
      }
    }
    const updated = resolveDb.getTask(taskId) ?? row;
    emit({ kind: 'task_upserted', task: updated, actor });
    return decorate(updated);
  }

  /**
   * Hard-deletes a task row. If the task is linked to a session, that session
   * is also hard-deleted (DB row + transcript file) via `deleteSessionHard` so
   * no dangling session remains. Deleting a task whose linked session is still
   * running / in_progress is rejected — the caller must stop/settle the run
   * first (the transcript a live agent is still writing must not be removed).
   *
   * **Deletion order is a hard invariant: the task row goes FIRST, the session
   * second.** If the session hard-delete fails (transcript unlink error, disk
   * hiccup), the worst outcome is an *orphan session* — a session row whose task
   * is gone, still renderable in the sidebar and reclaimable by a later cleanup.
   * The reverse order used to leave the reported corruption: a task row whose
   * session was already gone, so「跳转会话」lands on nothing and no follow-up
   * cleanup can ever see it. Because the task row is already deleted here, a
   * non-NOT_FOUND session-delete error is logged rather than rethrown — rethrowing
   * would report a 500 for a delete that has in fact already succeeded.
   *
   * Returns the deletion outcome (with the cascade-deleted sessionId, if any),
   * or null when the task does not exist (caller maps null → 404). A linked
   * session row that is already gone is tolerated (dangling session_id).
   */
  async function hardDeleteTask(taskId: string): Promise<{ taskId: string; deletedSessionId: string | null } | null> {
    const row = resolveDb.getTask(taskId);
    if (!row) return null;
    const sessionId = row.session_id;
    if (isUndeletable(row, opts.deps?.isSessionRunning)) {
      throw new AppError(
        `cannot delete task ${taskId}: its linked session ${sessionId} is running/in_progress — stop or settle the run first`,
        { code: 'SESSION_RUNNING', statusCode: 409 },
      );
    }
    // Delete the task row before touching its session. From here on a failure
    // can only leave an orphan session, never a task pointing at a deleted
    // session.
    resolveDb.deleteTask(taskId);
    if (sessionId) {
      console.warn('[tasks] WARNING: deleting a task and hard-deleting its linked session', {
        taskId,
        sessionId,
        taskTitle: row.title,
        taskStatus: row.status,
      });
      try {
        await deleteSessionHard(sessionId);
      } catch (err) {
        // The task row is already gone, so the invariant holds regardless of
        // whether the session delete completed: an already-missing session is
        // the expected no-op, and any other failure leaves a reclaimable orphan
        // session rather than a dangling task reference. Log it so the orphan
        // session stays traceable, but don't fail the (completed) delete.
        if ((err as AppError)?.code !== 'SESSION_NOT_FOUND') {
          console.error('[tasks] linked session hard-delete failed after task delete', {
            taskId,
            sessionId,
            error: err instanceof Error ? err.message : err,
          });
        }
      }
    }
    emit({ kind: 'task_deleted', taskId, actor: 'user' });
    return { taskId, deletedSessionId: sessionId };
  }

  /**
   * Hard-deletes every task a schedule generated, sessions included. Called by
   * the scheduler when a scheduled-task template is deleted: the template and
   * the runs it produced are one unit of user intent, so removing the template
   * must not leave orphan sessions behind.
   *
   * **Whole-batch guard, then delete.** If any run is still live the call is
   * rejected (409 SESSION_RUNNING) and NOTHING is deleted. Deleting as we go
   * would hand the caller a 409 after some runs had already vanished — the
   * template is still there, so it reads as "the delete half-worked". The
   * predicate is the same `isUndeletable` the single-task path uses.
   *
   * Each run goes through `hardDeleteTask` rather than a bare `resolveDb.deleteTask`:
   * the session cascade, the WARNING log and the per-task `task_deleted`
   * broadcast all live on that path.
   */
  async function deleteTasksBySchedule(scheduleId: string): Promise<{ deletedTaskIds: string[] }> {
    const runs = resolveDb.listTasks({ sourceScheduleId: scheduleId });
    const blocking = runs.find((row) => isUndeletable(row, opts.deps?.isSessionRunning));
    if (blocking) {
      throw new AppError(
        `cannot delete schedule ${scheduleId}: its run ${blocking.task_id} is running/in_progress — stop or settle the run first`,
        { code: 'SESSION_RUNNING', statusCode: 409, details: { taskId: blocking.task_id } },
      );
    }
    for (const run of runs) await hardDeleteTask(run.task_id);
    return { deletedTaskIds: runs.map((run) => run.task_id) };
  }

  async function createTaskInner(input: CreateTaskInput): Promise<TaskRow> {
    const status = input.status ?? 'todo';
    const provider = input.executorProvider ?? 'claude';
    if (!isTaskStatus(status)) {
      throw new AppError(`invalid status: ${String(status)}`, { code: 'INVALID_STATUS', statusCode: 400 });
    }
    if (status === 'archived') {
      throw new AppError('a task cannot be created as archived', { code: 'INVALID_STATUS', statusCode: 400 });
    }
    if (!isTaskEngine(provider)) {
      throw new AppError(`invalid executor_provider: ${String(provider)}`, { code: 'INVALID_EXECUTOR', statusCode: 400 });
    }
    if (input.priority !== undefined && !isTaskPriority(input.priority)) {
      throw new AppError(`invalid priority: ${String(input.priority)}`, { code: 'INVALID_PRIORITY', statusCode: 400 });
    }
    if (input.deadline !== undefined && input.deadline !== null && !isTaskDeadline(input.deadline)) {
      throw new AppError(`invalid deadline: ${String(input.deadline)}`, { code: 'INVALID_DEADLINE', statusCode: 400 });
    }
    if (input.label !== undefined && !isTaskLabel(input.label)) {
      throw new AppError(`invalid label: ${String(input.label)}`, { code: 'INVALID_LABEL', statusCode: 400 });
    }
    const isOperator = input.isOperator === true;
    let projectPath = input.projectPath;
    if (isOperator) {
      if (provider !== 'claude') {
        throw new AppError('operator tasks must use the claude executor', { code: 'INVALID_EXECUTOR', statusCode: 400 });
      }
      const workspace = expandHome(getOperatorConfig().workspace);
      resolveProject.createProjectPath(workspace);
      if (!resolveProject.getProjectPath(workspace)) {
        throw new AppError(`operator workspace not found: ${workspace}`, { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
      }
      projectPath = workspace;
    } else {
      const project = resolveProject.getProjectPath(input.projectPath);
      if (!project) {
        throw new AppError(`project not found: ${input.projectPath}`, { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
      }
    }
    if (input.sessionId != null) {
      const session = resolveSession(input.sessionId);
      if (!session) {
        throw new AppError(`session not found: ${input.sessionId}`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      if (normalizeProjectPath(session.project_path ?? '') !== normalizeProjectPath(input.projectPath)) {
        throw new AppError('session does not belong to this project', { code: 'SESSION_PROJECT_MISMATCH', statusCode: 409 });
      }
      if (resolveDb.getTaskBySessionId(input.sessionId)) {
        throw new AppError('session is already linked to a task', { code: 'SESSION_ALREADY_LINKED', statusCode: 409 });
      }
    }
    // 上下文来源与处理方式：mode==='none' 忽略来源、5 个 context 列全 NULL；
    // mode!=='none' 要求来源存在且归属本项目。缺省 mode 时按「有来源→summary」推导，
    // 保持既有 sourceSessionId 调用方（ConvertToTaskDialog / 定时任务）行为不变。
    const rawContextMode = input.contextMode ?? (input.sourceSessionId != null ? 'summary' : 'none');
    if (!isContextMode(rawContextMode)) {
      throw new AppError(`invalid contextMode: ${String(input.contextMode)}`, { code: 'INVALID_CONTEXT_MODE', statusCode: 400 });
    }
    const contextMode: ContextMode = rawContextMode;
    const contextSourceSessionId = contextMode === 'none' ? null : (input.sourceSessionId ?? null);
    if (contextMode !== 'none' && contextSourceSessionId == null) {
      throw new AppError(`sourceSessionId is required when contextMode is ${contextMode}`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    if (contextSourceSessionId != null) {
      const srcSession = resolveSession(contextSourceSessionId);
      if (!srcSession) {
        throw new AppError(`session not found: ${contextSourceSessionId}`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
      }
      if (normalizeProjectPath(srcSession.project_path ?? '') !== normalizeProjectPath(input.projectPath)) {
        throw new AppError('session does not belong to this project', { code: 'SESSION_PROJECT_MISMATCH', statusCode: 409 });
      }
    }
    const { title: createdTitle, writeBack } = await resolveCreateTitle(input);
    const row = resolveDb.createTask({
      projectPath,
      title: createdTitle,
      description: input.description ?? null,
      status,
      executorProvider: provider,
      executorModel: input.executorModel ?? null,
      sessionId: input.sessionId ?? null,
      priority: input.priority ?? 'P2',
      deadline: input.deadline ?? null,
      isOperator,
      label: input.label ?? 'other',
      remark: input.remark ?? null,
      sourceScheduleId: input.sourceScheduleId ?? null,
      permissionMode: input.permissionMode ?? 'default',
      contextSourceSessionId,
      contextMode,
      contextStatus: contextMode === 'none' ? null : 'pending',
      parentTaskId: input.parentTaskId ?? null,
      dispatchDepth: input.dispatchDepth ?? 0,
    });
    // 建任务带 sessionId（ConvertToTaskDialog 的「转为任务」）→ 任务标题成为该
    // 会话的名字：会话从此归任务所有，标题是权威名，直接写 custom_name（与
    // updateTask 改名同步 / startExecution 命名同一语义）。仅 DB 写入、不落盘、
    // 不触发 rename hook —— 无环。空标题（仅可能来自空白标题建任务，该路径标题
    // 由后台 LLM 回写）不同步；会话行消失（悬空外键）时同样跳过。
    if (row.session_id && createdTitle.trim()) {
      try {
        opts.deps?.sessionsDb?.updateSessionCustomName(row.session_id, createdTitle.trim());
      } catch (err) {
        // 与会话改名/回填同一 per-row 守卫：名称同步失败不影响任务创建本身。
        console.error(`[tasks] sync session name failed for session ${row.session_id}`, err);
      }
    }
    emit({ kind: 'task_upserted', task: row, actor: 'user' });
    // The model missed the blocking window: it is still in flight, so let it
    // replace the placeholder name once it lands. `writeBack` never rejects
    // (raceTaskTitle swallows a late failure into null) — see applyGeneratedTitle
    // for the CAS that keeps a user rename from being clobbered.
    if (writeBack) {
      void writeBack.then((generated) => applyGeneratedTitle(row.task_id, generated, createdTitle));
    }
    if (contextSourceSessionId != null && contextMode !== 'none') {
      opts.onContextSourceProvided?.(row.task_id, contextSourceSessionId, contextMode);
    }
    return decorate(row);
  }

  return {
    STATUS_ORDER,

    /**
     * 建任务。`dedupIdentical` 只有 HTTP 入口会传（tasks.routes.ts）：同一份
     * 创建意图的重复提交合并成一次落库，见 task-create-dedup。调度器与助手工具
     * 不传 —— 它们是程序化的、本就只该触发一次，且「每分钟一次的定时任务」需要
     * 反复建同名任务。
     */
    async createTask(input: CreateTaskInput): Promise<TaskRow> {
      if (!input.dedupIdentical) return createTaskInner(input);
      return dedupGate.run(taskCreateDedupKey(input), () => createTaskInner(input));
    },

    setTaskContextResult(taskId: string, result: { status: 'ready' | 'failed'; summary?: string | null; raw?: string | null }): TaskRow | null {
      const row = resolveDb.getTask(taskId);
      if (!row) return null;
      resolveDb.writeContextResult(taskId, result);
      const updated = resolveDb.getTask(taskId) ?? row;
      emit({ kind: 'task_upserted', task: updated, actor: 'engine' });
      return decorate(updated);
    },

    getTask(taskId: string): TaskRow | null {
      const row = resolveDb.getTask(taskId);
      return row ? decorate(row) : null;
    },

    getTaskBySessionId(sessionId: string): TaskRow | null {
      const row = resolveDb.getTaskBySessionId(sessionId);
      return row ? decorate(row) : null;
    },

    listTasks(filter: { projectPath?: string; status?: TaskStatus; sourceScheduleId?: string } = {}): TaskRow[] {
      if (filter.status !== undefined && !isTaskStatus(filter.status)) {
        throw new AppError(`invalid status: ${String(filter.status)}`, { code: 'INVALID_STATUS', statusCode: 400 });
      }
      return resolveDb.listTasks(filter).map(decorate);
    },

    applyStatusChange,

    async updateTask(taskId: string, updates: Parameters<TaskDbLike['updateTask']>[1]): Promise<TaskRow | null> {
      if (updates.executorProvider !== undefined && !isTaskEngine(updates.executorProvider)) {
        throw new AppError(`invalid executor_provider: ${String(updates.executorProvider)}`, {
          code: 'INVALID_EXECUTOR',
          statusCode: 400,
        });
      }
      if (updates.priority !== undefined && !isTaskPriority(updates.priority)) {
        throw new AppError(`invalid priority: ${String(updates.priority)}`, { code: 'INVALID_PRIORITY', statusCode: 400 });
      }
      if (updates.deadline !== undefined && updates.deadline !== null && !isTaskDeadline(updates.deadline)) {
        throw new AppError(`invalid deadline: ${String(updates.deadline)}`, { code: 'INVALID_DEADLINE', statusCode: 400 });
      }
      if (updates.label !== undefined && !isTaskLabel(updates.label)) {
        throw new AppError(`invalid label: ${String(updates.label)}`, { code: 'INVALID_LABEL', statusCode: 400 });
      }
      const current = resolveDb.getTask(taskId);
      if (!current) return null;

      const { projectPath, ...rest } = updates;
      const wantsProjectChange = projectPath !== undefined && projectPath !== current.project_path;

      // Picking the task's current project (with no other changes) is a no-op:
      // no write, no event, no session deletion.
      if (projectPath !== undefined && !wantsProjectChange && Object.keys(rest).length === 0) {
        return decorate(current);
      }

      let effective: Parameters<TaskDbLike['updateTask']>[1] = rest;
      if (wantsProjectChange) {
        if (current.is_operator) {
          throw new AppError('cannot change project for an operator task', { code: 'PROJECT_CHANGE_NOT_ALLOWED', statusCode: 400 });
        }
        if (current.status !== 'todo') {
          throw new AppError('cannot change project for a task that is not todo', {
            code: 'PROJECT_CHANGE_NOT_ALLOWED',
            statusCode: 400,
          });
        }
        if (!resolveProject.getProjectPath(projectPath)) {
          throw new AppError(`project not found: ${projectPath}`, { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
        }
        if (current.session_id) {
          try {
            await deleteSessionHard(current.session_id);
          } catch (err) {
            // A session row that is already gone shouldn't block the project
            // change — the outcome (unlink from a dead session) is the same.
            if ((err as AppError)?.code !== 'SESSION_NOT_FOUND') throw err;
          }
        }
        effective = { ...rest, projectPath, sessionId: null };
      }

      const row = resolveDb.updateTask(taskId, effective);
      if (row) {
        // 任务改名 → 关联会话名同步：新标题非空、前后标题（去空白后）实质变化、且
        // 有 session_id 时，把会话 custom_name 同步为新标题（与 startExecution 的
        // 命名方向一致）。旧标题为空白（仅可能来自之前的空白标题写入，该写入本身
        // 不同步）时不视为改名，会话名保留最后的有效标题。
        const trimmedTitle = typeof rest.title === 'string' ? rest.title.trim() : '';
        const previousTitle = typeof current.title === 'string' ? current.title.trim() : '';
        if (trimmedTitle && previousTitle && trimmedTitle !== previousTitle && row.session_id) {
          try {
            opts.deps?.sessionsDb?.updateSessionCustomName(row.session_id, trimmedTitle);
          } catch (err) {
            // Mirror backfillSessionNames' per-row guard: a session-name write
            // failure must not fail the whole task update — the task title is
            // already committed. Log and continue.
            console.error(`[tasks] sync session name failed for session ${row.session_id}`, err);
          }
        }
        emit({ kind: 'task_upserted', task: row, actor: 'user' });
      }
      return row ? decorate(row) : null;
    },

    deleteTask: hardDeleteTask,

    deleteTasksBySchedule,

    deleteTasks(taskIds: string[]): number {
      let deleted = 0;
      for (const taskId of taskIds) {
        resolveDb.deleteTask(taskId);
        emit({ kind: 'task_deleted', taskId, actor: 'user' });
        deleted += 1;
      }
      return deleted;
    },

    moveTask(taskId: string, status: TaskStatus, beforeId: string | null, afterId: string | null): TaskRow | null {
      if (!isTaskStatus(status)) {
        throw new AppError(`invalid status: ${String(status)}`, { code: 'INVALID_STATUS', statusCode: 400 });
      }
      const current = resolveDb.getTask(taskId);
      if (!current) return null;
      if (status === 'archived') {
        throw new AppError('use archive action, not move, to archive a task', { code: 'INVALID_STATUS', statusCode: 400 });
      }
      if (current.status === 'archived') {
        // archived 是终态：只能通过 applyStatusChange 回 done，move 不可经停
        // （上一判断已排除 status === 'archived'，此处命中即是从档案状态移出）
        throw new AppError('an archived task can only move back to done via unarchive', { code: 'INVALID_STATUS', statusCode: 400 });
      }
      resolveDb.moveTask(taskId, status, beforeId, afterId);
      if (current.status !== status) {
        // Dragging to a different column re-positions the task: clear its tag.
        resolveDb.updateTaskSubStatus(taskId, null);
      }
      const row = resolveDb.getTask(taskId);
      if (row) emit({ kind: 'task_upserted', task: row, actor: 'user' });
      return row ? decorate(row) : null;
    },

    /**
     * Re-parents a task to a different project WITHOUT touching its linked
     * session. This is the session-transfer primitive, deliberately separate
     * from `updateTask`'s project-change path (which only allows `todo` tasks
     * and hard-deletes the linked session). It rewrites `project_path` and
     * broadcasts so the board re-renders the task under its new project; the
     * caller (session-transfer service) is responsible for moving the session
     * row + transcript file in the same operation.
     */
    transferTaskProject(taskId: string, newProjectPath: string): TaskRow | null {
      const current = resolveDb.getTask(taskId);
      if (!current) return null;
      resolveDb.updateTask(taskId, { projectPath: newProjectPath });
      const row = resolveDb.getTask(taskId);
      if (row) emit({ kind: 'task_upserted', task: row, actor: 'user' });
      return row ? decorate(row) : null;
    },

    startExecution(
      taskId: string,
      createSession: (provider: TaskEngine, projectPath: string, isOperator?: boolean) => string,
    ): { sessionId: string } | null {
      const row = resolveDb.getTask(taskId);
      if (!row) return null;
      if (row.status === 'archived') {
        throw new AppError('an archived task cannot start execution; unarchive it first', { code: 'INVALID_STATUS', statusCode: 400 });
      }
      const sessionId = createSession(row.executor_provider, row.project_path, Boolean(row.is_operator));
      // 用任务标题给新执行会话命名，侧边栏一眼看出这个会话属于哪个任务。
      // 新 app 会话 custom_name 为 NULL；claude/codex 同步器会保留非占位符的 custom_name。
      if (row.title?.trim()) {
        opts.deps?.sessionsDb?.updateSessionCustomName(sessionId, row.title);
      }
      resolveDb.linkSession(taskId, sessionId);
      const updated = resolveDb.getTask(taskId) ?? row;
      emit({ kind: 'task_upserted', task: updated, actor: 'user' });
      return { sessionId };
    },

    /**
     * 会话改名 → 关联任务标题同步：把关联会话的新名字写到任务标题并广播
     * task_upserted，让看板实时刷新。无关联任务 / 名字空白 / 未变化时为 no-op。
     */
    syncTaskTitleFromSession(sessionId: string, title: string): TaskRow | null {
      const row = resolveDb.getTaskBySessionId(sessionId);
      if (!row) return null;
      const trimmed = title.trim();
      if (!trimmed || trimmed === row.title) return null;
      resolveDb.updateTask(row.task_id, { title: trimmed });
      const updated = resolveDb.getTask(row.task_id) ?? row;
      emit({ kind: 'task_upserted', task: updated, actor: 'user' });
      return decorate(updated);
    },

    onSessionStatus(sessionId: string, state: 'running' | 'completed' | 'failed' | 'aborted'): void {
      const row = resolveDb.getTaskBySessionId(sessionId);
      if (!row) return;
      switch (state) {
        case 'running':
          // archived 任务不再运行：忽略让会话被重新拉起的引擎回调，保持归档状态
          // 与 verdict 字段原样（不吞运行时异常导致会话砖化——startRun 在注册 run
          // 之后、try/catch 之外调用本回调，若此处抛错会话会被永久砖化）。
          if (row.status === 'archived') break;
          // A live run means the agent is actively working, so the task must
          // read as in_progress — not just for the initial todo→in_progress
          // start, but whenever work resumes on a task that had settled into
          // in_review (or a done task the user reopened to ask for more). The
          // board should never show "评审中/已完成" while the agent is typing.
          // Clear any persisted `failed` tag: a fresh run supersedes the old
          // failure, so the badge drops back to the running spinner.
          resolveDb.updateTaskSubStatus(row.task_id, null);
          // Drop a stale premature verdict's audit (ai_summary / verdict_reason
          // / verdict_at) so it neither surfaces as a residual tag nor taints the
          // next verdict judge as prior context. A resumed task is being worked
          // on again — any earlier verdict is obsolete.
          resolveDb.clearVerdictFields(row.task_id);
          if (row.status !== 'in_progress') {
            applyStatusChange(row.task_id, 'in_progress', 'engine');
          } else {
            emit({ kind: 'task_upserted', task: resolveDb.getTask(row.task_id) ?? row, actor: 'engine' });
          }
          break;
        case 'completed': {
          // Verdict trigger must align with the task lifecycle. A run that ends
          // while the session is paused on an interactive tool (AskUserQuestion
          // / ExitPlanMode) is a PAUSE waiting for a human decision, NOT a
          // completion. The pending-approval map still holds the tool at this
          // instant (the registry clears it only after this call returns), so
          // we can read it here. Treating such a pause as "completed" would move
          // the task to in_review and fire the auto-verdict on the intermediate
          // "plan ready, how to proceed?" finalOutput — mislabeling in-progress
          // work as failed/only_plan. Skip the in_review move and the verdict
          // hook; the task stays in_progress (the board shows its waiting
          // overlay via decorate). The agent's turn resumes when the human
          // answers, which drives a fresh `running` event.
          const pendingTool = row.session_id
            ? pendingApprovalSessions().get(row.session_id as string) ?? null
            : null;
          const pausedOnInteraction =
            pendingTool === 'AskUserQuestion'
            || pendingTool === 'ExitPlanMode'
            || pendingTool === 'exit_plan_mode';
          if (pausedOnInteraction) {
            // The run ended at a user-decision gate: persist "waiting for human"
            // (waiting_answer / waiting_plan) so the board reads "等你回答 /
            // 等你确认计划" instead of "进行中" — a stopped session must not look
            // like the agent is autonomously working. This is a durable state: it
            // survives the run ending and a backend restart (the in-memory
            // pending-approval overlay is cleared once this call returns, so the
            // persisted tag is what the board reconstructs on reload). Cleared
            // when the user answers and a fresh `running` event fires.
            const waitTag: PersistedSubStatus =
              pendingTool === 'ExitPlanMode' || pendingTool === 'exit_plan_mode' ? 'waiting_plan' : 'waiting_answer';
            resolveDb.updateTaskSubStatus(row.task_id, waitTag);
            emit({ kind: 'task_upserted', task: resolveDb.getTask(row.task_id) ?? row, actor: 'engine' });
            break;
          }
          if (row.status === 'in_progress') applyStatusChange(row.task_id, 'in_review', 'engine');
          // Reset sub_status once work settles: the task now awaits the AI
          // verdict (writeSummary), which will fold done/only_plan/… back in.
          resolveDb.updateTaskSubStatus(row.task_id, null);
          // Fire the auto-verdict hook AFTER the in_review transition. The T9
          // trigger attaches here to schedule a headless operator run. Optional
          // so installs without the trigger (and existing unit tests) are
          // unaffected.
          opts.onTaskCompleted?.(row.task_id, row.title, row.session_id);
          break;
        }
        case 'failed':
          // A failed run does NOT move the task: it keeps its in_progress slot
          // and we persist sub_status='failed' so the board renders the "失败"
          // badge on load/reconnect (not just via a one-shot live event).
          if (row.status === 'in_progress') {
            resolveDb.updateTaskSubStatus(row.task_id, 'failed');
            emit({ kind: 'task_upserted', task: resolveDb.getTask(row.task_id) ?? row, actor: 'engine' });
          }
          break;
        case 'aborted':
          // The human stopped the run: roll back to todo so the board stops
          // reading as "进行中". The linked session is preserved, so the user
          // can still resume it (打开会话) or start a fresh run. Clear any
          // persisted failed tag as part of the rollback.
          resolveDb.updateTaskSubStatus(row.task_id, null);
          if (row.status === 'in_progress') applyStatusChange(row.task_id, 'todo', 'engine');
          break;
        default:
          break;
      }
    },

    /**
     * Surface a pending session permission request as a live "等你批准" overlay on
     * the linked task. Unlike `onSessionStatus`, this deliberately does NOT touch
     * the task's status — the marker is a realtime-only flag that the frontend
     * renders on top of the in_progress column and clears once the human decides.
     */
    onSessionApproval(sessionId: string, pending: boolean): void {
      const row = resolveDb.getTaskBySessionId(sessionId);
      if (!row) return;
      emit({ kind: 'task_upserted', task: row, actor: 'engine', approval: { pending } });
    },

    /**
     * Persist the operator agent's post-run verdict (AI summary + verdict folded
     * into sub_status + optional reason) on a task. Broadcasts a task_upserted so
     * live boards swap the in_review card for the verdict badge the moment the
     * run settles. A non-`done` verdict on an in_review task moves it back to
     * in_progress (there is still work to do); a `done` verdict stays in
     * in_review as a human-acceptance gate. A task the user already dragged out
     * of in_review is left where it is — only its sub_status tag updates.
     */
    writeSummary(
      taskId: string,
      input: { summary: string; verdict: AiVerdict; reason?: string | null },
    ): TaskRow | null {
      // The user's explicit done wins over a late AI verdict: a verdict that
      // lands after the task was marked done (e.g. an in-flight headless run)
      // must not downgrade a finished task's badge or move it off done.
      if (resolveDb.getTask(taskId)?.status === 'done') {
        return resolveDb.getTask(taskId);
      }
      // An archived task is terminal: a late AI verdict must not stamp it.
      // (归档即终态，AI verdict 不写 archived 行——否则 ai_summary/verdict_* 会
      // 落到已归档任务上、下次取消归档后重新浮出，违反不变量。)
      if (resolveDb.getTask(taskId)?.status === 'archived') {
        const current = resolveDb.getTask(taskId);
        return current ? decorate(current) : null;
      }
      // A verdict that lands while the task is still in_progress is stale: the
      // task resumed (the user answered an AskUserQuestion and a fresh run
      // started) or never settled to in_review. Writing a failed/only_plan tag
      // here is exactly the "执行中 + 执行失败" contradiction — a running task
      // must not be labeled by a verdict about an earlier turn. Leave the row
      // untouched. (The normal flow reaches writeSummary with status=in_review.)
      if (resolveDb.getTask(taskId)?.status === 'in_progress') {
        const current = resolveDb.getTask(taskId);
        return current ? decorate(current) : null;
      }
      const row = resolveDb.writeSummary(taskId, input);
      if (row) emit({ kind: 'task_upserted', task: row, actor: 'engine' });
      if (row) {
        const current = resolveDb.getTask(taskId);
        if (current && current.status === 'in_review' && input.verdict !== 'done') {
          // 非 done 判定移回进行中列；done 判定留评审列（人 gate）。
          applyStatusChange(taskId, 'in_progress', 'engine');
        }
        // 定时模板的旧 run 由这一轮结算结果取代（见函数注释）。
        archiveSupersededScheduledRuns(row);
        return decorate(resolveDb.getTask(taskId) ?? row);
      }
      return row ? decorate(row) : null;
    },

    /**
     * Mark tasks whose linked session is no longer running as failed. Called on
     * backend startup (and any time the run registry is authoritative) to catch
     * runs that died without delivering a terminal `session_status` — backend
     * restart, crash, SIGKILL. Each orphaned in_progress task gets a persisted
     * sub_status='failed' and a re-emit so live boards surface the badge.
     * Returns the number of tasks changed.
     */
    reconcileFailedTasks(getRunningSessionIds: () => Set<string>): number {
      const running = getRunningSessionIds();
      let changed = 0;
      for (const row of resolveDb.listTasks({})) {
        if (row.status === 'in_progress' && row.session_id && !running.has(row.session_id)) {
          // 已经是「已结算、在等人」的任务不是崩溃/孤儿运行，reconcile 不得把它
          // 改写成 failed：
          // - waiting_answer / waiting_plan：AskUserQuestion / ExitPlanMode 暂停；
          // - needs_review / only_plan / blocked：自动判定已经写入了 verdict，
          //   任务被有意压回 in_progress 等人工处理。
          // 只豁免这五类；sub_status 为空或只剩陈旧 done 的才是真正没交接的 run。
          // 线上曾因每次重启都覆盖 needs_review，把「待你决策」洗成「执行失败」。
          if (
            row.sub_status === 'waiting_answer'
            || row.sub_status === 'waiting_plan'
            || row.sub_status === 'needs_review'
            || row.sub_status === 'only_plan'
            || row.sub_status === 'blocked'
          ) {
            continue;
          }
          resolveDb.updateTaskSubStatus(row.task_id, 'failed');
          // Re-read after the write so the broadcast carries the persisted
          // sub_status (decorate would otherwise render the stale pre-update row
          // as "running" on a board connected during startup reconcile).
          const updated = resolveDb.getTask(row.task_id) ?? row;
          emit({ kind: 'task_upserted', task: updated, actor: 'engine' });
          changed += 1;
        }
      }
      return changed;
    },

    /**
     * 回填：把带会话且会话名空白/占位符的任务，会话 custom_name 设为任务标题。
     * 幂等——只填空白/占位符名，不覆盖用户手动重命名或 AI 已有标题。启动时调用。
     * 返回回填的会话数。
     */
    backfillSessionNames(): number {
      let changed = 0;
      for (const row of resolveDb.listTasks({})) {
        const title = row.title?.trim();
        if (!title || !row.session_id) continue;
        const session = resolveSession(row.session_id);
        if (!session) continue;
        const name = session.custom_name?.trim();
        if (name && name !== 'Untitled Claude Session' && name !== 'Untitled Codex Session') continue;
        try {
          opts.deps?.sessionsDb?.updateSessionCustomName(row.session_id, row.title);
          changed += 1;
        } catch (err) {
          // 单行回填失败不中断整轮：跳过该会话，其余继续。幂等，下轮启动可再补。
          console.error(`[tasks] backfill session name failed for session ${row.session_id}`, err);
        }
      }
      return changed;
    },
  };
}

export type TasksService = ReturnType<typeof createTasksService>;
