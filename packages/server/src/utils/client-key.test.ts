import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { extractClientKey } from './client-key.js';

function req(sessionId?: string | string[]): FastifyRequest {
  return { headers: sessionId === undefined ? {} : { 'x-cliproxy-session-id': sessionId } } as unknown as FastifyRequest;
}

describe('extractClientKey', () => {
  it('헤더가 없으면 apiKeyId로 폴백', () => {
    expect(extractClientKey(req(), 'key-a')).toBe('key-a');
  });

  it('헤더도 apiKeyId도 없으면 anonymous', () => {
    expect(extractClientKey(req(), undefined)).toBe('anonymous');
  });

  it('같은 API 키 + 같은 세션 id는 같은 키 (세션 재사용 유지)', () => {
    expect(extractClientKey(req('room-1'), 'key-a')).toBe(extractClientKey(req('room-1'), 'key-a'));
  });

  it('같은 API 키라도 세션 id가 다르면 분리', () => {
    expect(extractClientKey(req('room-1'), 'key-a')).not.toBe(extractClientKey(req('room-2'), 'key-a'));
  });

  // #53: 세션 id만 알면 다른 API 키의 대화 세션을 이어받을 수 있던 문제
  it('다른 API 키가 같은 세션 id를 보내도 세션이 섞이지 않는다', () => {
    expect(extractClientKey(req('room-1'), 'key-a')).not.toBe(extractClientKey(req('room-1'), 'key-b'));
  });

  it('세션 id로 다른 키의 네임스페이스를 흉내 낼 수 없다', () => {
    // key-b 사용자가 헤더에 "key-a:room-1" 형태를 넣어도 key-a의 키와 같아지지 않아야 한다
    const victim = extractClientKey(req('room-1'), 'key-a');
    expect(extractClientKey(req('key-a:room-1'), 'key-b')).not.toBe(victim);
    expect(extractClientKey(req(victim), 'key-b')).not.toBe(victim);
  });

  it('형식이 잘못된 헤더는 무시하고 apiKeyId로 폴백', () => {
    expect(extractClientKey(req('has space'), 'key-a')).toBe('key-a');
    expect(extractClientKey(req('x'.repeat(129)), 'key-a')).toBe('key-a');
  });

  it('인증 비활성(apiKeyId 없음)에서도 세션 id별로 분리', () => {
    expect(extractClientKey(req('room-1'), undefined)).not.toBe(extractClientKey(req('room-2'), undefined));
  });
});
