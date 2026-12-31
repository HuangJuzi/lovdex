/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { authenticatedFetch } from '../utils/api';
import type { LLMProvider } from '../types/app';
import { applyWorkflowEvent as applyWorkflowEventReducer, seedWorkflowStateFromHistory } from '../components/chat/tools/workflowState';
import type { WorkflowEvent, WorkflowState } from '../components/chat/tools/workflowState';
import type { AutoApproveDenyKind } from '../components/chat/utils/autoApproveDeny';
import { computeRefreshLimit, mergeRefreshedTail } from './sessionRefresh';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────

export type MessageKind =
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'stream_delta'
  | 'stream_end'
  | 'error'
  | 'complete'
  | 'status'
  | 'permission_request'
  | 'permission_cancelled'
  | 'permission_auto'
  | 'session_created'
  | 'interactive_prompt'
  | 'task_notification';

export interface NormalizedMessage {
  id: string;
  sessionId: string;
  timestamp: string;
  provider: LLMProvider;
  kind: MessageKind;
  /**
   * Per-run monotonic sequence number assigned by the backend to live
   * websocket events. Used to compute `lastSeq` for `chat.subscribe` replay;
   * REST history messages do not carry it.
   */
  seq?: number;

  // kind-specific fields (flat for simplicity)
  role?: 'user' | 'assistant';
  content?: string;
  /**
   * Mirrors optional transcript metadata from the server.
   *
   * These fields are currently used by Claude history normalization so local
   * slash commands, local stdout, and compact summaries do not disappear when
   * the session store hydrates from REST history.
   */
  displayText?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  images?: Array<{ path?: string; data?: string; name?: string }>;
  toolName?: string;
  autoApproveBehavior?: 'allow' | 'deny';
  autoApproveReason?: string;
  /** 仅 tool_result：见 ../components/chat/utils/autoApproveDeny.ts 的 AutoApproveDenyKind（与后端 shared/types.ts 同名类型保持一致）。 */
  autoApproveDeny?: AutoApproveDenyKind;
  toolInput?: unknown;
  toolId?: string;
  toolResult?: {
    content: string;
    isError: boolean;
    toolUseResult?: unknown;
    autoApproveDeny?: AutoApproveDenyKind;
  } | null;
  /**
   * Pre-aggregated Workflow tree attached by the backend to Workflow tool_use
   * messages in REST history (fetchHistory/aggregateWorkflowState). Seeded into
   * workflowStateByToolUseIdRef on load so a freshly loaded session shows the
   * full Workflow card without waiting for live WS events.
   */
  workflowState?: WorkflowState;
  isError?: boolean;
  text?: string;
  tokens?: number;
  canInterrupt?: boolean;
  tokenBudget?: unknown;
  requestId?: string;
  input?: unknown;
  context?: unknown;
  newSessionId?: string;
  status?: string;
  summary?: string;
  exitCode?: number;
  actualSessionId?: string;
  parentToolUseId?: string;
  subagentTools?: unknown[];
  isFinal?: boolean;
  // Cursor-specific ordering
  sequence?: number;
  rowid?: number;
}

// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export interface SessionSlot {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /**
   * @internal Monotonic ticket per server fetch (fetch/refresh) and
   * the ticket of the last response applied. Concurrent fetches for the same
   * session can resolve out of order — e.g. the `complete` refresh racing the
   * watcher-triggered refresh right as a queued message is flushed — and a
   * stale response applied last would wind `serverMessages` back to a
   * transcript that no longer matches what the user already saw.
   */
  _fetchSeq: number;
  _appliedFetchSeq: number;
  status: SessionStatus;
  fetchedAt: number;
  /**
   * @internal Wall-clock of the last read/activate for this slot. Drives LRU
   * eviction so long-lived tabs that open many sessions don't grow the store
   * without bound. Evicted slots are transparently re-fetched on next view
   * (the load guard requires `has(id)`), so eviction never loses data.
   */
  lastAccess: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
}

const EMPTY: NormalizedMessage[] = [];

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    status: 'idle',
    fetchedAt: 0,
    lastAccess: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    tokenUsage: null,
    _fetchSeq: 0,
    _appliedFetchSeq: 0,
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
const LOCAL_USER_DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const LOCAL_USER_DEDUPE_CLOCK_SKEW_MS = 10_000;

// 消息对象不可变、数组整体替换，因此按数组引用缓存这些纯计算结果，避免
// 每次 streaming tick 对整段历史重复去重 / 建 Set / Date.parse。
const messageTimeCache = new WeakMap<NormalizedMessage, number | null>();
const dedupeByIdCache = new WeakMap<NormalizedMessage[], NormalizedMessage[]>();
const dedupeAdjacentCache = new WeakMap<NormalizedMessage[], NormalizedMessage[]>();
const idSetCache = new WeakMap<NormalizedMessage[], Set<string>>();
const sortedCache = new WeakMap<NormalizedMessage[], boolean>();

function userTextFingerprint(m: NormalizedMessage): string | null {
  if (m.kind !== 'text' || m.role !== 'user') return null;
  const t = (m.content || '').trim();
  return t.length > 0 ? t : null;
}

function readMessageTime(m: NormalizedMessage): number | null {
  const cached = messageTimeCache.get(m);
  if (cached !== undefined) {
    return cached;
  }
  const time = Date.parse(m.timestamp);
  const value = Number.isFinite(time) ? time : null;
  messageTimeCache.set(m, value);
  return value;
}

function hasServerEchoForLocalUser(
  localMessage: NormalizedMessage,
  serverMessages: NormalizedMessage[],
): boolean {
  const localText = userTextFingerprint(localMessage);
  const localTime = readMessageTime(localMessage);
  if (!localText || localTime === null) {
    return false;
  }

  return serverMessages.some((serverMessage) => {
    if (userTextFingerprint(serverMessage) !== localText) {
      return false;
    }

    const serverTime = readMessageTime(serverMessage);
    return (
      serverTime !== null
      && serverTime >= localTime - LOCAL_USER_DEDUPE_CLOCK_SKEW_MS
      && serverTime - localTime <= LOCAL_USER_DEDUPE_WINDOW_MS
    );
  });
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 *
 * Optimistic `local_*` echoes are excluded: they mirror a server user row
 * one-for-one (and are dropped right after this check), so counting them as an
 * extra turn skews the ordinal by one and hides a realtime assistant row that
 * IS persisted — leaving a duplicate bubble after refresh.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  let userCount = 0;

  for (const candidate of [...serverMessages, ...realtimeMessages].sort(compareMessagesChronologically)) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (typeof candidate.id === 'string' && candidate.id.startsWith('local_')) {
      continue;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

function isAssistantTextEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): boolean {
  const assistantText = (message.content || '').trim();
  if (!assistantText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) =>
      serverMessage.kind === 'text'
      && serverMessage.role === 'assistant'
      && (serverMessage.content || '').trim() === assistantText,
    );
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * `refreshFromServer` clears realtime. Collapse same-text assistant rows and
 * stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
export function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverIds = new Set(serverMessages.map((message) => message.id));

  return realtimeMessages.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }

    // Optimistic user rows use `local_*` ids; a missing id (a few gateway /
    // replay frames carry none) must not crash the merge — without this guard a
    // single id-less frame poisons every subsequent recomputeMergedIfNeeded and
    // the whole chat pane silently stops updating (the "no streaming" bug).
    if ((message.id || '').startsWith('local_') && hasServerEchoForLocalUser(message, serverMessages)) {
      return false;
    }

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantTextEchoedInSameTurnOnServer(message, serverMessages, realtimeMessages)) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return !hasServerEchoForLocalUser(message, serverMessages);
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Drop rows that share an id, keeping the first in order. The realtime stream
 * can legitimately deliver the same row twice (a replayed buffered event
 * landing on a socket that already got it live), and a duplicate id always
 * means the same underlying message — these must never render as two bubbles.
 */
function dedupeById(rows: NormalizedMessage[]): NormalizedMessage[] {
  const seen = new Set<string>();
  const out: NormalizedMessage[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) {
      continue;
    }
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

function cachedDedupeById(rows: NormalizedMessage[]): NormalizedMessage[] {
  if (rows.length === 0) return rows;
  const cached = dedupeByIdCache.get(rows);
  if (cached) return cached;
  const out = dedupeById(rows);
  dedupeByIdCache.set(rows, out);
  return out;
}

function cachedIdSet(rows: NormalizedMessage[]): Set<string> {
  const cached = idSetCache.get(rows);
  if (cached) return cached;
  const set = new Set(rows.map((message) => message.id));
  idSetCache.set(rows, set);
  return set;
}

function cachedDedupeAdjacent(rows: NormalizedMessage[]): NormalizedMessage[] {
  if (rows.length === 0) return rows;
  const cached = dedupeAdjacentCache.get(rows);
  if (cached) return cached;
  const out = dedupeAdjacentAssistantEchoes(rows);
  dedupeAdjacentCache.set(rows, out);
  return out;
}

function isChronologicallySorted(rows: NormalizedMessage[]): boolean {
  if (rows.length < 2) return true;
  const cached = sortedCache.get(rows);
  if (cached !== undefined) return cached;
  let sorted = true;
  let prev = readMessageTime(rows[0]) ?? 0;
  for (let i = 1; i < rows.length; i++) {
    const current = readMessageTime(rows[i]) ?? 0;
    if (current < prev) {
      sorted = false;
      break;
    }
    prev = current;
  }
  sortedCache.set(rows, sorted);
  return sorted;
}

/** 在已去重相邻回声的尾部追加 extra，只检查边界与 extra 内部相邻对。 */
function appendDedupedTail(
  prefix: NormalizedMessage[],
  extras: NormalizedMessage[],
): NormalizedMessage[] {
  const out = prefix.slice();
  for (const m of extras) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

export function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return cachedDedupeAdjacent(cachedDedupeById(server));
  }
  if (server.length === 0) {
    return cachedDedupeAdjacent(cachedDedupeById(realtime));
  }

  const dedupedServer = cachedDedupeById(server);
  const dedupedRealtime = cachedDedupeById(realtime);

  const serverIds = cachedIdSet(dedupedServer);
  const extra = dedupedRealtime.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }
    // Optimistic user rows use `local_*` ids; once the same text exists on the
    // server-backed copy from the same send window, drop the realtime echo to
    // avoid duplicate bubbles without hiding repeated prompts from history.
    if ((message.id || '').startsWith('local_')) {
      if (hasServerEchoForLocalUser(message, dedupedServer)) {
        return false;
      }
    }
    return true;
  });

  const serverDeduped = cachedDedupeAdjacent(dedupedServer);
  if (extra.length === 0) {
    return serverDeduped;
  }

  // 流式/实时消息绝大多数时候时间上晚于全部历史：此时无需 O(N log N) 排序，
  // 直接追加并只处理边界相邻回声。
  const lastServerTime = readMessageTime(dedupedServer[dedupedServer.length - 1]) ?? 0;
  const extrasAreTail =
    isChronologicallySorted(dedupedServer)
    && isChronologicallySorted(extra)
    && (readMessageTime(extra[0]) ?? 0) >= lastServerTime;
  if (extrasAreTail) {
    return appendDedupedTail(serverDeduped, extra);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh.
  return dedupeAdjacentAssistantEchoes(
    [...dedupedServer, ...extra].sort(compareMessagesChronologically),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

/**
 * Max session slots kept in memory. Beyond this, the least-recently-accessed
 * slots are evicted — except the active session and any that are still
 * streaming/loading (their realtime rows aren't persisted server-side yet, so
 * dropping them would lose in-flight content). Evicted sessions are re-fetched
 * transparently the next time they're viewed. 20 comfortably covers normal
 * back-and-forth navigation while capping growth on long-lived tabs.
 */
const MAX_SESSION_SLOTS = 20;

/**
 * Max Workflow progress trees retained, keyed by Workflow tool_use id. Each run
 * adds one entry that is never otherwise removed; without a cap a long session
 * that launches many workflows grows this map (and re-spreads it on every live
 * event) unboundedly. Oldest-inserted entries are dropped first.
 */
const MAX_WORKFLOW_STATES = 200;

/**
 * Evict least-recently-accessed session slots down to MAX_SESSION_SLOTS.
 * Never evicts the active session or any slot still streaming/loading (their
 * realtime rows are not yet persisted server-side). Mutates `store` in place.
 */
function evictSessionSlots(store: Map<string, SessionSlot>, activeSessionId: string | null): void {
  if (store.size <= MAX_SESSION_SLOTS) return;
  const candidates: Array<{ id: string; lastAccess: number }> = [];
  for (const [id, slot] of store) {
    if (id === activeSessionId) continue;
    if (slot.status === 'streaming' || slot.status === 'loading') continue;
    candidates.push({ id, lastAccess: slot.lastAccess });
  }
  // Oldest first; drop only as many as needed to reach the cap.
  candidates.sort((a, b) => a.lastAccess - b.lastAccess);
  let toRemove = store.size - MAX_SESSION_SLOTS;
  for (const c of candidates) {
    if (toRemove <= 0) break;
    store.delete(c.id);
    toRemove -= 1;
  }
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Workflow SDK live-event aggregation. Keyed by the Workflow tool_use id.
  // `background_tasks_changed` is a level (REPLACE) signal stored separately.
  const workflowStateByToolUseIdRef = useRef<Record<string, WorkflowState>>({});
  const backgroundTasksRef = useRef<Array<{ taskId: string; taskType: string; description: string }>>([]);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  // Bump the tick unconditionally. Used by the Workflow live-event actions,
  // which are keyed by the Workflow tool_use id rather than a session id and so
  // have no active-session guard to compare against.
  const notifyAll = useCallback(() => {
    setTick(n => n + 1);
  }, []);

  /**
   * Seed the per-tool-use Workflow tree map from REST history messages that
   * carry a backend-attached `workflowState` (Workflow tool_use rows). Live WS
   * progress stays fresher than history, so an existing tree that already has a
   * terminal notification is never overwritten. No-op when nothing changed.
   */
  const seedWorkflowStateFromMessages = useCallback((messages: NormalizedMessage[]) => {
    const seeded = seedWorkflowStateFromHistory(workflowStateByToolUseIdRef.current, messages);
    if (seeded !== workflowStateByToolUseIdRef.current) {
      workflowStateByToolUseIdRef.current = seeded;
      notifyAll();
    }
  }, [notifyAll]);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
    if (sessionId) {
      const slot = storeRef.current.get(sessionId);
      if (slot) slot.lastAccess = Date.now();
    }
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    let slot = store.get(sessionId);
    if (!slot) {
      slot = createEmptySlot();
      slot.lastAccess = Date.now();
      store.set(sessionId, slot);
      // Only new insertions can push the store over the cap. Stamp lastAccess
      // first so the freshly-created slot is the newest, never its own victim.
      evictSessionSlots(store, activeSessionIdRef.current);
      return slot;
    }
    slot.lastAccess = Date.now();
    return slot;
  }, []);

  const has = useCallback((sessionId: string) => {
    return storeRef.current.has(sessionId);
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    const fetchTicket = ++slot._fetchSeq;
    slot.status = 'loading';
    notify(sessionId);

    try {
      const params = new URLSearchParams();
      if (opts.limit !== null && opts.limit !== undefined) {
        params.append('limit', String(opts.limit));
        params.append('offset', String(opts.offset ?? 0));
      }

      const qs = params.toString();
      const url = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`;
      const response = await authenticatedFetch(url);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const body = await response.json();
      const data = body?.data ?? body;
      const messages: NormalizedMessage[] = data.messages || [];

      // A later-started fetch already applied: this response is stale.
      if (fetchTicket <= slot._appliedFetchSeq) {
        return slot;
      }
      slot._appliedFetchSeq = fetchTicket;

      slot.serverMessages = messages;
      seedWorkflowStateFromMessages(messages);
      slot.total = data.total ?? messages.length;
      slot.hasMore = Boolean(data.hasMore);
      slot.offset = (opts.offset ?? 0) + messages.length;
      slot.fetchedAt = Date.now();
      slot.status = 'idle';
      recomputeMergedIfNeeded(slot);
      if (data.tokenUsage) {
        slot.tokenUsage = data.tokenUsage;
      }

      notify(sessionId);
      return slot;
    } catch (error) {
      console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
      // Don't clobber a newer fetch's result with a stale failure.
      if (fetchTicket > slot._appliedFetchSeq) {
        slot.status = 'error';
        notify(sessionId);
      }
      return slot;
    }
  }, [getSlot, notify, seedWorkflowStateFromMessages]);

  /**
   * Assigns a stable id to a realtime frame that arrived without one (a few
   * gateway / replay frames carry no `id`). Without this the row would poison
   * `computeMerged`, whose `message.id.startsWith('local_')` guard crashes on
   * undefined and silently freezes the whole chat pane.
   */
  const ensureRealtimeId = useCallback((msg: NormalizedMessage, sessionId: string): NormalizedMessage => {
    if (msg.id) {
      return msg;
    }
    const seq = (msg as { seq?: unknown }).seq;
    const stamp = (msg as { timestamp?: unknown }).timestamp;
    const suffix = seq != null ? String(seq) : (stamp != null ? String(stamp) : Math.random().toString(36).slice(2, 8));
    return { ...msg, id: `ws_${sessionId}_${suffix}` };
  }, []);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage = ensureRealtimeId(
      msg.sessionId === sessionId ? msg : { ...msg, sessionId },
      sessionId,
    );
    let updated = [...slot.realtimeMessages, normalizedMessage];
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify, ensureRealtimeId]);

  /**
   * Append multiple realtime messages at once (batch).
   */
  const appendRealtimeBatch = useCallback((sessionId: string, msgs: NormalizedMessage[]) => {
    if (msgs.length === 0) return;
    const slot = getSlot(sessionId);
    const normalizedMessages = msgs.map((msg) => ensureRealtimeId(
      msg.sessionId === sessionId ? msg : { ...msg, sessionId },
      sessionId,
    ));
    let updated = [...slot.realtimeMessages, ...normalizedMessages];
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify, ensureRealtimeId]);

  /**
   * Re-fetch a bounded tail page from the provider sessions endpoint and merge
   * it into the slot.
   *
   * Bounded (default limit = max(current loaded, 20), capped at 200) so a
   * session with a long transcript never floods the store or the UI on
   * `complete` / reconnect / external refresh. Older already-loaded messages
   * are preserved; fetched rows override by id.
   */
  const refreshFromServer = useCallback(async (
    sessionId: string,
    opts: { limit?: number } = {},
  ) => {
    const slot = getSlot(sessionId);
    const fetchTicket = ++slot._fetchSeq;
    const limit = computeRefreshLimit(slot.serverMessages.length, opts);

    const params = new URLSearchParams();
    params.append('limit', String(limit));
    params.append('offset', '0');

    try {
      const url = `/api/providers/sessions/${encodeURIComponent(sessionId)}/messages?${params.toString()}`;
      const response = await authenticatedFetch(url);

      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const data = body?.data ?? body;
      const fetched: NormalizedMessage[] = data.messages || [];

      // A later-started fetch already applied: applying this stale transcript
      // would erase rows the user has already seen (and re-prune realtime
      // rows against an outdated snapshot).
      if (fetchTicket <= slot._appliedFetchSeq) {
        return;
      }
      slot._appliedFetchSeq = fetchTicket;

      slot.serverMessages = mergeRefreshedTail(slot.serverMessages, fetched);
      seedWorkflowStateFromMessages(fetched);
      slot.total = data.total ?? slot.serverMessages.length;
      slot.hasMore = Boolean(data.hasMore);
      // offset 语义 = 「已从尾部消费的条数」（与 fetchFromServer 累积一致）。
      slot.offset = Math.min(slot.serverMessages.length, slot.total);
      slot.fetchedAt = Date.now();
      // Only drop realtime rows the server transcript now owns. A blind clear
      // here caused the chat pane to flash "Continue your conversation" after
      // `complete` while JSONL / provider_session_id indexing was still behind.
      slot.realtimeMessages = pruneRealtimeSupersededByServer(
        slot.serverMessages,
        slot.realtimeMessages,
      );
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    } catch (error) {
      console.error(`[SessionStore] refresh failed for ${sessionId}:`, error);
    }
  }, [getSlot, notify, seedWorkflowStateFromMessages]);

  /**
   * Update session status.
   */
  const setStatus = useCallback((sessionId: string, status: SessionStatus) => {
    const slot = getSlot(sessionId);
    slot.status = status;
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: new Date().toISOString(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Clear realtime messages for a session (e.g., after stream completes and server fetch catches up).
   */
  const clearRealtime = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (slot) {
      slot.realtimeMessages = [];
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? [];
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  /** Feed a Workflow SDK edge event into the per-tool-use progress tree. */
  const applyWorkflowEvent = useCallback((toolUseId: string, event: WorkflowEvent) => {
    if (event.kind === 'background_tasks_changed') return;
    const prev = workflowStateByToolUseIdRef.current[toolUseId];
    const next = applyWorkflowEventReducer(prev, event);
    if (next === prev || !next) return;
    const isNewKey = prev === undefined;
    let map = {
      ...workflowStateByToolUseIdRef.current,
      [toolUseId]: next,
    };
    // Cap the map: each new workflow adds a key that is otherwise never removed.
    // Drop oldest-inserted keys (object key order ≈ insertion order) once over.
    if (isNewKey) {
      const keys = Object.keys(map);
      if (keys.length > MAX_WORKFLOW_STATES) {
        const pruned: Record<string, WorkflowState> = {};
        for (const k of keys.slice(keys.length - MAX_WORKFLOW_STATES)) {
          pruned[k] = map[k];
        }
        map = pruned;
      }
    }
    workflowStateByToolUseIdRef.current = map;
    notifyAll(); // bump tick to re-render consumers
  }, [notifyAll]);

  /** REPLACE the live background-task set (level signal). */
  const setBackgroundTasks = useCallback((tasks: Array<{ taskId: string; taskType: string; description: string }>) => {
    backgroundTasksRef.current = tasks;
    notifyAll();
  }, [notifyAll]);

  /** Read the aggregated WorkflowState for a Workflow tool_use id. */
  const getWorkflowState = useCallback((toolUseId: string | undefined): WorkflowState | undefined => {
    return toolUseId ? workflowStateByToolUseIdRef.current[toolUseId] : undefined;
  }, []);

  /** Read the current live background-task set (level signal). */
  const getBackgroundTasks = useCallback(() => {
    return backgroundTasksRef.current;
  }, []);

  return useMemo(() => ({
    getSlot,
    has,
    fetchFromServer,
    appendRealtime,
    appendRealtimeBatch,
    refreshFromServer,
    setActiveSession,
    setStatus,
    isStale,
    updateStreaming,
    finalizeStreaming,
    clearRealtime,
    getMessages,
    getSessionSlot,
    notifyAll,
    applyWorkflowEvent,
    setBackgroundTasks,
    getWorkflowState,
    getBackgroundTasks,
  }), [
    getSlot, has, fetchFromServer,
    appendRealtime, appendRealtimeBatch, refreshFromServer,
    setActiveSession, setStatus, isStale, updateStreaming, finalizeStreaming,
    clearRealtime, getMessages, getSessionSlot,
    notifyAll, applyWorkflowEvent, setBackgroundTasks,
    getWorkflowState, getBackgroundTasks,
  ]);
}

export type SessionStore = ReturnType<typeof useSessionStore>;
