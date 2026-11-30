import type { ChatResponseFormat, ClaudeChannelOptions, ExecuteOptions, ExecuteResult, ProviderEvent, ProviderConfigYaml, HealthStatus } from '@star-cliproxy/shared';
import { BaseProvider } from './base-provider.js';
import { requireStructuredOutput, schemaArgument, shouldBufferStream, wantsSchemaEnforcement } from './structured-output.js';
import { convertMessages } from '../utils/message-converter.js';
import { executeSdk, executeStreamSdk, type SdkExecutorConfig, type SdkMeta } from './claude-sdk-executor.js';
import { ClaudeSdkSessionManager } from './claude-sdk-session-manager.js';
import { executeChannel, executeStreamChannel, type ChannelExecutorConfig } from './claude-channel-executor.js';
import { mergeProviderConfig } from './provider-override.js';
import { channelBridgeManager } from '../channel-bridge/manager.js';

// channel-worker 모드 health: bridge /health 확인 (CLI 존재가 아니라 실제 처리 가능 여부)
async function pingBridgeHealth(baseUrl: string, apiKey?: string): Promise<boolean> {
  try {
    const url = `${baseUrl.replace(/\/+$/, '')}/health`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: controller.signal,
    });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

// managed bridge용 channel 옵션 보정 (#53).
// - endpoint_url을 비워두면 bridge_port로 자동 유추 (대시보드 안내와 일치)
// - 내장 bridge는 api_key 미설정 시 매니저가 생성한 키로 뜨므로 같은 키로 제출한다.
//   단 endpoint가 내장 bridge(loopback + bridge_port)를 가리킬 때만 — 매핑 override로
//   endpoint만 외부로 바꾼 경우 생성 키를 그 호스트로 보내지 않는다.
export function resolveManagedChannelOptions(
  options: ClaudeChannelOptions,
  resolveApiKey: (configured: string | undefined) => string,
): ClaudeChannelOptions {
  if (!options.managed) return options;
  const port = options.bridge_port ?? 8788;
  const resolved = { ...options };
  if (!resolved.endpoint_url) resolved.endpoint_url = `http://127.0.0.1:${port}`;

  let pointsToManagedBridge = false;
  try {
    const url = new URL(resolved.endpoint_url);
    pointsToManagedBridge = url.protocol === 'http:'
      && LOOPBACK_HOSTNAMES.has(url.hostname)
      && Number(url.port || 80) === port;
  } catch {
    // 잘못된 URL — 제출 단계에서 에러로 드러난다. 키는 보내지 않는다.
  }
  if (pointsToManagedBridge) resolved.api_key = resolveApiKey(resolved.api_key);
  return resolved;
}

export class ClaudeProvider extends BaseProvider {
  readonly name = 'claude' as const;

  // SDK 모드 전용: 세션 매니저 (lazy 초기화)
  private sessionManager: ClaudeSdkSessionManager | null = null;

  constructor(config: ProviderConfigYaml) {
    super(config);
    this.initParser();

    // SDK 모드일 때 세션 매니저 초기화
    if (this.isSDKMode) {
      const ttl = config.sdk_options?.session_ttl_ms;
      this.sessionManager = new ClaudeSdkSessionManager(ttl);
    }
  }

  private get isSDKMode(): boolean {
    return this.config.mode === 'sdk';
  }

  private getEffectiveConfig(options: ExecuteOptions): ProviderConfigYaml {
    return mergeProviderConfig(this.config, options.providerOverrides, 'claude');
  }

  private ensureSdkSessionManager(ttlMs?: number): ClaudeSdkSessionManager {
    if (!this.sessionManager) {
      this.sessionManager = new ClaudeSdkSessionManager(ttlMs);
    }
    return this.sessionManager;
  }

  private buildSdkConfig(
    options: ExecuteOptions,
    effective: ProviderConfigYaml,
    clientKey?: string,
  ): SdkExecutorConfig {
    return {
      model: options.model || effective.default_model,
      sdkOptions: effective.sdk_options ?? {},
      workingDir: effective.working_dir ?? this.workingDir,
      timeoutMs: effective.timeout_ms,
      cleanEnv: this.getCleanEnv(),
      cliPath: effective.cli_path,
      sessionManager: this.ensureSdkSessionManager(effective.sdk_options?.session_ttl_ms),
      clientKey,
    };
  }

  private buildChannelConfig(options: ExecuteOptions, effective: ProviderConfigYaml): ChannelExecutorConfig {
    const channelOptions = resolveManagedChannelOptions(
      effective.channel_options ?? {},
      (configured) => channelBridgeManager.resolveApiKey(configured),
    );
    return {
      model: options.model || effective.default_model,
      channelOptions,
      timeoutMs: effective.timeout_ms,
    };
  }

  // --- CLI 모드 전용 메서드 (기존 동작 유지) ---

  protected override getStdinData(options: ExecuteOptions): string {
    const { userPrompt } = convertMessages(options.messages);
    return userPrompt;
  }

  protected buildArgs(options: ExecuteOptions): string[] {
    const effective = this.getEffectiveConfig(options);
    const { systemPrompt } = convertMessages(options.messages);
    const model = options.model || effective.default_model;

    // non-streaming: json, streaming: stream-json --verbose
    // stream-json은 --verbose 필수 (Claude CLI 요구사항)
    const format = options.stream ? 'stream-json' : 'json';
    const args: string[] = [
      '-p', '-', // stdin에서 프롬프트 읽기 (ARG_MAX 제한 우회)
      '--output-format', format,
      '--model', model,
      '--max-turns', '50',
    ];

    if (options.stream) {
      args.push('--verbose');
    }

    if (systemPrompt) {
      args.push('--system-prompt', systemPrompt);
    }

    // Claude CLI는 --max-tokens를 지원하지 않음 (API 전용 옵션)

    // 추론 수준 주입 (사용자가 extra_args로 직접 넣지 않은 경우에만)
    if (options.reasoningEffort && !effective.extra_args.includes('--effort')) {
      args.push('--effort', options.reasoningEffort);
    }

    // OpenAI response_format.json_schema → claude --json-schema (중첩 schema만).
    // 사용자가 extra_args로 스키마를 고정했다면 --effort와 같은 정책으로 그 값을 존중한다.
    const schemaArg = schemaArgument(options.chatResponseFormat);
    const userHasSchema = effective.extra_args.some(
      (arg) => arg === '--json-schema' || arg.startsWith('--json-schema='),
    );
    if (schemaArg && !userHasSchema) {
      args.push('--json-schema', schemaArg);
    }

    args.push(...effective.extra_args);

    return args;
  }

  // CLI 모드에서만 --json-schema를 줄 수 있다. sdk/channel-worker는 별도 실행기를 타므로
  // 미지원으로 선언하고 라우트가 X-Unsupported-Params로 알리게 한다.
  override supportsResponseFormat(format: ChatResponseFormat): boolean {
    if (format.type !== 'json_schema') return false;
    return this.config.mode !== 'sdk' && this.config.mode !== 'channel-worker';
  }

  // Claude json 출력에서 결과 추출
  protected override parseNonStreamOutput(stdout: string, options?: ExecuteOptions): ExecuteResult {
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { content: '', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, finishReason: 'error' };
    }

    // JSON 파싱만 try로 감싼다 — 아래 structured output 검증 실패는 텍스트 폴백이 아니라
    // 그대로 던져야 한다(스키마를 만족하지 않는 문자열을 구조화 응답으로 넘기지 않기 위해).
    let data: Record<string, unknown> & { usage?: Record<string, number> };
    try {
      data = JSON.parse(trimmed);
    } catch {
      // JSON 파싱 실패 시 텍스트로 처리
      return {
        content: trimmed,
        usage: { promptTokens: 0, completionTokens: Math.ceil(trimmed.length / 4), totalTokens: Math.ceil(trimmed.length / 4) },
        finishReason: 'stop',
      };
    }

    // 스키마를 요청했으면 result 텍스트가 아니라 structured_output을 정본으로 쓴다.
    // (claude는 내부 StructuredOutput tool round-trip으로 값을 만들며, result가 항상
    //  스키마를 만족한다는 보장은 CLI 버전에 의존한다.)
    const content = wantsSchemaEnforcement(options?.chatResponseFormat)
      ? requireStructuredOutput(data.structured_output, 'claude', 'structured_output')
      : (data.result as string | undefined) ?? '';
    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const cacheRead = data.usage?.cache_read_input_tokens ?? 0;
    const cacheCreate = data.usage?.cache_creation_input_tokens ?? 0;

    return {
      content,
      usage: {
        promptTokens: inputTokens + cacheRead + cacheCreate,
        completionTokens: outputTokens,
        totalTokens: inputTokens + outputTokens + cacheRead + cacheCreate,
      },
      finishReason: data.stop_reason === 'max_tokens' ? 'length' : 'stop',
    };
  }

  // --- mode 기반 분기 ---

  private sdkDebugArgs(model: string, meta?: SdkMeta): string[] {
    const args = ['[sdk-mode]', `model=${model}`];
    if (meta) {
      args.push(`session=${meta.sessionId ?? 'none'}`);
      args.push(`reused=${meta.sessionReused}`);
      if (meta.retried) args.push('retried=true');
    }
    return args;
  }

  override async execute(options: ExecuteOptions): Promise<ExecuteResult> {
    const effective = this.getEffectiveConfig(options);
    if (effective.mode === 'sdk') {
      const result = await executeSdk(options, this.buildSdkConfig(options, effective, options.clientKey));
      const model = options.model || effective.default_model;
      // SDK 모드에서도 onDebug 콜백 호출 (디버그 로그 PENDING 방지)
      options.onDebug?.({
        cliArgs: this.sdkDebugArgs(model, result.sdkMeta),
        stdout: result.content,
      });
      return result;
    }
    if (effective.mode === 'channel-worker') {
      return executeChannel(options, this.buildChannelConfig(options, effective));
    }
    return super.execute(options);
  }

  override async *executeStream(options: ExecuteOptions): AsyncIterable<ProviderEvent> {
    const effective = this.getEffectiveConfig(options);

    // 스키마 요청은 완성된 구조화 값 1회 emit으로 통일한다 (structured-output.ts 주석 참고).
    // 실측(claude 2.1.228): delta는 프로즈를 흘리고 최종 result에만 스키마 준수 값이 담긴다.
    if (shouldBufferStream(options.chatResponseFormat) && effective.mode !== 'sdk' && effective.mode !== 'channel-worker') {
      const result = await this.execute({ ...options, stream: false });
      yield { type: 'text_delta', text: result.content };
      yield { type: 'usage', usage: result.usage };
      yield { type: 'done', finishReason: 'stop' };
      return;
    }

    if (effective.mode === 'sdk') {
      const sdkLines: string[] = [];
      let streamMeta: SdkMeta | undefined;
      const sdkConfig = this.buildSdkConfig(options, effective, options.clientKey);
      sdkConfig.onSdkMeta = (meta) => { streamMeta = meta; };

      for await (const event of executeStreamSdk(options, sdkConfig)) {
        if (event.type === 'text_delta') {
          sdkLines.push(event.text);
        }
        yield event;
      }
      const model = options.model || effective.default_model;
      // SDK 모드에서도 onDebug 콜백 호출 (디버그 로그 PENDING 방지)
      options.onDebug?.({
        cliArgs: this.sdkDebugArgs(model, streamMeta),
        streamLines: sdkLines,
      });
      return;
    }
    if (effective.mode === 'channel-worker') {
      yield* executeStreamChannel(options, this.buildChannelConfig(options, effective));
      return;
    }
    yield* super.executeStream(options);
  }

  override async checkHealth(): Promise<HealthStatus> {
    // channel-worker 모드는 CLI 존재가 아니라 실제 처리 주체인 bridge의 상태를 본다.
    if (this.config.mode === 'channel-worker') {
      const ch = this.config.channel_options ?? {};
      if (ch.managed) {
        // 내장 bridge: manager가 띄운 프로세스의 running + healthy
        const status = await channelBridgeManager.status();
        return status.running && status.healthy ? 'healthy' : 'unhealthy';
      }
      // 외부 bridge: endpoint(없으면 bridge_port로 유추) /health ping
      const baseUrl = ch.endpoint_url ?? `http://127.0.0.1:${ch.bridge_port ?? 8788}`;
      return (await pingBridgeHealth(baseUrl, ch.api_key)) ? 'healthy' : 'unhealthy';
    }
    // cli / sdk 모드: CLI 바이너리 존재 확인 (SDK도 내부적으로 CLI를 스폰)
    return super.checkHealth();
  }

  // 런타임 설정 변경 시 세션 매니저 재초기화
  override updateConfig(partial: Partial<ProviderConfigYaml>): void {
    const wasSDKMode = this.isSDKMode;
    super.updateConfig(partial);

    // CLI → SDK 전환 시 세션 매니저 생성
    if (!wasSDKMode && this.isSDKMode && !this.sessionManager) {
      const ttl = this.config.sdk_options?.session_ttl_ms;
      this.sessionManager = new ClaudeSdkSessionManager(ttl);
    }

    // SDK → CLI 전환 시 세션 매니저 해제
    if (wasSDKMode && !this.isSDKMode && this.sessionManager) {
      this.sessionManager.destroy();
      this.sessionManager = null;
    }
  }
}
