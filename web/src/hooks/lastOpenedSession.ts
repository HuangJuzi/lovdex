import type { Project, ProjectSession } from '../types/app';

export const LAST_OPENED_SESSION_KEY = 'lovdex:last-opened-session';

export function readLastOpenedSessionId(): string | null {
  try {
    return localStorage.getItem(LAST_OPENED_SESSION_KEY);
  } catch {
    return null;
  }
}

export function writeLastOpenedSessionId(sessionId: string): void {
  try {
    localStorage.setItem(LAST_OPENED_SESSION_KEY, sessionId);
  } catch {
    // localStorage unavailable — ignore
  }
}

export function clearLastOpenedSessionId(): void {
  try {
    localStorage.removeItem(LAST_OPENED_SESSION_KEY);
  } catch {
    // localStorage unavailable — ignore
  }
}

/**
 * 挂载时是否应当恢复「上次打开的 session」。只有在一次干净的冷启动里才恢复：
 * - URL 已指向某个 session（`hasUrlSessionId`）→ 让 URL 解析接管，不恢复；
 * - projects 还没加载（`projectCount === 0`）→ 等 payload 到达后再判定；
 * - 本次挂载已恢复过一次（`alreadyRestored`）→ 不重复；
 * - 带了 `?project=` 深链（`hasInitialProjectPath`）→ 让深链接管；
 * - 用户已经手动点过项目/会话（`userHasSelected`）→ 绝不回灌覆盖，否则
 *   表现为「点了 A 项目，projects 稍后到达时却跳到上次的项目+会话」。
 */
export function shouldRestoreLastSession(params: {
  hasUrlSessionId: boolean;
  projectCount: number;
  alreadyRestored: boolean;
  hasInitialProjectPath: boolean;
  userHasSelected: boolean;
}): boolean {
  if (params.hasUrlSessionId) return false;
  if (params.projectCount === 0) return false;
  if (params.alreadyRestored) return false;
  if (params.hasInitialProjectPath) return false;
  if (params.userHasSelected) return false;
  return true;
}

/** 在 projects 里按 session id 找归属项目与 session；找不到返回 null。 */
export function findProjectSessionById(
  projects: Project[],
  sessionId: string,
): { project: Project; session: ProjectSession } | null {
  for (const project of projects) {
    const match = project.sessions?.find((s) => s.id === sessionId);
    if (match) {
      return { project, session: match };
    }
  }
  return null;
}
