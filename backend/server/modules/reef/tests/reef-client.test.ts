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
  const uploads = new Map<string, string>();
  const pendingPuts = new Map<string, string>();
  let seq = 0;
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.endsWith('/mcp/rpc')) {
      const body = JSON.parse(String(init?.body));
      const name = body.params?.name;
      const args = body.params?.arguments ?? {};
      const ok = (value: unknown) =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ text: typeof value === 'string' ? value : JSON.stringify(value) }] },
          }),
          { status: 200 },
        );
      const err = (text: string) =>
        new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ text }] } }),
          { status: 200 },
        );
      if (name === 'apiafile.docs.download') {
        const doc = docs.get(args.path);
        if (!doc) return err('文档不存在');
        return ok({
          url: `https://files.test/${encodeURIComponent(args.path)}`,
          version: doc.version,
          content_sha256: sha(doc.content),
        });
      }
      if (name === 'apiafile.docs.upload_begin') {
        const cur = docs.get(args.path);
        if (args.base_version != null && cur && cur.version !== args.base_version) return err('VERSION_CONFLICT');
        if (cur && cur.content === '') return ok({ mode: 'instant' });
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
    reef.docs.set('/x.json', { content: 'real', version: 1 });
    const orig = reef.fakeFetch;
    const tamperingFetch = (async (url: string, init?: RequestInit) => {
      const res = await orig(url as never, init);
      if (String(url).includes('/mcp/rpc')) {
        const body = JSON.parse(String(init?.body));
        if (body.params?.name === 'apiafile.docs.download') {
          const json = (await res.json()) as {
            result: { content: Array<{ text: string }> };
          };
          const payload = JSON.parse(json.result.content[0].text);
          payload.content_sha256 = sha('other');
          json.result.content[0].text = JSON.stringify(payload);
          return new Response(JSON.stringify(json), { status: 200 });
        }
      }
      return res;
    }) as unknown as typeof fetch;
    const c2 = createReefClient({
      issuer: 'https://reef.test',
      sessionPath: path.join(dir, 's.json'),
      fetch: tamperingFetch,
    });
    c2.saveSession('alice', 'TGT-1');
    await assert.rejects(c2.readDoc('/x.json'), /校验失败/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
