import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';

import type { TurnGroup as TurnGroupData } from '../../utils/turnFolding';

interface TurnGroupProps {
  turn: TurnGroupData;
  expanded: boolean;
  onToggle: () => void;
  question?: ReactNode;
  result?: ReactNode;
  children?: ReactNode;
}

export default function TurnGroup({
  turn,
  expanded,
  onToggle,
  question,
  result,
  children,
}: TurnGroupProps) {
  const { t } = useTranslation('chat');
  const hasProcess = turn.stepCount > 0;

  return (
    <div className="chat-turn space-y-3 sm:space-y-4" data-turn-key={turn.key}>
      {question}
      {hasProcess && (
        <div>
          <button
            type="button"
            className="group flex w-full items-center gap-2 border-l-2 border-border rounded-r-md bg-muted/25 px-3 py-2 text-left transition-colors hover:bg-muted/40 dark:bg-muted/10 dark:hover:bg-muted/20"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <ChevronRight
              className={`h-3.5 w-3.5 flex-shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-90' : ''}`}
              aria-hidden
            />
            <span className="min-w-0 flex-shrink-0 text-xs font-medium text-foreground">
              {t('turn.process', { defaultValue: 'Execution process' })}
            </span>
            <span className="flex-shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
              {t('turn.steps', { steps: turn.stepCount, defaultValue: '{{steps}} steps' })}
            </span>
            {turn.toolCallCount > 0 && (
              <>
                <span className="text-3xs text-muted-foreground/40">/</span>
                <span className="min-w-0 truncate text-3xs text-muted-foreground">
                  {t('turn.toolCalls', { tools: turn.toolCallCount, defaultValue: '{{tools}} tool calls' })}
                </span>
              </>
            )}
          </button>
          {expanded && children ? (
            <div className="mt-2 space-y-3 sm:space-y-4">{children}</div>
          ) : null}
        </div>
      )}
      {result}
    </div>
  );
}
