import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecuteOptions, ExecuteResult, ProviderConfigYaml } from '@star-cliproxy/shared';
import { BaseProvider } from '../providers/base-provider.js';
import { PROXY_SECRET_ENV_KEYS, scrubProxySecretsFromProcessEnv, stripProxySecrets } from './child-env.js';

// 자식 프로세스가 실제로 받은 환경변수를 그대로 출력하게 해서 검증한다.
class EnvDumpProvider extends BaseProvider {
  readonly name = 'env-dump';

  constructor(config: ProviderConfigYaml) {
    super(config);
    this.initParser();
  }

  protected buildArgs(_options: ExecuteOptions): string[] {
    return ['-e', 'process.stdout.write(JSON.stringify(process.env))'];
  }

  protected override parseNonStreamOutput(stdout: string): ExecuteResult {
    return {
      content: stdout,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      finishReason: 'stop',
    };
  }
}

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of PROXY_SECRET_ENV_KEYS) saved[key] = process.env[key];
  process.env.ADMIN_TOKEN = 'admin-secret-for-test';
  process.env.PROXY_API_KEY = 'sk-proxy-secret-for-test';
  process.env.CHILD_ENV_TEST_MARKER = 'kept';
});

afterEach(() => {
  for (const key of PROXY_SECRET_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  delete process.env.CHILD_ENV_TEST_MARKER;
});

describe('stripProxySecrets', () => {
  it('프록시 시크릿만 제거하고 나머지는 보존한다', () => {
    const env = stripProxySecrets({ ADMIN_TOKEN: 'a', PROXY_API_KEY: 'b', PATH: '/usr/bin' });
    expect(env).toEqual({ PATH: '/usr/bin' });
  });

  // bridge 프로세스 env에는 BRIDGE_API_KEY가 있다. claude 자식이 이를 읽으면
  // 프록시 인증·rate limit을 건너뛰고 bridge에 직접 job을 넣을 수 있다.
  it('채널 브리지 키도 제거한다', () => {
    expect(stripProxySecrets({ BRIDGE_API_KEY: 'k', PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
  });

  it('원본 객체를 변형하지 않는다', () => {
    const source = { ADMIN_TOKEN: 'a', PATH: '/usr/bin' };
    stripProxySecrets(source);
    expect(source.ADMIN_TOKEN).toBe('a');
  });
});

describe('scrubProxySecretsFromProcessEnv', () => {
  it('현재 프로세스 env에서 프록시 시크릿을 지운다', () => {
    scrubProxySecretsFromProcessEnv();
    expect(process.env.ADMIN_TOKEN).toBeUndefined();
    expect(process.env.PROXY_API_KEY).toBeUndefined();
    expect(process.env.CHILD_ENV_TEST_MARKER).toBe('kept');
  });
});

// config.yaml은 "${아무_이름}"으로 시크릿을 받을 수 있다. 이름 목록만으로는 놓친다.
describe('scrubProxySecretsFromProcessEnv — 값 기준 제거', () => {
  afterEach(() => {
    delete process.env.CLIPROXY_ADMIN_CUSTOM;
    delete process.env.UNRELATED_SAME_PREFIX;
  });

  it('다른 이름의 변수라도 값이 시크릿과 같으면 지운다', () => {
    process.env.CLIPROXY_ADMIN_CUSTOM = 'custom-admin-secret';
    process.env.UNRELATED_SAME_PREFIX = 'custom-admin-secret-but-longer';
    scrubProxySecretsFromProcessEnv(['custom-admin-secret']);
    expect(process.env.CLIPROXY_ADMIN_CUSTOM).toBeUndefined();
    expect(process.env.UNRELATED_SAME_PREFIX).toBe('custom-admin-secret-but-longer');
  });

  it('빈 문자열 시크릿은 무시한다 (빈 값 변수를 지우지 않는다)', () => {
    process.env.CLIPROXY_ADMIN_CUSTOM = '';
    scrubProxySecretsFromProcessEnv(['']);
    expect(process.env.CLIPROXY_ADMIN_CUSTOM).toBe('');
  });
});

describe('BaseProvider 자식 프로세스 환경', () => {
  it('CLI 자식 프로세스는 ADMIN_TOKEN / PROXY_API_KEY를 상속하지 않는다', async () => {
    const provider = new EnvDumpProvider({
      enabled: true,
      cli_path: process.execPath,
      default_model: '',
      max_concurrent: 1,
      timeout_ms: 10_000,
      extra_args: [],
    });

    const result = await provider.execute({ messages: [{ role: 'user', content: 'x' }], model: '', stream: false });
    const childEnv = JSON.parse(result.content) as Record<string, string>;

    expect(childEnv.ADMIN_TOKEN).toBeUndefined();
    expect(childEnv.PROXY_API_KEY).toBeUndefined();
    // 무관한 변수는 그대로 전달되어야 CLI 인증·PATH가 깨지지 않는다
    expect(childEnv.CHILD_ENV_TEST_MARKER).toBe('kept');
  });
});
