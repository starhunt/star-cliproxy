import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchPublicUrl, fetchWithAddressGuard, isBlockedAddress } from './safe-fetch.js';

const servers: Server[] = [];

async function serve(
  host: string,
  handler: Parameters<typeof createServer>[1],
): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

const OPTS = { timeoutMs: 3000, maxBytes: 1024 };

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '127.8.8.8', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.50',
    '169.254.169.254', '0.0.0.0', '100.64.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', 'fc00::1',
    // IPv4-mapped IPv6 — 문자열 패턴 검사로는 빠져나가던 형태
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '::ffff:c0a8:32',
    'not-an-ip',
  ])('내부/비공개 주소 %s 는 차단', (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    '공인 주소 %s 는 허용',
    (address) => {
      expect(isBlockedAddress(address)).toBe(false);
    },
  );
});

describe('fetchPublicUrl — 내부 대상 차단', () => {
  it('loopback IP 리터럴 거부', async () => {
    const port = await serve('127.0.0.1', (_req, res) => res.end('secret'));
    await expect(fetchPublicUrl(`http://127.0.0.1:${port}/`, OPTS)).rejects.toThrow(/private|internal/i);
  });

  it('IPv4-mapped IPv6 리터럴 거부', async () => {
    const port = await serve('127.0.0.1', (_req, res) => res.end('secret'));
    await expect(fetchPublicUrl(`http://[::ffff:127.0.0.1]:${port}/`, OPTS)).rejects.toThrow(/private|internal/i);
  });

  it('미지정 주소([::]) 거부', async () => {
    await expect(fetchPublicUrl('http://[::]:9/', OPTS)).rejects.toThrow(/private|internal/i);
  });

  // 호스트명 문자열이 아니라 해석 결과 IP로 판정하는지 확인한다.
  // (localhost는 문자열로도 걸리던 이름이지만, 여기서는 DNS 해석 경로를 탄다.)
  it('내부 IP로 해석되는 호스트명 거부', async () => {
    const port = await serve('127.0.0.1', (_req, res) => res.end('secret'));
    await expect(fetchPublicUrl(`http://localhost:${port}/`, OPTS)).rejects.toThrow(/private|internal/i);
  });

  it('http/https 외 프로토콜 거부', async () => {
    await expect(fetchPublicUrl('file:///etc/passwd', OPTS)).rejects.toThrow(/protocol/i);
  });
});

describe('fetchWithAddressGuard — 리다이렉트·크기 제한', () => {
  const allowAll = () => false;

  it('정상 응답은 본문과 content-type을 돌려준다', async () => {
    const port = await serve('127.0.0.1', (_req, res) => {
      res.setHeader('Content-Type', 'image/png');
      res.end(Buffer.from([1, 2, 3]));
    });
    const result = await fetchWithAddressGuard(`http://127.0.0.1:${port}/a.png`, OPTS, allowAll);
    expect([...result.data]).toEqual([1, 2, 3]);
    expect(result.mediaType).toBe('image/png');
  });

  it('리다이렉트를 따라가되 각 단계 대상을 다시 검증한다', async () => {
    const internalPort = await serve('::1', (_req, res) => res.end('secret'));
    const publicPort = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(302, { Location: `http://[::1]:${internalPort}/secret` });
      res.end();
    });
    // 첫 대상(127.0.0.1)만 "공인"으로 취급 → 리다이렉트 대상(::1)에서 막혀야 한다
    const guard = (address: string) => address !== '127.0.0.1';
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${publicPort}/`, OPTS, guard))
      .rejects.toThrow(/private|internal/i);
  });

  it('허용된 대상으로의 리다이렉트는 따라간다', async () => {
    const port = await serve('127.0.0.1', (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { Location: '/final' });
        res.end();
        return;
      }
      res.end('ok');
    });
    const result = await fetchWithAddressGuard(`http://127.0.0.1:${port}/start`, OPTS, allowAll);
    expect(result.data.toString()).toBe('ok');
  });

  it('리다이렉트 횟수 상한을 넘으면 실패', async () => {
    const port = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(302, { Location: '/loop' });
      res.end();
    });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/loop`, OPTS, allowAll))
      .rejects.toThrow(/redirect/i);
  });

  it('크기 상한을 넘는 본문은 중단', async () => {
    const port = await serve('127.0.0.1', (_req, res) => res.end(Buffer.alloc(4096)));
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll))
      .rejects.toThrow(/too large/i);
  });

  it('HTTP 오류 상태는 실패', async () => {
    const port = await serve('127.0.0.1', (_req, res) => { res.statusCode = 404; res.end(); });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll))
      .rejects.toThrow(/HTTP 404/);
  });
});
