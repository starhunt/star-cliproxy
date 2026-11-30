import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '@star-cliproxy/shared';
import { loadConfig } from '../config/loader.js';
import { closeDatabase, getDatabase, initDatabase } from './client.js';
import { modelMappings } from './schema.js';
import { seedDatabase } from './seed.js';

// 신규 설치에 퇴역 모델이 다시 들어오지 않게 막는 회귀 테스트 (#55).
//
// 아래는 2026-11-30에 실제 CLI 호출로 "거부됨"을 확인한 (provider, model) 조합이다
// (codex 0.172.0 / agy 1.5.20 / copilot 1.0.83). 기본 매핑·기본 모델·config.example.yaml 중
// 어느 경로로든 이 조합이 새 설치에 심기면 그 별칭은 처음부터 동작하지 않는다.
// CLI 카탈로그가 다시 바뀌면 이 표에 추가한다 — 확인 명령: `codex debug models`, `agy models`,
// `copilot help config`.
const RETIRED_MODELS: Record<string, readonly string[]> = {
  codex: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'o4-mini'],
  'codex-tools': ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'o4-mini'],
  agy: ['gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-3.1-pro', 'claude-sonnet-4-6', 'claude-opus-4-6-thinking'],
  copilot: ['gpt-5.4', 'claude-sonnet-4-5', 'claude-sonnet-4-6'],
};

function isRetired(provider: string, model: string | undefined | null): boolean {
  return !!model && (RETIRED_MODELS[provider] ?? []).includes(model);
}

function retiredInConfig(config: AppConfig): string[] {
  const found: string[] = [];
  for (const mapping of config.modelMappings) {
    if (isRetired(mapping.provider, mapping.actual_model)) {
      found.push(`mapping ${mapping.alias} → ${mapping.provider}/${mapping.actual_model}`);
    }
  }
  for (const [name, provider] of Object.entries(config.providers)) {
    if (isRetired(name, provider.default_model)) {
      found.push(`default_model ${name}/${provider.default_model}`);
    }
  }
  return found;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('신규 설치 기본 카탈로그에 퇴역 모델이 없다', () => {
  it('config.yaml 없이 쓰는 내장 기본값', () => {
    const config = loadConfig(join(tmpdir(), 'star-cliproxy-no-such-config.yaml'));
    expect(config.modelMappings.length).toBeGreaterThan(0);
    expect(retiredInConfig(config)).toEqual([]);
  });

  it('config.example.yaml (복사해서 쓰는 시작 설정)', () => {
    const config = loadConfig(join(REPO_ROOT, 'config.example.yaml'));
    expect(config.modelMappings.length).toBeGreaterThan(0);
    expect(retiredInConfig(config)).toEqual([]);
  });

  describe.sequential('빈 DB에 시드한 결과', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), 'star-cliproxy-default-catalog-'));
      await initDatabase(join(tempDir, 'cliproxy.db'));
    });

    afterEach(async () => {
      closeDatabase();
      await rm(tempDir, { recursive: true, force: true });
    });

    // 시드는 config 매핑 외에 seed.ts 안의 카탈로그 추가분도 넣으므로 결과 행으로 확인한다.
    it.each([
      ['내장 기본값', () => loadConfig(join(tmpdir(), 'star-cliproxy-no-such-config.yaml'))],
      ['config.example.yaml', () => loadConfig(join(REPO_ROOT, 'config.example.yaml'))],
    ] as const)('%s', async (_label, load) => {
      await seedDatabase(load());
      const rows = await getDatabase().select().from(modelMappings);
      expect(rows.length).toBeGreaterThan(0);
      const retired = rows
        .filter((row) => isRetired(row.provider, row.actualModel))
        .map((row) => `${row.alias} → ${row.provider}/${row.actualModel}`);
      expect(retired).toEqual([]);
    });
  });
});
