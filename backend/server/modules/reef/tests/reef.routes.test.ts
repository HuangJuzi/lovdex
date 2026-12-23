import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '@/shared/utils.js';
import { buildReefRouter } from '../reef.routes.js';
import type { ReefClient, ReefSession } from '../reef-client.js';

function makeClient(opts: { session?: ReefSession | null; need2fa?: boolean; whoamiFails?: boolean } = {}) {
  let session: ReefSession | null = opts.session ?? null;
  const client: ReefClient = {
    issuer: 'https://reef.test',
    sessionPath: '/tmp/x',
    readSession: () => session,
    saveSession: (u, t) => {
      session = { user: u, tgt: t };
    },
    clearSession: () => {
      session = null;
    },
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

/**
 * In-process router invocation: this environment cannot bind TCP listeners
 * (ephemeral port range exhausted), so call the route handler directly with a
 * minimal req/res and translate `next(err)` like the app-level error handler.
 */
async function invoke(
  client: ReefClient,
  method: 'get' | 'post',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  type Handler = (req: unknown, res: unknown, next: (err?: unknown) => void) => void;
  const router = buildReefRouter({ client }) as unknown as {
    stack: Array<{ route?: { methods: Record<string, boolean>; path: string; stack: Array<{ handle: Handler }> } }>;
  };
  const layer = router.stack.find((l) => l.route && l.route.methods[method] && l.route.path === path);
  assert.ok(layer?.route, `route ${method.toUpperCase()} ${path} not registered`);
  const req: Record<string, unknown> = {
    method: method.toUpperCase(),
    url: path,
    body,
    headers: {},
    query: {},
    params: {},
  };
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(b: unknown) {
      res.body = b;
      resolveDone();
      return res;
    },
    setHeader() {},
    end() {
      resolveDone();
    },
  };
  const next = (err?: unknown) => {
    if (err instanceof AppError) {
      res.statusCode = err.statusCode;
      res.body = { success: false, error: { code: err.code, message: err.message } };
    } else if (err) {
      res.statusCode = 500;
      res.body = { success: false, error: { code: 'INTERNAL_ERROR', message: 'internal' } };
    }
    resolveDone();
  };
  layer.route.stack[0].handle(req, res, next);
  await done;
  return { status: res.statusCode, body: res.body };
}

test('GET /status returns loggedIn false without session', async () => {
  const res = await invoke(makeClient(), 'get', '/status');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { loggedIn: false, user: null });
});

test('GET /status returns loggedIn true with valid whoami', async () => {
  const res = await invoke(makeClient({ session: { user: 'alice', tgt: 'TGT' } }), 'get', '/status');
  const body = res.body as { loggedIn: boolean; user: string };
  assert.equal(body.loggedIn, true);
  assert.equal(body.user, 'alice');
});

test('GET /status reports loggedIn false when whoami fails', async () => {
  const res = await invoke(makeClient({ session: { user: 'alice', tgt: 'TGT' }, whoamiFails: true }), 'get', '/status');
  assert.equal((res.body as { loggedIn: boolean }).loggedIn, false);
});

test('POST /login rejects missing credentials with 400', async () => {
  const res = await invoke(makeClient(), 'post', '/login', { user: 'alice' });
  assert.equal(res.status, 400);
});

test('POST /login returns need2fa then verify completes', async () => {
  const client = makeClient({ need2fa: true });
  const first = await invoke(client, 'post', '/login', { user: 'alice', password: 'pw' });
  assert.deepEqual(first.body, { need2fa: true, challengeId: 'ch-1', user: 'alice' });
  const second = await invoke(client, 'post', '/login/verify', {
    user: 'alice',
    password: 'pw',
    challengeId: 'ch-1',
    code: '123456',
  });
  assert.deepEqual(second.body, { need2fa: false, user: 'alice' });
});

test('POST /logout clears the session', async () => {
  const client = makeClient({ session: { user: 'alice', tgt: 'TGT' } });
  const res = await invoke(client, 'post', '/logout');
  assert.deepEqual(res.body, { loggedIn: false });
  assert.equal(client.readSession(), null);
});
