import type { Project, ProjectSession, LLMProvider } from '../../../types/app';
import type {
  MarkSessionIdle,
  MarkSessionProcessing,
  SessionActivityMap,
} from '../../../hooks/useSessionProtection';
import type { AutoApproveDenyKind } from '../utils/autoApproveDeny';

export type Provider = LLMProvider;

export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'autoApprove' | 'bypassPermissions' | 'plan';

/**
 * 与后端 `auto-approve-policy.ts` 的 `AUTO_APPROVE_MODE` **必须逐字一致**：
 * 它是前后端之间的线上值，任一侧拼错都会静默断掉整条链路（模式能选、但
 * 后端归一化不到，退化成 default = 不再自动批）。
 */
export const AUTO_APPROVE_MODE = 'autoApprove';

export interface ChatImage {
  /** Inline data URL (Claude history stores attachments as base64). */
  data?: string;
  /** Project-relative path under `.cloudcli/assets` served via the files API. */
  path?: string;
  name?: string;
  mimeType?: string;
}

export interface ToolResult {
  content?: unknown;
  isError?: boolean;
  timestamp?: string | number | Date;
  toolUseResult?: unknown;
  /** 后端标好的自动审批拒绝分类；真·工具错误上没有这个字段。 */
  autoApproveDeny?: AutoApproveDenyKind;
  [key: string]: unknown;
}

export interface SubagentChildTool {
  toolId: string;
  toolName: string;
  toolInput: unknown;
  toolResult?: ToolResult | null;
  timestamp: Date;
}

export interface ChatMessage {
  id?: string;
  type: string;
  content?: string;
  displayText?: string;
  timestamp: string | number | Date;
  images?: ChatImage[];
  reasoning?: string;
  isThinking?: boolean;
  isStreaming?: boolean;
  isInteractivePrompt?: boolean;
  isToolUse?: boolean;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  /**
   * 仅 `type: 'notice'` 的自动审批提示：分类决定渲染强度。
   * 由 `useChatMessages` 从 `permission_auto` 帧算出（见 utils/autoApproveDeny.ts）。
   */
  autoApproveDenyKind?: AutoApproveDenyKind;
  toolId?: string;
  toolCallId?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  isSubagentContainer?: boolean;
  subagentState?: {
    childTools: SubagentChildTool[];
    currentToolIndex: number;
    isComplete: boolean;
  };
  [key: string]: unknown;
}

export interface ClaudeSettings {
  allowedTools: string[];
  disallowedTools: string[];
  skipPermissions: boolean;
  projectSortOrder: string;
  lastUpdated?: string;
  [key: string]: unknown;
}

export interface ClaudePermissionSuggestion {
  toolName: string;
  entry: string;
  isAllowed: boolean;
}

export interface PermissionGrantResult {
  success: boolean;
  alreadyAllowed?: boolean;
  updatedSettings?: ClaudeSettings;
}

export interface PendingPermissionRequest {
  requestId: string;
  toolName: string;
  input?: unknown;
  context?: unknown;
  sessionId?: string | null;
  receivedAt?: Date;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

export type SessionNavigationOptions = {
  replace?: boolean;
};

export type SessionEstablishedContext = {
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
};

export interface ChatInterfaceProps {
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onInputFocusChange?: (focused: boolean) => void;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  processingSessions?: SessionActivityMap;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  onResumeSession?: (session: ProjectSession) => void;
  onSwitchToNewSession?: (newSessionId: string, summary: string) => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  isMobile?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  onTaskClick?: (...args: unknown[]) => void;
  onShowAllTasks?: (() => void) | null;
  /** The linked task's `executor_model` when the selected session is a task
   *  session; `undefined` when there is no linked task (or it has not resolved
   *  yet). Synced into the composer model so the session shows the same model
   *  as the task detail. */
  linkedTaskModel?: string | null;
  /** The linked task's `permission_mode`. `undefined` when there is no linked
   *  task — the composer then falls back to the provider's memory/default. */
  linkedTaskPermissionMode?: string | null;
  /** Fired after a session-scoped model change (`/model` / model picker with a
   *  session selected) has been persisted for `sessionId`. The owner writes the
   *  selected session's linked task `executor_model` back so the task's 模型
   *  field stays consistent with what the session will actually run. */
  onSessionModelChanged?: (model: string, sessionId: string) => void;
}
