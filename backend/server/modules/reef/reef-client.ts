import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_REEF_ISSUER = 'https://reef-public.appia.cn';

export class ReefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReefError';
  }
}

export type ReefSession = {
  user: string;
  tgt: string;
  logged_at?: number;
  subject?: string;
  issuer?: string;
};

export type ReefDocMeta = { content: string | null; version: number | null };

export type ReefLoginInput = {
  user: string;
  password: string;
  challengeId?: string;
  code?: string;
};

export type ReefLoginResult =
  | { status: 'ok' }
  | { status: 'need_2fa'; challengeId: string };

export type ReefClient = {
  readonly issuer: string;
  readonly sessionPath: string;
  readSession(): ReefSession | null;
  saveSession(user: string, tgt: string): void;
  clearSession(): void;
  readDoc(docPath: string): Promise<ReefDocMeta>;
  writeDoc(docPath: string, text: string, baseVersion?: number | null): Promise<void>;
  tree(dirPath: string): Promise<Array<{ name: string; path: string; type: string }>>;
  login(input: ReefLoginInput): Promise<ReefLoginResult>;
  whoami(): Promise<unknown>;
};

export type ReefClientOptions = {
  issuer?: string;
  sessionPath?: string;
  fetch?: typeof fetch;
};

function defaultSessionPath(): string {
  return process.env.REEF_SESSION_PATH || path.join(os.homedir(), '.reef-tgt-sophgo.json');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isNotFoundError(message: string): boolean {
  return message.includes('文档不存在') || message.includes('NOT_FOUND') || message.toLowerCase().includes('not found');
}

function isExistsError(message: string): boolean {
  return message.includes('已存在') || message.includes('EXISTS');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createReefClient(options: ReefClientOptions = {}): ReefClient {
  const sessionPath = options.sessionPath ?? defaultSessionPath();
  const doFetch = options.fetch ?? fetch;
  const issuer = (options.issuer ?? process.env.REEF_ISSUER ?? '').replace(/\/+$/, '');

  function readSession(): ReefSession | null {
    if (!fs.existsSync(sessionPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || typeof parsed.tgt !== 'string' || !parsed.tgt) return null;
      return parsed as ReefSession;
    } catch {
      return null;
    }
  }

  /**
   * Issuer precedence: explicit option → REEF_ISSUER env → the issuer recorded
   * in the existing session (a TGT is bound to the issuer that minted it) →
   * the skill default.
   */
  function effectiveIssuer(): string {
    if (issuer) return issuer;
    const fromSession = readSession()?.issuer;
    if (fromSession) return fromSession.replace(/\/+$/, '');
    return DEFAULT_REEF_ISSUER;
  }

  function saveSession(user: string, tgt: string): void {
    const session: ReefSession = {
      user,
      tgt,
      logged_at: Math.floor(Date.now() / 1000),
      subject: 'sophgo',
      issuer: effectiveIssuer(),
    };
    fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(sessionPath, 0o600);
    } catch {
      // best effort on filesystems without chmod
    }
  }

  function clearSession(): void {
    try {
      fs.unlinkSync(sessionPath);
    } catch {
      // already gone
    }
  }

  async function rpc(method: string, params: unknown, tgt?: string | null): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const ticket = tgt === undefined ? readSession()?.tgt ?? null : tgt;
    if (ticket) headers['X-MCP-TGT'] = ticket;
    let res: Response;
    try {
      res = await doFetch(`${effectiveIssuer()}/mcp/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    } catch (err) {
      throw new ReefError(err instanceof Error ? err.message : String(err));
    }
    const raw = await res.text();
    if (!res.ok) throw new ReefError(`HTTP ${res.status}: ${raw.slice(0, 500)}`);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new ReefError(`reef 返回非法 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isRecord(json)) throw new ReefError('reef 返回格式异常');
    if (json.error) throw new ReefError(JSON.stringify(json.error));
    return isRecord(json.result) ? json.result : {};
  }

  async function call(tool: string, args: Record<string, unknown>, tgt?: string | null): Promise<unknown> {
    const result = await rpc('tools/call', { name: tool, arguments: args }, tgt);
    const content = Array.isArray(result.content) ? result.content : [];
    const first: unknown = content[0];
    const text = isRecord(first) && typeof first.text === 'string' ? first.text : '';
    if (result.isError) throw new ReefError(text || 'reef 工具调用失败');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async function ensureDir(dir: string): Promise<void> {
    try {
      await call('apiafile.docs.mkdir', { path: dir });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isExistsError(msg)) return;
      const parent = path.posix.dirname(dir);
      if (parent === dir) throw err;
      await ensureDir(parent);
      try {
        await call('apiafile.docs.mkdir', { path: dir });
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (isExistsError(retryMsg)) return;
        throw retryErr;
      }
    }
  }

  async function readDoc(docPath: string): Promise<ReefDocMeta> {
    let meta: unknown;
    try {
      meta = await call('apiafile.docs.download', { path: docPath });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundError(msg)) return { content: null, version: null };
      throw err;
    }
    if (!isRecord(meta) || typeof meta.url !== 'string') throw new ReefError(`reef 下载响应异常：${docPath}`);
    let res: Response;
    try {
      res = await doFetch(meta.url);
    } catch (err) {
      throw new ReefError(`下载 reef 文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok) throw new ReefError(`下载 reef 文件失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const expected = typeof meta.content_sha256 === 'string' ? meta.content_sha256 : '';
    if (expected && sha256Hex(buf) !== expected) {
      throw new ReefError(`reef 文件校验失败：${docPath}`);
    }
    const version = typeof meta.version === 'number' ? meta.version : null;
    return { content: buf.toString('utf8'), version };
  }

  async function writeDoc(docPath: string, text: string, baseVersion?: number | null): Promise<void> {
    const data = Buffer.from(text, 'utf8');
    const args: Record<string, unknown> = {
      path: docPath,
      content_sha256: sha256Hex(data),
      size: data.length,
    };
    if (baseVersion != null) args.base_version = Number(baseVersion);
    await ensureDir(path.posix.dirname(docPath));
    const begin: unknown = await call('apiafile.docs.upload_begin', args);
    if (!isRecord(begin)) throw new ReefError('reef 上传响应异常');
    const mode = begin.mode;
    if (mode === 'instant') return;
    if (mode !== 'single' || typeof begin.url !== 'string') {
      throw new ReefError(`reef 上传返回不支持的模式：${String(mode)}`);
    }
    const put = await doFetch(begin.url, {
      method: 'PUT',
      body: data,
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    if (!put.ok) throw new ReefError(`上传 reef 文件失败：HTTP ${put.status}`);
    await call('apiafile.docs.upload_commit', { upload_id: begin.upload_id });
  }

  async function tree(dirPath: string): Promise<Array<{ name: string; path: string; type: string }>> {
    const res = await call('apiafile.docs.tree', { path: dirPath, depth: 1 });
    const entries = isRecord(res) && Array.isArray(res.entries) ? res.entries : [];
    return entries
      .filter((e): e is Record<string, unknown> => isRecord(e))
      .map((e) => ({ name: String(e.name ?? ''), path: String(e.path ?? ''), type: String(e.type ?? '') }));
  }

  async function login(input: ReefLoginInput): Promise<ReefLoginResult> {
    const args: Record<string, string> = { username: input.user, password: input.password };
    if (input.challengeId && input.code) {
      args.challengeId = input.challengeId;
      args.verifyCode = input.code;
    }
    const data = await call('sso_login', args, null);
    if (isRecord(data) && data.status === 'need_2fa') {
      return { status: 'need_2fa', challengeId: String(data.challengeId ?? '') };
    }
    const tgt = isRecord(data) ? (data.tgt || data.TGT || data.ticket) : null;
    if (!tgt || typeof tgt !== 'string') {
      throw new ReefError(`reef 登录未返回有效凭据：${typeof data === 'string' ? data : JSON.stringify(data)}`);
    }
    saveSession(input.user, tgt);
    return { status: 'ok' };
  }

  async function whoami(): Promise<unknown> {
    const tgt = readSession()?.tgt;
    if (!tgt) throw new ReefError('未登录 reef');
    return call('sso_whoami', {}, tgt);
  }

  return {
    get issuer() {
      return effectiveIssuer();
    },
    sessionPath,
    readSession,
    saveSession,
    clearSession,
    readDoc,
    writeDoc,
    tree,
    login,
    whoami,
  };
}
