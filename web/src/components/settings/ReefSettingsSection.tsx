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

  useEffect(() => {
    void load();
  }, [load]);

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
                <Button size="sm" type="submit" disabled={busy}>
                  验证
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setChallengeId('');
                    setCode('');
                  }}
                >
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
              <Button size="sm" type="submit" disabled={busy}>
                登录 REEF
              </Button>
            </form>
          )}
          {error ? <div className="text-sm text-destructive">{error}</div> : null}
        </div>
      )}
    </section>
  );
}
