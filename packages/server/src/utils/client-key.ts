// clientKey 결정 헬퍼.
// 우선순위: X-Cliproxy-Session-Id 헤더(검증 통과) > apiKeyId > 'anonymous'
// 헤더 형식 검증: [A-Za-z0-9._:-], 1~128자 → 메모리 키 인젝션 방어.
// 헤더 값은 항상 호출자의 apiKeyId 아래로 네임스페이스한다 (#53) — 세션 id만 알면
// 다른 API 키의 CLI 세션(대화 컨텍스트)을 이어받을 수 있던 문제를 막는다.
// apiKeyId(nanoid)에는 ':'가 없으므로 "<apiKeyId>:<헤더값>"은 키 간에 충돌하지 않는다.

import type { FastifyRequest } from 'fastify';

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SESSION_HEADER = 'x-cliproxy-session-id';

export function extractClientKey(request: FastifyRequest, apiKeyId: string | undefined): string {
  const raw = request.headers[SESSION_HEADER];
  const headerValue = Array.isArray(raw) ? raw[0] : raw;
  if (typeof headerValue === 'string' && SESSION_ID_RE.test(headerValue)) {
    return `${apiKeyId || 'anonymous'}:${headerValue}`;
  }
  return apiKeyId || 'anonymous';
}
