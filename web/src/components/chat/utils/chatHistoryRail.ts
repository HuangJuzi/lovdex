export interface RailSourceMessage {
  id?: string;
  type?: string;
  content?: string;
  timestamp?: string | number | Date;
  images?: Array<{ name?: string }>;
  isCompactSummary?: boolean;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isThinking?: boolean;
  isToolUse?: boolean;
  isInteractivePrompt?: boolean;
  isTaskNotification?: boolean;
}

export interface ChatHistoryRailItem {
  id: string;
  displayIndex: number;
  question: string;
  reply: string;
}

const MAX_RAIL_ITEMS = 20;
const MAX_SUMMARY_CHARS = 200;
const MAX_SUMMARY_INPUT_CHARS = 12_000;
const RAIL_ITEM_HEIGHT = 11;
/** 移动端刻度热区高度（手指点按），容量计算与 CSS 保持一致。 */
const RAIL_ITEM_HEIGHT_MOBILE = 16;
const RAIL_HEIGHT_RATIO = 0.7;
const MIN_CAPACITY = 3;
const MIN_RAIL_CONTAINER_WIDTH = 280;
const BOTTOM_THRESHOLD_PX = 60;
const ATTACHMENT_LINE_RE = /^\[附件:[^\]]*\]$/;

function normalizeIdentityPart(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

function stripAttachmentLines(content: string): string {
  return String(content || '')
    .split('\n')
    .filter(line => !ATTACHMENT_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
}

function hasAttachmentLine(content: string): boolean {
  return String(content || '')
    .split('\n')
    .some(line => ATTACHMENT_LINE_RE.test(line.trim()));
}

function getMessageIdentityKey(msg: RailSourceMessage, index: number): string {
  const id = normalizeIdentityPart(msg.id);
  if (id) return `id:${id}`;
  const parsed = msg.timestamp instanceof Date
    ? msg.timestamp.getTime()
    : typeof msg.timestamp === 'number'
      ? msg.timestamp
      : Date.parse(String(msg.timestamp ?? ''));
  const timestamp = Number.isFinite(parsed) ? parsed : '';
  return `fallback:${normalizeIdentityPart(msg.type)}:${timestamp}:${normalizeIdentityPart(msg.content).slice(0, 80)}:${index}`;
}

function isExcludedUserMessage(msg: RailSourceMessage): boolean {
  if (normalizeIdentityPart(msg.type) !== 'user') return true;
  if (msg.isCompactSummary) return true;
  if (msg.isLocalCommand || msg.isLocalCommandStdout) return true;
  if (msg.isThinking || msg.isToolUse || msg.isInteractivePrompt || msg.isTaskNotification) {
    return true;
  }
  return false;
}

function hasRenderableUserContent(msg: RailSourceMessage): boolean {
  const content = String(msg.content || '');
  const hasImages = Array.isArray(msg.images) && msg.images.length > 0;
  return Boolean(stripAttachmentLines(content) || hasAttachmentLine(content) || hasImages);
}

/** 真实用户提问：用户消息、非命令/压缩摘要/交互提示等，且有文字、图片或附件行。 */
export function isRealUserQuestionMessage(msg: RailSourceMessage): boolean {
  return !isExcludedUserMessage(msg) && hasRenderableUserContent(msg);
}

function stripThinkBlocks(text: string): string {
  return text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
}

function markdownToPlainText(text: string): string {
  let result = stripThinkBlocks(text);
  result = result.replace(/```[\s\S]*?```/g, ' ');
  result = result.replace(/`([^`\n]+)`/g, '$1');
  result = result.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  result = result.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  result = result.replace(/<[^>]+>/g, ' ');
  result = result.replace(/^#{1,6}\s+/gm, '');
  result = result.replace(/^\s*>\s?/gm, '');
  result = result.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '');
  result = result.replace(/(\*\*|__)(.*?)\1/g, '$2');
  result = result.replace(/(\*|_)(.*?)\1/g, '$2');
  result = result.replace(/~~(.*?)~~/g, '$1');
  result = result.replace(/\s+/g, ' ').trim();
  return result;
}

interface GraphemeSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}

type GraphemeSegmenterConstructor = new (
  locale?: string,
  options?: { granularity?: 'grapheme' },
) => GraphemeSegmenter;

let cachedGraphemeSegmenter: GraphemeSegmenter | null | undefined;

function getGraphemeSegmenter(): GraphemeSegmenter | null {
  if (cachedGraphemeSegmenter !== undefined) return cachedGraphemeSegmenter;
  const Segmenter = (Intl as unknown as { Segmenter?: GraphemeSegmenterConstructor }).Segmenter;
  cachedGraphemeSegmenter = typeof Segmenter === 'function'
    ? new Segmenter(undefined, { granularity: 'grapheme' })
    : null;
  return cachedGraphemeSegmenter;
}

function sliceGraphemes(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    let result = '';
    let count = 0;
    for (const part of segmenter.segment(text)) {
      if (count >= maxLength) break;
      result += part.segment;
      count += 1;
    }
    return result;
  }
  let result = '';
  let count = 0;
  for (const ch of Array.from(text)) {
    if (count >= maxLength) break;
    result += ch;
    count += 1;
  }
  return result;
}

export function summarizeRailText(raw: string): string {
  const source = String(raw || '').slice(0, MAX_SUMMARY_INPUT_CHARS);
  return sliceGraphemes(markdownToPlainText(source), MAX_SUMMARY_CHARS);
}

function buildReplySummary(messages: readonly RailSourceMessage[], userIndex: number): string {
  const parts: string[] = [];
  for (let i = userIndex + 1; i < messages.length; i++) {
    const candidate = messages[i];
    if (normalizeIdentityPart(candidate?.type) === 'user') break;
    if (candidate?.isCompactSummary) continue;
    if (normalizeIdentityPart(candidate?.type) !== 'assistant') continue;
    if (
      candidate.isLocalCommandStdout ||
      candidate.isThinking ||
      candidate.isToolUse ||
      candidate.isInteractivePrompt ||
      candidate.isTaskNotification
    ) {
      continue;
    }
    const content = String(candidate.content || '');
    if (!content.trim()) continue;
    parts.push(content);
  }
  return summarizeRailText(parts.join('\n'));
}

export function buildChatHistoryRailItems(
  messages: readonly RailSourceMessage[],
): ChatHistoryRailItem[] {
  const seen = new Set<string>();
  const candidates: Array<{ id: string; displayIndex: number }> = [];
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (!isRealUserQuestionMessage(msg)) continue;
    const identity = getMessageIdentityKey(msg, index);
    if (seen.has(identity)) continue;
    seen.add(identity);
    candidates.push({ id: identity, displayIndex: index });
  }
  // 导航条只展示最近 MAX_RAIL_ITEMS 轮；全量历史下若对每一轮都做摘要
  // 正则与字素切分，每次 streaming tick 都是 O(全文) 的开销。这里只为
  // 将要展示的尾部轮次生成摘要。
  return candidates.slice(-MAX_RAIL_ITEMS).map(({ id, displayIndex }) => {
    const content = String(messages[displayIndex]?.content || '');
    return {
      id,
      displayIndex,
      question: summarizeRailText(stripAttachmentLines(content)) || '（附件）',
      reply: buildReplySummary(messages, displayIndex),
    };
  });
}

export function computeRailCapacity(params: {
  width: number;
  height: number;
  isMobile: boolean;
}): number {
  if (!Number.isFinite(params.width) || params.width < MIN_RAIL_CONTAINER_WIDTH) return 0;
  if (!Number.isFinite(params.height) || params.height <= 0) return 0;
  const itemHeight = params.isMobile ? RAIL_ITEM_HEIGHT_MOBILE : RAIL_ITEM_HEIGHT;
  const fitted = Math.floor((params.height * RAIL_HEIGHT_RATIO) / itemHeight);
  return Math.min(MAX_RAIL_ITEMS, Math.max(MIN_CAPACITY, fitted));
}

export function resolveActiveRailItemIndex(params: {
  items: readonly ChatHistoryRailItem[];
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  readingDisplayIndex: number;
}): number {
  const { items, scrollTop, scrollHeight, clientHeight, readingDisplayIndex } = params;
  if (!items.length) return -1;
  const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
  if (distanceFromBottom <= BOTTOM_THRESHOLD_PX) return items.length - 1;
  let active = -1;
  for (let i = 0; i < items.length; i++) {
    if (items[i].displayIndex <= readingDisplayIndex) active = i;
    else break;
  }
  return active >= 0 ? active : 0;
}
