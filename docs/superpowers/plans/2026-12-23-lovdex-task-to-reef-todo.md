# Lovdex 任务同步到 REEF 待办 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mirror Lovdex tasks into REEF `todos.json` (create/update/complete + monthly archive) when a REEF session exists, and add a REEF login UI in Settings.

**Architecture:** New `backend/server/modules/reef/` module: a fetch-based REEF MCP client (same protocol as `assistant-records/scripts/assistant.py`), a pure task→todo mapper, a serialized sync service with a `reef_todo_links` DB table, and an Express router (`/api/reef`). `tasks.service` gains an optional `onTaskUpserted` hook fired from `emit()`; `index.js` wires it to the sync service. Frontend gets a new "REEF" settings tab.

**Tech Stack:** TypeScript (NodeNext, `@/` alias), Express, better-sqlite3, `node:test` + `node:assert/strict`, React + Vite.

**Spec:** `docs/superpowers/specs/2026-12-23-lovdex-task-to-reef-todo-design.md`
**Skill change request (archive layout):** `/mnt/b/workdir/gitlab/delivery-skills-hub/skills/other/reef/assistant-records/CHANGE-REQUEST-todo-archive.md`

**Test commands:**
- Backend: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/<file>.test.ts`
- Frontend: `cd web && npx tsx --test src/components/settings/settingsTabs.test.ts`
- Typecheck: `cd backend && npm run typecheck` (baseline has pre-existing errors — accept zero NEW errors in touched files); `cd web && npm run typecheck`.

---

### Task 1: REEF client (`reef-client.ts`)

**Files:**
- Create: `backend/server/modules/reef/reef-client.ts`
- Test: `backend/server/modules/reef/tests/reef-client.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createReefClient, ReefError } from '../reef-client.js';

type Call = { url: string; init?: RequestInit };

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Fake REEF server: routes by JSON-RPC tool name, stores docs in a Map. */
function makeFakeReef(opts: { whoamiFails?: boolean } = {}) {
  const docs = new Map<string, { content: string; version: number }>();
  const calls: Call[] = [];
  let uploads = new Map<string, string>();
  const pendingPuts = new Map<string, string>();
  let seq = 0;
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.endsWith('/mcp/rpc')) {
      const body = JSON.parse(String(init?.body));
      const name = body.params?.name;
      const args = body.params?.arguments ?? {};
      const ok = (value: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ text: typeof value === 'string' ? value : JSON.stringify(value) }] } }), { status: 200 });
      const err = (text: string) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ text }] } }), { status: 200 });
      if (name === 'apiafile.docs.download') {
        const doc = docs.get(args.path);
        if (!doc) return err('文档不存在');
        return ok({ url: `https://files.test/${encodeURIComponent(args.path)}`, version: doc.version, content_sha256: sha(doc.content) });
      }
      if (name === 'apiafile.docs.upload_begin') {
        const cur = docs.get(args.path);
        if (args.base_version != null && cur && cur.version !== args.base_version) return err('VERSION_CONFLICT');
        if (cur && cur.content === '' ) return ok({ mode: 'instant' });
        const uploadId = `u${++seq}`;
        uploads.set(uploadId, args.path);
        return ok({ mode: 'single', upload_id: uploadId, url: `https://files.test/put/${uploadId}` });
      }
      if (name === 'apiafile.docs.upload_commit') {
        const p = uploads.get(args.upload_id);
        if (!p) return err('bad upload id');
        const pending = pendingPuts.get(args.upload_id);
        const cur = docs.get(p);
        docs.set(p, { content: pending ?? '', version: (cur?.version ?? 0) + 1 });
        uploads.delete(args.upload_id);
        return ok({ ok: true });
      }
      if (name === 'apiafile.docs.mkdir') return ok({ ok: true });
      if (name === 'sso_login') {
        if (args.verifyCode === '123456') return ok({ tgt: 'TGT-new' });
        if (args.challengeId) return ok({ tgt: 'TGT-new' });
        if (args.username === 'alice' && args.password === 'pw') return ok({ status: 'need_2fa', challengeId: 'ch-1' });
        return err('invalid credentials');
      }
      if (name === 'sso_whoami') {
        if (opts.whoamiFails) return err('expired');
        return ok({ user: 'alice' });
      }
      return err(`unknown tool ${name}`);
    }
    if (u.includes('/put/')) {
      const id = u.split('/').pop()!;
      pendingPuts.set(id, String(init?.body));
      return new Response('', { status: 200 });
    }
    if (u.startsWith('https://files.test/')) {
      const p = decodeURIComponent(u.slice('https://files.test/'.length));
      const doc = docs.get(p);
      if (!doc) return new Response('missing', { status: 404 });
      return new Response(doc.content, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
  return { docs, calls, fakeFetch };
}

async function makeClient(reef: ReturnType<typeof makeFakeReef>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'reef-client-'));
  const sessionPath = path.join(dir, 'reef-session.json');
  const client = createReefClient({ issuer: 'https://reef.test', sessionPath, fetch: reef.fakeFetch });
  return { client, sessionPath, dir };
}

test('readDoc returns null when doc does not exist', async () => {
  const reef = makeFakeReef();
  const { client, dir } = await makeClient(reef);
  try {
    const res = await client.readDoc('/users/alice/personal-assistant/todos/todos.json');
    assert.deepEqual(res, { content: null, version: null });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeDoc uploads single-mode and readDoc verifies sha256 and version', async () => {
  const reef = makeFakeReef();
  const { client, dir } = await makeClient(reef);
  try {
    client.saveSession('alice', 'TGT-1');
    await client.writeDoc('/users/alice/personal-assistant/todos/todos.json', '{"a":1}');
    const read = await client.readDoc('/users/alice/personal-assistant/todos/todos.json');
    assert.equal(read.content, '{"a":1}');
    assert.equal(read.version, 1);
    // second write with stale base_version fails with ReefError
    await client.writeDoc('/users/alice/personal-assistant/todos/todos.json', '{"a":2}', 1);
    await assert.rejects(
      client.writeDoc('/users/alice/personal-assistant/todos/todos.json', '{"a":3}', 1),
      ReefError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('login stores 0600 session; need_2fa is surfaced', async () => {
  const reef = makeFakeReef();
  const { client, sessionPath, dir } = await makeClient(reef);
  try {
    const first = await client.login({ user: 'alice', password: 'pw' });
    assert.deepEqual(first, { status: 'need_2fa', challengeId: 'ch-1' });
    assert.equal(client.readSession(), null);
    const second = await client.login({ user: 'alice', password: 'pw', challengeId: 'ch-1', code: '123456' });
    assert.equal(second.status, 'ok');
    const session = client.readSession();
    assert.equal(session?.user, 'alice');
    assert.equal(session?.tgt, 'TGT-new');
    const raw = await readFile(sessionPath, 'utf8');
    assert.match(raw, /TGT-new/);
    const mode = (await stat(sessionPath)).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('whoami throws when session expired; logout clears session', async () => {
  const reef = makeFakeReef({ whoamiFails: true });
  const { client, sessionPath, dir } = await makeClient(reef);
  try {
    client.saveSession('alice', 'TGT-old');
    await assert.rejects(client.whoami(), ReefError);
    client.clearSession();
    assert.equal(client.readSession(), null);
    await assert.rejects(stat(sessionPath));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readDoc rejects content whose sha256 mismatches', async () => {
  const reef = makeFakeReef();
  const { client, dir } = await makeClient(reef);
  try {
    client.saveSession('alice', 'TGT-1');
    // seed via fake docs map with content, then tamper the download response hash by overriding fetch
    reef.docs.set('/x.json', { content: 'real', version: 1 });
    const orig = reef.fakeFetch;
    const tamperingFetch = (async (url: string, init?: RequestInit) => {
      const res = await orig(url as never, init);
      if (String(url).includes('/mcp/rpc')) {
        const body = JSON.parse(String(init?.body));
        if (body.params?.name === 'apiafile.docs.download') {
          const json = await res.json();
          const payload = JSON.parse(json.result.content[0].text);
          payload.content_sha256 = sha('other');
          json.result.content[0].text = JSON.stringify(payload);
          return new Response(JSON.stringify(json), { status: 200 });
        }
      }
      return res;
    }) as unknown as typeof fetch;
    const c2 = createReefClient({ issuer: 'https://reef.test', sessionPath: path.join(dir, 's.json'), fetch: tamperingFetch });
    c2.saveSession('alice', 'TGT-1');
    await assert.rejects(c2.readDoc('/x.json'), /校验失败/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-client.test.ts`
Expected: FAIL — cannot find module `../reef-client.js`.

- [ ] **Step 3: Write the implementation**

`backend/server/modules/reef/reef-client.ts`:

```ts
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

  async function rpc(method: string, params: unknown, tgt?: string | null): Promise<any> {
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
    let json: any;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      throw new ReefError(`reef 返回非法 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    if (json.error) throw new ReefError(JSON.stringify(json.error));
    return json.result ?? {};
  }

  async function call(tool: string, args: Record<string, unknown>, tgt?: string | null): Promise<any> {
    const result = await rpc('tools/call', { name: tool, arguments: args }, tgt);
    const content = Array.isArray(result.content) ? result.content : [];
    const text = content[0]?.text ?? '';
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
    let meta: any;
    try {
      meta = await call('apiafile.docs.download', { path: docPath });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundError(msg)) return { content: null, version: null };
      throw err;
    }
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
    return { content: buf.toString('utf8'), version: meta.version ?? null };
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
    const begin = await call('apiafile.docs.upload_begin', args);
    const mode = begin?.mode;
    if (mode === 'instant') return;
    if (mode !== 'single') throw new ReefError(`reef 上传返回不支持的模式：${String(mode)}`);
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
    const entries = res && Array.isArray(res.entries) ? res.entries : [];
    return entries
      .filter((e: any) => e && typeof e === 'object')
      .map((e: any) => ({ name: String(e.name ?? ''), path: String(e.path ?? ''), type: String(e.type ?? '') }));
  }

  async function login(input: ReefLoginInput): Promise<ReefLoginResult> {
    const args: Record<string, string> = { username: input.user, password: input.password };
    if (input.challengeId && input.code) {
      args.challengeId = input.challengeId;
      args.verifyCode = input.code;
    }
    const data = await call('sso_login', args, null);
    if (data && typeof data === 'object' && (data as any).status === 'need_2fa') {
      return { status: 'need_2fa', challengeId: String((data as any).challengeId ?? '') };
    }
    const tgt = data && typeof data === 'object'
      ? ((data as any).tgt || (data as any).TGT || (data as any).ticket)
      : null;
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-client.test.ts`
Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/reef/reef-client.ts backend/server/modules/reef/tests/reef-client.test.ts
git commit -m "feat(reef): add fetch-based REEF MCP client"
```

---

### Task 2: Task → REEF todo mapping (`task-to-todo.ts`)

**Files:**
- Create: `backend/server/modules/reef/task-to-todo.ts`
- Test: `backend/server/modules/reef/tests/task-to-todo.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import test from 'node:test';

import type { TaskRow } from '@/shared/types.js';
import { mapTaskPriority, mapTaskStatus, mapTaskToTodo } from '../task-to-todo.js';

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: 't1',
    project_path: '/work/lovdex',
    title: '修复登录',
    description: '登录偶发 401',
    status: 'todo',
    sub_status: null,
    executor_provider: 'claude',
    executor_model: null,
    position: 1,
    session_id: null,
    source_schedule_id: null,
    permission_mode: 'default',
    started_at: null,
    completed_at: null,
    created_at: '2026-12-23T01:00:00.000Z',
    updated_at: '2026-12-23T01:00:00.000Z',
    ai_summary: null,
    verdict_reason: null,
    verdict_at: null,
    priority: 'P2',
    deadline: null,
    is_operator: 0,
    label: 'bug',
    remark: null,
    context_summary: null,
    context_source_session_id: null,
    context_mode: 'none',
    context_status: null,
    context_raw: null,
    ...overrides,
  } as TaskRow;
}

test('status mapping covers all columns, blocked/failed, and archived→已完成', () => {
  assert.equal(mapTaskStatus({ status: 'todo', sub_status: null }), '待办');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'running' }), '进行中');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'blocked' }), '阻塞');
  assert.equal(mapTaskStatus({ status: 'in_progress', sub_status: 'failed' }), '阻塞');
  assert.equal(mapTaskStatus({ status: 'in_review', sub_status: 'done' }), '进行中');
  assert.equal(mapTaskStatus({ status: 'done', sub_status: null }), '已完成');
  assert.equal(mapTaskStatus({ status: 'archived', sub_status: null }), '已完成');
});

test('priority mapping P0/P1→高, P2→中, P3→低', () => {
  assert.equal(mapTaskPriority('P0'), '高');
  assert.equal(mapTaskPriority('P1'), '高');
  assert.equal(mapTaskPriority('P2'), '中');
  assert.equal(mapTaskPriority('P3'), '低');
});

test('title prefixes project name; detail is one-line joined; due/tags mapped', () => {
  const mapped = mapTaskToTodo(
    task({ priority: 'P1', deadline: '2026-12-31', remark: '需要回归', ai_summary: '已修复\n并验证' }),
    'Lovdex',
  );
  assert.equal(mapped.title, 'Lovdex · 修复登录');
  assert.equal(mapped.status, '待办');
  assert.equal(mapped.priority, '高');
  assert.equal(mapped.due, '2026-12-31');
  assert.equal(mapped.tags, 'bug');
  assert.match(mapped.detail, /登录偶发 401/);
  assert.match(mapped.detail, /备注：需要回归/);
  assert.match(mapped.detail, /项目：\/work\/lovdex/);
  assert.match(mapped.detail, /截止：2026-12-31/);
  assert.match(mapped.detail, /AI 摘要：已修复 并验证/);
  assert.ok(!mapped.detail.includes('\n'));
});

test('empty project name → bare title; archived adds 归档 tag', () => {
  const mapped = mapTaskToTodo(task({ status: 'archived', title: '' }), '');
  assert.equal(mapped.title, '（无标题）');
  assert.equal(mapped.status, '已完成');
  assert.equal(mapped.tags, 'bug 归档');
});

test('session id and description are omitted from detail when absent', () => {
  const mapped = mapTaskToTodo(task({ description: null, session_id: null }), 'P');
  assert.equal(mapped.detail, '项目：/work/lovdex');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/task-to-todo.test.ts`
Expected: FAIL — cannot find module `../task-to-todo.js`.

- [ ] **Step 3: Write the implementation**

`backend/server/modules/reef/task-to-todo.ts`:

```ts
import type { TaskPriority } from '@/shared/task-status.js';
import type { TaskRow, TaskStatus } from '@/shared/types.js';

export type ReefTodoStatus = '待办' | '进行中' | '阻塞' | '已完成' | '已取消';
export type ReefTodoPriority = '高' | '中' | '低';

export type ReefTodo = {
  id: string;
  title: string;
  status: ReefTodoStatus;
  priority: ReefTodoPriority;
  due: string;
  tags: string;
  created: string;
  updated: string;
  detail: string;
  history: string[];
};

export type MappedTodo = {
  title: string;
  status: ReefTodoStatus;
  priority: ReefTodoPriority;
  due: string;
  tags: string;
  detail: string;
};

export function oneLine(text: unknown): string {
  return String(text ?? '').replace(/\r/g, ' ').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * archived counts as completed, not cancelled (user decision 2026-12-23):
 * archiving in Lovdex is the end of a finished task, and REEF has no
 * "archived" status.
 */
export function mapTaskStatus(task: Pick<TaskRow, 'status' | 'sub_status'>): ReefTodoStatus {
  switch (task.status as TaskStatus) {
    case 'todo':
      return '待办';
    case 'in_progress':
      return task.sub_status === 'blocked' || task.sub_status === 'failed' ? '阻塞' : '进行中';
    case 'in_review':
      return '进行中';
    case 'done':
    case 'archived':
      return '已完成';
    default:
      return '待办';
  }
}

export function mapTaskPriority(priority: TaskPriority | string): ReefTodoPriority {
  switch (priority) {
    case 'P0':
    case 'P1':
      return '高';
    case 'P3':
      return '低';
    default:
      return '中';
  }
}

export function mapTaskToTodo(task: TaskRow, projectName: string): MappedTodo {
  const title = oneLine(task.title) || '（无标题）';
  const prefix = oneLine(projectName);
  const parts: string[] = [];
  if (task.description && oneLine(task.description)) parts.push(oneLine(task.description));
  if (task.remark && oneLine(task.remark)) parts.push(`备注：${oneLine(task.remark)}`);
  if (task.project_path) parts.push(`项目：${task.project_path}`);
  if (task.deadline) parts.push(`截止：${task.deadline}`);
  if (task.session_id) parts.push(`会话：${task.session_id}`);
  if (task.ai_summary && oneLine(task.ai_summary)) parts.push(`AI 摘要：${oneLine(task.ai_summary)}`);
  const baseTags = oneLine(task.label);
  const tags = task.status === 'archived' ? (baseTags ? `${baseTags} 归档` : '归档') : baseTags;
  return {
    title: prefix ? `${prefix} · ${title}` : title,
    status: mapTaskStatus(task),
    priority: mapTaskPriority(task.priority),
    due: oneLine(task.deadline),
    tags,
    detail: parts.join('；'),
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/task-to-todo.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/reef/task-to-todo.ts backend/server/modules/reef/tests/task-to-todo.test.ts
git commit -m "feat(reef): map Lovdex tasks to REEF todo fields"
```

---

### Task 3: Link table (`reef_todo_links`) and DB repo

**Files:**
- Modify: `backend/server/modules/database/schema.ts` (add `REEF_TODO_LINKS_TABLE_SCHEMA_SQL` and interpolate into `INIT_SCHEMA_SQL`)
- Create: `backend/server/modules/reef/reef-todo-links.db.ts`
- Test: `backend/server/modules/reef/tests/reef-todo-links.db.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { REEF_TODO_LINKS_TABLE_SCHEMA_SQL } from '@/modules/database/schema.js';
import { createReefTodoLinksDb } from '../reef-todo-links.db.js';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(REEF_TODO_LINKS_TABLE_SCHEMA_SQL);
  return createReefTodoLinksDb(db);
}

test('upsert inserts then updates hash and archive month', () => {
  const links = makeDb();
  assert.equal(links.get('t1'), null);
  links.upsert('t1', 'T001', 'h1', null);
  assert.equal(links.get('t1')?.todo_id, 'T001');
  assert.equal(links.get('t1')?.last_payload_hash, 'h1');
  assert.equal(links.get('t1')?.archive_month, null);
  links.upsert('t1', 'T001', 'h2', '2026-12');
  const row = links.get('t1');
  assert.equal(row?.last_payload_hash, 'h2');
  assert.equal(row?.archive_month, '2026-12');
});

test('remove deletes the link', () => {
  const links = makeDb();
  links.upsert('t1', 'T001', 'h1', null);
  links.remove('t1');
  assert.equal(links.get('t1'), null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-todo-links.db.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement**

Add to `backend/server/modules/database/schema.ts` after `QUICK_REPLIES_TABLE_SCHEMA_SQL`:

```ts
export const REEF_TODO_LINKS_TABLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS reef_todo_links (
    task_id           TEXT PRIMARY KEY NOT NULL,
    todo_id           TEXT NOT NULL,
    last_payload_hash TEXT NOT NULL,
    archive_month     TEXT,
    updated_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;
```

And inside `INIT_SCHEMA_SQL`, after `${QUICK_REPLIES_TABLE_SCHEMA_SQL}` add:

```ts
${REEF_TODO_LINKS_TABLE_SCHEMA_SQL}
```

Create `backend/server/modules/reef/reef-todo-links.db.ts`:

```ts
import type BetterSqlite3 from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';

export type ReefTodoLinkRow = {
  task_id: string;
  todo_id: string;
  last_payload_hash: string;
  archive_month: string | null;
  updated_at: string;
};

export type ReefTodoLinksDb = {
  get(taskId: string): ReefTodoLinkRow | null;
  upsert(taskId: string, todoId: string, hash: string, archiveMonth: string | null): void;
  remove(taskId: string): void;
};

/** DI factory: production uses the shared connection; tests pass an in-memory DB. */
export function createReefTodoLinksDb(connection?: BetterSqlite3.Database): ReefTodoLinksDb {
  const db = connection ?? getConnection();
  return {
    get(taskId: string): ReefTodoLinkRow | null {
      const row = db.prepare('SELECT * FROM reef_todo_links WHERE task_id = ?').get(taskId) as ReefTodoLinkRow | undefined;
      return row ?? null;
    },
    upsert(taskId: string, todoId: string, hash: string, archiveMonth: string | null): void {
      db.prepare(`
        INSERT INTO reef_todo_links (task_id, todo_id, last_payload_hash, archive_month, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(task_id) DO UPDATE SET
          todo_id = excluded.todo_id,
          last_payload_hash = excluded.last_payload_hash,
          archive_month = excluded.archive_month,
          updated_at = CURRENT_TIMESTAMP
      `).run(taskId, todoId, hash, archiveMonth);
    },
    remove(taskId: string): void {
      db.prepare('DELETE FROM reef_todo_links WHERE task_id = ?').run(taskId);
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-todo-links.db.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/database/schema.ts backend/server/modules/reef/reef-todo-links.db.ts backend/server/modules/reef/tests/reef-todo-links.db.test.ts
git commit -m "feat(reef): add reef_todo_links table and repository"
```

---

### Task 4: Sync service (`reef-todo-sync.service.ts`)

**Files:**
- Create: `backend/server/modules/reef/reef-todo-sync.service.ts`
- Test: `backend/server/modules/reef/tests/reef-todo-sync.service.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import test from 'node:test';

import type { TaskRow } from '@/shared/types.js';
import { createReefTodoSyncService } from '../reef-todo-sync.service.js';
import type { ReefClient, ReefDocMeta, ReefSession } from '../reef-client.js';
import type { ReefTodoLinksDb, ReefTodoLinkRow } from '../reef-todo-links.db.js';

function makeFakeClient(opts: { session?: ReefSession | null } = {}) {
  const docs = new Map<string, { content: string; version: number }>();
  const writes: string[] = [];
  let session: ReefSession | null = opts.session === undefined ? { user: 'alice', tgt: 'TGT' } : opts.session;
  const client: ReefClient = {
    issuer: 'https://reef.test',
    sessionPath: '/tmp/fake',
    readSession: () => session,
    saveSession: (u, t) => { session = { user: u, tgt: t }; },
    clearSession: () => { session = null; },
    readDoc: async (p: string): Promise<ReefDocMeta> => {
      const d = docs.get(p);
      return d ? { content: d.content, version: d.version } : { content: null, version: null };
    },
    writeDoc: async (p: string, text: string, baseVersion?: number | null) => {
      const cur = docs.get(p);
      if (baseVersion != null && cur && cur.version !== baseVersion) throw new Error('VERSION_CONFLICT');
      docs.set(p, { content: text, version: (cur?.version ?? 0) + 1 });
      writes.push(p);
    },
    tree: async (dir: string) => {
      const prefix = `${dir}/`;
      const entries: Array<{ name: string; path: string; type: string }> = [];
      for (const p of docs.keys()) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          entries.push({ name: p.slice(prefix.length), path: p, type: 'doc' });
        }
      }
      return entries;
    },
    login: async () => ({ status: 'ok' }),
    whoami: async () => ({ user: 'alice' }),
  };
  return { client, docs, writes };
}

function makeLinks() {
  const map = new Map<string, ReefTodoLinkRow>();
  const links: ReefTodoLinksDb = {
    get: (id) => map.get(id) ?? null,
    upsert: (taskId, todoId, hash, archiveMonth) => {
      map.set(taskId, { task_id: taskId, todo_id: todoId, last_payload_hash: hash, archive_month: archiveMonth, updated_at: '' });
    },
    remove: (id) => { map.delete(id); },
  };
  return { links, map };
}

function task(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: 't1', project_path: '/work/p', title: '修复登录', description: 'd', status: 'todo', sub_status: null,
    executor_provider: 'claude', executor_model: null, position: 1, session_id: null, source_schedule_id: null,
    permission_mode: 'default', started_at: null, completed_at: null,
    created_at: '2026-12-23T01:00:00.000Z', updated_at: '2026-12-23T01:00:00.000Z',
    ai_summary: null, verdict_reason: null, verdict_at: null, priority: 'P2', deadline: null,
    is_operator: 0, label: 'bug', remark: null, context_summary: null, context_source_session_id: null,
    context_mode: 'none', context_status: null, context_raw: null, ...overrides,
  } as TaskRow;
}

const fixedNow = () => new Date('2026-12-23T02:00:00Z'); // 10:00 Asia/Shanghai

function setup(opts: { session?: ReefSession | null } = {}) {
  const fake = makeFakeClient(opts);
  const { links, map } = makeLinks();
  const svc = createReefTodoSyncService({
    client: fake.client,
    links,
    getProjectName: () => 'Lovdex',
    now: fixedNow,
  });
  const todosPath = '/users/alice/personal-assistant/todos/todos.json';
  const readTodos = () => JSON.parse(fake.docs.get(todosPath)?.content ?? '{"todos":[]}').todos;
  const readArchive = (month: string) => JSON.parse(fake.docs.get(`/users/alice/personal-assistant/todos/archive/${month}.json`)?.content ?? '{"todos":[]}').todos;
  return { ...fake, map, svc, todosPath, readTodos, readArchive };
}

test('not logged in → no network reads or writes', async () => {
  const { svc, writes, docs } = setup({ session: null });
  await svc.syncTask(task());
  assert.equal(writes.length, 0);
  assert.equal(docs.size, 0);
});

test('first sync creates T001 in todos.json with mapped fields and saves link', async () => {
  const { svc, map, readTodos, writes } = setup();
  await svc.syncTask(task({ priority: 'P1', deadline: '2026-12-31' }));
  const todos = readTodos();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].id, 'T001');
  assert.equal(todos[0].title, 'Lovdex · 修复登录');
  assert.equal(todos[0].status, '待办');
  assert.equal(todos[0].priority, '高');
  assert.equal(todos[0].due, '2026-12-31');
  assert.equal(todos[0].tags, 'bug');
  assert.equal(todos[0].created, '2026-12-23 10:00:00');
  assert.deepEqual(todos[0].history, ['2026-12-23 10:00:00 [新建] 状态=待办']);
  assert.equal(map.get('t1')?.todo_id, 'T001');
  assert.equal(writes.length, 1);
});

test('unchanged payload does not write again', async () => {
  const { svc, writes } = setup();
  await svc.syncTask(task());
  const count = writes.length;
  await svc.syncTask(task());
  assert.equal(writes.length, count);
});

test('priority change updates the same todo and records history', async () => {
  const { svc, readTodos } = setup();
  await svc.syncTask(task());
  await svc.syncTask(task({ priority: 'P0' }));
  const todos = readTodos();
  assert.equal(todos.length, 1);
  assert.equal(todos[0].priority, '高');
  assert.match(todos[0].history.at(-1), /\[更新\] 修改了 优先级/);
});

test('done moves todo out of todos.json into archive/<month>.json', async () => {
  const { svc, readTodos, readArchive } = setup();
  await svc.syncTask(task({ status: 'in_progress', sub_status: 'running' }));
  await svc.syncTask(task({ status: 'done', sub_status: null }));
  assert.equal(readTodos().length, 0);
  const archived = readArchive('2026-12');
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, 'T001');
  assert.equal(archived[0].status, '已完成');
  assert.match(archived[0].history.at(-1), /\[状态 进行中→已完成\]/);
});

test('archived also becomes 已完成 and adds 归档 tag', async () => {
  const { svc, readArchive } = setup();
  await svc.syncTask(task({ status: 'archived' }));
  const archived = readArchive('2026-12');
  assert.equal(archived[0].status, '已完成');
  assert.equal(archived[0].tags, 'bug 归档');
});

test('reopening a done task moves it back from archive to todos.json', async () => {
  const { svc, readTodos, readArchive } = setup();
  await svc.syncTask(task({ status: 'done' }));
  await svc.syncTask(task({ status: 'todo' }));
  assert.equal(readArchive('2026-12').length, 0);
  const active = readTodos();
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'T001');
  assert.equal(active[0].status, '待办');
  assert.match(active[0].history.at(-1), /\[状态 已完成→待办\]/);
});

test('next id accounts for archived todos (T002 after archived T001)', async () => {
  const { svc, readTodos } = setup();
  await svc.syncTask(task({ task_id: 't1', status: 'done' }));
  await svc.syncTask(task({ task_id: 't2', title: '新任务' }));
  const active = readTodos();
  assert.equal(active[0].id, 'T002');
});

test('concurrent syncs are serialized (second sees first write, no lost update)', async () => {
  const { svc, readTodos } = setup();
  await Promise.all([
    svc.syncTask(task({ task_id: 't1', title: 'A' })),
    svc.syncTask(task({ task_id: 't2', title: 'B' })),
  ]);
  const active = readTodos();
  assert.equal(active.length, 2);
  assert.deepEqual(active.map((t: any) => t.id).sort(), ['T001', 'T002']);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-todo-sync.service.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement**

`backend/server/modules/reef/reef-todo-sync.service.ts`:

```ts
import { createHash } from 'node:crypto';

import type { TaskRow } from '@/shared/types.js';
import type { ReefClient } from './reef-client.js';
import type { ReefTodoLinksDb } from './reef-todo-links.db.js';
import { mapTaskToTodo, type MappedTodo, type ReefTodo, type ReefTodoStatus } from './task-to-todo.js';

const TODO_STATUSES: readonly ReefTodoStatus[] = ['待办', '进行中', '阻塞', '已完成', '已取消'];

export type ReefTodoSyncDeps = {
  client: Pick<ReefClient, 'readSession' | 'readDoc' | 'writeDoc' | 'tree'>;
  links: ReefTodoLinksDb;
  getProjectName: (projectPath: string) => string;
  now?: () => Date;
  basePath?: string;
};

export type ReefTodoSyncService = {
  syncTask(task: TaskRow): Promise<void>;
};

type TodosDoc = { todos: ReefTodo[]; version: number | null };

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function formatShanghai(date: Date): string {
  return new Date(date.getTime() + SHANGHAI_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function nextTodoId(ids: string[]): string {
  let max = 0;
  for (const id of ids) {
    const m = /^T(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `T${String(max + 1).padStart(3, '0')}`;
}

function fieldNames(): Record<string, string> {
  return { title: '标题', status: '状态', priority: '优先级', due: '截止', tags: '标签', detail: '详情' };
}

/** Mirrors assistant.py todo-update: mutates the item, appends history, returns whether anything changed. */
function applyTodoUpdate(item: ReefTodo, mapped: MappedTodo, ts: string): boolean {
  const notes: string[] = [];
  const changed: string[] = [];
  if (item.status !== mapped.status) notes.push(`[状态 ${item.status}→${mapped.status}]`);
  for (const key of ['title', 'priority', 'due', 'tags', 'detail'] as const) {
    if (item[key] !== mapped[key]) {
      changed.push(fieldNames()[key]);
      item[key] = mapped[key];
    }
  }
  if (item.status !== mapped.status) {
    item.status = mapped.status;
    changed.push('状态');
  }
  if (!notes.length && !changed.length) return false;
  if (!notes.length) notes.push(`[更新] 修改了 ${changed.join('、')}`);
  item.updated = ts;
  item.history.push(`${ts} ${notes.join(' ')}`);
  return true;
}

function buildNewTodo(id: string, mapped: MappedTodo, ts: string): ReefTodo {
  return {
    id,
    title: mapped.title,
    status: mapped.status,
    priority: mapped.priority,
    due: mapped.due,
    tags: mapped.tags,
    created: ts,
    updated: ts,
    detail: mapped.detail,
    history: [`${ts} [新建] 状态=${mapped.status}`],
  };
}

export function createReefTodoSyncService(deps: ReefTodoSyncDeps): ReefTodoSyncService {
  const now = deps.now ?? (() => new Date());
  let queue: Promise<void> = Promise.resolve();

  function enqueue(fn: () => Promise<void>): Promise<void> {
    const run = queue.then(fn, fn).catch((err) => {
      console.warn('[reef-sync] 同步任务到 reef 失败', err instanceof Error ? err.message : err);
    });
    queue = run;
    return run;
  }

  function baseFor(user: string): string {
    const base = deps.basePath ?? process.env.ASSISTANT_REEF_BASE ?? `/users/${user}/personal-assistant`;
    return base.replace(/\/+$/, '');
  }

  async function readTodosDoc(docPath: string): Promise<TodosDoc> {
    const { content, version } = await deps.client.readDoc(docPath);
    if (content == null) return { todos: [], version };
    let data: any;
    try {
      data = JSON.parse(content);
    } catch {
      throw new Error(`${docPath} 解析失败`);
    }
    if (!data || !Array.isArray(data.todos)) throw new Error(`${docPath} 格式异常：应包含 todos 数组`);
    return { todos: data.todos as ReefTodo[], version };
  }

  async function writeTodosDoc(
    docPath: string,
    todos: ReefTodo[],
    version: number | null,
    ts: string,
    month?: string,
  ): Promise<void> {
    const doc: Record<string, unknown> = { schema: 1 };
    if (month) doc.month = month;
    doc.updated_at = ts;
    doc.todos = todos;
    await deps.client.writeDoc(docPath, JSON.stringify(doc, null, 2) + '\n', version);
  }

  async function collectArchiveIds(archiveDir: string): Promise<string[]> {
    let entries: Array<{ name: string; path: string; type: string }> = [];
    try {
      entries = await deps.client.tree(archiveDir);
    } catch {
      return [];
    }
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.type !== 'doc' || !entry.name.endsWith('.json')) continue;
      const docPath = entry.path || `${archiveDir}/${entry.name}`;
      try {
        const doc = await readTodosDoc(docPath);
        for (const t of doc.todos) ids.push(t.id);
      } catch {
        // a broken archive file must not block id allocation
      }
    }
    return ids;
  }

  async function upsertArchive(archiveDir: string, month: string, item: ReefTodo, ts: string): Promise<void> {
    const archivePath = `${archiveDir}/${month}.json`;
    const doc = await readTodosDoc(archivePath);
    const idx = doc.todos.findIndex((t) => t.id === item.id);
    if (idx >= 0) doc.todos[idx] = item;
    else doc.todos.push(item);
    await writeTodosDoc(archivePath, doc.todos, doc.version, ts, month);
  }

  async function syncTaskNow(task: TaskRow): Promise<void> {
    const session = deps.client.readSession();
    if (!session?.tgt || !session.user) return;
    const base = baseFor(session.user);
    const todosPath = `${base}/todos/todos.json`;
    const archiveDir = `${base}/todos/archive`;

    const mapped = mapTaskToTodo(task, deps.getProjectName(task.project_path));
    if (!TODO_STATUSES.includes(mapped.status)) return;
    const hash = sha256(JSON.stringify(mapped));
    const link = deps.links.get(task.task_id);
    if (link && link.last_payload_hash === hash) return;

    const ts = formatShanghai(now());
    const month = ts.slice(0, 7);
    const isCompleted = mapped.status === '已完成' || mapped.status === '已取消';
    const activeDoc = await readTodosDoc(todosPath);

    if (isCompleted) {
      const todoId = link?.todo_id ?? null;
      const activeIdx = todoId ? activeDoc.todos.findIndex((t) => t.id === todoId) : -1;
      if (activeIdx >= 0) {
        const item = activeDoc.todos[activeIdx];
        applyTodoUpdate(item, mapped, ts);
        activeDoc.todos.splice(activeIdx, 1);
        // Archive first, then remove from active: a retry after a partial failure
        // finds the item still active and upserts the archive entry by id.
        await upsertArchive(archiveDir, month, item, ts);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        deps.links.upsert(task.task_id, item.id, hash, month);
        return;
      }
      const targetMonth = link?.archive_month || month;
      const archivePath = `${archiveDir}/${targetMonth}.json`;
      const archiveDoc = await readTodosDoc(archivePath);
      const archivedIdx = todoId ? archiveDoc.todos.findIndex((t) => t.id === todoId) : -1;
      if (archivedIdx >= 0) {
        const item = archiveDoc.todos[archivedIdx];
        applyTodoUpdate(item, mapped, ts);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, targetMonth);
        deps.links.upsert(task.task_id, item.id, hash, targetMonth);
        return;
      }
      const ids = [
        ...activeDoc.todos.map((t) => t.id),
        ...(await collectArchiveIds(archiveDir)),
      ];
      const item = buildNewTodo(nextTodoId(ids), mapped, ts);
      if (targetMonth === month) {
        archiveDoc.todos.push(item);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, month);
      } else {
        await upsertArchive(archiveDir, month, item, ts);
      }
      deps.links.upsert(task.task_id, item.id, hash, month);
      return;
    }

    // Not completed: if it was archived before, move it back to todos.json.
    if (link?.archive_month) {
      const archivePath = `${archiveDir}/${link.archive_month}.json`;
      const archiveDoc = await readTodosDoc(archivePath);
      const archivedIdx = archiveDoc.todos.findIndex((t) => t.id === link.todo_id);
      if (archivedIdx >= 0) {
        const item = archiveDoc.todos[archivedIdx];
        applyTodoUpdate(item, mapped, ts);
        const activeIdx = activeDoc.todos.findIndex((t) => t.id === item.id);
        if (activeIdx >= 0) activeDoc.todos[activeIdx] = item;
        else activeDoc.todos.push(item);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        archiveDoc.todos.splice(archivedIdx, 1);
        await writeTodosDoc(archivePath, archiveDoc.todos, archiveDoc.version, ts, link.archive_month);
        deps.links.upsert(task.task_id, item.id, hash, null);
        return;
      }
    }

    if (link) {
      const idx = activeDoc.todos.findIndex((t) => t.id === link.todo_id);
      if (idx >= 0) {
        const item = activeDoc.todos[idx];
        applyTodoUpdate(item, mapped, ts);
        await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
        deps.links.upsert(task.task_id, link.todo_id, hash, null);
        return;
      }
    }

    const ids = [
      ...activeDoc.todos.map((t) => t.id),
      ...(await collectArchiveIds(archiveDir, ts)),
    ];
    const item = buildNewTodo(nextTodoId(ids), mapped, ts);
    activeDoc.todos.push(item);
    await writeTodosDoc(todosPath, activeDoc.todos, activeDoc.version, ts);
    deps.links.upsert(task.task_id, item.id, hash, null);
  }

  async function syncWithRetry(task: TaskRow): Promise<void> {
    try {
      await syncTaskNow(task);
    } catch {
      // Version conflict / transient read-write race: re-read and try once more.
      await syncTaskNow(task);
    }
  }

  return {
    syncTask(task: TaskRow): Promise<void> {
      return enqueue(() => syncWithRetry(task));
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef-todo-sync.service.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/reef/reef-todo-sync.service.ts backend/server/modules/reef/tests/reef-todo-sync.service.test.ts
git commit -m "feat(reef): sync Lovdex tasks into REEF todos with monthly archive"
```

---

### Task 5: `onTaskUpserted` hook in `tasks.service`

**Files:**
- Modify: `backend/server/modules/tasks/services/tasks.service.ts` (opts type around line 214, `emit()` around line 320)
- Test: `backend/server/modules/tasks/tests/tasks.service.reef-hook.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { tasksDb } from '@/modules/database/repositories/tasks.db.js';
import type { TaskRow } from '@/shared/types.js';
import { createTasksService } from '../services/tasks.service.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'task-reef-hook-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try {
    await runTest();
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test('onTaskUpserted fires on create, status change and update', async () => {
  await withIsolatedDatabase(async () => {
    projectsDb.createProjectPath('/tmp/hook-repo');
    const seen: Array<{ id: string; status: string; priority: string }> = [];
    const svc = createTasksService(tasksDb, {
      broadcast: () => {},
      onTaskUpserted: (task: TaskRow) => seen.push({ id: task.task_id, status: task.status, priority: task.priority }),
    });
    const created = await svc.createTask({ title: 't', projectPath: '/tmp/hook-repo', executorProvider: 'claude' });
    svc.applyStatusChange(created.task_id, 'in_progress', 'user');
    await svc.updateTask(created.task_id, { priority: 'P0' });
    assert.equal(seen.length, 3);
    assert.equal(seen[0].status, 'todo');
    assert.equal(seen[1].status, 'in_progress');
    assert.equal(seen[2].priority, 'P0');
  });
});

test('a throwing onTaskUpserted hook does not break task creation', async () => {
  await withIsolatedDatabase(async () => {
    projectsDb.createProjectPath('/tmp/hook-repo2');
    const svc = createTasksService(tasksDb, {
      broadcast: () => {},
      onTaskUpserted: () => { throw new Error('boom'); },
    });
    const created = await svc.createTask({ title: 't', projectPath: '/tmp/hook-repo2', executorProvider: 'claude' });
    assert.equal(created.status, 'todo');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/tasks/tests/tasks.service.reef-hook.test.ts`
Expected: FAIL — `onTaskUpserted` is not a known option / never called.

- [ ] **Step 3: Implement**

In `backend/server/modules/tasks/services/tasks.service.ts`:

1. In the `opts` type, right after `onContextSourceProvided?: ...;` add:

```ts
    /**
     * Fired for every `task_upserted` broadcast (create, field update, status
     * change, verdict, title write-back, archive). Fire-and-forget: wrapped in
     * try/catch so a listener failure can never break a task mutation. Used by
     * the REEF todo mirror.
     */
    onTaskUpserted?: (task: TaskRow, actor: 'user' | 'engine') => void;
```

2. Replace `emit()` body with:

```ts
  function emit(event: TaskEventInput): void {
    const timestamp = new Date().toISOString();
    if (event.kind === 'task_upserted') {
      opts.broadcast({ ...event, task: decorate(event.task), timestamp });
      try {
        opts.onTaskUpserted?.(event.task, event.actor);
      } catch (err) {
        console.warn('[tasks] onTaskUpserted hook failed', err instanceof Error ? err.message : err);
      }
    } else {
      opts.broadcast({ ...event, timestamp });
    }
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/tasks/tests/tasks.service.reef-hook.test.ts`
Expected: PASS. Also re-run existing `tasks.service.test.ts` to confirm no regression.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/tasks/services/tasks.service.ts backend/server/modules/tasks/tests/tasks.service.reef-hook.test.ts
git commit -m "feat(tasks): add onTaskUpserted hook for task change listeners"
```

---

### Task 6: REEF HTTP routes (`reef.routes.ts`)

**Files:**
- Create: `backend/server/modules/reef/reef.routes.ts`
- Test: `backend/server/modules/reef/tests/reef.routes.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import express from 'express';

import { AppError } from '@/shared/utils.js';
import { buildReefRouter } from '../reef.routes.js';
import type { ReefClient, ReefSession } from '../reef-client.js';

function makeClient(opts: { session?: ReefSession | null; need2fa?: boolean; whoamiFails?: boolean } = {}) {
  let session: ReefSession | null = opts.session ?? null;
  const client: ReefClient = {
    issuer: 'https://reef.test',
    sessionPath: '/tmp/x',
    readSession: () => session,
    saveSession: (u, t) => { session = { user: u, tgt: t }; },
    clearSession: () => { session = null; },
    readDoc: async () => ({ content: null, version: null }),
    writeDoc: async () => {},
    tree: async () => [],
    login: async (input) => {
      if (opts.need2fa && !input.code) return { status: 'need_2fa', challengeId: 'ch-1' };
      session = { user: input.user, tgt: 'TGT' };
      return { status: 'ok' };
    },
    whoami: async () => {
      if (opts.whoamiFails) throw new Error('expired');
      return { user: session?.user };
    },
  };
  return client;
}

function listen(t: TestContext, client: ReefClient) {
  const app = express();
  app.use(express.json());
  app.use('/api/reef', buildReefRouter({ client }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      return res.status(err.statusCode).json({ success: false, error: { code: err.code, message: err.message } });
    }
    return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'internal' } });
  });
  const server = app.listen(0);
  t.after(() => server.close());
  return (server.address() as { port: number }).port;
}

test('GET /status returns loggedIn false without session', async (t) => {
  const port = listen(t, makeClient());
  const res = await fetch(`http://127.0.0.1:${port}/api/reef/status`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { loggedIn: false, user: null });
});

test('GET /status returns loggedIn true with valid whoami', async (t) => {
  const port = listen(t, makeClient({ session: { user: 'alice', tgt: 'TGT' } }));
  const body = await (await fetch(`http://127.0.0.1:${port}/api/reef/status`)).json();
  assert.equal(body.loggedIn, true);
  assert.equal(body.user, 'alice');
});

test('GET /status reports loggedIn false when whoami fails', async (t) => {
  const port = listen(t, makeClient({ session: { user: 'alice', tgt: 'TGT' }, whoamiFails: true }));
  const body = await (await fetch(`http://127.0.0.1:${port}/api/reef/status`)).json();
  assert.equal(body.loggedIn, false);
});

test('POST /login rejects missing credentials with 400', async (t) => {
  const port = listen(t, makeClient());
  const res = await fetch(`http://127.0.0.1:${port}/api/reef/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice' }),
  });
  assert.equal(res.status, 400);
});

test('POST /login returns need2fa then verify completes', async (t) => {
  const port = listen(t, makeClient({ need2fa: true }));
  const first = await (await fetch(`http://127.0.0.1:${port}/api/reef/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'alice', password: 'pw' }),
  })).json();
  assert.deepEqual(first, { need2fa: true, challengeId: 'ch-1', user: 'alice' });
  const second = await (await fetch(`http://127.0.0.1:${port}/api/reef/login/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: 'alice', password: 'pw', challengeId: 'ch-1', code: '123456' }),
  })).json();
  assert.deepEqual(second, { need2fa: false, user: 'alice' });
});

test('POST /logout clears the session', async (t) => {
  const client = makeClient({ session: { user: 'alice', tgt: 'TGT' } });
  const port = listen(t, client);
  const res = await fetch(`http://127.0.0.1:${port}/api/reef/logout`, { method: 'POST' });
  assert.deepEqual(await res.json(), { loggedIn: false });
  assert.equal(client.readSession(), null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef.routes.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement**

`backend/server/modules/reef/reef.routes.ts`:

```ts
import { Router } from 'express';

import { AppError, asyncHandler } from '@/shared/utils.js';
import type { ReefClient } from './reef-client.js';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function buildReefRouter(deps: { client: ReefClient }) {
  const router = Router();

  router.get('/status', asyncHandler(async (_req, res) => {
    const session = deps.client.readSession();
    if (!session?.tgt) {
      res.json({ loggedIn: false, user: null });
      return;
    }
    try {
      const identity = await deps.client.whoami();
      res.json({ loggedIn: true, user: session.user, identity });
    } catch (err) {
      res.json({ loggedIn: false, user: session.user, error: errorMessage(err) });
    }
  }));

  router.post('/login', asyncHandler(async (req, res) => {
    const user = typeof req.body?.user === 'string' ? req.body.user.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!user || !password) {
      throw new AppError('用户名和密码不能为空', { code: 'REEF_INVALID_INPUT', statusCode: 400 });
    }
    try {
      const result = await deps.client.login({ user, password });
      if (result.status === 'need_2fa') {
        res.json({ need2fa: true, challengeId: result.challengeId, user });
        return;
      }
      res.json({ need2fa: false, user });
    } catch (err) {
      throw new AppError(`reef 登录失败：${errorMessage(err)}`, { code: 'REEF_LOGIN_FAILED', statusCode: 400 });
    }
  }));

  router.post('/login/verify', asyncHandler(async (req, res) => {
    const user = typeof req.body?.user === 'string' ? req.body.user.trim() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!user || !password || !challengeId || !code) {
      throw new AppError('用户名、密码、challengeId 和验证码均不能为空', { code: 'REEF_INVALID_INPUT', statusCode: 400 });
    }
    try {
      const result = await deps.client.login({ user, password, challengeId, code });
      if (result.status === 'need_2fa') {
        res.json({ need2fa: true, challengeId: result.challengeId, user });
        return;
      }
      res.json({ need2fa: false, user });
    } catch (err) {
      throw new AppError(`reef 验证失败：${errorMessage(err)}`, { code: 'REEF_LOGIN_FAILED', statusCode: 400 });
    }
  }));

  router.post('/logout', asyncHandler(async (_req, res) => {
    deps.client.clearSession();
    res.json({ loggedIn: false });
  }));

  return router;
}

export default buildReefRouter;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/reef/tests/reef.routes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/server/modules/reef/reef.routes.ts backend/server/modules/reef/tests/reef.routes.test.ts
git commit -m "feat(reef): add /api/reef status/login/logout routes"
```

---

### Task 7: Wire module in `server/index.js` + module index

**Files:**
- Create: `backend/server/modules/reef/index.ts`
- Modify: `backend/server/index.js` (imports ~line 73, `let reefTodoSync` near line 546, `createTasksService` opts ~line 557, route registration near `/api/operator/settings` ~line 827, `startServer()` after `initializeDatabase()` ~line 2433)

- [ ] **Step 1: Create `backend/server/modules/reef/index.ts`**

```ts
export { createReefClient, ReefError, DEFAULT_REEF_ISSUER } from './reef-client.js';
export type {
  ReefClient,
  ReefClientOptions,
  ReefDocMeta,
  ReefLoginInput,
  ReefLoginResult,
  ReefSession,
} from './reef-client.js';
export { createReefTodoLinksDb } from './reef-todo-links.db.js';
export type { ReefTodoLinkRow, ReefTodoLinksDb } from './reef-todo-links.db.js';
export { createReefTodoSyncService } from './reef-todo-sync.service.js';
export type { ReefTodoSyncDeps, ReefTodoSyncService } from './reef-todo-sync.service.js';
export { buildReefRouter } from './reef.routes.js';
export { mapTaskPriority, mapTaskStatus, mapTaskToTodo } from './task-to-todo.js';
export type { MappedTodo, ReefTodo, ReefTodoPriority, ReefTodoStatus } from './task-to-todo.js';
```

- [ ] **Step 2: Modify `backend/server/index.js`**

Imports (next to the notifications import block):

```js
import {
    createReefClient,
    createReefTodoLinksDb,
    createReefTodoSyncService,
    buildReefRouter,
} from './modules/reef/index.js';
```

Near `let notificationsService;` (module top) add:

```js
// REEF 任务镜像：同样要等 initializeDatabase() 建完 reef_todo_links 表后再实例化
// （startServer 里赋值）。onTaskUpserted 回调在调用时才读这个变量，所以模块顶层
// 的 createTasksService 可以先接线。
let reefTodoSync;
const reefClient = createReefClient();
```

In `createTasksService(tasksDb, { ... })` options (sibling of `onContextSourceProvided`):

```js
    // 任务任何 upsert（创建/改字段/状态变化/判定/归档）都镜像到 REEF 待办；
    // 未登录 REEF 时 syncTask 内部直接 no-op，绝不影响任务本身。
    onTaskUpserted: (task) => {
        if (!reefTodoSync) return;
        void reefTodoSync.syncTask(task);
    },
```

Route registration next to `/api/operator/settings`:

```js
// REEF 登录与状态（设置页 REEF Tab 使用）
app.use('/api/reef', authenticateToken, buildReefRouter({ client: reefClient }));
```

In `startServer()` right after `await initializeDatabase();` (before/after notifications setup — needs `projectsDb` only):

```js
        // REEF 待办镜像服务：reef_todo_links 表刚由 initializeDatabase() 建好。
        reefTodoSync = createReefTodoSyncService({
            client: reefClient,
            links: createReefTodoLinksDb(),
            getProjectName: (projectPath) => {
                const row = projectsDb.getProjectPath(projectPath);
                const custom = row?.custom_project_name?.trim();
                if (custom) return custom;
                return path.posix.basename(String(projectPath).replace(/\\/g, '/'));
            },
        });
```

- [ ] **Step 3: Smoke-check imports/typecheck**

Run: `cd backend && npx tsc --noEmit -p server/tsconfig.json 2>&1 | grep -E "modules/reef|index\.js" | head -20`
Expected: no errors from the new files (pre-existing baseline errors elsewhere are acceptable).

- [ ] **Step 4: Commit**

```bash
git add backend/server/modules/reef/index.ts backend/server/index.js
git commit -m "feat(reef): wire REEF todo sync and routes into server"
```

---

### Task 8: Frontend — API client + REEF settings tab

**Files:**
- Modify: `web/src/utils/api.js` (add `reef` namespace near `notifications`)
- Modify: `web/src/components/settings/settingsTabs.ts`
- Modify: `web/src/components/settings/settingsTabs.test.ts`
- Modify: `web/src/components/settings/SettingsPage.tsx`
- Create: `web/src/components/settings/ReefSettingsSection.tsx`

- [ ] **Step 1: Update the failing test first**

In `web/src/components/settings/settingsTabs.test.ts`:
- In `resolveSettingsTab maps known tab keys` add `assert.equal(resolveSettingsTab('reef'), 'reef');`
- In `SETTINGS_TABS lists the tabs in order` change the expected array to:
  `['providers', 'operator', 'skills', 'remote-hosts', 'database', 'account', 'reef']`

Run: `cd web && npx tsx --test src/components/settings/settingsTabs.test.ts`
Expected: FAIL.

- [ ] **Step 2: Implement**

`web/src/components/settings/settingsTabs.ts`:
- add `'reef'` to `SettingsTab` union
- append `{ key: 'reef', label: 'REEF' }` to `SETTINGS_TABS`

`web/src/utils/api.js` add after `notifications: { ... },`:

```js
  // REEF 待办同步登录（设置页 REEF Tab）。密码只在请求体里一次性传递，不落本地存储。
  reef: {
    status: () => authenticatedFetch('/api/reef/status'),
    login: (user, password) =>
      authenticatedFetch('/api/reef/login', {
        method: 'POST',
        body: JSON.stringify({ user, password }),
      }),
    loginVerify: (user, password, challengeId, code) =>
      authenticatedFetch('/api/reef/login/verify', {
        method: 'POST',
        body: JSON.stringify({ user, password, challengeId, code }),
      }),
    logout: () => authenticatedFetch('/api/reef/logout', { method: 'POST' }),
  },
```

`web/src/components/settings/ReefSettingsSection.tsx`:

```tsx
import { useCallback, useEffect, useState, type FormEvent } from 'react';

import { Button, Input } from '../../shared/view/ui';
import { api } from '../../utils/api';

type ReefStatus = {
  loggedIn: boolean;
  user: string | null;
  identity?: unknown;
  error?: string;
};

type LoginResponse = {
  need2fa: boolean;
  challengeId?: string;
  user?: string;
};

async function readJson<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (body as { error?: { message?: string } })?.error?.message;
    throw new Error(message || `status ${res.status}`);
  }
  return body as T;
}

/**
 * 设置页「REEF」Tab：显示 REEF 登录状态，支持域账号+密码登录（含 2FA 验证码）
 * 与退出登录。登录后 Lovdex 任务的创建/变更/完成会自动镜像到 REEF 待办；
 * 未登录时同步静默跳过，不影响 Lovdex 本身。
 */
export function ReefSettingsSection() {
  const [status, setStatus] = useState<ReefStatus | null>(null);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.reef.status();
      setStatus(await readJson<ReefStatus>(res));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user.trim() || !password) {
      setError('请输入域账号和密码');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.reef.login(user.trim(), password);
      const body = await readJson<LoginResponse>(res);
      if (body.need2fa) {
        setChallengeId(body.challengeId || '');
        setCode('');
      } else {
        setPassword('');
        setChallengeId('');
        await load();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const submitVerify = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!code.trim()) {
      setError('请输入 6 位验证码');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.reef.loginVerify(user.trim(), password, challengeId, code.trim());
      const body = await readJson<LoginResponse>(res);
      if (body.need2fa) {
        setChallengeId(body.challengeId || challengeId);
        setError('验证码未通过，请重试');
      } else {
        setPassword('');
        setChallengeId('');
        setCode('');
        await load();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.reef.logout();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <h2 className="mb-1 text-sm font-semibold text-foreground">REEF 待办同步</h2>
      <p className="mb-3 text-xs text-muted-foreground">
        登录 REEF 后，Lovdex 任务的创建、变更与完成会自动同步到 REEF 个人待办清单；未登录时不写入，Lovdex 功能不受影响。
      </p>
      {!status ? (
        <div className="py-2 text-sm text-muted-foreground">{error ?? '加载中…'}</div>
      ) : status.loggedIn ? (
        <div className="space-y-2">
          <div className="text-sm text-foreground">已登录：{status.user}</div>
          {error ? <div className="text-sm text-destructive">{error}</div> : null}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void logout()}>
            退出登录
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {status.user && !challengeId ? (
            <div className="text-sm text-muted-foreground">
              会话已过期（{status.user}）：{status.error ?? '请重新登录'}
            </div>
          ) : null}
          {challengeId ? (
            <form className="space-y-2" onSubmit={(e) => void submitVerify(e)}>
              <p className="text-sm text-muted-foreground">需要二次验证：请输入 6 位验证码</p>
              <Input
                placeholder="验证码"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoComplete="one-time-code"
              />
              <div className="flex items-center gap-2">
                <Button size="sm" type="submit" disabled={busy}>验证</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setChallengeId(''); setCode(''); }}>
                  返回
                </Button>
              </div>
            </form>
          ) : (
            <form className="space-y-2" onSubmit={(e) => void submitLogin(e)}>
              <Input
                placeholder="域账号（不带 @ 域名）"
                value={user}
                onChange={(e) => setUser(e.target.value)}
                autoComplete="username"
              />
              <Input
                type="password"
                placeholder="密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
              <Button size="sm" type="submit" disabled={busy}>登录 REEF</Button>
            </form>
          )}
          {error ? <div className="text-sm text-destructive">{error}</div> : null}
        </div>
      )}
    </section>
  );
}
```

`web/src/components/settings/SettingsPage.tsx`:
- import `{ ReefSettingsSection } from './ReefSettingsSection';`
- render `{activeTab === 'reef' && <ReefSettingsSection />}` in the content area.

- [ ] **Step 3: Run frontend test + typecheck**

Run: `cd web && npx tsx --test src/components/settings/settingsTabs.test.ts && npm run typecheck`
Expected: PASS, typecheck clean.

- [ ] **Step 4: Commit**

```bash
git add web/src/utils/api.js web/src/components/settings/settingsTabs.ts web/src/components/settings/settingsTabs.test.ts web/src/components/settings/SettingsPage.tsx web/src/components/settings/ReefSettingsSection.tsx
git commit -m "feat(settings): add REEF login tab"
```

---

### Task 9: Final verification

- [ ] **Step 1: Run all new backend tests**

```bash
cd backend && npx tsx --tsconfig server/tsconfig.json --test \
  server/modules/reef/tests/reef-client.test.ts \
  server/modules/reef/tests/task-to-todo.test.ts \
  server/modules/reef/tests/reef-todo-links.db.test.ts \
  server/modules/reef/tests/reef-todo-sync.service.test.ts \
  server/modules/reef/tests/reef.routes.test.ts \
  server/modules/tasks/tests/tasks.service.reef-hook.test.ts
```

- [ ] **Step 2: Run existing related tests**

```bash
cd backend && npx tsx --tsconfig server/tsconfig.json --test server/modules/tasks/tests/tasks.service.test.ts server/modules/tasks/tests/tasks.service.status.test.ts
cd web && npx tsx --test src/components/settings/settingsTabs.test.ts
```

- [ ] **Step 3: Backend lint/typecheck delta**

```bash
cd backend && npm run typecheck 2>&1 | grep -E "modules/reef|tasks\.service\.ts|index\.js" || echo "no new errors in touched files"
cd backend && npx eslint server/modules/reef server/modules/tasks/services/tasks.service.ts
```

- [ ] **Step 4: Update spec note about progress**

Edit `docs/superpowers/specs/2026-12-23-lovdex-task-to-reef-todo-design.md` section 3 bullet:
`- 状态变化时在 progress 里带一句进展...` → replace with
`- 不传 progress：skill 的 todo-update 自身会在 history 里记录状态/优先级/标题/截止/标签变化；Lovdex 同步时按同样规则追加 history。`

Commit the spec tweak together with nothing else:

```bash
git add docs/superpowers/specs/2026-12-23-lovdex-task-to-reef-todo-design.md
git commit -m "docs(spec): note REEF sync relies on todo-update history, no progress arg"
```
