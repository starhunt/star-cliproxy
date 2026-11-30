import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { LookupAddress } from 'node:dns';
import { fetchPublicUrl, fetchWithAddressGuard, guardedLookup, isBlockedAddress } from './safe-fetch.js';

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
    // IPv4를 품거나 터널링하는 IPv6 대역 — 내부 IPv4로 변환·라우팅될 수 있다
    '::127.0.0.1',              // IPv4-compatible (deprecated)
    '64:ff9b:1::a00:1',         // NAT64 local-use prefix
    '2002:7f00:1::1',           // 6to4
    '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
    'fec0::1',                  // site-local (deprecated)
    '2001:db8::1',              // documentation
    '192.0.2.1', '198.51.100.1', '203.0.113.1', // IPv4 documentation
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

// 문자열 필터로는 잡을 수 없는 경우: 평범한 공인 도메인이 내부 IP로 해석된다.
describe('guardedLookup — DNS 해석 결과 기준 차단', () => {
  type Resolver = Parameters<typeof guardedLookup>[1];
  const resolverFor = (answers: LookupAddress[]): Resolver =>
    ((_hostname: string, _options: unknown, cb: (err: Error | null, addresses: LookupAddress[]) => void) =>
      cb(null, answers)) as unknown as Resolver;

  function run(answers: LookupAddress[], all: boolean): Promise<{ err: Error | null; result: unknown }> {
    return new Promise((resolve) => {
      guardedLookup(isBlockedAddress, resolverFor(answers))(
        'images.example.com',
        { all },
        ((err: Error | null, result: unknown) => resolve({ err, result })) as never,
      );
    });
  }

  it('공인 도메인이 내부 IP로 해석되면 거부', async () => {
    const { err } = await run([{ address: '10.0.0.5', family: 4 }], false);
    expect(err?.message).toMatch(/private|internal/i);
  });

  it('거부 메시지에 해석된 내부 IP를 싣지 않는다 (내부 DNS 정보 노출 방지)', async () => {
    const { err } = await run([{ address: '10.0.0.5', family: 4 }], false);
    expect(err?.message).toContain('images.example.com');
    expect(err?.message).not.toContain('10.0.0.5');
  });

  it('공인/내부 주소가 섞인 응답도 거부 (일부만 내부여도 연결 대상이 될 수 있다)', async () => {
    const { err } = await run([{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }], true);
    expect(err?.message).toMatch(/private|internal/i);
  });

  it('공인 주소만 있으면 통과 — all 여부에 맞는 형태로 돌려준다', async () => {
    const answers = [{ address: '93.184.216.34', family: 4 }];
    expect((await run(answers, true)).result).toEqual(answers);
    expect((await run(answers, false)).result).toBe('93.184.216.34');
  });

  it('주소가 하나도 없으면 거부', async () => {
    expect((await run([], true)).err).toBeInstanceOf(Error);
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

  it('Content-Length 없는 chunked 본문도 받는 도중에 상한을 적용', async () => {
    let chunksSent = 0;
    const port = await serve('127.0.0.1', (_req, res) => {
      const timer = setInterval(() => {
        chunksSent += 1;
        if (!res.write(Buffer.alloc(512))) { /* backpressure 무시 */ }
        if (chunksSent >= 200) { clearInterval(timer); res.end(); }
      }, 1);
      res.on('close', () => clearInterval(timer));
    });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll))
      .rejects.toThrow(/too large/i);
    expect(chunksSent).toBeLessThan(200); // 끝까지 받지 않고 끊었다
  });

  // 리다이렉트/오류 응답의 본문은 필요 없다 — 흘려보내며 받지 말고 즉시 끊는다.
  it('차단된 리다이렉트의 본문을 계속 받지 않는다', async () => {
    let closedEarly = false;
    const port = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(302, { Location: 'http://[::1]:9/secret' });
      const timer = setInterval(() => res.write(Buffer.alloc(1024)), 5);
      res.on('close', () => { clearInterval(timer); closedEarly = true; });
    });
    const guard = (address: string) => address !== '127.0.0.1';
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, guard)).rejects.toThrow(/private|internal/i);
    await new Promise((r) => setTimeout(r, 100));
    expect(closedEarly).toBe(true);
  });

  it('오류 응답의 본문을 계속 받지 않는다', async () => {
    let closedEarly = false;
    const port = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(500);
      const timer = setInterval(() => res.write(Buffer.alloc(1024)), 5);
      res.on('close', () => { clearInterval(timer); closedEarly = true; });
    });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll)).rejects.toThrow(/HTTP 500/);
    await new Promise((r) => setTimeout(r, 100));
    expect(closedEarly).toBe(true);
  });

  it('gzip으로 인코딩된 응답은 풀어서 돌려준다', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const port = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Encoding': 'gzip' });
      res.end(gzipSync(png));
    });
    const result = await fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll);
    expect(result.data.equals(png)).toBe(true);
  });

  it('압축을 풀었을 때 상한을 넘으면 실패 (압축 폭탄)', async () => {
    const port = await serve('127.0.0.1', (_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(gzipSync(Buffer.alloc(64 * 1024)));
    });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll)).rejects.toThrow(/too large/i);
  });

  it('HTTP 오류 상태는 실패', async () => {
    const port = await serve('127.0.0.1', (_req, res) => { res.statusCode = 404; res.end(); });
    await expect(fetchWithAddressGuard(`http://127.0.0.1:${port}/`, OPTS, allowAll))
      .rejects.toThrow(/HTTP 404/);
  });
});
