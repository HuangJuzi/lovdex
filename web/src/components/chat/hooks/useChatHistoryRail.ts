import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';

import {
  buildChatHistoryRailItems,
  computeRailCapacity,
  resolveActiveRailItemIndex,
  type ChatHistoryRailItem,
  type RailSourceMessage,
} from '../utils/chatHistoryRail';
import { readChatHistoryRailPreference } from '../utils/chatHistoryRailPreference';

const ITEMS_THROTTLE_MS = 120;
const SCROLL_THROTTLE_MS = 120;
const HIGHLIGHT_DURATION_MS = 2400;
const HIGHLIGHT_CLASS = 'chat-history-rail-highlight';
const ROW_SELECTOR = '.chat-message[data-display-index]';

export interface UseChatHistoryRailOptions {
  messages: readonly RailSourceMessage[];
  containerRef: RefObject<HTMLElement | null>;
  sessionKey: string;
  isMobile: boolean;
  onBeforeJump?: (item: ChatHistoryRailItem) => Promise<void> | void;
  onAfterJump?: () => void;
}

export function useChatHistoryRail({
  messages,
  containerRef,
  sessionKey,
  isMobile,
  onBeforeJump,
  onAfterJump,
}: UseChatHistoryRailOptions) {
  const [enabled] = useState(() => readChatHistoryRailPreference());
  const [allItems, setAllItems] = useState<ChatHistoryRailItem[]>(() =>
    buildChatHistoryRailItems(messages),
  );
  const [capacity, setCapacity] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const [railTopPx, setRailTopPx] = useState(0);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const onBeforeJumpRef = useRef(onBeforeJump);
  onBeforeJumpRef.current = onBeforeJump;
  const onAfterJumpRef = useRef(onAfterJump);
  onAfterJumpRef.current = onAfterJump;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;

  const displayedItems = useMemo(
    () => (capacity > 0 ? allItems.slice(-capacity) : []),
    [allItems, capacity],
  );
  const displayedItemsRef = useRef(displayedItems);
  displayedItemsRef.current = displayedItems;

  const activeItemId =
    activeIndex >= 0 ? (displayedItems[activeIndex]?.id ?? null) : null;
  const previewItem =
    displayedItems.find(item => item.id === previewItemId) ?? null;
  const railAvailable = capacity > 0;
  const showRail = enabled && railAvailable && displayedItems.length > 0;

  const itemsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastItemsAtRef = useRef(0);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const afterJumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);

  const updateActiveItem = useCallback(() => {
    const el = containerRef.current;
    const items = displayedItemsRef.current;
    if (!el || !items.length) {
      setActiveIndex(-1);
      return;
    }
    const rect = el.getBoundingClientRect();
    const midline = rect.top + rect.height / 2;
    let readingIndex = -1;
    const rows = el.querySelectorAll<HTMLElement>(ROW_SELECTOR);
    for (const row of Array.from(rows)) {
      const idx = Number(row.dataset.displayIndex);
      if (!Number.isFinite(idx)) continue;
      if (row.getBoundingClientRect().top <= midline) {
        readingIndex = idx;
      } else {
        break;
      }
    }
    setActiveIndex(
      resolveActiveRailItemIndex({
        items,
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        readingDisplayIndex: readingIndex,
      }),
    );
  }, [containerRef]);

  const scheduleActiveUpdate = useCallback(() => {
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      updateActiveItem();
    }, SCROLL_THROTTLE_MS);
  }, [updateActiveItem]);

  const refreshItems = useCallback(() => {
    setAllItems(buildChatHistoryRailItems(messagesRef.current));
  }, []);

  const scheduleItemsRefresh = useCallback(
    (immediate = false) => {
      const now = Date.now();
      if (immediate || now - lastItemsAtRef.current >= ITEMS_THROTTLE_MS) {
        if (itemsTimerRef.current) {
          clearTimeout(itemsTimerRef.current);
          itemsTimerRef.current = null;
        }
        lastItemsAtRef.current = now;
        refreshItems();
        return;
      }
      if (itemsTimerRef.current) return;
      itemsTimerRef.current = setTimeout(
        () => {
          itemsTimerRef.current = null;
          lastItemsAtRef.current = Date.now();
          refreshItems();
        },
        Math.max(0, ITEMS_THROTTLE_MS - (now - lastItemsAtRef.current)),
      );
    },
    [refreshItems],
  );

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) {
      setCapacity(0);
      setRailTopPx(0);
      return;
    }
    const rect = el.getBoundingClientRect();
    const width = rect.width || el.clientWidth;
    const height = rect.height || el.clientHeight;
    setCapacity(
      computeRailCapacity({
        width,
        height,
        isMobile: isMobileRef.current,
      }),
    );
    const parent = el.offsetParent as HTMLElement | null;
    if (parent) {
      const parentRect = parent.getBoundingClientRect();
      setRailTopPx(Math.max(0, rect.top - parentRect.top + rect.height / 2));
    } else {
      setRailTopPx(rect.top + rect.height / 2);
    }
    updateActiveItem();
  }, [containerRef, updateActiveItem]);

  // 绑定滚动与尺寸监听；sessionKey 变化时重新绑定（应对容器挂载/切换会话）。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) {
      setCapacity(0);
      return;
    }
    const onScroll = () => scheduleActiveUpdate();
    el.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => measure());
      observer.observe(el);
    }
    measure();
    return () => {
      el.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [containerRef, measure, scheduleActiveUpdate, sessionKey]);

  useEffect(() => {
    scheduleItemsRefresh();
  }, [messages, scheduleItemsRefresh]);

  useEffect(() => {
    setPreviewItemId(null);
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (afterJumpTimerRef.current) {
      clearTimeout(afterJumpTimerRef.current);
      afterJumpTimerRef.current = null;
    }
    onAfterJumpRef.current?.();
    highlightedElRef.current?.classList.remove(HIGHLIGHT_CLASS);
    highlightedElRef.current = null;
    scheduleItemsRefresh(true);
    scheduleActiveUpdate();
  }, [sessionKey, scheduleItemsRefresh, scheduleActiveUpdate]);

  useEffect(() => {
    if (previewItemId && !displayedItems.some(item => item.id === previewItemId)) {
      setPreviewItemId(null);
    }
    scheduleActiveUpdate();
  }, [displayedItems, previewItemId, scheduleActiveUpdate]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [measure]);

  useEffect(() => {
    measure();
  }, [isMobile, measure]);

  useEffect(
    () => () => {
      if (itemsTimerRef.current) {
        clearTimeout(itemsTimerRef.current);
        itemsTimerRef.current = null;
      }
      if (scrollTimerRef.current) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (afterJumpTimerRef.current) {
        clearTimeout(afterJumpTimerRef.current);
        afterJumpTimerRef.current = null;
      }
      if (highlightedElRef.current) {
        highlightedElRef.current.classList.remove(HIGHLIGHT_CLASS);
      }
    },
    [],
  );

  const setPreview = useCallback((itemId: string | null) => {
    if (itemId && !displayedItemsRef.current.some(item => item.id === itemId)) {
      setPreviewItemId(null);
      return;
    }
    setPreviewItemId(itemId);
  }, []);

  const selectItem = useCallback(
    async (item: ChatHistoryRailItem) => {
      const startedSessionKey = sessionKeyRef.current;
      setPreviewItemId(null);
      const freshItem =
        buildChatHistoryRailItems(messagesRef.current).find(
          candidate => candidate.id === item.id,
        ) ?? item;
      // onBeforeJump 会展开被折叠的历史窗口（必要时），因此要等 React 提交后
      // 再查 DOM；多帧重试，避免长历史一次渲染很多行时一帧内还没挂上。
      await onBeforeJumpRef.current?.(freshItem);
      if (sessionKeyRef.current !== startedSessionKey) return false;
      const waitFrame = () =>
        new Promise<void>(resolve => {
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => resolve());
          } else {
            setTimeout(resolve, 0);
          }
        });
      const selector = `${ROW_SELECTOR}[data-display-index="${freshItem.displayIndex}"]`;
      let container = containerRef.current;
      let target: HTMLElement | null = null;
      for (let attempt = 0; attempt < 12; attempt++) {
        await waitFrame();
        if (sessionKeyRef.current !== startedSessionKey) return false;
        container = containerRef.current;
        if (!container) return false;
        target = container.querySelector<HTMLElement>(selector);
        if (target) break;
      }
      if (!container || !target) return false;
      // 消息行有 content-visibility:auto，屏外行按估算高度参与布局；展开折叠历史
      // 后直接算一次 scrollTo 会因高度估算漂移而落点不准。先平滑滚过去，等滚动/
      // 布局稳定后再按真实位置校正几次。
      const computeScrollTarget = () => {
        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        const relTop = targetRect.top - containerRect.top;
        const desiredTop = container.clientHeight * 0.2;
        return {
          relTop,
          desiredTop,
          next: Math.max(0, container.scrollTop + relTop - desiredTop),
        };
      };
      const first = computeScrollTarget();
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: first.next, behavior: 'smooth' });
      } else {
        container.scrollTop = first.next;
      }
      if (highlightedElRef.current && highlightedElRef.current !== target) {
        highlightedElRef.current.classList.remove(HIGHLIGHT_CLASS);
      }
      highlightedElRef.current = target;
      target.classList.add(HIGHLIGHT_CLASS);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        target.classList.remove(HIGHLIGHT_CLASS);
        if (highlightedElRef.current === target) highlightedElRef.current = null;
        highlightTimerRef.current = null;
      }, HIGHLIGHT_DURATION_MS);
      if (afterJumpTimerRef.current) clearTimeout(afterJumpTimerRef.current);
      afterJumpTimerRef.current = setTimeout(() => {
        afterJumpTimerRef.current = null;
        onAfterJumpRef.current?.();
      }, 800);

      const waitScrollSettle = () =>
        new Promise<void>(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            container?.removeEventListener('scrollend', finish);
            resolve();
          };
          if (typeof container.addEventListener === 'function') {
            container.addEventListener('scrollend', finish, { once: true });
            setTimeout(finish, 500);
          } else {
            setTimeout(finish, 0);
          }
        });
      await waitScrollSettle();
      if (sessionKeyRef.current !== startedSessionKey) return false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const { relTop, desiredTop, next } = computeScrollTarget();
        if (Math.abs(relTop - desiredTop) <= 4) break;
        container.scrollTop = next;
        await waitFrame();
        await waitFrame();
        if (sessionKeyRef.current !== startedSessionKey) return false;
      }
      return true;
    },
    [containerRef],
  );

  return {
    items: displayedItems,
    activeItemId,
    previewItem,
    railTopPx,
    railAvailable,
    showRail,
    enabled,
    selectItem,
    setPreview,
  };
}
