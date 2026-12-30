export const CHAT_HISTORY_RAIL_STORAGE_KEY = 'openclaw.chat-history-rail.v1';

export function readChatHistoryRailPreference(): boolean {
  try {
    const raw = localStorage.getItem(CHAT_HISTORY_RAIL_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function writeChatHistoryRailPreference(enabled: boolean): void {
  try {
    localStorage.setItem(CHAT_HISTORY_RAIL_STORAGE_KEY, String(enabled));
  } catch {
    // Preference failure must not block chat; in-memory state still applies.
  }
}
