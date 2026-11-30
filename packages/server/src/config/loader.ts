import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type {
  AppConfig,
  ProviderConfigYaml,
  PluginEntry,
  ProviderOverrides,
  ReasoningEffort,
  ToolBridgeProviderConfig,
} from '@star-cliproxy/shared';
import {
  rawConfigSchema,
  type RawProviderConfig,
  type RawToolBridgeProviderConfig,
} from './schema.js';
import {
  DEFAULT_SERVER_PORT,
  DEFAULT_DASHBOARD_PORT,
  DEFAULT_HOST,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CACHE_TTL_SECONDS,
  DEFAULT_CACHE_MAX_ENTRIES,
  DEFAULT_RATE_LIMIT_RPM,
  DEFAULT_RATE_LIMIT_RPD,
  DEFAULT_MAX_MESSAGE_COUNT,
  DEFAULT_MAX_MESSAGE_LENGTH,
  DEFAULT_MAX_PROMPT_LENGTH,
  DEFAULT_MAX_RESPONSE_LENGTH,
  DEFAULT_BODY_LIMIT_BYTES,
  isReasoningEffort,
} from '@star-cliproxy/shared';

// 사용자 입력 reasoning_effort 정규화: 문자열을 trim+lowercase 후 화이트리스트 검증.
// 알 수 없는 값은 silently 무시 (provider가 default 동작).
function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  return isReasoningEffort(normalized) ? normalized : undefined;
}

// model_mappings.provider_overrides 정규화: 화이트리스트 키만 통과.
// 화이트리스트 검증과 deep merge는 런타임에서 mergeProviderConfig가 수행하지만,
// 여기서는 명확한 타입/구조만 보장한다 (잘못된 타입 자체는 silently drop).
function normalizeProviderOverrides(value: unknown, provider?: string): ProviderOverrides | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const out: ProviderOverrides = {};
  const isClaude = provider === 'claude';
  const isCodex = provider === 'codex';
  if (isClaude && typeof raw.mode === 'string' && ['cli', 'sdk', 'channel-worker'].includes(raw.mode)) {
    out.mode = raw.mode as ProviderOverrides['mode'];
  }
  if (Array.isArray(raw.extra_args)) {
    out.extra_args = raw.extra_args.filter((a): a is string => typeof a === 'string');
  }
  if (typeof raw.timeout_ms === 'number' && raw.timeout_ms > 0) {
    out.timeout_ms = raw.timeout_ms;
  }
  if (typeof raw.working_dir === 'string' && raw.working_dir.trim()) {
    out.working_dir = raw.working_dir;
  }
  if (isCodex && raw.cli_options && typeof raw.cli_options === 'object' && !Array.isArray(raw.cli_options)) {
    const rawCli = raw.cli_options as Record<string, unknown>;
    const cli: NonNullable<ProviderOverrides['cli_options']> = {};
    if (typeof rawCli.ephemeral === 'boolean') cli.ephemeral = rawCli.ephemeral;
    if (typeof rawCli.enable_session_reuse === 'boolean') cli.enable_session_reuse = rawCli.enable_session_reuse;
    if (typeof rawCli.session_ttl_ms === 'number' && rawCli.session_ttl_ms > 0) cli.session_ttl_ms = rawCli.session_ttl_ms;
    if (Object.keys(cli).length > 0) out.cli_options = cli;
  }
  if (isClaude && raw.sdk_options && typeof raw.sdk_options === 'object' && !Array.isArray(raw.sdk_options)) {
    const rawSdk = raw.sdk_options as Record<string, unknown>;
    const sdk: NonNullable<ProviderOverrides['sdk_options']> = {};
    if (typeof rawSdk.max_turns === 'number' && rawSdk.max_turns > 0) sdk.max_turns = rawSdk.max_turns;
    if (typeof rawSdk.permission_mode === 'string') sdk.permission_mode = rawSdk.permission_mode;
    if (Array.isArray(rawSdk.allowed_tools)) sdk.allowed_tools = rawSdk.allowed_tools.filter((a): a is string => typeof a === 'string');
    if (Array.isArray(rawSdk.disallowed_tools)) sdk.disallowed_tools = rawSdk.disallowed_tools.filter((a): a is string => typeof a === 'string');
    if (typeof rawSdk.max_budget_usd === 'number' && rawSdk.max_budget_usd > 0) sdk.max_budget_usd = rawSdk.max_budget_usd;
    if (typeof rawSdk.session_ttl_ms === 'number' && rawSdk.session_ttl_ms > 0) sdk.session_ttl_ms = rawSdk.session_ttl_ms;
    if (typeof rawSdk.enable_session_reuse === 'boolean') sdk.enable_session_reuse = rawSdk.enable_session_reuse;
    if (typeof rawSdk.persist_session === 'boolean') sdk.persist_session = rawSdk.persist_session;
    if (Object.keys(sdk).length > 0) out.sdk_options = sdk;
  }
  if (isClaude && raw.channel_options && typeof raw.channel_options === 'object' && !Array.isArray(raw.channel_options)) {
    const rawChannel = raw.channel_options as Record<string, unknown>;
    const channel: NonNullable<ProviderOverrides['channel_options']> = {};
    if (typeof rawChannel.endpoint_url === 'string' && rawChannel.endpoint_url.trim()) channel.endpoint_url = rawChannel.endpoint_url;
    if (typeof rawChannel.api_key === 'string' && rawChannel.api_key.trim()) channel.api_key = rawChannel.api_key;
    if (typeof rawChannel.poll_interval_ms === 'number' && rawChannel.poll_interval_ms > 0) channel.poll_interval_ms = rawChannel.poll_interval_ms;
    if (typeof rawChannel.result_timeout_ms === 'number' && rawChannel.result_timeout_ms > 0) channel.result_timeout_ms = rawChannel.result_timeout_ms;
    if (rawChannel.response_schema && typeof rawChannel.response_schema === 'object' && !Array.isArray(rawChannel.response_schema)) {
      channel.response_schema = rawChannel.response_schema as Record<string, unknown>;
    }
    if (typeof rawChannel.isolation === 'string' && ['external', 'one-job-per-worker', 'shared-session'].includes(rawChannel.isolation)) {
      channel.isolation = rawChannel.isolation as NonNullable<ProviderOverrides['channel_options']>['isolation'];
    }
    if (Object.keys(channel).length > 0) out.channel_options = channel;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// 환경변수 치환: "${VAR_NAME}" → process.env.VAR_NAME
function substituteEnvVars(text: string): string {
  return text.replace(/\$\{(\w+)\}/g, (_, varName) => {
    return process.env[varName] ?? '';
  });
}

function defaultProviderConfig(cliPath: string, defaultModel: string): ProviderConfigYaml {
  return {
    enabled: true,
    cli_path: cliPath,
    default_model: defaultModel,
    max_concurrent: DEFAULT_MAX_CONCURRENT,
    timeout_ms: DEFAULT_TIMEOUT_MS,
    extra_args: [],
  };
}

// 빌트인 프로바이더 기본값
const BUILTIN_DEFAULTS: Record<string, { cliPath: string; defaultModel: string }> = {
  claude: { cliPath: 'claude', defaultModel: 'claude-sonnet-4-6' },
  codex: { cliPath: 'codex', defaultModel: '' },
  // copilot 카탈로그는 계정 플랜에 따라 다르다. 2026-11 실측에서 claude-sonnet-4-6은 거부됐다.
  copilot: { cliPath: 'copilot', defaultModel: 'claude-sonnet-5' },
  gemini: { cliPath: 'gemini', defaultModel: 'gemini-2.5-pro' },
  // agy의 자동 모델 선택 placeholder. actual model pin은 model mapping에서 수행.
  agy: { cliPath: 'agy', defaultModel: 'antigravity' },
  // xAI Grok Build CLI (`grok`) 0.2.112 기본 카탈로그
  grok: { cliPath: 'grok', defaultModel: 'grok-4.5' },
  // Moonshot AI Kimi Code CLI. 모든 회원에게 제공되는 coding 모델을 안전한 기본값으로 사용.
  kimi: { cliPath: 'kimi', defaultModel: 'kimi-code/kimi-for-coding' },
};

export function loadConfig(configPath?: string): AppConfig {
  const resolvedPath = configPath ?? resolve(process.cwd(), 'config.yaml');

  let rawConfig: unknown = {};

  if (existsSync(resolvedPath)) {
    const content = readFileSync(resolvedPath, 'utf-8');
    const substituted = substituteEnvVars(content);
    rawConfig = parseYaml(substituted) ?? {};
  }

  // Zod 스키마 검증 (#30): 잘못된 타입/범위는 기동 시점에 경로 포함 에러로 거부
  const parsed = rawConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    throw new Error(
      `config 검증 실패 (${resolvedPath}):\n${z.prettifyError(parsed.error)}`,
    );
  }

  const {
    server,
    dashboard,
    database,
    auth,
    providers,
    tool_bridge_providers: rawToolBridgeProviders,
    rate_limits: rateLimits,
    cache,
    validation,
    model_mappings: modelMappings,
    plugins: rawPlugins,
  } = parsed.data;

  const globalLimits = rateLimits?.global;
  const perProvider = rateLimits?.per_provider;

  const initialKeys = auth?.initial_keys ?? [];

  // 빌트인 프로바이더 설정 병합
  const providerConfigs: Record<string, ProviderConfigYaml> = {};
  for (const [name, defaults] of Object.entries(BUILTIN_DEFAULTS)) {
    providerConfigs[name] = mergeProviderConfig(
      providers?.[name], defaults.cliPath, defaults.defaultModel,
    );
  }

  // config.yaml providers 섹션의 커스텀 프로바이더 (빌트인 아닌 것)
  if (providers) {
    for (const [name, raw] of Object.entries(providers)) {
      if (name in BUILTIN_DEFAULTS) continue;
      providerConfigs[name] = mergeProviderConfig(raw, name, '');
    }
  }

  // Tool Bridge는 기존 프로바이더와 이름 공간을 공유하지만 별도 종류로 등록한다.
  const toolBridgeProviders: Record<string, ToolBridgeProviderConfig> = {};
  for (const [name, raw] of Object.entries(rawToolBridgeProviders ?? {})) {
    if (!raw) {
      throw new Error(`tool_bridge_providers.${name}: 설정 객체가 필요합니다`);
    }
    if (providerConfigs[name]) {
      throw new Error(`tool_bridge_providers.${name}: provider 이름이 이미 사용 중입니다`);
    }

    const base = providerConfigs[raw.base_provider];
    if (!base) {
      throw new Error(
        `tool_bridge_providers.${name}.base_provider: 알 수 없는 provider "${raw.base_provider}"`,
      );
    }
    if ((raw.driver ?? 'claude-cli') === 'claude-cli' && raw.base_provider !== 'claude') {
      throw new Error(
        `tool_bridge_providers.${name}: driver "claude-cli"는 base_provider "claude"만 지원합니다`,
      );
    }
    if (raw.driver === 'codex-cli' && raw.base_provider !== 'codex') {
      throw new Error(
        `tool_bridge_providers.${name}: driver "codex-cli"는 base_provider "codex"만 지원합니다`,
      );
    }
    if (raw.driver === 'grok-cli' && raw.base_provider !== 'grok') {
      throw new Error(
        `tool_bridge_providers.${name}: driver "grok-cli"는 base_provider "grok"만 지원합니다`,
      );
    }

    const config = mergeToolBridgeProviderConfig(raw, base);
    toolBridgeProviders[name] = config;
    providerConfigs[name] = config;
  }

  // perProvider rate limits: 빌트인 + 커스텀 모두 동적으로 구성
  const perProviderConfig: Record<string, { rpm: number }> = {};
  for (const name of Object.keys(providerConfigs)) {
    perProviderConfig[name] = { rpm: perProvider?.[name]?.rpm ?? 20 };
  }

  // 플러그인 엔트리 파싱
  const plugins: PluginEntry[] = (rawPlugins ?? []).map((p) => ({
    path: p.path,
    config: p.config as Partial<ProviderConfigYaml> | undefined,
  }));

  return {
    server: {
      port: server?.port ?? DEFAULT_SERVER_PORT,
      host: server?.host ?? DEFAULT_HOST,
      cors: {
        origins: server?.cors?.origins ?? [`http://localhost:${DEFAULT_DASHBOARD_PORT}`],
      },
    },
    dashboard: {
      port: dashboard?.port ?? DEFAULT_DASHBOARD_PORT,
      host: dashboard?.host ?? DEFAULT_HOST,
    },
    database: {
      // DB 경로를 config.yaml이 있는 디렉토리 기준으로 해석
      path: resolve(dirname(resolvedPath), database?.path ?? './data/cliproxy.db'),
    },
    auth: {
      enabled: auth?.enabled ?? true,
      adminToken: auth?.admin_token ?? process.env.ADMIN_TOKEN ?? '',
      initialKeys: initialKeys.map((k) => ({
        name: k.name ?? 'default',
        key: k.key ?? process.env.PROXY_API_KEY ?? '',
      })),
    },
    providers: providerConfigs,
    toolBridgeProviders,
    plugins,
    rateLimits: {
      global: {
        rpm: globalLimits?.rpm ?? DEFAULT_RATE_LIMIT_RPM,
        rpd: globalLimits?.rpd ?? DEFAULT_RATE_LIMIT_RPD,
      },
      perProvider: perProviderConfig,
    },
    cache: {
      enabled: cache?.enabled ?? true,
      ttlSeconds: cache?.ttl_seconds ?? DEFAULT_CACHE_TTL_SECONDS,
      maxEntries: cache?.max_entries ?? DEFAULT_CACHE_MAX_ENTRIES,
    },
    validation: {
      maxMessageCount: validation?.max_message_count ?? DEFAULT_MAX_MESSAGE_COUNT,
      maxMessageLength: validation?.max_message_length ?? DEFAULT_MAX_MESSAGE_LENGTH,
      maxPromptLength: validation?.max_prompt_length ?? DEFAULT_MAX_PROMPT_LENGTH,
      maxResponseLength: validation?.max_response_length ?? DEFAULT_MAX_RESPONSE_LENGTH,
      bodyLimitBytes: validation?.body_limit_bytes ?? DEFAULT_BODY_LIMIT_BYTES,
    },
    modelMappings: modelMappings?.map((m) => ({
      alias: m.alias,
      provider: m.provider,
      actual_model: m.actual_model ?? '',
      reasoning_effort: normalizeReasoningEffort(m.reasoning_effort),
      provider_overrides: normalizeProviderOverrides(m.provider_overrides, m.provider),
    })) ?? [
      // 초기 시드 — 프로바이더당 최대 2개. 대시보드에서 추가/수정 가능.
      { alias: 'claude-sonnet', provider: 'claude', actual_model: 'claude-sonnet-4-6' },
      { alias: 'claude-haiku', provider: 'claude', actual_model: 'claude-haiku-4-5-20251001' },
      // codex 0.172 카탈로그(`codex debug models`): gpt-5.5/gpt-5.4-mini는 더 이상 없다
      { alias: 'gpt-6.2-sol', provider: 'codex', actual_model: 'gpt-6.2-sol' },
      { alias: 'gpt-6-luna', provider: 'codex', actual_model: 'gpt-6-luna' },
      { alias: 'copilot-sonnet', provider: 'copilot', actual_model: 'claude-sonnet-5' },
      { alias: 'copilot-gpt', provider: 'copilot', actual_model: 'gpt-5.6-luna' },
      { alias: 'gemini-pro', provider: 'gemini', actual_model: 'gemini-2.5-pro' },
      { alias: 'gemini-flash', provider: 'gemini', actual_model: 'gemini-2.5-flash' },
      // Antigravity: 자동 최상위 + 한 단계 가벼운 명시적 모델
      { alias: 'antigravity', provider: 'agy', actual_model: 'antigravity' },
      { alias: 'gemini-3.6-flash-high', provider: 'agy', actual_model: 'gemini-3.6-flash', reasoning_effort: 'high' },
      // xAI Grok Build — 현재 카탈로그에 별도의 하위 모델이 없어 하나만 등록
      { alias: 'grok-4.5', provider: 'grok', actual_model: 'grok-4.5' },
      // Moonshot AI Kimi Code — 최상위 K3 + 범용 coding 모델
      { alias: 'kimi-k3', provider: 'kimi', actual_model: 'kimi-code/k3' },
      { alias: 'kimi-coding', provider: 'kimi', actual_model: 'kimi-code/kimi-for-coding' },
    ],
  };
}

function mergeToolBridgeProviderConfig(
  raw: RawToolBridgeProviderConfig,
  base: ProviderConfigYaml,
): ToolBridgeProviderConfig {
  return {
    ...base,
    enabled: raw.enabled ?? base.enabled,
    cli_path: raw.cli_path ?? base.cli_path,
    default_model: raw.default_model ?? base.default_model,
    max_concurrent: raw.max_concurrent ?? base.max_concurrent,
    timeout_ms: raw.timeout_ms ?? base.timeout_ms,
    // 일반 CLI provider의 권한/agent flags를 브리지에 암묵적으로 전파하지 않는다.
    // 필요한 비관리 플래그는 bridge 항목에 명시적으로 지정한다.
    extra_args: raw.extra_args ?? [],
    working_dir: raw.working_dir ?? base.working_dir,
    // 브리지는 자체 실행 전략을 사용하므로 base provider의 sdk/app-server mode를 상속하지 않는다.
    mode: 'cli',
    sdk_options: undefined,
    channel_options: undefined,
    app_server_options: undefined,
    cli_options: undefined,
    baseProvider: raw.base_provider,
    driver: raw.driver ?? 'claude-cli',
    strategy: raw.strategy ?? 'structured-output',
    disableNativeTools: raw.disable_native_tools ?? true,
  };
}

function mergeProviderConfig(
  raw: RawProviderConfig | undefined,
  cliPath: string,
  defaultModel: string,
): ProviderConfigYaml {
  const defaults = defaultProviderConfig(cliPath, defaultModel);
  if (!raw) return defaults;

  // App Server 옵션: transport만 기본값 주입 (나머지는 스키마 검증된 값 그대로)
  const appServerOptions = raw.app_server_options
    ? { ...raw.app_server_options, transport: raw.app_server_options.transport ?? 'stdio' as const }
    : undefined;

  return {
    enabled: raw.enabled ?? defaults.enabled,
    cli_path: raw.cli_path ?? defaults.cli_path,
    default_model: raw.default_model ?? defaults.default_model,
    max_concurrent: raw.max_concurrent ?? defaults.max_concurrent,
    timeout_ms: raw.timeout_ms ?? defaults.timeout_ms,
    extra_args: raw.extra_args ?? defaults.extra_args,
    working_dir: raw.working_dir ?? undefined,
    mode: raw.mode ?? undefined,
    sdk_options: raw.sdk_options,
    channel_options: raw.channel_options,
    app_server_options: appServerOptions,
    cli_options: raw.cli_options,
  };
}
