import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import type {
  ChatResponseFormat,
  ExecuteOptions,
  ExecuteResult,
  EmbeddingOptions,
  EmbeddingResult,
  TtsOptions,
  TtsResult,
  ProviderEvent,
  TokenUsage,
  HealthStatus,
  ProviderConfigYaml,
  EndpointType,
  StreamParser,
} from '@star-cliproxy/shared';
import { streamChunkToEvents } from '@star-cliproxy/shared';
import { getParserForProvider } from '../utils/stream-transformer.js';
import { stripProxySecrets } from '../utils/child-env.js';

// 활성 자식 프로세스 추적 — 서버 종료 시 전체 정리용
const activeProcesses = new Set<ChildProcess>();

export function trackProcess(child: ChildProcess): void {
  activeProcesses.add(child);
  child.on('close', () => activeProcesses.delete(child));
  child.on('error', () => activeProcesses.delete(child));
}

/** 서버 종료 시 호출 — 모든 활성 자식 프로세스를 gracefulKill */
export function killAllChildProcesses(): void {
  for (const child of activeProcesses) {
    gracefulKill(child);
  }
  activeProcesses.clear();
}

/** 현재 추적 중인 활성 프로세스 수 (디버그/모니터링용) */
export function getActiveProcessCount(): number {
  return activeProcesses.size;
}

export abstract class BaseProvider {
  abstract readonly name: string;

  // 빌트인 프로바이더는 기본 chat, 서브클래스에서 오버라이드 가능
  readonly endpointTypes: readonly EndpointType[] = ['chat'];

  protected config: ProviderConfigYaml;
  protected parser: StreamParser;

  constructor(config: ProviderConfigYaml) {
    this.config = config;
    // parser는 서브클래스에서 name 초기화 후 설정
    this.parser = null!;
  }

  // 런타임 설정 변경 (대시보드에서 사용)
  updateConfig(partial: Partial<ProviderConfigYaml>): void {
    Object.assign(this.config, partial);
  }

  getConfig(): ProviderConfigYaml {
    return { ...this.config };
  }

  /**
   * 이 프로바이더가 주어진 response_format(structured output)을 백엔드에 실제로
   * 강제하거나 전달할 수 있는지. 기본값 false — 요청은 그대로 처리하되 라우트가
   * X-Unsupported-Params 헤더로 클라이언트에 알린다.
   */
  supportsResponseFormat(_format: ChatResponseFormat): boolean {
    return false;
  }

  protected initParser() {
    this.parser = getParserForProvider(this.name);
  }

  // CLI 인수 구성 (서브클래스에서 구현)
  protected abstract buildArgs(options: ExecuteOptions): string[];

  // stdin으로 전달할 프롬프트 데이터 (서브클래스에서 오버라이드)
  // ARG_MAX 제한(macOS 1MB, Linux 2MB) 우회를 위해 대용량 프롬프트는 stdin으로 전달
  // undefined 반환 시 stdin 즉시 닫기 (기존 동작)
  protected getStdinData(_options: ExecuteOptions): string | undefined {
    return undefined;
  }

  // cli_path + args를 합쳐 디버그용 전체 명령 배열 생성
  private fullCommand(args: string[]): string[] {
    return [this.config.cli_path, ...args];
  }

  // non-streaming 실행
  async execute(options: ExecuteOptions): Promise<ExecuteResult> {
    const args = this.buildArgs({ ...options, stream: false });
    const stdinData = this.getStdinData({ ...options, stream: false });
    const { stdout, stderr, exitCode } = await this.runProcess(args, options.signal, undefined, stdinData);

    if (exitCode !== 0) {
      options.onDebug?.({ cliArgs: this.fullCommand(args), stdout, stderr });
      throw new Error(`${this.name} CLI exited with code ${exitCode}: ${this.describeFailure(stdout, stderr)}`);
    }

    options.onDebug?.({ cliArgs: this.fullCommand(args), stdout, stderr });
    return this.parseNonStreamOutput(stdout, options);
  }

  // 비정상 종료 시 에러 메시지에 실을 사유. 기본은 stderr.
  // 사유를 stdout으로 내는 CLI(codex)는 서브클래스에서 오버라이드한다.
  protected describeFailure(_stdout: string, stderr: string): string {
    return stderr;
  }

  // streaming 실행
  async *executeStream(options: ExecuteOptions): AsyncIterable<ProviderEvent> {
    const args = this.buildArgs({ ...options, stream: true });
    const stdinData = this.getStdinData({ ...options, stream: true });
    const child = this.spawnProcess(args);
    // stdin에 프롬프트 데이터 전달 후 닫기
    if (stdinData) {
      child.stdin?.write(stdinData);
    }
    child.stdin?.end();

    if (options.signal) {
      options.signal.addEventListener('abort', () => {
        gracefulKill(child);
      }, { once: true });
    }

    const timeout = setTimeout(() => {
      gracefulKill(child);
    }, this.config.timeout_ms);

    const debugLines: string[] = [];
    const captureDebug = !!options.onDebug;

    try {
      const rl = createInterface({ input: child.stdout! });

      for await (const line of rl) {
        if (captureDebug) debugLines.push(line);

        // parseEvents 우선 사용, 없으면 레거시 parse → 어댑터 변환
        if (this.parser.parseEvents) {
          const events = this.parser.parseEvents(line);
          for (const event of events) {
            yield event;
            if (event.type === 'done') return;
          }
        } else {
          const chunk = this.parser.parse(line);
          if (chunk) {
            const events = streamChunkToEvents(chunk);
            for (const event of events) {
              yield event;
            }
            if (chunk.type === 'done') return;
          }
        }
      }
    } finally {
      clearTimeout(timeout);
      gracefulKill(child);
      if (captureDebug) {
        options.onDebug!({ cliArgs: this.fullCommand(args), streamLines: debugLines });
      }
    }
  }

  // 임베딩 실행 (HTTP 프로바이더 등에서 오버라이드)
  async executeEmbedding(_options: EmbeddingOptions): Promise<EmbeddingResult> {
    throw new Error(`${this.name} does not support embeddings`);
  }

  // TTS 실행 (HTTP 프로바이더 등에서 오버라이드)
  async executeTts(_options: TtsOptions): Promise<TtsResult> {
    throw new Error(`${this.name} does not support text-to-speech`);
  }

  // 건강 체크 (--version 실행)
  async checkHealth(): Promise<HealthStatus> {
    try {
      const { exitCode } = await this.runProcess(['--version'], undefined, 10_000);
      return exitCode === 0 ? 'healthy' : 'unhealthy';
    } catch {
      return 'unhealthy';
    }
  }

  // 부모 프로세스(Claude Code)의 환경변수를 정리하여 중첩 감지 방지
  // 서브클래스에서도 재사용할 수 있도록 protected로 공개
  protected getCleanEnv(): Record<string, string | undefined> {
    // 프록시 시크릿(ADMIN_TOKEN 등)은 CLI 에이전트에 물려주지 않는다 (#53)
    const env = stripProxySecrets({ ...process.env });
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    delete env.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
    delete env.CLAUDE_CODE_SSE_PORT;
    delete env.CLAUDE_CODE_ENABLE_TASKS;
    delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
    return env;
  }

  protected get workingDir(): string {
    return this.config.working_dir ?? tmpdir();
  }

  protected spawnProcess(args: string[]): ChildProcess {
    // Windows에서 npm global CLI(.cmd)는 shell 경유 필수
    const isWin = process.platform === 'win32';
    const child = spawn(this.config.cli_path, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.getCleanEnv(),
      cwd: this.workingDir,
      shell: isWin,
    });
    trackProcess(child);
    return child;
  }

  protected async runProcess(
    args: string[],
    signal?: AbortSignal,
    timeoutMs?: number,
    stdinData?: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const child = this.spawnProcess(args);
      // stdin에 프롬프트 데이터 전달 후 닫기
      if (stdinData) {
        child.stdin?.write(stdinData);
      }
      child.stdin?.end();
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const timeout = setTimeout(() => {
        gracefulKill(child);
        reject(new Error(`${this.name} CLI timed out after ${timeoutMs ?? this.config.timeout_ms}ms`));
      }, timeoutMs ?? this.config.timeout_ms);

      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(timeout);
          gracefulKill(child);
          reject(new Error('Request cancelled'));
        }, { once: true });
      }

      child.stdout?.on('data', (data: Buffer) => stdoutChunks.push(data));
      child.stderr?.on('data', (data: Buffer) => stderrChunks.push(data));

      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(new Error(`Failed to spawn ${this.name} CLI: ${err.message}`));
      });

      child.on('close', (code) => {
        clearTimeout(timeout);
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
          stderr: Buffer.concat(stderrChunks).toString('utf-8'),
          exitCode: code ?? 1,
        });
      });
    });
  }

  // non-streaming 출력에서 텍스트 추출 (서브클래스에서 오버라이드 가능)
  // options는 structured output처럼 요청 컨텍스트가 필요한 파싱을 위해 전달된다 (선택적).
  protected parseNonStreamOutput(stdout: string, _options?: ExecuteOptions): ExecuteResult {
    // 기본: NDJSON 라인들에서 텍스트 추출
    const lines = stdout.trim().split('\n');
    const contentParts: string[] = [];
    let usage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

    if (this.parser.parseEvents) {
      for (const line of lines) {
        const events = this.parser.parseEvents(line);
        for (const event of events) {
          if (event.type === 'text_delta') contentParts.push(event.text);
          if (event.type === 'usage') usage = event.usage;
        }
      }
    } else {
      for (const line of lines) {
        const chunk = this.parser.parse(line);
        if (chunk?.type === 'delta' && chunk.content) {
          contentParts.push(chunk.content);
        }
        if (chunk?.type === 'done' && chunk.usage) {
          usage = chunk.usage;
        }
      }
    }

    const content = contentParts.join('');

    // 토큰 정보 없으면 추정
    if (usage.totalTokens === 0) {
      usage = estimateTokens(content);
    }

    return {
      content,
      usage,
      finishReason: 'stop',
    };
  }
}

// SIGTERM 후 일정 시간이 지나도 종료되지 않으면 SIGKILL로 강제 종료
// zombie 프로세스 누적 방지용 헬퍼
export function gracefulKill(child: ChildProcess, timeoutMs = 3000): void {
  if (child.killed) return;
  child.kill('SIGTERM');
  const killTimer = setTimeout(() => {
    if (!child.killed) {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  // 프로세스가 정상 종료되면 타이머 취소
  child.on('close', () => clearTimeout(killTimer));
}

// 간이 토큰 추정 (문자수 / 4)
function estimateTokens(text: string): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
} {
  const completionTokens = Math.ceil(text.length / 4);
  return {
    promptTokens: 0,
    completionTokens,
    totalTokens: completionTokens,
  };
}
