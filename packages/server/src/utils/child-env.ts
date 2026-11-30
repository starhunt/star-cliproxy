// 프록시 자체 시크릿이 자식 프로세스(CLI 에이전트, 플러그인, 채널 브리지)로 새지 않게 한다.
// CLI 에이전트는 셸 도구로 자기 환경변수를 읽을 수 있으므로, 상속을 허용하면
// API 키 보유자나 프롬프트 인젝션이 관리자 토큰을 얻어 권한을 올릴 수 있다 (#53).

// BRIDGE_API_KEY: 채널 브리지 프로세스의 env에 있는 인증 키. 브리지가 띄우는 claude 자식이
// 이를 읽으면 프록시 인증·rate limit을 건너뛰고 브리지에 직접 job을 넣을 수 있다.
export const PROXY_SECRET_ENV_KEYS = ['ADMIN_TOKEN', 'PROXY_API_KEY', 'BRIDGE_API_KEY'] as const;

// 프록시 시크릿을 뺀 사본을 반환한다. 원본은 변형하지 않는다.
export function stripProxySecrets<T extends Record<string, string | undefined>>(env: T): T {
  const copy = { ...env };
  for (const key of PROXY_SECRET_ENV_KEYS) {
    delete (copy as Record<string, string | undefined>)[key];
  }
  return copy;
}

// 설정 로드가 끝난 뒤 한 번 호출한다. 값은 이미 AppConfig에 들어 있으므로
// process.env에 남겨둘 이유가 없고, 자체 spawn을 하는 플러그인까지 한 번에 막는다.
export function scrubProxySecretsFromProcessEnv(): void {
  for (const key of PROXY_SECRET_ENV_KEYS) {
    delete process.env[key];
  }
}
