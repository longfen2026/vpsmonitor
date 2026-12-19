import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import YAML from 'yaml';
import { ConfigError, parseConfig, type Config } from './schema.ts';

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** 展开配置里所有的 ${VAR} / ${VAR:-默认值}。 */
export function expandEnv<T>(value: T, env: NodeJS.ProcessEnv = process.env): T {
  const missing = new Set<string>();
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return node.replace(ENV_PATTERN, (_match, name: string, fallback?: string) => {
        // 与 shell 的 ${VAR:-默认值} 一致：未设置或为空字符串都用默认值
        const current = env[name];
        if (current) return current;
        if (fallback !== undefined) return fallback;
        missing.add(name);
        return '';
      });
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
    }
    return node;
  };
  const expanded = walk(value);
  if (missing.size > 0) {
    throw new ConfigError(`缺少环境变量: ${[...missing].join(', ')}（写进 .env 或容器环境变量即可）`);
  }
  return expanded as T;
}

export function loadConfigFile(filePath: string, env: NodeJS.ProcessEnv = process.env): Config {
  if (!fs.existsSync(filePath)) {
    throw new ConfigError(`找不到配置文件 ${filePath}`);
  }
  let raw: unknown;
  try {
    // merge: 开启 YAML 的 <<: *anchor 合并键，配置里用它避免重复
    // maxAliasCount: 库默认只允许 100 个别名展开（防 billion-laughs）。每个数据源套一两层锚点就要用掉 2~3 个，
    // 数据源一多就会误报，这里放宽到足够几百个数据源；真正的指数展开仍会超限被拦
    raw = YAML.parse(fs.readFileSync(filePath, 'utf8'), { merge: true, maxAliasCount: 5000 });
  } catch (err) {
    throw new ConfigError(`${filePath} 不是合法的 YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseConfig(expandEnv(raw, env));
}

/** 读取配置并监听文件变化；热重载失败时沿用上一份有效配置。 */
export class ConfigLoader {
  private config: Config;
  readonly filePath: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(filePath: string, env: NodeJS.ProcessEnv = process.env) {
    this.filePath = filePath;
    this.env = env;
    this.config = loadConfigFile(filePath, env);
  }

  get current(): Config {
    return this.config;
  }

  /** 重新读取；失败时抛出 ConfigError，当前配置保持不变。 */
  reload(): Config {
    const next = loadConfigFile(this.filePath, this.env);
    this.config = next;
    return next;
  }

  watch(handlers: { onChange: (config: Config) => void; onError: (err: Error) => void }): () => void {
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    let timer: NodeJS.Timeout | undefined;
    const schedule = () => {
      clearTimeout(timer);
      // 编辑器保存会连着触发 rename + change，攒一下再读
      timer = setTimeout(() => {
        try {
          handlers.onChange(this.reload());
        } catch (err) {
          handlers.onError(err instanceof ConfigError ? err : new ConfigError(String(err)));
        }
      }, 300);
    };
    let watcher: fs.FSWatcher;
    try {
      watcher = fs.watch(dir, (_event, filename) => {
        if (!filename || filename === base) schedule();
      });
    } catch (err) {
      handlers.onError(new ConfigError(`无法监听配置目录 ${dir}: ${String(err)}`));
      return () => {};
    }
    watcher.on('error', () => {});
    return () => {
      clearTimeout(timer);
      watcher.close();
    };
  }
}
