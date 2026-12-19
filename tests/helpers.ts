import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { parseConfig, type Config, type Source } from '../src/config/schema.ts';
import { Store } from '../src/core/store.ts';

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vpsmonitor-test-'));
  t.after(() => rmDir(dir));
  return dir;
}

/** Windows 上文件句柄没关就删目录会 EPERM，所以等重试几次。 */
export function rmDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

/** 临时目录 + SQLite 状态库；清理时先关库再删目录。 */
export function tempStore(t: TestContext): { dir: string; store: Store } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vpsmonitor-test-'));
  const store = new Store(path.join(dir, 'state.db'));
  t.after(() => {
    store.close();
    rmDir(dir);
  });
  return { dir, store };
}

export function fixture(...segments: string[]): string {
  return readFileSync(new URL(['./fixtures', ...segments].join('/'), import.meta.url), 'utf8');
}

type Deep = Record<string, unknown>;

function isPlain(value: unknown): value is Deep {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function merge(base: Deep, patch: Deep): Deep {
  const out: Deep = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = out[key];
    out[key] = isPlain(current) && isPlain(value) ? merge(current, value) : value;
  }
  return out;
}

/** 生成一份带默认值的配置；sources 默认只有一个 html 源。 */
export function makeConfig(patch: Deep = {}): Config {
  return parseConfig(
    merge(
      {
        web: { enabled: false },
        sources: [
          {
            id: 's1',
            name: 'S1',
            type: 'html',
            url: 'https://example.com/a',
            items: { selector: '.item', name: '.n', quantity: 'qty (\\d+)' },
          },
        ],
      },
      patch,
    ),
  );
}

export function sourceOf(config: Config, id = 's1'): Source {
  const source = config.sources.find((candidate) => candidate.id === id);
  if (!source) throw new Error(`测试配置里没有数据源 ${id}`);
  return source;
}
