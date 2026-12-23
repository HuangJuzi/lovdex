#!/usr/bin/env node
// Load environment variables before other imports execute
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import crypto from 'node:crypto';
import { createHash, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import express from 'express';
import cors from 'cors';
import mime from 'mime-types';
import Database from 'better-sqlite3';
import * as pty from 'node-pty';

import { AppError, WORKSPACES_ROOT, validateWorkspacePath } from '@/shared/utils.js';
import { closeSessionsWatcher, initializeSessionsWatcher } from '@/modules/providers/index.js';
import { createWebSocketServer, connectedClients, WS_OPEN_STATE } from '@/modules/websocket/index.js';
import { chatRunRegistry, setTaskLinkage, setSessionAlertScanner } from '@/modules/websocket/services/chat-run-registry.service.js';
import { startHeadlessTaskRun } from '@/modules/websocket/services/headless-task-run.service.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { findAppRoot, getModuleDir } from './utils/runtime-paths.js';
import {
    queryClaudeSDK,
    abortClaudeSDKSession,
    resolveToolApproval,
    getPendingApprovalsForSession,
    adaptTasksServiceForOperatorTools,
    initOperatorHeadless,
    runOneShotClaudeText,
    transformMessage,
} from './claude-sdk.js';
import {
    queryCodex,
    abortCodexSession,
} from './openai-codex.js';
import {
    abortOpenCodeSession,
    queryOpenCode,
} from './opencode-runner.js';
import {
    abortQoderSession,
    getQoderPendingApprovalsForSession,
    queryQoder,
    resolveQoderToolApproval,
} from './qoder-runner.js';
import {
    abortDshSession,
    getDshPendingApprovalsForSession,
    queryDsh,
    resolveDshToolApproval,
} from './dsh-acp-runner.js';
import commandsRoutes from './routes/commands.js';
import sessionsRoutes from './routes/sessions.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import userRoutes from './routes/user.js';
import authRoutes from './modules/auth/auth.routes.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { parseClaudeTranscriptTokenUsage } from './modules/providers/list/claude/claude-token-usage.js';
import { resolveDshSessionTokenUsage } from './modules/providers/list/dsh/dsh-token-usage.js';
import { assetsRoutes } from './modules/assets/index.js';
import { MAX_FILE_UPLOAD_COUNT, MAX_FILE_UPLOAD_SIZE_BYTES, MAX_FILE_UPLOAD_SIZE_MB } from './modules/uploads/upload-limits.js';
import {
    moveStagedFileIntoPlace,
    removeUploadStagingDir,
    resolveUploadStagingDir,
} from './modules/uploads/staging-dir.service.js';
import { initializeDatabase, projectsDb, remoteHostsDb, scheduledTasksDb, sessionsDb, tasksDb } from './modules/database/index.js';
import { buildTasksRouter, createTasksService } from './modules/tasks/index.js';
import { createGitModule } from './modules/git/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import { buildOperatorRouter } from './modules/operators/operator.routes.js';
import { buildStatsRouter, createTokenUsageIngestService, createTokenUsageQueryService } from './modules/stats/index.js';
import { cleanOperatorWorkspaceLegacySessions } from './modules/operators/operator-cleanup.service.js';
import { listGitIgnoredDirPaths } from './modules/projects/services/git-ignored-dirs.service.js';
import { scheduleAutoVerdict } from './modules/operators/operator-verdict.service.js';
import { initVerdictLlm } from './modules/operators/operator-verdict-llm.js';
import { sessionsService, setSessionRenameHook } from './modules/providers/services/sessions.service.js';
import { scheduleTaskContextCompression } from './modules/tasks/services/task-context.service.js';
import { requestTaskTitle } from './modules/tasks/services/task-title-llm.js';
import { createSessionTransferService } from './modules/providers/services/session-transfer.service.js';
import { validateApiKey, authenticateToken, authenticateWebSocket } from './middleware/auth.js';
import { IS_PLATFORM } from './constants/config.js';
import { c } from './utils/colors.js';
import { appConfig as getAppConfig } from './modules/config/config.js';
import { resolveRunGuardConfig } from './modules/operators/run-guard.js';
import { buildConfigReadRouter, buildConfigWriteRouter } from './modules/config/config.routes.js';
import { buildProviderProfilesRouter } from './modules/config/provider-profiles.js';
import { syncProviderEnv } from './modules/config/env-sync.js';
import { createSchedulerService, buildSchedulerRouter } from './modules/scheduler/index.js';
import {
    createNotificationsDb,
    createNotificationsService,
    buildNotificationsRouter,
    createSessionAlertScanner,
    createAlertSkillService,
} from './modules/notifications/index.js';
import {
    createQuickRepliesDb,
    createQuickRepliesService,
    buildQuickRepliesRouter,
} from './modules/quick-replies/index.js';
import {
    createReefClient,
    createReefTodoLinksDb,
    createReefTodoSyncService,
    buildReefRouter,
} from './modules/reef/index.js';
import { getOperatorConfig } from './modules/operators/operator.config.js';
import { createOperatorExecService } from './modules/operators/operator-exec.service.js';
import { buildOperatorSkillExecRouter } from './modules/operators/operator-skill-exec.routes.js';
import { createOperatorDeleteService } from './modules/operators/operator-delete.service.js';
import { createOperatorListSessionsService } from './modules/operators/operator-list-sessions.service.js';
import { operatorAuditDb } from './modules/database/repositories/operator-audit.db.js';
import { createRemoteAgentsRegistry } from './modules/remote-agents/remote-agents.registry.js';
import { createRemoteAgentWss } from './modules/remote-agents/remote-agent.server.js';
import { createRemoteRouting } from './modules/remote-agents/remote-spawn.js';
import { createRemoteFsClient, REMOTE_MAX_READ_BYTES } from './modules/remote-agents/remote-fs.service.js';
import { pushFileToRemote } from './modules/uploads/remote-upload.service.js';
import { createRemoteHistoryClient } from './modules/remote-agents/remote-history.service.js';
import { createRemoteAgentsRouter } from './modules/remote-agents/remote-agents.routes.js';
import { setRemoteAgentsRuntime, getRemoteAgentsRuntime } from './modules/remote-agents/runtime.js';
import { refreshRemoteProjectsIndex, lookupRemoteHost, setOnlineHostsLookup } from './modules/remote-agents/remote-projects.index.js';
import { runBootstrap } from './modules/remote-agents/bootstrap.service.js';
import { createSshRunner, createScpPush, createSshpassPubkeyInjector } from './modules/remote-agents/ssh-runner.js';
import { buildLitePackage } from './modules/remote-agents/lite-package.js';
import { createRemoteTunnels } from './modules/remote-agents/remote-tunnels.js';
import { createSkillSyncService } from './modules/skill-sync/skill-sync.service.js';
import { createSkillSyncRouter } from './modules/skill-sync/skill-sync.routes.js';
import { skillSyncAuditDb } from './modules/skill-sync/skill-sync.db.js';
import { createLlmProxyManager } from './modules/llm-proxy/manager.js';
import { createCompleteMessage } from './shared/utils.js';
import { planMoves, collectMoveConflicts } from './shared/file-move-planner.js';

const __dirname = getModuleDir(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findAppRoot(__dirname);
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();

// Config singleton (Task 5/6): server-level runtime parameters now live in
// <DATA_DIR>/app.config.json instead of env. The snapshot below is read once at
// boot so port/host/fs-concurrency/cors stay stable for the process lifetime.
const cfgStore = getAppConfig();
const cfg = cfgStore.get();

// Boot: surface provider credentials to child processes (claude/codex/opencode/
// qoder CLIs inherit process.env). Called after the config snapshot so the
// values come straight from app.config.json.
syncProviderEnv(cfg);

const llmProxyManager = createLlmProxyManager();
llmProxyManager.reconcile();

console.log('SERVER_PORT from config:', cfg.server.port);

const app = express();
const server = http.createServer(app);
// A 10GB upload over a slow link far exceeds Node's 300s default
// requestTimeout; the body is a stream, so a long request is expected here.
// `0` disables the timeout. Headers still arrive up front, so the 60s
// headersTimeout default stays (it guards slow-header attacks, not body size).
server.requestTimeout = 0;

// ---------------------------------------------------------------------------
// Remote agents (远程项目) wiring.
// ---------------------------------------------------------------------------

// Resolved data dir (<dataDir>/app.config.json → dirname). AppConfig has no
// dataDir field, so derive it from the config file path the store resolved.
const remoteDataDir = path.dirname(cfgStore.filePath);

// Lovdex ed25519 keypair under <dataDir>/ssh. Generated once (idempotent) so the
// public key can be authorized on remote hosts and the private key drives the
// ssh/scp bootstrap transport. The private key path is the bootstrap identity.
const remoteSshDir = path.join(remoteDataDir, 'ssh');
const identityFile = path.join(remoteSshDir, 'lovdex_ed25519');
const remotePublicKeyPath = `${identityFile}.pub`;
if (!fs.existsSync(identityFile)) {
    try {
        fs.mkdirSync(remoteSshDir, { recursive: true });
        execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', identityFile, '-C', 'lovdex-remote'], {
            cwd: remoteSshDir,
        });
    } catch (e) {
        console.error('[remote-agents] ssh key provisioning failed:', e);
    }
}
let remotePublicKey = '';
try {
    remotePublicKey = fs.readFileSync(remotePublicKeyPath, 'utf8').trim();
} catch (e) {
    console.error('[remote-agents] could not read public key:', e);
}

// Construct the remote stack ONCE. The registry, fs client and routing all share
// this single registry instance (the ws endpoint below receives the same one),
// and the routing subscribes the push bus exactly once at construction.
const remoteAgentsRegistry = createRemoteAgentsRegistry();
const remoteFsClient = createRemoteFsClient(() => remoteAgentsRegistry);
const remoteHistoryClient = createRemoteHistoryClient(() => remoteAgentsRegistry);
// Raw lite SDK event → writer-ready NormalizedMessage[]. Mirrors the local
// claude path: synthetic `complete` becomes a completion message; every other
// event flows through transformMessage + the shared session normalizer.
//
// Remote chat history rides the `session/messages` RPC (lite reads the
// transcript it owns and returns raw file contents) — fetchHistory in the
// claude/qoder providers routes to it via remoteHistoryClient below.
const normalizeRemoteEvent = (raw, sid) => {
    if (raw && typeof raw === 'object' && raw.type === 'complete') {
        // exitCode travels on the payload: the lite pushes exitCode 1 + error on
        // a genuine run failure so the session surfaces as failed, not a clean
        // complete{exitCode:0} (I1 review fix).
        return [createCompleteMessage({ provider: 'claude', sessionId: sid ?? raw.providerSessionId ?? null, exitCode: raw.exitCode ?? 0 })];
    }
    const transformed = transformMessage(raw);
    return sessionsService.normalizeMessage('claude', transformed, sid);
};
const remoteRouting = createRemoteRouting({
    lookupHost: lookupRemoteHost,
    registry: remoteAgentsRegistry,
    normalizeEvent: normalizeRemoteEvent,
});
setRemoteAgentsRuntime({ registry: remoteAgentsRegistry, fsClient: remoteFsClient, historyClient: remoteHistoryClient });
// The path-routing fallback reads the LIVE registry on every lookup (worktrees
// and other non-project paths), so hand it a lazy thunk rather than a snapshot.
setOnlineHostsLookup(() => remoteAgentsRegistry.list());

// Skill sync: ONE service instance so the plan cache is process-wide.
// The audit repo is a lazy singleton (getConnection()), so nothing here needs
// to wait for initializeDatabase().
const skillSyncService = createSkillSyncService({
    getRegistry: () => getRemoteAgentsRuntime().registry,
    getProjectById: (projectId) => projectsDb.getProjectById(String(projectId)),
    audit: (row) => skillSyncAuditDb.record(row),
});

// Provider runtimes keyed by provider id. Shared by the WebSocket server
// (interactive chat.send path) and the headless task-run launcher (operator
// start_task_execution path) so there is one source of truth.
//
// All four providers are routed through remoteRouting.wrapSpawn: a spawn whose
// project path resolves to a remote host is forwarded over the ws rpc/push bus
// (each provider knows its id so session/start can dispatch on the lite, and
// the lite's `_remoteNorm` messages pass through untouched); local paths fall
// straight through to the in-process runner.
const spawnFns = {
    claude: remoteRouting.wrapSpawn('claude', queryClaudeSDK),
    codex: remoteRouting.wrapSpawn('codex', queryCodex),
    opencode: remoteRouting.wrapSpawn('opencode', queryOpenCode),
    qoder: remoteRouting.wrapSpawn('qoder', queryQoder),
    dsh: remoteRouting.wrapSpawn('dsh', queryDsh),
};

// Single WebSocket server that handles chat.
const wss = createWebSocketServer(server, {
    verifyClient: {
        isPlatform: IS_PLATFORM,
        authenticateWebSocket,
    },
    chat: {
        spawnFns,
        abortFns: {
            claude: remoteRouting.wrapAbort(abortClaudeSDKSession),
            codex: abortCodexSession,
            opencode: abortOpenCodeSession,
            qoder: abortQoderSession,
            dsh: abortDshSession,
        },
        // Pending tool approvals may be owned by any interactive provider (the
        // Claude SDK callback, Qoder's stdio control protocol, or dsh's ACP
        // session/request_permission) or a remote lite host. Request ids are
        // globally-unique (dsh namespaces its ACP ids per run), so the routing
        // resolves remote-owned approvals over the ws bus and dispatches the
        // rest to every local resolver — the ones that do not own the request
        // are no-ops.
        resolveToolApproval: remoteRouting.wrapResolveToolApproval((requestId, payload) => {
            resolveToolApproval(requestId, payload);
            resolveQoderToolApproval(requestId, payload);
            resolveDshToolApproval(requestId, payload);
        }),
        getPendingApprovalsForSession: (providerSessionId) => {
            const remote = remoteRouting.getPendingApprovals(providerSessionId);
            if (remote.length > 0) return remote;
            return [
                ...getPendingApprovalsForSession(providerSessionId),
                ...getQoderPendingApprovalsForSession(providerSessionId),
                ...getDshPendingApprovalsForSession(providerSessionId),
            ];
        },
    },
    terminal: {
        spawnPty: (shell, args, options) => pty.spawn(shell, args, options),
        shell: process.env.SHELL || '/bin/bash',
        cwd: WORKSPACES_ROOT,
        // A requested ?cwd= is honored inside the workspace root or inside a
        // registered project. Projects live anywhere on disk (/mnt/..., /tmp/...)
        // while the root is usually ~, so root-containment alone would drop
        // those terminals in home instead of the project. Archived projects are
        // included so a deep link into one still lands correctly.
        projectRoots: () => [
            ...projectsDb.getProjectPaths(),
            ...projectsDb.getArchivedProjectPaths(),
        ].map((project) => project.project_path),
        // Remote terminal: -i identity + ssh target from the remote_hosts row.
        // Both are in scope here (identityFile at module top; remoteHostsDb above).
        identityFile,
        resolveRemoteHost: (hostId) => {
            const host = remoteHostsDb.getById(hostId);
            return host ? { host: host.host, port: host.port ?? 22, sshUser: host.ssh_user } : null;
        },
    },
});

// Make WebSocket server available to routes
app.locals.wss = wss;

// Remote-agent control channel: lite agents dial back over ws (?token=…) and are
// bound to the host their token hashes to. Shares the SAME registry instance as
// the routing above so pushes/rpcs demux to the right in-flight session. The
// verifyToken / onHostOnline / onHostOffline callbacks each guard their body so
// a DB hiccup logs and continues rather than crashing the ws event loop.
const remoteAgentWss = createRemoteAgentWss(server, {
    verifyToken: (token) => {
        try {
            if (!token) return null;
            const host = remoteHostsDb.getByTokenHash(createHash('sha256').update(token).digest('hex'));
            return host ? host.host_id : null;
        } catch (e) {
            console.error('[remote-agents]', e);
            return null;
        }
    },
    registry: remoteAgentsRegistry,
    onHostOnline: (hostId) => {
        try {
            remoteHostsDb.updateStatus(hostId, 'online');
            remoteHostsDb.touchSeen(hostId);
        } catch (e) {
            console.error('[remote-agents]', e);
        }
    },
    onHostOffline: (hostId) => {
        try {
            remoteHostsDb.updateStatus(hostId, 'offline');
        } catch (e) {
            console.error('[remote-agents]', e);
        }
    },
});
app.locals.remoteAgentWss = remoteAgentWss;

// CORS: allow cross-origin frontends / business services to call this API.
// corsOrigin may be "*" (default), a single origin, or a comma-separated allowlist.
const corsOriginRaw = cfg.server.corsOrigin || '*';
const corsOrigin = corsOriginRaw === '*'
    ? '*'
    : corsOriginRaw.split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
    origin: corsOrigin,
    exposedHeaders: ['X-Refreshed-Token'],
}));
app.use(express.json({
    limit: '50mb',
    type: (req) => {
        // Skip multipart/form-data requests (for file uploads like images)
        const contentType = req.headers['content-type'] || '';
        if (contentType.includes('multipart/form-data')) {
            return false;
        }
        return contentType.includes('json');
    }
}));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// TEMPORARY debug sink for the "no reply" investigation. Frontend traces POST
// here (works even when the chat WS is down, since the HTTP proxy is fine),
// and we append them to /tmp/chat-debug.log so they can be read server-side.
app.post('/api/__dbglog', (req, res) => {
    try {
        const msg = typeof req.body?.msg === 'string' ? req.body.msg.slice(0, 500) : JSON.stringify(req.body).slice(0, 500);
        fs.appendFileSync('/tmp/chat-debug.log', `${new Date().toISOString()} [FE] ${msg}\n`);
    } catch {
        // ignore
    }
    res.json({ ok: true });
});

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Auth routes (public login + token validation). Mounted under /api so the
// API-key check above still applies; login/me themselves require no token.
app.use('/api/auth', authRoutes);

// Config HTTP API. GET is anonymous (the login page must read public settings
// like server.isPlatform before a token exists); PUT requires a valid JWT.
app.use('/api/config', buildConfigReadRouter({ cfg: cfgStore }));
app.use('/api/config', authenticateToken, buildConfigWriteRouter({ cfg: cfgStore, onWrite: () => llmProxyManager.reconcile() }));
app.use('/api/config', authenticateToken, buildProviderProfilesRouter({ cfg: cfgStore }));

// Projects API Routes
app.use('/api/projects', authenticateToken, projectModuleRoutes);

// Remote-agent REST: host CRUD, pubkey, deploy (blocking ssh/scp bootstrap) and
// remote directory browsing. Behind the same auth gate as the rest of /api.
// Per-host ssh -R reverse tunnels: hosts whose subnet cannot reach this server
// (VLAN/firewall isolated) reconnect through a main→target forward instead of
// dialing the LAN URL directly — see remote-tunnels.ts.
const remoteTunnels = createRemoteTunnels({ identityFile, forwardPort: cfg.server.port });

app.use('/api/remote-agents', authenticateToken, createRemoteAgentsRouter({
    repo: remoteHostsDb,
    registry: remoteAgentsRegistry,
    fsClient: remoteFsClient,
    publicKey: remotePublicKey,
    identityFile,
    tunnels: remoteTunnels,
    // Direct dial-back URL when LOVDEX_PUBLIC_WS_URL is set; otherwise deploy
    // auto-tunnels (ssh -R) so targets that cannot reach the main server still
    // connect back. Passed as null so the route can distinguish "not configured".
    publicWsUrl: process.env.LOVDEX_PUBLIC_WS_URL ?? null,
    // One-time password → pubkey injection (ssh-copy-id equivalent) for the
    // add-host wizard. The password is used once to authorize the Lovdex pubkey
    // then discarded — never persisted. See createSshpassPubkeyInjector for the
    // v1 intranet argv-visibility tradeoff.
    injectPubkey: createSshpassPubkeyInjector(),
    // Deterministic per-host token: HMAC-SHA256(hostId) keyed by the server's
    // jwt secret. The token (and its sha256) is stable across redeploys, so a
    // running lite whose token is rotated by a failed deploy is never bricked
    // (I2 review fix) — redeploy reuses the same token.
    tokenFor: (hostId) => {
        const secret = cfg.auth?.jwtSecret || 'lovdex-remote-agents';
        const token = createHmac('sha256', secret).update(hostId).digest('hex');
        remoteHostsDb.setTokenHash(hostId, createHash('sha256').update(token).digest('hex'));
        return token;
    },
    // Real ssh/scp transport. The scp destination (user@host) is derived from
    // the per-deploy input, so createScpPush is built per invocation. The lite
    // is built + tarred fresh per deploy (C1) so install.sh always has a
    // runnable dist/lite.mjs — a deploy with nothing to run would otherwise
    // report `online` for a remote that can never dial back.
    bootstrap: async (input) => {
        const { tarballPath } = await buildLitePackage({
            sourceDir: path.join(__dirname, '..', 'remote-agent'),
            esbuildBin: path.join(__dirname, '..', 'node_modules', 'esbuild', 'bin', 'esbuild'),
        });
        try {
            // litePackagePath belongs on the BootstrapInput (runBootstrap reads
            // input.litePackagePath and pushes it to ~/.lovdex-remote/lite.tgz);
            // passing it in deps was silently ignored and left the remote with
            // no runnable bundle → install.sh "nothing to run" (fix).
            const inputWithPackage = { ...input, litePackagePath: tarballPath };
            return await runBootstrap(inputWithPackage, {
                runner: createSshRunner(),
                push: createScpPush({
                    identityFile: input.identityFile,
                    port: input.port,
                    remote: `${input.sshUser}@${input.host}`,
                }),
                installScriptPath: path.join(__dirname, '..', 'remote-agent', 'deploy', 'install.sh'),
                prepareScriptPath: path.join(__dirname, '..', 'remote-agent', 'deploy', 'prepare-remote.sh'),
                unitTemplatePath: path.join(__dirname, '..', 'remote-agent', 'deploy', 'systemd-unit.template'),
            });
        } finally {
            // The bundle was built for THIS deploy only; drop the temp tarball.
            fs.rmSync(tarballPath, { force: true });
        }
    },
}));

// Chat image asset upload/serving (global ~/.cloudcli/assets store, protected)
app.use('/api/assets', authenticateToken, assetsRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, commandsRoutes);

// Session fork/rewind API Routes (protected)
app.use('/api/sessions', authenticateToken, sessionsRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, userRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, providerRoutes);

// Skill sync (技能同步): plan/apply skill transfers between the local machine
// and the registered remote hosts. Behind the same auth gate as the rest of
// /api — /nodes also feeds the settings page's node picker.
app.use('/api/skills', authenticateToken, createSkillSyncRouter({
    service: skillSyncService,
    getRegistry: () => getRemoteAgentsRuntime().registry,
    // Online state comes from the LIVE registry, not remote_hosts.status: that
    // column is only the last known value and survives a backend restart, so a
    // host whose lite has not reconnected yet would show as selectable and then
    // fail the plan with "不在线".
    listNodes: () => [
        { label: 'local', name: '本机', online: true },
        ...remoteHostsDb.list().map((h) => {
            const live = remoteAgentsRegistry.isOnline(h.host_id);
            return {
                label: `remote:${h.host_id}`,
                name: h.name,
                online: live,
                ...(live ? {} : { reason: h.last_error || '离线（lite 未连接）' }),
            };
        }),
    ],
}));

// Tasks API Routes (protected)
// Broadcast task_upserted / task_deleted events to connected WS clients. This
// is the foundation for live board updates; the frontend subscribes over WS.
const broadcastTask = (event) => {
    connectedClients.forEach((client) => {
        if (client.readyState === WS_OPEN_STATE) client.send(JSON.stringify(event));
    });
};
// 通知中心服务。notifications 表随本模块新加入 schema，而建表发生在
// startServer() 的 await initializeDatabase() 里；createNotificationsDb() 在
// prepare 阶段就会校验表存在，若在模块顶层调用会在 schema 应用前抛
// "no such table"，导致后端启动即崩。所以这里只声明占位，实例化统一放到
// startServer() 的 initializeDatabase() 之后（见下）。
let notificationsService;
// REEF 任务镜像：reef_todo_links 表同样在 initializeDatabase() 里建，所以
// reefTodoSync 也要等 startServer() 里建完表再赋值（见下）。onTaskUpserted
// 回调在每次 emit 时才读这个变量，模块顶层的 createTasksService 可以先接线。
let reefTodoSync;
const reefClient = createReefClient();
// 标题为空时用 LLM（默认 DeepSeek Flash，可在 Operator 设置里换）从 description
// 提炼一个短名。走与任务上下文压缩同一条 headless 一次性调用路径；失败/超时一律
// 返回 null，调用方据此降级到需求首行兜底 —— 取名失败绝不能导致建任务/存定时任务
// 报错。tasksService 与 schedulerService 共用同一份。
const generateTitle = ({ description }) =>
    requestTaskTitle({
        description,
        runOneShot: runOneShotClaudeText,
        model: getAppConfig().get().oneshot.titleModel,
    });
const tasksService = createTasksService(tasksDb, {
    broadcast: broadcastTask,
    deps: {
        projectsDb,
        sessionsDb,
        // deleteTask must refuse to hard-delete a task whose linked session is
        // still streaming (same guard as session transfer) — removing a live
        // agent's transcript mid-write would corrupt history.
        isSessionRunning: (sessionId) => chatRunRegistry.listRunningRuns().some((run) => run.sessionId === sessionId),
        generateTitle,
    },
    // Reconstruct the board's "等你批准" overlay on load/reconnect by reading
    // which sessions currently have pending tool approvals from the run registry.
    getPendingApprovalSessions: () => chatRunRegistry.listPendingApprovalSessions(),
    // 收件箱「等你批准」条目显示的产生时刻：registry 记的等待起点。漏了这行不会
    // 报错（可选注入），只是审批条目永远不显示时间 —— 验收时必须实测这一条。
    getApprovalRequestedAt: (sessionId) => chatRunRegistry.getApprovalRequestedAt(sessionId),
    // Auto-verdict trigger (T9): when a non-operator session completes, schedule
    // a headless operator run that judges the transcript and writes a summary +
    // verdict onto the task. The is_operator check is the recursion guard —
    // operator sessions never trigger their own verdict.
    onTaskCompleted: (taskId, title, sessionId) => {
        if (!sessionId) return;
        const sessionRow = sessionsDb.getSessionById(sessionId);
        const isOperator = Boolean(sessionRow?.is_operator);
        // Scheduled runs are unattended: their final report often ends with
        // "please decide X" as a suggestion, which the default verdict criteria
        // would fold into needs_review and push into the inbox on every fire.
        const unattended = Boolean(tasksService.getTask(taskId)?.source_schedule_id);
        scheduleAutoVerdict(sessionId, taskId, title, isOperator, undefined, undefined, undefined, unattended);
    },
    // Task-context compression: createTask 带 sourceSessionId 时后台把来源会话
    // 压成 context_summary（summary 模式）或存原文 context_raw（raw 模式），
    // 结果异步写回并置 context_status=ready/failed。
    onContextSourceProvided: (taskId, sourceSessionId, mode) => {
        scheduleTaskContextCompression({
            taskId,
            sourceSessionId,
            mode,
            title: tasksService.getTask(taskId)?.title ?? '',
            deps: {
                fetchHistory: sessionsService.fetchHistory.bind(sessionsService),
                runOneShot: runOneShotClaudeText,
                writeResult: (tid, result) => tasksService.setTaskContextResult(tid, result),
            },
            onError: (e) =>
                console.error('[task-context] compression failed', { taskId, sourceSessionId, mode }, e),
        });
    },
    // 任务任何 upsert（创建/改字段/状态变化/判定/归档）都镜像到 REEF 待办；
    // 未登录 REEF 时 syncTask 内部直接 no-op，绝不影响任务本身。
    onTaskUpserted: (task) => {
        if (!reefTodoSync) return;
        void reefTodoSync.syncTask(task);
    },
});
// Wire session lifecycle → task status transitions (task↔session linkage).
setTaskLinkage(tasksService);

// Session rename → linked task title sync (bidirectional name consistency).
// The hook fires only after the rename persisted; sync failures are caught at
// the invocation site (sessions.service renameSessionById).
setSessionRenameHook((sessionId, name) => tasksService.syncTaskTitleFromSession(sessionId, name));

// On startup, mark any in_progress task whose linked session is no longer
// running as failed. A run that died without a terminal session_status (backend
// restart, crash, SIGKILL) would otherwise read as "进行中" forever; this
// persists sub_status='failed' so the board shows the "失败" badge on load.
try {
    tasksService.reconcileFailedTasks(() => new Set(chatRunRegistry.listRunningRuns().map((run) => run.sessionId)));
} catch (err) {
    console.error('reconcileFailedTasks on startup failed:', err);
}

// On startup, backfill task execution sessions that have no name with the
// linked task's title, so the sidebar shows which task each session belongs to.
try {
    const backfilled = tasksService.backfillSessionNames();
    if (backfilled > 0) {
        console.log(`[tasks] backfilled ${backfilled} session name(s) from task titles`);
    }
} catch (err) {
    console.error('backfillSessionNames on startup failed:', err);
}

// SessionCreator used by both the HTTP tasks router and the operator tool set:
// allocates a new app-facing session id for a provider+project (+ operator flag).
// Defined once so start_task_execution and POST /api/tasks/:id/start always get
// the same closure — a missing createSession makes the operator tool's
// start_task_execution call `undefined(...)` → "createSession is not a function".
const createAppSession = (provider, projectPath, isOperator) =>
    sessionsDb.createAppSession(crypto.randomUUID(), provider, projectPath, isOperator);

// Headless task-run launcher for the operator's start_task_execution tool.
// Mirrors the browser's chat.send: after startExecution creates + links the
// session, this kicks off the agent run server-side (no socket) so the task
// actually executes — without it the task sat idle in todo with started_at
// null. Prompt mirrors taskPromptOf (description falling back to title).
const startTaskRun = (taskId, sessionId) => {
    const task = tasksService.getTask(taskId);
    let content = (task?.description ?? '').trim() || task?.title || '';
    // Mirror taskPromptOf's slash guard: a leading "/" would make the provider
    // CLI parse the whole task prompt as a command and end the run with no
    // output, leaving an empty session.
    if (content.startsWith('/')) content = `执行以下任务：\n${content}`;
    // A null executor_model fell through to the most-expensive runtime default
    // in the incident (the sub-tasks ran DeepSeek-V4-Pro-0813 while the sibling
    // schedules used DeepSeek-Flash). Pin the cheap guard slot unless the task
    // carries an explicit model.
    const model = task?.executor_model ?? resolveRunGuardConfig(getAppConfig().get().providers.claude).defaultTaskModel;
    return startHeadlessTaskRun(sessionId, {
        content,
        model,
        // Task-level permission mode, read straight from the DB — both run
        // paths (scheduled tasks and the assistant's start_task_execution)
        // go through here, signature unchanged. Normalization happens in
        // headless-task-run.service.ts.
        permissionMode: task?.permission_mode ?? 'default',
        dispatchDepth: task?.dispatch_depth ?? 0,
        spawnFns,
    });
};

// Scheduled tasks: 15s tick dispatch. Missed runs during downtime are skipped
// but surfaced as a single label=reminder task (see scheduler service). Reuses
// broadcastTask so scheduled_task_upserted/deleted reach every WS client.
const schedulerService = createSchedulerService({
    scheduledTasksDb: {
        ...scheduledTasksDb,
        operatorWorkspacePath: getOperatorConfig().workspace,
    },
    tasksService,
    createSession: createAppSession,
    startTaskRun,
    broadcast: broadcastTask,
    generateTitle,
    // 「立即触发」的运行中守卫：上一轮还在流式输出时不许再派一轮。
    isSessionRunning: (sessionId) => chatRunRegistry.listRunningRuns().some((run) => run.sessionId === sessionId),
});

// Session-transfer primitive for the operator tool set: moves a task + its
// session between registered projects (relocating the Claude transcript file so
// history keeps resolving and a later rescan doesn't revert the move).
// isSessionRunning guards against relocating a live agent's transcript mid-write.
const sessionTransferService = createSessionTransferService({
    projectsDb,
    sessionsDb,
    tasksService,
    isSessionRunning: (sessionId) => chatRunRegistry.listRunningRuns().some((run) => run.sessionId === sessionId),
});

// In-place execution for the operator (execute_skill / workbench): allowlisted
// user-level skills + workspace-confined file ops. Every call (allowed or
// denied) lands in operator_exec_audit; credentials resolve at call instant
// inside the service and never touch the task table/transcript/logs.
const operatorExecService = createOperatorExecService({
    home: getOperatorConfig().workspace,
    audit: (entry) => operatorAuditDb.insert(entry),
});

// Session hard-deletion primitive for the operator tool set (delete_session):
// physical DB row + transcript file removal with running/operator-session/
// linked-task guards. deleteSessionHard reuses sessionsService so the transcript
// file is removed before the row, mirroring the cleanup service.
const operatorDeleteService = createOperatorDeleteService({
    sessionsDb,
    tasksDb,
    deleteSessionHard: (sessionId) =>
        sessionsService.deleteOrArchiveSessionById(sessionId, { force: true, deletedFromDisk: true }),
    isSessionRunning: (sessionId) => chatRunRegistry.listRunningRuns().some((run) => run.sessionId === sessionId),
});

// Read-only session enumeration for the operator tool set (list_sessions):
// forwards the filter to sessionsDb.listSessions and enriches each row with
// task linkage, project name, running status, and transcript file stats.
const operatorListSessionsService = createOperatorListSessionsService({
    sessionsDb,
    tasksDb,
    projectsDb,
    isSessionRunning: (sessionId) => chatRunRegistry.listRunningRuns().some((run) => run.sessionId === sessionId),
});

// Wire the operator headless run deps: the real tasksService (adapted so the
// string-typed operator tool inputs are narrowed to TaskStatus at the boundary),
// projectsDb, sessionsService, and createSession. runOperatorHeadless (in
// claude-sdk.js) uses these to build the closed operator tool set when
// auto-verdict runs.
initOperatorHeadless({
    tasks: adaptTasksServiceForOperatorTools(tasksService),
    projects: projectsDb,
    sessions: sessionsService,
    createSession: createAppSession,
    startTaskRun,
    // Scheduled-task templates (list/get/create/update/remove) so the assistant
    // can manage 定时任务. Injected directly — schedulerService already exposes
    // the exact OperatorToolDeps.scheduledTasks shape.
    scheduledTasks: schedulerService,
    // 通知中心（收件箱）。notificationsService 要等 startServer() 里的
    // initializeDatabase() 建完表才能实例化，而这里在模块顶层执行 —— 所以传惰性
    // 委托而不是直接传值：这些箭头函数在 handler 被调用时才求值，那时已经赋值。
    notifications: {
        list: (options) => notificationsService.list(options),
        unreadCount: () => notificationsService.unreadCount(),
        markRead: (id) => notificationsService.markRead(id),
        markAllRead: () => notificationsService.markAllRead(),
        // send_notification 工具走这条。同样必须惰性：模块顶层求值时
        // notificationsService 还没被 startServer() 赋值。
        emit: (input) => notificationsService.emit(input),
    },
    // Session transfer: move a task + session between registered projects.
    moveSessionToProject: sessionTransferService.moveSessionToProject,
    // Session hard-deletion: delete a session row + transcript file.
    deleteSession: operatorDeleteService.deleteSession,
    // Read-only session enumeration: list_sessions (never mutates).
    listSessions: operatorListSessionsService.listSessions,
    // In-place execution: allowlisted skills + workspace workbench.
    skillExec: operatorExecService.executeSkill,
    workbench: operatorExecService.workbench,
    // 技能同步。allow_skill_sync 在进程启动时读取一次 —— 在设置里打开后需重启后端
    // 才对助手生效（与下面 contextProjectPath 读 workspace 的时机一致）。预览
    // skill_sync_plan 只读，不受该开关影响。
    skillSync: {
        service: skillSyncService,
        allowApply: getOperatorConfig().allow_skill_sync,
    },
    // The assistant's context is the Lovdex助手 workspace: create_task without
    // an explicit projectPath falls back here and lands as an is_operator task.
    contextProjectPath: getOperatorConfig().workspace,
    contextIsOperatorWorkspace: true,
    // Dispatch lineage: map the assistant's current session back to the task it
    // is running (if any) so create_task can stamp sub-tasks with
    // parent_task_id + dispatch_depth and the fan-out cap applies.
    lineage: (contextSessionId) => {
        if (!contextSessionId) return null;
        const row = tasksService.getTaskBySessionId(contextSessionId);
        if (!row) return null;
        return { taskId: row.task_id, depth: row.dispatch_depth ?? 0 };
    },
});

// Wire the lightweight LLM verdict channel (operator_config.verdict_mode='llm',
// the default). One DeepSeek-Flash text completion judges the transcript and
// writes the verdict directly — no operator session, no MCP tools. The heavy
// runOperatorHeadless path stays wired above as the fallback when this channel
// fails, so a flaky LLM degrades instead of leaving the task unjudged.
initVerdictLlm({
    fetchHistory: sessionsService.fetchHistory.bind(sessionsService),
    oneShot: runOneShotClaudeText,
    getTask: (taskId) => tasksService.getTask(taskId),
    writeSummary: (taskId, input) => tasksService.writeSummary(taskId, input),
    // Read per-call, not at startup: a model change in the Operator settings must apply to
    // the next verdict without a restart (same reason scheduleAutoVerdict reads
    // its mode at run time).
    getModel: () => getAppConfig().get().oneshot.verdictModel,
});

app.use('/api/tasks', authenticateToken, buildTasksRouter(tasksService, {
    createSession: createAppSession,
}));
app.use('/api/scheduled-tasks', authenticateToken, buildSchedulerRouter(schedulerService));

// Token 用量统计 API（protected）— 见 docs/superpowers/specs/2026-09-17-token-usage-stats-design.md
const tokenUsageIngest = createTokenUsageIngestService();
const tokenUsageQuery = createTokenUsageQueryService({
    getIngestStatus: tokenUsageIngest.getStatus,
    triggerRefresh: tokenUsageIngest.maybeTriggerRefresh,
});
app.use('/api/stats', authenticateToken, buildStatsRouter({ query: tokenUsageQuery }));

// Git (Source Control) API Routes (protected)
app.use('/api/git', authenticateToken, createGitModule());

// Git worktrees API Routes (protected)
app.use('/api/worktrees', authenticateToken, worktreesRoutes);

// Operator settings API (protected) — read/update operator automation config.
app.use('/api/operator/settings', authenticateToken, buildOperatorRouter());

// REEF 登录与状态（设置页 REEF Tab 使用）
app.use('/api/reef', authenticateToken, buildReefRouter({ client: reefClient }));

// Operator skill-execution settings API (protected) — allowlist config,
// credential status/write/test, and the exec audit viewer (all sanitized).
app.use(
    '/api/operator/skill-exec',
    authenticateToken,
    buildOperatorSkillExecRouter({ execService: operatorExecService }),
);

// Frontend now uses window.location for WebSocket URLs.

const expandWorkspacePath = (inputPath) => {
    if (!inputPath) return inputPath;
    if (inputPath === '~') {
        return WORKSPACES_ROOT;
    }
    if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
        return path.join(WORKSPACES_ROOT, inputPath.slice(2));
    }
    return inputPath;
};

// Browse filesystem endpoint for project suggestions - uses existing getFileTree
app.get('/api/browse-filesystem', authenticateToken, async (req, res) => {
    try {
        const { path: dirPath } = req.query;

        console.log('[API] Browse filesystem request for path:', dirPath);
        console.log('[API] WORKSPACES_ROOT is:', WORKSPACES_ROOT);
        // Default to home directory if no path provided
        const defaultRoot = WORKSPACES_ROOT;
        let targetPath = dirPath ? expandWorkspacePath(dirPath) : defaultRoot;

        // Resolve and normalize the path
        targetPath = path.resolve(targetPath);

        // Security check - ensure path is within allowed workspace root
        const validation = await validateWorkspacePath(targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const resolvedPath = validation.resolvedPath || targetPath;

        // Security check - ensure path is accessible
        try {
            await fs.promises.access(resolvedPath);
            const stats = await fs.promises.stat(resolvedPath);

            if (!stats.isDirectory()) {
                return res.status(400).json({ error: 'Path is not a directory' });
            }
        } catch (err) {
            return res.status(404).json({ error: 'Directory not accessible' });
        }

        // Use existing getFileTree function with shallow depth (only direct children)
        const fileTree = await getFileTree(resolvedPath, 1, 0, false); // maxDepth=1, showHidden=false

        // Filter only directories and format for suggestions
        const directories = fileTree
            .filter(item => item.type === 'directory')
            .map(item => ({
                path: item.path,
                name: item.name,
                type: 'directory'
            }))
            .sort((a, b) => {
                const aHidden = a.name.startsWith('.');
                const bHidden = b.name.startsWith('.');
                if (aHidden && !bHidden) return 1;
                if (!aHidden && bHidden) return -1;
                return a.name.localeCompare(b.name);
            });

        // Add common directories if browsing home directory
        const suggestions = [];
        let resolvedWorkspaceRoot = defaultRoot;
        try {
            resolvedWorkspaceRoot = await fsPromises.realpath(defaultRoot);
        } catch (error) {
            // Use default root as-is if realpath fails
        }
        if (resolvedPath === resolvedWorkspaceRoot) {
            const commonDirs = ['Desktop', 'Documents', 'Projects', 'Development', 'Dev', 'Code', 'workspace'];
            const existingCommon = directories.filter(dir => commonDirs.includes(dir.name));
            const otherDirs = directories.filter(dir => !commonDirs.includes(dir.name));

            suggestions.push(...existingCommon, ...otherDirs);
        } else {
            suggestions.push(...directories);
        }

        res.json({
            path: resolvedPath,
            suggestions: suggestions
        });

    } catch (error) {
        console.error('Error browsing filesystem:', error);
        res.status(500).json({ error: 'Failed to browse filesystem' });
    }
});

app.post('/api/create-folder', authenticateToken, async (req, res) => {
    try {
        const { path: folderPath } = req.body;
        if (!folderPath) {
            return res.status(400).json({ error: 'Path is required' });
        }
        const expandedPath = expandWorkspacePath(folderPath);
        const resolvedInput = path.resolve(expandedPath);
        const validation = await validateWorkspacePath(resolvedInput);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        const targetPath = validation.resolvedPath || resolvedInput;
        const parentDir = path.dirname(targetPath);
        try {
            await fs.promises.access(parentDir);
        } catch (err) {
            return res.status(404).json({ error: 'Parent directory does not exist' });
        }
        try {
            await fs.promises.access(targetPath);
            return res.status(409).json({ error: 'Folder already exists' });
        } catch (err) {
            // Folder doesn't exist, which is what we want
        }
        try {
            await fs.promises.mkdir(targetPath, { recursive: false });
            res.json({ success: true, path: targetPath });
        } catch (mkdirError) {
            if (mkdirError.code === 'EEXIST') {
                return res.status(409).json({ error: 'Folder already exists' });
            }
            throw mkdirError;
        }
    } catch (error) {
        console.error('Error creating folder:', error);
        res.status(500).json({ error: 'Failed to create folder' });
    }
});

// Read file content endpoint
app.get('/api/projects/:projectId/file', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // Resolve the absolute project root via the DB-backed helper; the
        // caller passes the DB-assigned `projectId`, not a folder name.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            const { fsClient } = getRemoteAgentsRuntime();
            const r = await fsClient.read(hostId, resolved);
            return res.json({ content: r.content, path: resolved });
        }

        const content = await fsPromises.readFile(resolved, 'utf8');
        res.json({ content, path: resolved });
    } catch (error) {
        console.error('Error reading file:', error);
        if (resolveErrorCode(error) === 'ENOENT') {
            res.status(404).json({ error: 'File not found' });
        } else if (resolveErrorCode(error) === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// Serve raw file bytes for previews and downloads.
app.get('/api/projects/:projectId/files/content', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: filePath } = req.query;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Match the text reader endpoint so callers can pass either project-relative
        // or absolute paths without changing how the bytes are served.
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Route to a remote host when the project is backed by one. The remote
        // read returns base64 (capped at 32 MiB) instead of a local stream.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            const { fsClient } = getRemoteAgentsRuntime();
            let remote;
            try {
                remote = await fsClient.read(hostId, resolved, REMOTE_MAX_READ_BYTES, 'base64');
            } catch (error) {
                const code = resolveErrorCode(error);
                const status = code === 'ENOENT' ? 404 : code === 'EACCES' ? 403 : 500;
                const message = code === 'ENOENT' ? 'File not found' : code === 'EACCES' ? 'Permission denied' : error.message;
                return res.status(status).json({ error: message });
            }
            if (remote.truncated) {
                return res.status(413).json({ error: 'File too large to preview/download remotely (limit 32MB)' });
            }
            const mimeType = mime.lookup(resolved) || 'application/octet-stream';
            res.setHeader('Content-Type', mimeType);
            return res.end(Buffer.from(remote.content, 'base64'));
        }

        // Check if file exists
        try {
            await fsPromises.access(resolved);
        } catch (error) {
            return res.status(404).json({ error: 'File not found' });
        }

        // Get file extension and set appropriate content type
        const mimeType = mime.lookup(resolved) || 'application/octet-stream';
        res.setHeader('Content-Type', mimeType);

        // Stream the file
        const fileStream = fs.createReadStream(resolved);
        fileStream.pipe(res);

        fileStream.on('error', (error) => {
            console.error('Error streaming file:', error);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Error reading file' });
            }
        });

    } catch (error) {
        console.error('Error serving binary file:', error);
        if (!res.headersSent) {
            res.status(500).json({ error: error.message });
        }
    }
});

// Save file content endpoint
app.put('/api/projects/:projectId/file', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { filePath, content } = req.body;


        // Security: ensure the requested path is inside the project root
        if (!filePath) {
            return res.status(400).json({ error: 'Invalid file path' });
        }

        if (content === undefined) {
            return res.status(400).json({ error: 'Content is required' });
        }

        // Projects are now addressed by DB `projectId`, resolved to their path here.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Handle both absolute and relative paths
        const resolved = path.isAbsolute(filePath)
            ? path.resolve(filePath)
            : path.resolve(projectRoot, filePath);
        const normalizedRoot = path.resolve(projectRoot) + path.sep;
        if (!resolved.startsWith(normalizedRoot)) {
            return res.status(403).json({ error: 'Path must be under project root' });
        }

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            const { fsClient } = getRemoteAgentsRuntime();
            await fsClient.write(hostId, resolved, content);
            return res.json({
                success: true,
                path: resolved,
                message: 'File saved successfully'
            });
        }

        // Write the new content
        await fsPromises.writeFile(resolved, content, 'utf8');

        res.json({
            success: true,
            path: resolved,
            message: 'File saved successfully'
        });
    } catch (error) {
        console.error('Error saving file:', error);
        if (resolveErrorCode(error) === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (resolveErrorCode(error) === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

app.get('/api/projects/:projectId/files', authenticateToken, async (req, res) => {
    try {

        // Using fsPromises from import

        // Resolve the project's absolute path through the DB (projectId is the
        // primary key of the `projects` table after the identifier migration).
        const actualPath = await projectsDb.getProjectPathById(req.params.projectId);
        if (!actualPath) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(actualPath);
        if (hostId) {
            // actualPath 与 projectRoot 同值（getProjectPathById），保持与其他端点一致
            const { fsClient } = getRemoteAgentsRuntime();
            const { nodes } = await fsClient.tree(hostId, actualPath, 10, true);
            return res.json(nodes);
        }

        // Check if path exists
        try {
            await fsPromises.access(actualPath);
        } catch (e) {
            return res.status(404).json({ error: `Project path not found: ${actualPath}` });
        }

        // Build/、缓存类目录（node_modules、dist、.ci-cache…）通常被 git 忽略，却可能占掉
        // 整棵树九成以上的节点。跳过后请求从秒级降到百毫秒级、body 小一个数量级。
        const files = await getFileTree(actualPath, 10, 0, true, listGitIgnoredDirPaths(actualPath));
        // 树随时可能因外部改动而变化，不要给启发式缓存留空间：让浏览器每次都带 ETag
        // 回来验证，未变时 304（不重传 body）。
        res.setHeader('Cache-Control', 'no-cache');
        res.json(files);
    } catch (error) {
        console.error('[ERROR] File tree error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ============================================================================
// FILE OPERATIONS API ENDPOINTS
// ============================================================================

/**
 * Validate that a path is within the project root
 * @param {string} projectRoot - The project root path
 * @param {string} targetPath - The path to validate
 * @returns {{ valid: boolean, resolved?: string, error?: string }}
 */
function validatePathInProject(projectRoot, targetPath) {
    const resolved = path.isAbsolute(targetPath)
        ? path.resolve(targetPath)
        : path.resolve(projectRoot, targetPath);
    const normalizedRoot = path.resolve(projectRoot) + path.sep;
    if (!resolved.startsWith(normalizedRoot)) {
        return { valid: false, error: 'Path must be under project root' };
    }
    return { valid: true, resolved };
}

/**
 * Validate filename - check for invalid characters
 * @param {string} name - The filename to validate
 * @returns {{ valid: boolean, error?: string }}
 */
function validateFilename(name) {
    if (!name || !name.trim()) {
        return { valid: false, error: 'Filename cannot be empty' };
    }
    // Check for invalid characters (Windows + Unix)
    const invalidChars = /[<>:"/\\|?*\x00-\x1f]/;
    if (invalidChars.test(name)) {
        return { valid: false, error: 'Filename contains invalid characters' };
    }
    // Check for reserved names (Windows)
    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
    if (reserved.test(name)) {
        return { valid: false, error: 'Filename is a reserved name' };
    }
    // Check for dots only
    if (/^\.+$/.test(name)) {
        return { valid: false, error: 'Filename cannot be only dots' };
    }
    return { valid: true };
}

/**
 * 从错误中取规范化 code：优先 error.code；RPC 传输层丢掉了 code，
 * 回退解析 message 前缀（"ENOENT: ..." / "EACCES: ..."），让远程路径
 * 也能命中既有的 error.code 分支（404/403/409）。
 */
function resolveErrorCode(error) {
  if (error?.code) return error.code;
  const m = /^([A-Z]+):/.exec(error?.message ?? '');
  return m ? m[1] : undefined;
}

// POST /api/projects/:projectId/files/create - Create new file or directory
app.post('/api/projects/:projectId/files/create', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: parentPath, type, name } = req.body;

        // Validate input
        if (!name || !type) {
            return res.status(400).json({ error: 'Name and type are required' });
        }

        if (!['file', 'directory'].includes(type)) {
            return res.status(400).json({ error: 'Type must be "file" or "directory"' });
        }

        const nameValidation = validateFilename(name);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Build and validate target path
        const targetDir = parentPath || '';
        const targetPath = targetDir ? path.join(targetDir, name) : name;
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            const { fsClient } = getRemoteAgentsRuntime();
            await fsClient.create(hostId, parentPath || projectRoot, type, name);
            return res.json({
                success: true,
                path: resolvedPath,
                name,
                type,
                message: `${type === 'file' ? 'File' : 'Directory'} created successfully`
            });
        }

        // Check if already exists
        try {
            await fsPromises.access(resolvedPath);
            return res.status(409).json({ error: `${type === 'file' ? 'File' : 'Directory'} already exists` });
        } catch {
            // Doesn't exist, which is what we want
        }

        // Create file or directory
        if (type === 'directory') {
            await fsPromises.mkdir(resolvedPath, { recursive: false });
        } else {
            // Ensure parent directory exists
            const parentDir = path.dirname(resolvedPath);
            try {
                await fsPromises.access(parentDir);
            } catch {
                await fsPromises.mkdir(parentDir, { recursive: true });
            }
            await fsPromises.writeFile(resolvedPath, '', 'utf8');
        }

        res.json({
            success: true,
            path: resolvedPath,
            name,
            type,
            message: `${type === 'file' ? 'File' : 'Directory'} created successfully`
        });
    } catch (error) {
        console.error('Error creating file/directory:', error);
        if (resolveErrorCode(error) === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (resolveErrorCode(error) === 'ENOENT') {
            res.status(404).json({ error: 'Parent directory not found' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// PUT /api/projects/:projectId/files/rename - Rename file or directory
app.put('/api/projects/:projectId/files/rename', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { oldPath, newName } = req.body;

        // Validate input
        if (!oldPath || !newName) {
            return res.status(400).json({ error: 'oldPath and newName are required' });
        }

        const nameValidation = validateFilename(newName);
        if (!nameValidation.valid) {
            return res.status(400).json({ error: nameValidation.error });
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate old path
        const oldValidation = validatePathInProject(projectRoot, oldPath);
        if (!oldValidation.valid) {
            return res.status(403).json({ error: oldValidation.error });
        }

        const resolvedOldPath = oldValidation.resolved;

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            const { fsClient } = getRemoteAgentsRuntime();
            const r = await fsClient.rename(hostId, resolvedOldPath, newName);
            return res.json({
                success: true,
                oldPath: resolvedOldPath,
                newPath: r.newPath,
                newName,
                message: 'Renamed successfully'
            });
        }

        // Check if old path exists
        try {
            await fsPromises.access(resolvedOldPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Build and validate new path
        const parentDir = path.dirname(resolvedOldPath);
        const resolvedNewPath = path.join(parentDir, newName);
        const newValidation = validatePathInProject(projectRoot, resolvedNewPath);
        if (!newValidation.valid) {
            return res.status(403).json({ error: newValidation.error });
        }

        // Check if new path already exists
        try {
            await fsPromises.access(resolvedNewPath);
            return res.status(409).json({ error: 'A file or directory with this name already exists' });
        } catch {
            // Doesn't exist, which is what we want
        }

        // Rename
        await fsPromises.rename(resolvedOldPath, resolvedNewPath);

        res.json({
            success: true,
            oldPath: resolvedOldPath,
            newPath: resolvedNewPath,
            newName,
            message: 'Renamed successfully'
        });
    } catch (error) {
        console.error('Error renaming file/directory:', error);
        if (resolveErrorCode(error) === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (resolveErrorCode(error) === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (resolveErrorCode(error) === 'EXDEV') {
            res.status(400).json({ error: 'Cannot move across different filesystems' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// POST /api/projects/:projectId/files/move - Move files/directories into a
// target directory. The batch is pre-flight checked END TO END: a duplicate
// destination name inside the batch, or ANY destination that already exists,
// aborts the whole batch (409) with nothing moved.
app.post('/api/projects/:projectId/files/move', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { items, targetDir } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'items must be a non-empty array' });
        }
        if (items.length > 100) {
            return res.status(400).json({ error: 'Too many items. Maximum is 100.' });
        }
        for (const item of items) {
            if (!item || typeof item.path !== 'string' || !item.path) {
                return res.status(400).json({ error: 'Each item needs a non-empty path' });
            }
            if (item.type !== 'file' && item.type !== 'directory') {
                return res.status(400).json({ error: 'Each item type must be "file" or "directory"' });
            }
        }

        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Resolve + validate every source and the target BEFORE planning: the
        // planner's contract is "already normalized, strictly below the root".
        const resolvedItems = [];
        for (const item of items) {
            const v = validatePathInProject(projectRoot, item.path);
            if (!v.valid) {
                return res.status(403).json({ error: v.error });
            }
            resolvedItems.push({ path: v.resolved, type: item.type });
        }
        const targetValidation = validatePathInProject(projectRoot, targetDir || '');
        if (!targetValidation.valid) {
            return res.status(403).json({ error: targetValidation.error });
        }
        const resolvedTargetDir = targetValidation.resolved;

        const plan = planMoves(resolvedItems, resolvedTargetDir);
        if (!plan.ok) {
            if (plan.code === 'INTO_ITSELF') {
                return res.status(403).json({ error: 'Cannot move a folder into itself' });
            }
            if (plan.code === 'DUPLICATE_TARGET') {
                // Same basename twice in one batch would rename over itself.
                const name = plan.path.split('/').pop() ?? plan.path;
                return res.status(409).json({
                    error: `Multiple items would land on the same name: ${name}`,
                    conflicts: [name],
                });
            }
            return res.status(400).json({ error: 'The move batch could not be planned' });
        }

        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            // Capability gate: an old lite would answer `unknown rpc method` and
            // could not finish the batch. A host that is merely offline has no
            // capabilities at all — that is a different failure, not a stale
            // agent, so the two must not collapse into one 501.
            const capabilities = getRemoteAgentsRuntime().registry.getCapabilities(hostId);
            if (!capabilities) {
                return res.status(503).json({ error: 'Remote host is offline' });
            }
            if (!capabilities.includes('fs/move')) {
                return res.status(501).json({
                    error: 'Remote host agent is outdated and does not support moving files. Upgrade the agent on that host.',
                });
            }
            try {
                const { fsClient } = getRemoteAgentsRuntime();
                const r = await fsClient.move(hostId, resolvedTargetDir, resolvedItems);
                return res.json({
                    success: true,
                    movedCount: r.movedCount,
                    skippedCount: r.skippedCount,
                    targetDir: resolvedTargetDir,
                });
            } catch (error) {
                // The RPC drops error.code, so classify off the message prefix.
                const code = resolveErrorCode(error);
                if (code === 'EEXIST') {
                    // Shape the payload like the local branch's 409 so the UI can
                    // render conflicts the same way. The lite packs names after
                    // the last colon ("EEXIST: Target already exists: a, b").
                    const names = error.message.includes(': ')
                        ? error.message.slice(error.message.lastIndexOf(': ') + 2).split(', ').filter(Boolean)
                        : [];
                    return res.status(409).json({
                        error: error.message,
                        ...(names.length > 0 ? { conflicts: names } : {}),
                    });
                }
                if (code === 'ENOENT') {
                    return res.status(404).json({ error: error.message });
                }
                if (code === 'EACCES') {
                    return res.status(403).json({ error: 'Permission denied' });
                }
                if (code === 'EXDEV') {
                    return res.status(400).json({ error: 'Cannot move across different filesystems' });
                }
                if (code === 'EINVAL' || code === 'ENOTDIR') {
                    return res.status(400).json({ error: error.message });
                }
                throw error;
            }
        }

        // Local project: the target must be an existing directory. Classify the
        // stat failure instead of swallowing it — an unreadable (EACCES) or
        // file-shadowed (ENOTDIR) path is not the same as a missing one.
        try {
            const targetStat = await fsPromises.stat(resolvedTargetDir);
            if (!targetStat.isDirectory()) {
                return res.status(400).json({ error: 'Target is not a directory' });
            }
        } catch (error) {
            const code = resolveErrorCode(error);
            if (code === 'ENOENT') {
                return res.status(404).json({ error: 'Target directory not found' });
            }
            if (code === 'EACCES') {
                return res.status(403).json({ error: 'Permission denied' });
            }
            if (code === 'ENOTDIR') {
                return res.status(400).json({ error: 'Target is not a directory' });
            }
            throw error;
        }

        // Pre-flight the WHOLE batch: source presence then destination
        // conflicts. Nothing is renamed until every item is clear, so a
        // rejected batch leaves the tree untouched.
        const pathExists = async (p) => {
            try {
                await fsPromises.access(p);
                return true;
            } catch {
                return false;
            }
        };
        for (const m of plan.moves) {
            if (!(await pathExists(m.from))) {
                return res.status(404).json({ error: `Source no longer exists: ${m.name}` });
            }
        }
        const conflicts = await collectMoveConflicts(plan.moves, pathExists);
        if (conflicts.length > 0) {
            return res.status(409).json({
                error: `Target already contains: ${conflicts.join(', ')}`,
                conflicts,
            });
        }

        // Execute sequentially; a failure here stops at the first error (no
        // rollback) and names the item that failed.
        for (const m of plan.moves) {
            try {
                await fsPromises.rename(m.from, m.to);
            } catch (error) {
                console.error('Error moving file:', m.from, '->', m.to, error);
                const code = resolveErrorCode(error);
                if (code === 'EXDEV') {
                    return res.status(400).json({ error: 'Cannot move across different filesystems' });
                }
                if (code === 'EACCES') {
                    return res.status(403).json({ error: 'Permission denied' });
                }
                if (code === 'ENOENT') {
                    return res.status(404).json({ error: `Source no longer exists: ${m.name}` });
                }
                return res.status(500).json({
                    error: `Failed to move ${m.name}: ${error.message}`,
                    failedName: m.name,
                });
            }
        }

        res.json({
            success: true,
            movedCount: plan.moves.length,
            skippedCount: plan.skippedNoOp.length,
            targetDir: resolvedTargetDir,
        });
    } catch (error) {
        console.error('Error moving files:', error);
        const code = resolveErrorCode(error);
        if (code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (code === 'EXDEV') {
            res.status(400).json({ error: 'Cannot move across different filesystems' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// DELETE /api/projects/:projectId/files - Delete file or directory
app.delete('/api/projects/:projectId/files', authenticateToken, async (req, res) => {
    try {
        const { projectId } = req.params;
        const { path: targetPath, type } = req.body;

        // Validate input
        if (!targetPath) {
            return res.status(400).json({ error: 'Path is required' });
        }

        // Resolve the project directory through the DB using the new projectId.
        const projectRoot = await projectsDb.getProjectPathById(projectId);
        if (!projectRoot) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Validate path
        const validation = validatePathInProject(projectRoot, targetPath);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }

        const resolvedPath = validation.resolved;

        // Route to a remote host when the project is backed by one.
        const hostId = lookupRemoteHost(projectRoot);
        if (hostId) {
            // Prevent deleting the project root itself (mirrors the local path below).
            if (resolvedPath === path.resolve(projectRoot)) {
                return res.status(403).json({ error: 'Cannot delete project root directory' });
            }
            const { fsClient } = getRemoteAgentsRuntime();
            await fsClient.delete(hostId, resolvedPath, type);
            return res.json({
                success: true,
                path: resolvedPath,
                type,
                message: 'Deleted successfully'
            });
        }

        // Check if path exists and get stats
        let stats;
        try {
            stats = await fsPromises.stat(resolvedPath);
        } catch {
            return res.status(404).json({ error: 'File or directory not found' });
        }

        // Prevent deleting the project root itself
        if (resolvedPath === path.resolve(projectRoot)) {
            return res.status(403).json({ error: 'Cannot delete project root directory' });
        }

        // Delete based on type
        if (stats.isDirectory()) {
            await fsPromises.rm(resolvedPath, { recursive: true, force: true });
        } else {
            await fsPromises.unlink(resolvedPath);
        }

        res.json({
            success: true,
            path: resolvedPath,
            type: stats.isDirectory() ? 'directory' : 'file',
            message: 'Deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting file/directory:', error);
        if (error.code === 'EACCES') {
            res.status(403).json({ error: 'Permission denied' });
        } else if (error.code === 'ENOENT') {
            res.status(404).json({ error: 'File or directory not found' });
        } else if (error.code === 'ENOTEMPTY') {
            res.status(400).json({ error: 'Directory is not empty' });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
});

// POST /api/projects/:projectId/files/upload - Upload files
// Dynamic import of multer for file uploads
const uploadFilesHandler = async (req, res) => {
    // Dynamic import of multer
    const multer = (await import('multer')).default;

    // Resolve the project + target dir BEFORE multer runs: the staging dir
    // lives inside the project (same filesystem as the target), so the final
    // move is a rename rather than a cross-device copy.
    const { projectId } = req.params;
    const projectRoot = await projectsDb.getProjectPathById(projectId);
    if (!projectRoot) {
        return res.status(404).json({ error: 'Project not found' });
    }
    const targetDir = typeof req.query.targetPath === 'string' ? req.query.targetPath : '';
    let resolvedTargetDir;
    if (!targetDir || targetDir === '.' || targetDir === './') {
        resolvedTargetDir = path.resolve(projectRoot);
    } else {
        const validation = validatePathInProject(projectRoot, targetDir);
        if (!validation.valid) {
            return res.status(403).json({ error: validation.error });
        }
        resolvedTargetDir = validation.resolved;
    }

    // Local or remote decides where the bytes may be staged: a remote project's
    // path names a directory on ANOTHER host, so staging under it would either
    // fail (EACCES) or litter the wrong machine. Resolved before multer because
    // the storage destination needs it up front.
    const hostId = lookupRemoteHost(projectRoot);

    let stagingDir;
    try {
        stagingDir = await resolveUploadStagingDir({ projectRoot, isRemote: Boolean(hostId) });
    } catch (error) {
        console.error('[upload] failed to create staging dir:', error);
        return res.status(500).json({ error: 'Failed to prepare upload directory' });
    }

    const uploadMiddleware = multer({
        storage: multer.diskStorage({
            destination: (req, file, cb) => cb(null, stagingDir),
            filename: (req, file, cb) => {
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                cb(null, `upload-${uniqueSuffix}`);
            }
        }),
        limits: {
            fileSize: MAX_FILE_UPLOAD_SIZE_BYTES,
            files: MAX_FILE_UPLOAD_COUNT
        }
    });

    // Use multer middleware
    uploadMiddleware.array('files', MAX_FILE_UPLOAD_COUNT)(req, res, async (err) => {
        if (err) {
            console.error('Multer error:', err);
            // The `finally` below only covers the post-multer branch, so the
            // staging dir is dropped here too (a rejected upload still got one).
            await removeUploadStagingDir(stagingDir);
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ error: `File too large. Maximum size is ${MAX_FILE_UPLOAD_SIZE_MB}MB.` });
            }
            if (err.code === 'LIMIT_FILE_COUNT') {
                return res.status(400).json({ error: `Too many files. Maximum is ${MAX_FILE_UPLOAD_COUNT} files.` });
            }
            return res.status(500).json({ error: err.message });
        }

        try {
            // `projectRoot` / `resolvedTargetDir` were resolved before multer ran
            // (targetPath comes in on the query string, not the multipart body).
            const { relativePaths, requestedFileCount: requestedFileCountRaw } = req.body;

            // Parse relative paths if provided (for folder uploads)
            let filePaths = [];
            if (relativePaths) {
                try {
                    filePaths = JSON.parse(relativePaths);
                } catch (e) {
                    console.log('[DEBUG] Failed to parse relativePaths:', relativePaths);
                }
            }

            console.log('[DEBUG] File upload request:', {
                projectId,
                targetPath: JSON.stringify(resolvedTargetDir),
                filesCount: req.files?.length,
                relativePaths: filePaths
            });

            if (!req.files || req.files.length === 0) {
                return res.status(400).json({ error: 'No files provided' });
            }

            const parsedRequestedFileCount = Number.parseInt(requestedFileCountRaw, 10);
            const requestedFileCount = Number.isFinite(parsedRequestedFileCount) && parsedRequestedFileCount > 0
                ? parsedRequestedFileCount
                : req.files.length;

            // Route to a remote host when the project is backed by one. The lite
            // fs/write does not create missing parent dirs, so ancestors are
            // created first (mirrors the local mkdir -p below).
            if (hostId) {
                const { fsClient } = getRemoteAgentsRuntime();
                const ensureRemoteParent = async (startDir, stopDir) => {
                    // Ancestor chain from startDir up to (but excluding) stopDir,
                    // deepest first. stopDir is always an ancestor of startDir.
                    const chain = [];
                    let cursor = startDir;
                    while (cursor !== stopDir && (cursor.startsWith(stopDir + path.sep) || cursor === stopDir)) {
                        chain.push(cursor);
                        const next = path.dirname(cursor);
                        if (next === cursor) break;
                        cursor = next;
                    }
                    // First existing level scanning deepest→shallowest; every
                    // level shallower than it must already exist.
                    let deepestExisting = -1;
                    for (let i = 0; i < chain.length; i++) {
                        const s = await fsClient.stat(hostId, chain[i]);
                        if (s.exists) { deepestExisting = i; break; }
                    }
                    // Create missing dirs top-down (shallowest missing first).
                    for (let i = (deepestExisting === -1 ? chain.length : deepestExisting) - 1; i >= 0; i--) {
                        await fsClient.create(hostId, path.dirname(chain[i]), 'directory', path.basename(chain[i]));
                    }
                };

                // Ensure the target directory itself exists on the remote host.
                await ensureRemoteParent(resolvedTargetDir, path.resolve(projectRoot));

                const uploadedFiles = [];
                for (let i = 0; i < req.files.length; i++) {
                    const file = req.files[i];
                    // Use relative path if provided (for folder uploads), otherwise use originalname
                    const fileName = (filePaths && filePaths[i]) ? filePaths[i] : file.originalname;
                    const destPath = path.join(resolvedTargetDir, fileName);

                    // Validate destination path
                    const destValidation = validatePathInProject(projectRoot, destPath);
                    if (!destValidation.valid) {
                        continue;
                    }

                    // Ensure parent directory exists for nested folder uploads.
                    await ensureRemoteParent(path.dirname(destPath), resolvedTargetDir);

                    // Streamed in 4MiB chunks over the upload RPCs — the whole
                    // file never lands in one Buffer/frame (the old single-frame
                    // base64 path capped out at 32MB).
                    const pushed = await pushFileToRemote(
                        { fsClient, hostId },
                        file.path,
                        destValidation.resolved,
                    );

                    uploadedFiles.push({
                        name: fileName,
                        path: destValidation.resolved,
                        size: pushed.size,
                        mimeType: file.mimetype
                    });
                }

                return res.json({
                    success: true,
                    files: uploadedFiles,
                    uploadedCount: uploadedFiles.length,
                    requestedFileCount,
                    targetPath: resolvedTargetDir,
                    message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`
                });
            }

            // Stage → move. Same filesystem, so this is a rename (no 2× disk
            // spike); EXDEV falls back to a copy inside the helper.
            const uploadedFiles = [];
            for (let i = 0; i < req.files.length; i++) {
                const file = req.files[i];
                const fileName = (filePaths && filePaths[i]) ? filePaths[i] : file.originalname;
                const destPath = path.join(resolvedTargetDir, fileName);

                const destValidation = validatePathInProject(projectRoot, destPath);
                if (!destValidation.valid) {
                    continue;
                }

                const parentDir = path.dirname(destPath);
                await fsPromises.mkdir(parentDir, { recursive: true });
                await moveStagedFileIntoPlace(file.path, destPath);

                uploadedFiles.push({
                    name: fileName,
                    path: destPath,
                    size: file.size,
                    mimeType: file.mimetype
                });
            }

            res.json({
                success: true,
                files: uploadedFiles,
                uploadedCount: uploadedFiles.length,
                requestedFileCount,
                targetPath: resolvedTargetDir,
                message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`
            });
        } catch (error) {
            console.error('Error uploading files:', error);
            if (error.code === 'EACCES') {
                res.status(403).json({ error: 'Permission denied' });
            } else {
                res.status(500).json({ error: error.message });
            }
        } finally {
            await removeUploadStagingDir(stagingDir);
        }
    });
};

app.post('/api/projects/:projectId/files/upload', authenticateToken, uploadFilesHandler);

// Chat image uploads moved to POST /api/assets/images (server/modules/assets),
// which stores them in the global ~/.cloudcli/assets folder.

// Get token usage for a specific session. `projectId` is the DB primary key;
// the Claude branch below resolves it to an absolute path via the DB.
app.get('/api/projects/:projectId/sessions/:sessionId/token-usage', authenticateToken, async (req, res) => {
    try {
        const { projectId, sessionId } = req.params;
        const homeDir = os.homedir();

        // Allow only safe characters in sessionId
        const safeSessionId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '');
        if (!safeSessionId || safeSessionId !== String(sessionId)) {
            return res.status(400).json({ error: 'Invalid sessionId' });
        }

        // Provider artifacts on disk (JSONL file names, OpenCode sqlite rows)
        // are keyed by the provider-native session id, while the caller sends
        // the app-facing id. Resolve provider and id mapping from the indexed
        // session row so the frontend does not choose provider-specific paths.
        const sessionRow = sessionsDb.getSessionById(safeSessionId);
        if (!sessionRow) {
            return res.status(404).json({ error: 'Session not found', sessionId: safeSessionId });
        }

        const provider = sessionRow.provider || 'claude';
        const providerNativeSessionId = sessionRow?.provider_session_id || safeSessionId;

        // Handle Codex sessions
        if (provider === 'codex') {
            const codexSessionsDir = path.join(homeDir, '.codex', 'sessions');

            // Find the session file by searching for the session ID
            const findSessionFile = async (dir) => {
                try {
                    const entries = await fsPromises.readdir(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        const fullPath = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            const found = await findSessionFile(fullPath);
                            if (found) return found;
                        } else if (entry.name.includes(providerNativeSessionId) && entry.name.endsWith('.jsonl')) {
                            return fullPath;
                        }
                    }
                } catch (error) {
                    // Skip directories we can't read
                }
                return null;
            };

            const sessionFilePath = await findSessionFile(codexSessionsDir);

            if (!sessionFilePath) {
                return res.status(404).json({ error: 'Codex session file not found', sessionId: safeSessionId });
            }

            // Read and parse the Codex JSONL file
            let fileContent;
            try {
                fileContent = await fsPromises.readFile(sessionFilePath, 'utf8');
            } catch (error) {
                if (error.code === 'ENOENT') {
                    return res.status(404).json({ error: 'Session file not found', path: sessionFilePath });
                }
                throw error;
            }
            const lines = fileContent.trim().split('\n');
            let inputTokens = 0;
            let outputTokens = 0;
            let totalTokens = 0;
            let contextWindow = 200000; // Default for Codex/OpenAI

            // Find the latest token_count event with info (scan from end)
            for (let i = lines.length - 1; i >= 0; i--) {
                try {
                    const entry = JSON.parse(lines[i]);

                    // Codex stores token info in event_msg with type: "token_count"
                    if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload?.info) {
                        const tokenInfo = entry.payload.info;
                        if (tokenInfo.total_token_usage) {
                            inputTokens = tokenInfo.total_token_usage.input_tokens || 0;
                            outputTokens = tokenInfo.total_token_usage.output_tokens || 0;
                            totalTokens = tokenInfo.total_token_usage.total_tokens || inputTokens + outputTokens;
                        }
                        if (tokenInfo.model_context_window) {
                            contextWindow = tokenInfo.model_context_window;
                        }
                        break; // Stop after finding the latest token count
                    }
                } catch (parseError) {
                    // Skip lines that can't be parsed
                    continue;
                }
            }

            return res.json({
                used: totalTokens,
                total: contextWindow,
                inputTokens,
                outputTokens,
                breakdown: {
                    input: inputTokens,
                    output: outputTokens
                }
            });
        }

        // Handle OpenCode sessions (opencode-family CLI; token usage lives in
        // the shared opencode SQLite database).
        if (provider === 'opencode') {
            const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
            if (!fs.existsSync(dbPath)) {
                return res.status(404).json({ error: 'OpenCode db not found' });
            }

            let db;
            try {
                db = new Database(dbPath, { readonly: true, fileMustExist: true });
            } catch {
                return res.status(404).json({ error: 'OpenCode db not found' });
            }
            try {
                const row = db.prepare(
                    `SELECT tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write
                     FROM session WHERE id = ?`
                ).get(providerNativeSessionId);
                if (!row) {
                    return res.status(404).json({ error: 'OpenCode session not found', sessionId: safeSessionId });
                }

                const inputTokens = Number(row.tokens_input || 0) + Number(row.tokens_cache_read || 0);
                const outputTokens = Number(row.tokens_output || 0);
                const used = Number(row.tokens_input || 0)
                    + Number(row.tokens_output || 0)
                    + Number(row.tokens_reasoning || 0)
                    + Number(row.tokens_cache_read || 0)
                    + Number(row.tokens_cache_write || 0);

                return res.json({
                    used,
                    total: 200000,
                    inputTokens,
                    outputTokens,
                    breakdown: {
                        input: inputTokens,
                        output: outputTokens
                    }
                });
            } finally {
                db.close();
            }
        }

        // Handle dsh sessions. dsh has no claude-style transcript: per-step
        // usage lives in the session log's `assistant/message` records and in
        // its `session_projcache` snapshot. Both report the LATEST step, which
        // is what the composer badge (current context / window) wants — the
        // snapshot also knows the model's real context window.
        if (provider === 'dsh') {
            const usage = await resolveDshSessionTokenUsage({
                sessionId: providerNativeSessionId,
                projectPath: sessionRow?.project_path || null,
                logPath: sessionRow?.jsonl_path || null,
            });
            if (usage) {
                return res.json(usage);
            }
            // Brand-new session with no step recorded yet: a zeroed budget
            // keeps the response shape the frontend expects.
            const emptyWindow = typeof cfg.server.contextWindow === 'number' && cfg.server.contextWindow > 0
                ? cfg.server.contextWindow
                : 160000;
            return res.json({
                used: 0,
                total: emptyWindow,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheCreationTokens: 0,
                cacheTokens: 0,
                breakdown: {
                    input: 0,
                    output: 0
                }
            });
        }

        // Handle Qoder sessions: qoder has no local sqlite token ledger — usage
        // (credits/costUsd) is reported by the runtime's terminal `result`
        // event, not a queryable store. Historical browsing returns a zeroed
        // token structure so the UI keeps the same response shape.
        if (provider === 'qoder') {
            return res.json({
                used: 0,
                total: 0,
                inputTokens: 0,
                outputTokens: 0,
                breakdown: {
                    input: 0,
                    output: 0
                },
                tokens: { inputTokens: 0, outputTokens: 0 },
            });
        }

        // Handle Claude sessions (default)
        // Resolve the project path through the DB using the caller-supplied
        // `projectId`. Legacy code here called extractProjectDirectory with a
        // folder-encoded project name; the migration centralizes that lookup
        // in the projects table.
        const projectPath = await projectsDb.getProjectPathById(projectId);
        if (!projectPath) {
            return res.status(404).json({ error: 'Project not found' });
        }

        // Construct the JSONL file path
        // Claude stores session files in ~/.claude/projects/[encoded-project-path]/[session-id].jsonl
        // The encoding replaces any non-alphanumeric character (except -) with -
        const encodedPath = projectPath.replace(/[^a-zA-Z0-9-]/g, '-');
        const projectDir = path.join(homeDir, '.claude', 'projects', encodedPath);

        // Prefer the indexed transcript path (already produced by the trusted
        // session synchronizer); fall back to the conventional location
        // derived from the provider-native session id.
        let jsonlPath = sessionRow?.jsonl_path;
        if (!jsonlPath) {
            jsonlPath = path.join(projectDir, `${providerNativeSessionId}.jsonl`);

            // Constrain the constructed path to projectDir (the id is
            // caller-influenced in this fallback branch).
            const rel = path.relative(path.resolve(projectDir), path.resolve(jsonlPath));
            if (rel.startsWith('..') || path.isAbsolute(rel)) {
                return res.status(400).json({ error: 'Invalid path' });
            }
        }

        // Read and parse the JSONL file
        let fileContent;
        try {
            fileContent = await fsPromises.readFile(jsonlPath, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'Session file not found', path: jsonlPath });
            }
            throw error; // Re-throw other errors to be caught by outer try-catch
        }
        const parsedContextWindow = typeof cfg.server.contextWindow === 'number' ? cfg.server.contextWindow : undefined;
        const contextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : 160000;

        // Current context = the newest real assistant step. The parser skips
        // `<synthetic>` entries (a failed turn's zero-usage API-error message
        // used to shadow the real previous step and report 0 tokens).
        res.json(parseClaudeTranscriptTokenUsage(fileContent, contextWindow));
    } catch (error) {
        console.error('Error reading session token usage:', error);
        res.status(500).json({ error: 'Failed to read session token usage' });
    }
});

// Helper function to convert permissions to rwx format
function permToRwx(perm) {
    const r = perm & 4 ? 'r' : '-';
    const w = perm & 2 ? 'w' : '-';
    const x = perm & 1 ? 'x' : '-';
    return r + w + x;
}

// Directories that are almost never interesting for a project tree but can
// contain tens of thousands of files. Skipping them before recursion keeps
// traversal time bounded on large monorepos and high-latency filesystems
// (NFS / SMB).
const IGNORED_DIRS = new Set([
    // JS / TS toolchains
    'node_modules', 'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
    // VCS
    '.git', '.svn', '.hg',
    // Python
    '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
    // Rust / Go / Java / Ruby
    'target', 'vendor',
    // Build output / IDE
    '.gradle', '.idea', 'coverage', '.nyc_output'
]);

const FS_CONCURRENCY = Number.isFinite(cfg.runtime.fsConcurrency) && cfg.runtime.fsConcurrency > 0
    ? cfg.runtime.fsConcurrency
    : 64;
let activeFsOperations = 0;
const pendingFsOperations = [];

async function acquire() {
    if (activeFsOperations < FS_CONCURRENCY) {
        activeFsOperations += 1;
        return;
    }

    await new Promise((resolve) => {
        pendingFsOperations.push(resolve);
    });
}

function release() {
    const next = pendingFsOperations.shift();
    if (next) {
        next();
        return;
    }

    activeFsOperations = Math.max(0, activeFsOperations - 1);
}

async function getFileTree(dirPath, maxDepth = 3, currentDepth = 0, showHidden = true, ignoredDirPaths = null) {
    // Using fsPromises from import
    let entries;
    try {
        await acquire();
        try {
            entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
        } finally {
            release();
        }
    } catch (error) {
        // Only log non-permission errors to avoid spam
        if (error.code !== 'EACCES' && error.code !== 'EPERM') {
            console.error('Error reading directory:', error);
        }
        return [];
    }

    const filteredEntries = entries.filter((entry) => {
        if (!entry.isDirectory()) {
            return true;
        }
        // Hardcoded noise list, plus whatever git itself reports as ignored for
        // this repository (only the /files tree passes the latter, so the
        // shallow folder-browser callers keep their previous behaviour).
        return !IGNORED_DIRS.has(entry.name)
            && !(ignoredDirPaths && ignoredDirPaths.has(path.join(dirPath, entry.name)));
    });

    // Process every entry in parallel. On high-latency filesystems (NFS/SMB)
    // serial stat() was the real bottleneck — issuing them concurrently lets
    // the kernel pipeline the round-trips and the recursive calls overlap too.
    const items = await Promise.all(filteredEntries.map(async (entry) => {
        const itemPath = path.join(dirPath, entry.name);
        const item = {
            name: entry.name,
            path: itemPath,
            type: entry.isDirectory() ? 'directory' : 'file'
        };

        // Get file stats for additional metadata
        try {
            await acquire();
            try {
              const stats = await fsPromises.lstat(itemPath);
              item.size = stats.size;
              item.modified = stats.mtime.toISOString();

              // Mark symlinks so UI can distinguish them
              if (stats.isSymbolicLink()) {
                item.isSymlink = true;

                // A symlink may point to a directory; classify it as one so it
                // shows up in directory listings (e.g. the project folder
                // browser). We do not recurse into it — the recursion below is
                // gated on entry.isDirectory(), which is false for symlinks —
                // avoiding cycles and broken targets.
                try {
                  const targetStats = await fsPromises.stat(itemPath);
                  if (targetStats.isDirectory()) {
                    item.type = 'directory';
                  }
                } catch {
                  // Broken or unreadable symlink target — leave as 'file'.
                }
              }

              // Convert permissions to rwx format
              const mode = stats.mode;
              const ownerPerm = (mode >> 6) & 7;
              const groupPerm = (mode >> 3) & 7;
              const otherPerm = mode & 7;
              item.permissions =
                ((mode >> 6) & 7).toString() +
                ((mode >> 3) & 7).toString() +
                (mode & 7).toString();
              item.permissionsRwx =
                permToRwx(ownerPerm) +
                permToRwx(groupPerm) +
                permToRwx(otherPerm);
            } finally {
                release();
            }
        } catch (statError) {
            // If stat fails, provide default values
            item.size = 0;
            item.modified = null;
            item.permissions = '000';
            item.permissionsRwx = '---------';
        }

        if (entry.isDirectory() && currentDepth < maxDepth) {
            // Recurse. Let readdir's own EACCES bubble up through the catch in
            // the recursive call rather than doing a separate access() probe
            // (which doubled the round-trip count on SMB without adding info).
            // The recursive call starts with a bounded readdir; holding a permit
            // for the whole subtree can deadlock when sibling directories are
            // waiting on their own children.
            item.children = await getFileTree(itemPath, maxDepth, currentDepth + 1, showHidden);
        }

        return item;
    }));

    return items.sort((a, b) => {
        if (a.type !== b.type) {
            return a.type === 'directory' ? -1 : 1;
        }
        return a.name.localeCompare(b.name);
    });
}

const SERVER_PORT = cfg.server.port;
const HOST = cfg.server.host;
const DISPLAY_HOST = getConnectableHost(HOST);
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (error.code === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', error.message);
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();

        // 通知中心服务必须等 notifications 表落库后再实例化（上面的
        // initializeDatabase() 已经建表，createNotificationsDb 的 prepare 才能过）。
        // emit 走与 broadcastTask 同款全客户端 fan-out；扫描消费者挂在 onTaskCompleted。
        const notificationsDb = createNotificationsDb();
        notificationsService = createNotificationsService(notificationsDb, {
            broadcast: (event) => broadcastTask(event),
            maxRows: 500,
        });
        // 告警扫描器：会话结束时读 run.events 提取 lovdex-alert 标记。
        // 必须在 notificationsService 赋值之后注入（registry 是模块级单例）。
        setSessionAlertScanner(createSessionAlertScanner({
            getSessionById: (id) => sessionsDb.getSessionById(id),
            getTaskBySession: (id) => tasksDb.getTaskBySessionId(id),
            notifications: notificationsService,
        }));

        // 收件箱 skill：状态从磁盘推导，装/卸走 provider skills 层（claude）。
        const alertSkillService = createAlertSkillService();
        app.use('/api/notifications', authenticateToken, buildNotificationsRouter(notificationsService, alertSkillService));

        // 常用语：同样必须等 initializeDatabase() 建完表再实例化，
        // createQuickRepliesDb 里的 prepare 会校验表存在。
        const quickRepliesService = createQuickRepliesService(createQuickRepliesDb());
        app.use('/api/quick-replies', authenticateToken, buildQuickRepliesRouter(quickRepliesService));

        // REEF 待办镜像服务：reef_todo_links 表刚由 initializeDatabase() 建好。
        // 项目名取 custom_project_name，回退路径末段。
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

        // 启动时比对内置 vs 已安装版本，落后就发一条 info 通知（进收件箱、
        // 计角标、不弹窗）。失败绝不阻塞启动。
        try {
            const skillStatus = alertSkillService.getStatus();
            if (skillStatus.installed && skillStatus.hasUpdate) {
                notificationsService.emit({
                    severity: 'info',
                    title: `收件箱技能有新版本 v${skillStatus.bundledVersion}`,
                    body: `已安装 v${skillStatus.installedVersion}。到设置页更新后，任务的告警格式才与后端一致。`,
                    code: 'skill_update',
                });
            }
        } catch (error) {
            console.warn('[notifications] skill update check failed', error);
        }

        // Prime the remote-projects routing index AFTER the DB is ready (it is a
        // projection of the projects table); project create/delete refresh it.
        try {
            refreshRemoteProjectsIndex(projectsDb.listPathsWithRemoteHost());
        } catch (error) {
            console.error('[remote-agents] initial projects index refresh failed:', error);
        }

        // Scheduled tasks: start the 15s tick dispatch. Failure to start must
        // not block the server — surface the error and continue.
        try {
            schedulerService.start();
        } catch (error) {
            console.error('[scheduler] start failed:', error instanceof Error ? error.message : error);
        }

        // 清理 Lovdex助手 工作区里 is_operator=0 的历史残留会话（破坏性，日志兜底）。
        try {
            const cleaned = await cleanOperatorWorkspaceLegacySessions();
            if (cleaned.removed > 0 || cleaned.failed > 0) {
                console.log(`[INFO] Cleaned ${cleaned.removed} orphaned non-operator session(s) from the Lovdex 助手 workspace${cleaned.failed > 0 ? ` (${cleaned.failed} failed)` : ''}`);
            }
        } catch (error) {
            console.warn('[WARN] Could not clean operator workspace legacy sessions:', error instanceof Error ? error.message : String(error));
        }

        // global error middleware must be last
        app.use((err, req, res, next) => {
            if (err instanceof AppError) {
                return res.status(err.statusCode).json({
                    success: false,
                    error: {
                        code: err.code,
                        message: err.message,
                        details: err.details,
                    },
                });
            }

            console.error(err);

            return res.status(500).json({
                success: false,
                error: {
                    code: 'INTERNAL_ERROR',
                    message: 'Internal server error',
                },
            });
        });

        // Log Claude implementation mode
        console.log(`${c.info('[INFO]')} Using Claude Agents SDK for Claude integration`);
        console.log('');

        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            // 启动 token 用量采集：延迟首扫（回填历史 transcript）+ 之后每分钟增量。
            tokenUsageIngest.start();

            console.log('');
            console.log(c.dim('═'.repeat(63)));
            console.log(`  ${c.bright('Lovdex Server - Ready')}`);
            console.log(c.dim('═'.repeat(63)));
            console.log('');
            console.log(`${c.info('[INFO]')} Server URL:  ${c.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${c.info('[INFO]')} Installed at: ${c.dim(appInstallPath)}`);
            console.log(`${c.tip('[TIP]')}  Run "cloudcli status" for full configuration details`);
            console.log('');

            // Re-establish any per-host ssh -R tunnels whose hosts have one
            // configured (survives backend restarts).
            try {
                remoteTunnels.syncFromHosts(remoteHostsDb.list());
            } catch (error) {
                console.warn('[remote-tunnel] boot sync failed:', error instanceof Error ? error.message : String(error));
            }

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();
        });

        await closeSessionsWatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', err?.message || err);
            }
            try {
                llmProxyManager.stop();
            } catch (err) {
                console.error('[llm-proxy] stop during shutdown failed:', err?.message || err);
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
