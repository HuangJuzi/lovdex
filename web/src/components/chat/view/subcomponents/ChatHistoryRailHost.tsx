import { memo, useCallback, useEffect } from 'react';
import type { RefObject } from 'react';

import { useChatHistoryRail } from '../../hooks/useChatHistoryRail';
import type { RailSourceMessage } from '../../utils/chatHistoryRail';

import ChatHistoryRail from './ChatHistoryRail';

interface ChatHistoryRailHostProps {
  messages: readonly RailSourceMessage[];
  containerRef: RefObject<HTMLElement | null>;
  sessionKey: string;
  isMobile: boolean;
  onBeforeJump: () => void;
  onAfterJump: () => void;
  onVisibilityChange?: (visible: boolean) => void;
}

/**
 * 把导航条的高频状态（滚动高亮、条目刷新、预览）关在这个组件内部，
 * 避免每次滚动/条目刷新都触发 ChatInterface 整体重渲染。
 */
function ChatHistoryRailHost({
  messages,
  containerRef,
  sessionKey,
  isMobile,
  onBeforeJump,
  onAfterJump,
  onVisibilityChange,
}: ChatHistoryRailHostProps) {
  const rail = useChatHistoryRail({
    messages,
    containerRef,
    sessionKey,
    isMobile,
    onBeforeJump,
    onAfterJump,
  });

  const { showRail, selectItem, setPreview } = rail;
  useEffect(() => {
    onVisibilityChange?.(showRail);
  }, [showRail, onVisibilityChange]);

  const handleSelect = useCallback(
    (item: Parameters<typeof selectItem>[0]) => {
      void selectItem(item);
    },
    [selectItem],
  );

  if (!showRail) return null;

  return (
    <ChatHistoryRail
      items={rail.items}
      activeItemId={rail.activeItemId}
      previewItem={rail.previewItem}
      top={rail.railTopPx}
      onSelect={handleSelect}
      onPreview={setPreview}
    />
  );
}

export default memo(ChatHistoryRailHost);
