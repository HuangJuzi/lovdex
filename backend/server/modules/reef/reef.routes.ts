import { Router } from 'express';

import { AppError, asyncHandler } from '@/shared/utils.js';
import type { ReefClient } from './reef-client.js';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function buildReefRouter(deps: { client: ReefClient }) {
  const router = Router();

  router.get(
    '/status',
    asyncHandler(async (_req, res) => {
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
    }),
  );

  router.post(
    '/login',
    asyncHandler(async (req, res) => {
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
    }),
  );

  router.post(
    '/login/verify',
    asyncHandler(async (req, res) => {
      const user = typeof req.body?.user === 'string' ? req.body.user.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId : '';
      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      if (!user || !password || !challengeId || !code) {
        throw new AppError('用户名、密码、challengeId 和验证码均不能为空', {
          code: 'REEF_INVALID_INPUT',
          statusCode: 400,
        });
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
    }),
  );

  router.post(
    '/logout',
    asyncHandler(async (_req, res) => {
      deps.client.clearSession();
      res.json({ loggedIn: false });
    }),
  );

  return router;
}

export default buildReefRouter;
