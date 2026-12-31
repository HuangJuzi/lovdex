import { useTranslation } from 'react-i18next';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';

import type { ChatMessage } from '../../types/types';
import type {
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelsDefinition,
} from '../../../../types/app';
import { api } from '../../../../utils/api';
import { getIntrinsicMessageKey } from '../../utils/messageKeys';
import { groupConsecutiveTools, isToolGroupItem } from '../../utils/toolGrouping';
import type { MessageListItem } from '../../utils/toolGrouping';
import { splitTurns, stabilizeTurns } from '../../utils/turnFolding';
import type { TurnGroup as TurnGroupData } from '../../utils/turnFolding';
import type { WorkflowState } from '../../tools/workflowState';

import MessageComponent from './MessageComponent';
import ProviderSelectionEmptyState from './ProviderSelectionEmptyState';
import ToolGroupContainer from './ToolGroupContainer';
import TurnGroup from './TurnGroup';

const ALL_PROVIDERS: LLMProvider[] = ['claude', 'codex', 'opencode', 'qoder', 'dsh'];

// 长会话首屏只挂载最近若干个 turn；向上滚动到哨兵附近时自动补载更早的
// turn 并保持滚动位置。全量历史下 500 轮 = 1000+ 个 Markdown 实例，挂载与
// 首次解析是打开会话卡顿的主因。导航条只展示最近 20 个提问，30 轮窗口足以
// 覆盖其全部跳转目标；搜索时（searchExpandAll）会一次展开全部历史。
const INITIAL_VISIBLE_TURNS = 30;
const LOAD_OLDER_TURNS = 30;

interface ChatMessagesPaneProps {
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  claudeModel: string;
  setClaudeModel: (model: string) => void;
  codexModel: string;
  setCodexModel: (model: string) => void;
  opencodeModel: string;
  setOpenCodeModel: (model: string) => void;
  qoderModel: string;
  setQoderModel: (model: string) => void;
  dshModel: string;
  setDshModel: (model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  onShowAllTasks?: (() => void) | null;
  setInput: Dispatch<SetStateAction<string>>;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  historyRailVisible?: boolean;
  searchExpandAll?: boolean;
  selectedProject: Project;
  getWorkflowState: (toolId: string | undefined) => WorkflowState | undefined;
  onWorkflowEdit: (scriptPath: string) => void;
  onWorkflowRerun: (scriptPath: string) => void;
  onWorkflowResume: (scriptPath: string, runId: string) => void;
}

function ChatMessagesPane({
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  claudeModel,
  setClaudeModel,
  codexModel,
  setCodexModel,
  opencodeModel,
  setOpenCodeModel,
  qoderModel,
  setQoderModel,
  dshModel,
  setDshModel,
  providerModelCatalog,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  createDiff,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  historyRailVisible,
  searchExpandAll = false,
  selectedProject,
  getWorkflowState,
  onWorkflowEdit,
  onWorkflowRerun,
  onWorkflowResume,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  // 按 turn 缓存渲染结果：历史 turn 的 turn 对象与渲染上下文不变时复用同一
  // React 元素，React 可整棵子树跳过 reconcile，流式 tick / 展开状态变化只
  // 重算当前 turn，不再每次 O(全量消息) 重建元素。
  const turnNodeCacheRef = useRef<
    Map<
      string,
      { turn: TurnGroupData; expanded: boolean; context: unknown[]; node: ReactNode }
    >
  >(new Map());
  const previousTurnsRef = useRef<TurnGroupData[] | null>(null);
  const turnSessionKeyRef = useRef('');
  const turnSessionKey = `${selectedSession?.id ?? ''}:${currentSessionId ?? ''}`;
  const turns = useMemo(() => {
    if (turnSessionKeyRef.current !== turnSessionKey) {
      // 换会话时清空，避免不同会话里相同的 fallback turn key 复用旧节点。
      turnSessionKeyRef.current = turnSessionKey;
      previousTurnsRef.current = null;
      turnNodeCacheRef.current.clear();
    }
    const next = splitTurns(chatMessages, { isProcessing });
    const stabilized = stabilizeTurns(previousTurnsRef.current, next);
    previousTurnsRef.current = stabilized;
    return stabilized;
  }, [chatMessages, isProcessing, turnSessionKey]);

  // 窗口起点：null 表示跟随尾部（最近 INITIAL_VISIBLE_TURNS 个 turn）；
  // 用户向上补载后固化为具体下标，后续新 turn 追加不会把已看到的旧 turn 挤掉。
  const [windowStart, setWindowStart] = useState<number | null>(null);
  useEffect(() => {
    setWindowStart(null);
  }, [selectedSession?.id, currentSessionId]);
  // 首帧按尾部窗口渲染后立即冻结起点：后续流式追加新 turn 时窗口只增不减，
  // 不会把用户正在看的历史 turn 挤出已挂载范围。
  useEffect(() => {
    if (windowStart === null && turns.length > 0) {
      setWindowStart(Math.max(0, turns.length - INITIAL_VISIBLE_TURNS));
    }
  }, [turns.length, windowStart]);
  const autoStart = Math.max(0, turns.length - INITIAL_VISIBLE_TURNS);
  const visibleStart = searchExpandAll
    ? 0
    : windowStart === null
      ? autoStart
      : Math.min(windowStart, autoStart);
  const hiddenTurnCount = visibleStart;
  const visibleTurns = useMemo(
    () => (visibleStart > 0 ? turns.slice(visibleStart) : turns),
    [turns, visibleStart],
  );

  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingOlderRef = useRef(false);
  const pendingPrependAnchorRef = useRef<{ height: number; top: number } | null>(null);

  const loadOlderTurns = useCallback(() => {
    if (loadingOlderRef.current) return;
    if (visibleStart <= 0) return;
    const container = scrollContainerRef.current;
    if (container) {
      pendingPrependAnchorRef.current = {
        height: container.scrollHeight,
        top: container.scrollTop,
      };
    }
    loadingOlderRef.current = true;
    setWindowStart(Math.max(0, visibleStart - LOAD_OLDER_TURNS));
  }, [scrollContainerRef, visibleStart]);

  useLayoutEffect(() => {
    loadingOlderRef.current = false;
    const anchor = pendingPrependAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;
    pendingPrependAnchorRef.current = null;
    const applyAnchor = () => {
      const delta = container.scrollHeight - anchor.height;
      if (delta > 0) container.scrollTop = anchor.top + delta;
    };
    applyAnchor();
    // content-visibility:auto 的估算高度可能在下一帧才稳定，补一次校正。
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (container.isConnected && pendingPrependAnchorRef.current === null) applyAnchor();
      });
    }
  }, [scrollContainerRef, visibleTurns]);

  useEffect(() => {
    if (hiddenTurnCount <= 0 || searchExpandAll) return;
    const sentinel = topSentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(entry => entry.isIntersecting)) {
          loadOlderTurns();
        }
      },
      { root: container ?? null, rootMargin: '400px 0px 0px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hiddenTurnCount, searchExpandAll, loadOlderTurns, scrollContainerRef]);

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

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // `normalizedToChatMessages` rebuilds fresh ChatMessage objects on every store
  // update, so caching keys by object identity (or via a cross-render allocation
  // Set) minted a brand-new key for the *same* logical message on each prepend —
  // remounting the whole list, which disconnects the scroll-restore anchor and
  // reflows heights, jumping the viewport to the bottom. Deriving keys purely
  // from this render's ordered messages (intrinsic key, disambiguated by
  // occurrence index on collision) yields the same key for the same message
  // order, so React preserves existing DOM nodes and component state on prepend.
  //
  // 增量维护：chatMessages 绝大多数 tick 只是尾部流式行替换或追加，完整重建
  // 两个 Map 是 O(全量历史)；这里复用相同前缀，只回滚/写入变化的尾部。
  const messageMapCacheRef = useRef<{
    messages: ChatMessage[];
    indexMap: WeakMap<ChatMessage, number>;
    keyMap: WeakMap<ChatMessage, string>;
    occurrences: Map<string, number>;
  } | null>(null);
  const { displayIndexByMessage, messageKeyMap } = useMemo(() => {
    const prev = messageMapCacheRef.current;
    if (prev) {
      const prevLen = prev.messages.length;
      const nextLen = chatMessages.length;
      const minLen = Math.min(prevLen, nextLen);
      let prefix = 0;
      while (prefix < minLen && prev.messages[prefix] === chatMessages[prefix]) prefix++;
      if (prefix > 0 || nextLen === 0) {
        for (let i = prefix; i < prevLen; i++) {
          const old = prev.messages[i];
          prev.indexMap.delete(old);
          prev.keyMap.delete(old);
          const oldIntrinsic = getIntrinsicMessageKey(old) ?? 'message-generated';
          const remaining = (prev.occurrences.get(oldIntrinsic) ?? 1) - 1;
          if (remaining > 0) prev.occurrences.set(oldIntrinsic, remaining);
          else prev.occurrences.delete(oldIntrinsic);
        }
        for (let i = prefix; i < nextLen; i++) {
          const message = chatMessages[i];
          prev.indexMap.set(message, i);
          const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
          const seen = prev.occurrences.get(intrinsicKey) ?? 0;
          prev.occurrences.set(intrinsicKey, seen + 1);
          prev.keyMap.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
        }
        prev.messages = chatMessages;
        return {
          displayIndexByMessage: prev.indexMap,
          messageKeyMap: prev.keyMap,
        };
      }
    }

    const indexMap = new WeakMap<ChatMessage, number>();
    const keyMap = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    chatMessages.forEach((message, index) => {
      indexMap.set(message, index);
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keyMap.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    });
    messageMapCacheRef.current = { messages: chatMessages, indexMap, keyMap, occurrences };
    return { displayIndexByMessage: indexMap, messageKeyMap: keyMap };
  }, [chatMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  const renderList = useCallback(
    (items: MessageListItem[], initialPrev: ChatMessage | null) => {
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
    },
    [
      createDiff,
      displayIndexByMessage,
      getMessageKey,
      getWorkflowState,
      onFileOpen,
      onGrantToolPermission,
      onShowSettings,
      onWorkflowEdit,
      onWorkflowRerun,
      onWorkflowResume,
      provider,
      selectedProject,
      showRawParameters,
      showThinking,
    ],
  );

  // Install availability of each provider (see ALL_PROVIDERS) on the machine
  // that will execute the session: the local machine for ordinary projects, the
  // bound remote host for remote projects. Drives the provider-picker filtering
  // (and the auto-jump off an uninstalled provider) inside
  // ProviderSelectionEmptyState.
  const [installedProviders, setInstalledProviders] = useState<Record<LLMProvider, boolean> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setInstalledProviders(null);
    (async () => {
      try {
        const resolveHost = selectedProject?.remoteHostId
          ? await api.getRemoteHostProviders(selectedProject.remoteHostId)
          : await api.getInstalledProviders();
        if (cancelled) return;
        const byProvider = Object.fromEntries(
          resolveHost.map((p: { provider: LLMProvider; installed: boolean }) => [p.provider, p.installed]),
        );
        setInstalledProviders(
          ALL_PROVIDERS.reduce(
            (acc, p) => ({ ...acc, [p]: byProvider[p] === true }),
            {} as Record<LLMProvider, boolean>,
          ),
        );
      } catch (error) {
        // Probe failed (network / backend / offline remote host): degrade to
        // "no filtering" (everything available) instead of leaving the state
        // stuck on null — which would blank the picker — or showing the
        // "none installed" copy for providers the backend could not reach.
        console.error('Failed to resolve provider install availability:', error);
        if (cancelled) return;
        setInstalledProviders(
          ALL_PROVIDERS.reduce(
            (acc, p) => ({ ...acc, [p]: true }),
            {} as Record<LLMProvider, boolean>,
          ),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedProject?.remoteHostId]);

  return (
    <div
      ref={scrollContainerRef}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ${
        historyRailVisible ? 'chat-messages-pane--with-history-rail' : ''
      } ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
    >
      <div className="mx-auto w-full space-y-3 px-4 sm:space-y-4">
      {(isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 ? (
        <div className="mt-8 text-center text-muted-foreground">
          <div className="flex items-center justify-center space-x-2">
            <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-muted-foreground/40" />
            <p>{t('session.loading.sessionMessages')}</p>
          </div>
        </div>
      ) : chatMessages.length === 0 ? (
        <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          setProvider={setProvider}
          textareaRef={textareaRef}
          claudeModel={claudeModel}
          setClaudeModel={setClaudeModel}
          codexModel={codexModel}
          setCodexModel={setCodexModel}
          opencodeModel={opencodeModel}
          setOpenCodeModel={setOpenCodeModel}
          qoderModel={qoderModel}
          setQoderModel={setQoderModel}
          dshModel={dshModel}
          setDshModel={setDshModel}
          providerModelCatalog={providerModelCatalog}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
          installedProviders={installedProviders}
        />
      ) : (
        <>
          {(() => {
            const renderContext: unknown[] = [
              showThinking,
              showRawParameters,
              provider,
              selectedProject,
              createDiff,
              onFileOpen,
              onShowSettings,
              onGrantToolPermission,
              getWorkflowState,
              onWorkflowEdit,
              onWorkflowRerun,
              onWorkflowResume,
            ];
            const cache = turnNodeCacheRef.current;
            const liveKeys = new Set(visibleTurns.map(turn => turn.key));
            for (const key of cache.keys()) {
              if (!liveKeys.has(key)) cache.delete(key);
            }

            return (
              <>
                {hiddenTurnCount > 0 && (
                  <div
                    ref={topSentinelRef}
                    data-turn-window-sentinel
                    className="h-px w-full"
                    aria-hidden
                  />
                )}
                {visibleTurns.map((turn) => {
                  const expanded = searchExpandAll ? true : (effectiveOverrides[turn.key] ?? turn.isActive);
                  const cached = cache.get(turn.key);
                  if (
                    cached &&
                    cached.turn === turn &&
                    cached.expanded === expanded &&
                    cached.context.length === renderContext.length &&
                    cached.context.every((value, index) => value === renderContext[index])
                  ) {
                    return cached.node;
                  }

                  const questionNode = turn.question ? renderList([turn.question], null) : null;
                  const resultItems = groupConsecutiveTools(turn.result, Boolean(showThinking));
                  let lastProcessMessage: ChatMessage | null = null;
                  let processNode: ReactNode = null;
                  if (expanded) {
                    const processItems = groupConsecutiveTools(turn.process, Boolean(showThinking));
                    lastProcessMessage = turn.process.length > 0
                      ? turn.process[turn.process.length - 1]
                      : null;
                    processNode = renderList(processItems, turn.question);
                  }
                  const resultNode = resultItems.length > 0
                    ? renderList(resultItems, expanded ? (lastProcessMessage ?? turn.question) : turn.question)
                    : null;

                  const node = (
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
                      result={resultNode}
                    >
                      {processNode}
                    </TurnGroup>
                  );
                  cache.set(turn.key, { turn, expanded, context: renderContext, node });
                  return node;
                })}
              </>
            );
          })()}
        </>
      )}
      </div>
    </div>
  );
}

export default memo(ChatMessagesPane);
