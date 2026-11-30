// API 클라이언트가 준 URL(이미지 등)을 서버가 대신 가져올 때 쓰는 SSRF 방어 fetch (#53).
//
// 호스트명 문자열 검사는 `[::ffff:127.0.0.1]`, 내부 IP로 해석되는 도메인, 리다이렉트로
// 우회된다. 그래서 판정 기준을 "실제로 연결하는 IP"로 옮긴다:
//  - IP 리터럴은 요청 전에 검사 (리터럴은 DNS lookup을 거치지 않는다)
//  - 호스트명은 소켓이 쓰는 lookup 자체를 감싸 해석 결과를 검사 → 검사와 연결 사이에
//    DNS 응답이 바뀌는(rebinding) 틈이 없다
//  - 리다이렉트는 직접 따라가며 단계마다 같은 검사를 반복
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

const MAX_REDIRECTS = 3;

const blockedRanges = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],        // "this" network
  ['10.0.0.0', 8],       // private
  ['100.64.0.0', 10],    // CGNAT
  ['127.0.0.0', 8],      // loopback
  ['169.254.0.0', 16],   // link-local (클라우드 메타데이터 포함)
  ['172.16.0.0', 12],    // private
  ['192.0.0.0', 24],     // IETF protocol assignments
  ['192.168.0.0', 16],   // private
  ['198.18.0.0', 15],    // benchmarking
  ['224.0.0.0', 4],      // multicast
  ['240.0.0.0', 4],      // reserved + broadcast
] as const) {
  blockedRanges.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],           // unspecified
  ['::1', 128],          // loopback
  ['64:ff9b::', 96],     // NAT64 — 내부 IPv4로 변환될 수 있다
  ['fc00::', 7],         // unique local
  ['fe80::', 10],        // link-local
  ['ff00::', 8],         // multicast
] as const) {
  blockedRanges.addSubnet(network, prefix, 'ipv6');
}

// 내부/비공개 주소면 true. IP로 해석할 수 없는 값도 차단한다(fail-closed).
// IPv4-mapped IPv6(::ffff:a.b.c.d)는 BlockList가 IPv4 규칙으로 판정한다.
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return blockedRanges.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export type AddressGuard = (address: string) => boolean;

function blockedError(target: string): Error {
  return new Error(`Refusing to fetch private/internal host: ${target}`);
}

// 소켓 연결에 쓰이는 DNS lookup을 감싸, 해석된 주소 중 하나라도 차단 대상이면 연결을 거부한다.
function guardedLookup(isBlocked: AddressGuard): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      const list = addresses as LookupAddress[];
      const blocked = list.find((a) => isBlocked(a.address));
      if (blocked || list.length === 0) {
        callback(blockedError(`${hostname} (${blocked?.address ?? 'no address'})`), '', 0);
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  };
}

export interface SafeFetchOptions {
  timeoutMs: number;
  maxBytes: number;
}

export interface SafeFetchResult {
  data: Buffer;
  mediaType?: string;
}

function requestOnce(url: URL, signal: AbortSignal, isBlocked: AddressGuard): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, {
      method: 'GET',
      signal,
      agent: false,                       // 연결 재사용 없음 — 매 요청이 guardedLookup을 탄다
      lookup: guardedLookup(isBlocked),
      headers: { Accept: '*/*' },
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

function readBody(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number.parseInt(res.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      res.destroy();
      reject(new Error(`Image too large: ${declared} bytes (limit ${maxBytes})`));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        res.destroy();
        reject(new Error(`Image too large: more than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
  });
}

// 주소 판정 함수를 주입받는 본체. 테스트가 로컬 서버로 리다이렉트/크기 제한을 검증할 수 있게 분리했다.
// 운영 코드는 fetchPublicUrl만 쓴다.
export async function fetchWithAddressGuard(
  rawUrl: string,
  options: SafeFetchOptions,
  isBlocked: AddressGuard,
): Promise<SafeFetchResult> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let current = new URL(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error(`Unsupported URL protocol: ${current.protocol}`);
    }
    // IP 리터럴은 lookup을 거치지 않으므로 여기서 직접 검사한다.
    const literal = current.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) !== 0 && isBlocked(literal)) {
      throw blockedError(current.hostname);
    }

    const res = await requestOnce(current, signal, isBlocked);
    const status = res.statusCode ?? 0;

    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current);
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new Error(`Failed to fetch image: HTTP ${status}`);
    }

    const data = await readBody(res, options.maxBytes);
    return { data, mediaType: res.headers['content-type'] ?? undefined };
  }

  throw new Error(`Too many redirects (limit ${MAX_REDIRECTS})`);
}

// 공인 인터넷 대상만 허용하는 fetch.
export function fetchPublicUrl(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  return fetchWithAddressGuard(rawUrl, options, isBlockedAddress);
}
