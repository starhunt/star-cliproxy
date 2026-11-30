import { describe, expect, it } from 'vitest';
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
