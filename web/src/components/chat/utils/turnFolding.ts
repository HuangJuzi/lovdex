import type { ChatMessage } from '../types/types';
import { isRealUserQuestionMessage } from './chatHistoryRail';
import { getIntrinsicMessageKey } from './messageKeys';

export interface TurnGroup {
  /** 稳定的 turn 标识（问题消息 intrinsic key + 起始下标），用于手动展开状态。 */
  key: string;
  /** 开启该 turn 的用户提问；首条提问之前的孤立消息为 null。 */
  question: ChatMessage | null;
  /** 折叠的执行过程消息（thinking / 工具 / 中间文本 / notice 等）。 */
  process: ChatMessage[];
  /** 始终展示的结果消息（末尾 assistant 文本 + error）。 */
  result: ChatMessage[];
  /** 过程消息条数。 */
  stepCount: number;
  /** 过程中的工具调用次数。 */
  toolCallCount: number;
  /** 是否为进行中的 turn（默认展开过程）。 */
  isActive: boolean;
}

const NOISE_ASSISTANT_TEXTS = new Set(['No response requested.']);

/** 是否是可作为「最终结果」展示的 assistant 文本。 */
export function isAssistantResultText(message: ChatMessage): boolean {
  if (message.type !== 'assistant') return false;
  if (
    message.isToolUse ||
    message.isThinking ||
    message.isInteractivePrompt ||
    message.isTaskNotification ||
    message.isCompactSummary ||
    message.isLocalCommand ||
    message.isLocalCommandStdout
  ) {
    return false;
  }
  return String(message.content || '').trim().length > 0;
}

function isNoiseAssistantText(message: ChatMessage): boolean {
  return NOISE_ASSISTANT_TEXTS.has(String(message.content || '').trim());
}

function splitTurnBody(body: ChatMessage[]): { process: ChatMessage[]; result: ChatMessage[] } {
  if (body.length === 0) return { process: [], result: [] };

  const resultIndexes = new Set<number>();
  let lastNonResult = -1;

  for (let i = 0; i < body.length; i++) {
    const message = body[i];
    const isCandidate = message.type === 'error' || isAssistantResultText(message);
    if (!isCandidate) lastNonResult = i;
    if (message.type === 'error') resultIndexes.add(i);
  }

  const trailing: number[] = [];
  if (lastNonResult >= 0) {
    for (let i = lastNonResult + 1; i < body.length; i++) {
      const message = body[i];
      if (isAssistantResultText(message) && !isNoiseAssistantText(message)) trailing.push(i);
    }
  }

  if (trailing.length > 0) {
    trailing.forEach(index => resultIndexes.add(index));
  } else {
    for (let i = body.length - 1; i >= 0; i--) {
      const message = body[i];
      if (isAssistantResultText(message) && !isNoiseAssistantText(message)) {
        resultIndexes.add(i);
        break;
      }
    }
  }

  const process: ChatMessage[] = [];
  const result: ChatMessage[] = [];
  body.forEach((message, index) => {
    if (isNoiseAssistantText(message)) return;
    if (resultIndexes.has(index)) result.push(message);
    else process.push(message);
  });
  return { process, result };
}

/**
 * 按真实用户提问把消息切成 turn。
 * 最后一个 turn 在 isProcessing、含流式消息或末尾为未完成工具调用时标记为进行中。
 */
export function splitTurns(
  messages: readonly ChatMessage[],
  options: { isProcessing?: boolean } = {},
): TurnGroup[] {
  const turns: TurnGroup[] = [];
  let question: ChatMessage | null = null;
  let body: ChatMessage[] = [];
  let startIndex = 0;
  let hasStreaming = false;
  let lastMessage: ChatMessage | null = null;

  const flush = (nextStart: number) => {
    if (question === null && body.length === 0) {
      startIndex = nextStart;
      return;
    }
    const { process, result } = splitTurnBody(body);
    const baseKey = question
      ? getIntrinsicMessageKey(question) ?? `turn-${startIndex}`
      : `turn-preamble-${startIndex}`;
    const pendingTool = Boolean(lastMessage?.isToolUse && !lastMessage.toolResult);
    turns.push({
      key: `${baseKey}-${startIndex}`,
      question,
      process,
      result,
      stepCount: process.length,
      toolCallCount: process.filter(message => message.isToolUse).length,
      isActive: hasStreaming || pendingTool,
    });
    question = null;
    body = [];
    startIndex = nextStart;
    hasStreaming = false;
    lastMessage = null;
  };

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (isRealUserQuestionMessage(message)) {
      if (question !== null || body.length > 0) flush(i);
      question = message;
      startIndex = i;
      lastMessage = message;
      if (message.isStreaming) hasStreaming = true;
    } else {
      if (question === null && body.length === 0) startIndex = i;
      body.push(message);
      lastMessage = message;
      if (message.isStreaming) hasStreaming = true;
    }
  }
  flush(messages.length);

  // 只有最后一个 turn 可能处于进行中；历史 turn 里残留的未完成工具调用不应默认展开。
  turns.forEach((turn, index) => {
    if (index < turns.length - 1) turn.isActive = false;
  });
  if (turns.length > 0 && options.isProcessing) {
    turns[turns.length - 1].isActive = true;
  }

  return turns;
}

function sameMessageRefs(a: readonly ChatMessage[], b: readonly ChatMessage[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameTurn(previous: TurnGroup, next: TurnGroup): boolean {
  return (
    previous.key === next.key &&
    previous.question === next.question &&
    previous.isActive === next.isActive &&
    previous.stepCount === next.stepCount &&
    previous.toolCallCount === next.toolCallCount &&
    sameMessageRefs(previous.process, next.process) &&
    sameMessageRefs(previous.result, next.result)
  );
}

/**
 * 复用上一帧内容未变的 turn 对象。
 *
 * chatMessages 每次 store tick 都会重建数组，若 turn 对象也全部重建，下游
 * 按引用比较的 memo / 渲染缓存会整段历史失效。保持未变 turn 的引用稳定后，
 * 流式更新与导航条状态变化只重算真正变化的末尾 turn。
 */
export function stabilizeTurns(
  previous: readonly TurnGroup[] | null | undefined,
  next: TurnGroup[],
): TurnGroup[] {
  if (!previous || previous.length === 0) return next;
  const previousList = previous;
  const byKey = new Map<string, TurnGroup>();
  for (const turn of previousList) byKey.set(turn.key, turn);
  let changed = previousList.length !== next.length;
  const reused = next.map((turn, index) => {
    const candidate =
      previousList.length === next.length && previousList[index].key === turn.key
        ? previousList[index]
        : byKey.get(turn.key);
    if (candidate && sameTurn(candidate, turn)) {
      if (previousList[index] !== candidate) changed = true;
      return candidate;
    }
    changed = true;
    return turn;
  });
  if (!changed) return previousList as TurnGroup[];
  return reused;
}
