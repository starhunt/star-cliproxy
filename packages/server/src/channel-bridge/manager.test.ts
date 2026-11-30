import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ChannelBridgeManager } from './manager.js';

describe('ChannelBridgeManager.resolveApiKey', () => {
  it('설정된 api_key가 있으면 그대로 쓴다', () => {
    const manager = new ChannelBridgeManager();
    expect(manager.resolveApiKey('configured-key')).toBe('configured-key');
  });

  // 키가 없으면 무인증 bridge가 뜨지 않도록 프로세스 수명 동안 유효한 임의 키를 만든다 (#53)
  it('api_key가 없으면 추측 불가능한 키를 생성하고 재사용한다', () => {
    const manager = new ChannelBridgeManager();
    const first = manager.resolveApiKey(undefined);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(manager.resolveApiKey(undefined)).toBe(first);
    expect(manager.resolveApiKey('')).toBe(first);
  });

  it('매니저마다 다른 키를 생성한다', () => {
    expect(new ChannelBridgeManager().resolveApiKey(undefined))
      .not.toBe(new ChannelBridgeManager().resolveApiKey(undefined));
  });
});

// start()가 실제로 띄운 프로세스의 환경을 확인한다 — resolveApiKey만 검증해서는
// "키를 만들었지만 bridge에 넘기지 않는" 배선 누락을 잡지 못한다.
describe('ChannelBridgeManager.start — 자식 프로세스 환경 배선', () => {
  // 테스트마다 다른 포트를 쓴다 — 앞 테스트의 bridge가 완전히 내려가기 전에 같은 포트를 잡으면
  // 새 bridge는 EADDRINUSE로 죽고 이전 bridge가 응답해 엉뚱한 키가 보인다.
  let nextPort = 18970;
  // 어떤 경로든 자기 환경 일부를 JSON으로 돌려주는 가짜 bridge (/health 200으로 ready 판정 통과).
  // exec로 셸을 node로 교체한다 — 그러지 않으면 Linux에서 manager.stop()의 SIGTERM이 sh까지만 가고
  // node(손자 프로세스)는 포트를 잡은 채 남는다.
  const FAKE_BRIDGE = `exec "${process.execPath}" -e "require('http').createServer((q,s)=>s.end(JSON.stringify({key:process.env.BRIDGE_API_KEY||null,admin:process.env.ADMIN_TOKEN||null,proxy:process.env.PROXY_API_KEY||null}))).listen(+process.env.BRIDGE_PORT,'127.0.0.1')"`;

  let manager: ChannelBridgeManager | null = null;
  const savedAdmin = process.env.ADMIN_TOKEN;
  const savedProxy = process.env.PROXY_API_KEY;

  afterEach(async () => {
    await manager?.stop();
    manager = null;
    if (savedAdmin === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = savedAdmin;
    if (savedProxy === undefined) delete process.env.PROXY_API_KEY; else process.env.PROXY_API_KEY = savedProxy;
  });

  async function startAndReadEnv(apiKey?: string): Promise<{ key: string | null; admin: string | null; proxy: string | null }> {
    process.env.ADMIN_TOKEN = 'admin-secret-for-test';
    process.env.PROXY_API_KEY = 'sk-proxy-secret-for-test';
    manager = new ChannelBridgeManager();
    const port = nextPort++;
    await manager.start({
      port, apiKey, cliPath: 'claude', defaultModel: 'm', timeoutMs: 5000, command: FAKE_BRIDGE,
    });
    const res = await fetch(`http://127.0.0.1:${port}/env`);
    return await res.json() as { key: string | null; admin: string | null; proxy: string | null };
  }

  it.skipIf(process.platform === 'win32')('api_key 미설정이면 생성한 키를 bridge에 넘긴다', async () => {
    const env = await startAndReadEnv(undefined);
    expect(env.key).toMatch(/^[0-9a-f]{64}$/);
    expect(env.key).toBe(manager!.resolveApiKey(undefined));
  });

  it.skipIf(process.platform === 'win32')('설정된 api_key는 그대로 넘긴다', async () => {
    expect((await startAndReadEnv('configured-key')).key).toBe('configured-key');
  });

  it.skipIf(process.platform === 'win32')('bridge 프로세스는 프록시 시크릿을 상속하지 않는다', async () => {
    const env = await startAndReadEnv(undefined);
    expect(env.admin).toBeNull();
    expect(env.proxy).toBeNull();
  });
});

describe('standalone bridge 진입점 (start.ts)', () => {
  const entry = fileURLToPath(new URL('./start.ts', import.meta.url));

  it('BRIDGE_API_KEY 없이는 기동을 거부한다', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, BRIDGE_PORT: '18969', BRIDGE_CLI_PATH: 'claude' };
    delete env.BRIDGE_API_KEY;
    delete env.BRIDGE_ALLOW_UNAUTHENTICATED;
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry], { env, timeout: 20_000, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('BRIDGE_API_KEY is required');
  }, 30_000);
});
