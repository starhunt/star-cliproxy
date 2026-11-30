import { afterEach, describe, expect, it } from 'vitest';
import { request as httpRequest } from 'node:http';
import { ChannelBridge, type BridgeServerOptions } from './bridge-server.js';

// provider.execute가 실제 claude를 spawn하므로, 여기서는 실행 경로를 타지 않는
// HTTP 동작(health / 인증 / 입력 검증 / 라우팅)만 검증한다.

let bridge: ChannelBridge | null = null;
let portCounter = 18990;

function baseOpts(overrides?: Partial<BridgeServerOptions>): BridgeServerOptions {
  return {
    port: portCounter++,
    cliPath: 'claude',
    defaultModel: 'claude-sonnet-4-6',
    timeoutMs: 5000,
    ...overrides,
  };
}

async function boot(overrides?: Partial<BridgeServerOptions>): Promise<{ port: number; base: string }> {
  const opts = baseOpts(overrides);
  bridge = new ChannelBridge(opts);
  await bridge.listen();
  return { port: opts.port, base: `http://127.0.0.1:${opts.port}` };
}

afterEach(async () => {
  await bridge?.close();
  bridge = null;
});

describe('ChannelBridge HTTP', () => {
  it('responds to /health without auth', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe('star-cliproxy-channel-bridge');
    expect(body.model).toBe('claude-sonnet-4-6');
  });

  it('rejects job submission without bearer token when api_key set', async () => {
    const { base } = await boot({ apiKey: 'secret-token' });
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    expect(res.status).toBe(401);
  });

  it('allows /health even when api_key set (no auth required)', async () => {
    const { base } = await boot({ apiKey: 'secret-token' });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
  });

  it('returns 400 when prompt is missing', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-6' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.error).toContain('prompt');
  });

  it('returns 404 for unknown job id', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/jobs/does-not-exist`);
    expect(res.status).toBe(404);
  });

  // --- 브라우저 경유(drive-by) 제출 차단 (#53) ---
  // 브라우저는 text/plain POST를 preflight 없이 보낼 수 있으므로 JSON이 아니면 받지 않는다.
  it('rejects job submission that is not application/json', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    expect(res.status).toBe(415);
  });

  it('rejects media types that merely start with application/json', async () => {
    const { base } = await boot();
    for (const type of ['application/jsonp', 'application/json-evil']) {
      const res = await fetch(`${base}/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': type },
        body: JSON.stringify({ prompt: 'hello' }),
      });
      expect(res.status).toBe(415);
    }
  });

  it('accepts application/json with a charset parameter', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ model: 'x' }),
    });
    expect(res.status).toBe(400); // 415가 아니라 본문 검증까지 도달
  });

  it('rejects requests carrying a browser Origin header', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ prompt: 'hello' }),
    });
    expect(res.status).toBe(403);
  });

  // DNS rebinding: 공격자 도메인이 127.0.0.1로 해석되면 Host 헤더는 공격자 도메인이다.
  it('rejects requests whose Host header is not the loopback bridge address', async () => {
    const { port } = await boot();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/jobs/any',
        method: 'GET',
        headers: { Host: `evil.example:${port}` },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('accepts localhost as Host for the loopback bridge', async () => {
    const { port } = await boot();
    const res = await fetch(`http://localhost:${port}/jobs/does-not-exist`).catch(() => null);
    // localhost가 ::1로만 해석되는 환경에서는 연결 자체가 실패할 수 있다 — 그 경우는 검증 대상 아님
    if (res) expect(res.status).toBe(404);
  });

  it('accepts a port-less Host when the bridge listens on the default port', () => {
    // 80번은 테스트에서 바인딩할 수 없으므로 판정 로직만 직접 확인한다
    const onPort80 = new ChannelBridge(baseOpts({ port: 80 })) as unknown as {
      rejectBrowserRequest(req: { headers: Record<string, string> }): string | null;
    };
    expect(onPort80.rejectBrowserRequest({ headers: { host: '127.0.0.1' } })).toBeNull();
    expect(onPort80.rejectBrowserRequest({ headers: { host: 'evil.example' } })).not.toBeNull();
  });

  it('returns 404 for unknown route', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
  });
});
