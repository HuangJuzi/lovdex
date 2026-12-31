import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import type { ChatHistoryRailItem } from '../../utils/chatHistoryRail';

interface ChatHistoryRailProps {
  items: ChatHistoryRailItem[];
  activeItemId: string | null;
  previewItem: ChatHistoryRailItem | null;
  top: number;
  onSelect: (item: ChatHistoryRailItem) => void;
  onPreview: (itemId: string | null) => void;
}

export default memo(function ChatHistoryRail({
  items,
  activeItemId,
  previewItem,
  top,
  onSelect,
  onPreview,
}: ChatHistoryRailProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [focusedIndex, setFocusedIndex] = useState(-1);

  useEffect(() => {
    if (focusedIndex >= items.length) {
      setFocusedIndex(items.length > 0 ? items.length - 1 : -1);
    }
  }, [items.length, focusedIndex]);

  const tabbableIndex = useMemo(() => {
    if (!items.length) return 0;
    if (focusedIndex >= 0 && focusedIndex < items.length) return focusedIndex;
    const activeIndex = items.findIndex(item => item.id === activeItemId);
    return activeIndex >= 0 ? activeIndex : 0;
  }, [items, focusedIndex, activeItemId]);

  const moveFocus = useCallback(
    (index: number) => {
      if (!items.length) return;
      const next = Math.min(Math.max(index, 0), items.length - 1);
      setFocusedIndex(next);
      const item = items[next];
      if (item) onPreview(item.id);
      buttonRefs.current[next]?.focus();
    },
    [items, onPreview],
  );

  const handleKeydown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveFocus(items.length - 1);
    } else if (event.key === 'Escape' && previewItem) {
      event.preventDefault();
      event.stopPropagation();
      onPreview(null);
    }
  };

  if (!items.length) return null;

  return (
    <nav
      className="chat-history-rail"
      aria-label="对话历史导航"
      style={{ top: `${top}px` }}
    >
      <div className="chat-history-rail__track">
        {items.map((item, index) => (
          <button
            key={item.id}
            ref={el => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            className={`chat-history-rail__tick${item.id === activeItemId ? ' chat-history-rail__tick--active' : ''}`}
            tabIndex={index === tabbableIndex ? 0 : -1}
            aria-current={item.id === activeItemId ? 'location' : undefined}
            aria-label={`定位到第 ${index + 1} 条提问`}
            aria-describedby={
              previewItem && previewItem.id === item.id
                ? 'chat-history-rail-preview'
                : undefined
            }
            onClick={() => onSelect(item)}
            onMouseEnter={() => onPreview(item.id)}
            onMouseLeave={() => onPreview(null)}
            onFocus={() => {
              setFocusedIndex(index);
              onPreview(item.id);
            }}
            onBlur={() => onPreview(null)}
            onKeyDown={event => handleKeydown(event, index)}
          >
            <span className="chat-history-rail__tick-line" />
          </button>
        ))}
      </div>
      {previewItem && (
        <div
          id="chat-history-rail-preview"
          className="chat-history-rail__preview"
          role="tooltip"
        >
          <div className="chat-history-rail__preview-question">
            {previewItem.question || '（无文字内容）'}
          </div>
          {previewItem.reply && (
            <div className="chat-history-rail__preview-reply">{previewItem.reply}</div>
          )}
        </div>
      )}
    </nav>
  );
});
