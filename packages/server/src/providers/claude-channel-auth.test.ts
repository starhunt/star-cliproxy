import { describe, expect, it } from 'vitest';
import { resolveManagedChannelOptions } from './claude-provider.js';

const generated = (configured: string | undefined) => configured || 'generated-key';

describe('resolveManagedChannelOptions', () => {
  it('managed + endpoint 미설정이면 bridge_port로 유추하고 생성 키를 쓴다', () => {
    const out = resolveManagedChannelOptions({ managed: true, bridge_port: 9001 }, generated);
    expect(out.endpoint_url).toBe('http://127.0.0.1:9001');
    expect(out.api_key).toBe('generated-key');
  });

  it('managed + 설정된 api_key는 그대로 쓴다', () => {
    const out = resolveManagedChannelOptions({ managed: true, api_key: 'configured' }, generated);
    expect(out.api_key).toBe('configured');
  });

  it('endpoint가 내장 bridge(loopback + 같은 포트)를 가리키면 생성 키를 쓴다', () => {
    for (const url of ['http://127.0.0.1:8788', 'http://localhost:8788/', 'http://[::1]:8788']) {
      expect(resolveManagedChannelOptions({ managed: true, endpoint_url: url }, generated).api_key).toBe('generated-key');
    }
  });

  // 매핑 override로 endpoint만 외부로 바꾸면 managed는 그대로 남는다.
  // 내장 bridge용 생성 키를 외부 호스트에 Authorization으로 보내면 안 된다.
  it('endpoint가 다른 호스트/포트면 생성 키를 보내지 않는다', () => {
    for (const url of ['https://bridge.example.com', 'http://127.0.0.1:9999', 'http://10.0.0.5:8788']) {
      expect(resolveManagedChannelOptions({ managed: true, endpoint_url: url }, generated).api_key).toBeUndefined();
    }
  });

  it('외부 endpoint라도 사용자가 설정한 api_key는 유지한다', () => {
    const out = resolveManagedChannelOptions(
      { managed: true, endpoint_url: 'https://bridge.example.com', api_key: 'external-key' }, generated);
    expect(out.api_key).toBe('external-key');
  });

  it('managed가 아니면 손대지 않는다', () => {
    const input = { endpoint_url: 'http://127.0.0.1:8788' };
    expect(resolveManagedChannelOptions(input, generated)).toEqual(input);
  });
});
