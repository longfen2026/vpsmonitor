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
    throw new ConfigError(`缺少环境变量: ${[...missing].join(', ')}（容器环境变量或 shell 里设置后重启即可）`);
  }
  return expanded as T;
}

/** 写文件失败（只读挂载、权限不足等），与配置内容不合法区分开。 */
export class ConfigWriteError extends ConfigError {}

/** 校验一段配置文本，返回补全默认值后的配置。 */
export function parseConfigText(text: string, filePath: string, env: NodeJS.ProcessEnv = process.env): Config {
  let raw: unknown;
  try {
    // merge: 开启 YAML 的 <<: *anchor 合并键，配置里用它避免重复
    // maxAliasCount: 库默认只允许 100 个别名展开（防 billion-laughs）。每个数据源套一两层锚点就要用掉 2~3 个，
    // 数据源一多就会误报，这里放宽到足够几百个数据源；真正的指数展开仍会超限被拦
    raw = YAML.parse(text, { merge: true, maxAliasCount: 5000 });
  } catch (err) {
    throw new ConfigError(`${filePath} 不是合法的 YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseConfig(expandEnv(raw, env), env);
}

export function loadConfigFile(filePath: string, env: NodeJS.ProcessEnv = process.env): Config {
  if (!fs.existsSync(filePath)) {
    throw new ConfigError(
      `找不到配置文件 ${filePath}。可以用 --config 或环境变量 VPSMONITOR_CONFIG 指定路径；` +
        'Docker 里把含 config.yaml 的目录映射到容器的 /app/config，不映射则使用镜像内置的默认配置',
    );
  }
  return parseConfigText(fs.readFileSync(filePath, 'utf8'), filePath, env);
}

function describeWriteError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return (
      `配置文件不可写（${code}）：Docker 里不要把 config 目录以只读方式挂载，` +
      '并确认容器内运行用户对该文件有写权限'
    );
  }
  return err instanceof Error ? err.message : String(err);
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

  /** 读回磁盘上的原文，供看板的配置编辑器展示。 */
  readConfigText(): string {
    return fs.readFileSync(this.filePath, 'utf8');
  }

  /** 重新读取；失败时抛出 ConfigError，当前配置保持不变。 */
  reload(): Config {
    const next = loadConfigFile(this.filePath, this.env);
    this.config = next;
    return next;
  }

  /**
   * 校验并原子写入配置文本，成功后当前配置同步更新。
   * 内容不合法抛 ConfigError，写入失败抛 ConfigWriteError。
   */
  saveConfigText(text: string): Config {
    const next = parseConfigText(text, this.filePath, this.env);
    const dir = path.dirname(this.filePath);
    const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 先写临时文件再 rename：写入中途出错不会留下半个配置文件
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // 清理失败无所谓，主错误更重要
      }
      throw new ConfigWriteError(`保存 ${this.filePath} 失败：${describeWriteError(err)}`);
    }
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
    const watchers = new Set<fs.FSWatcher>();
    const track = (watcher: fs.FSWatcher): fs.FSWatcher => {
      watcher.on('close', () => watchers.delete(watcher));
      watcher.on('error', () => {});
      watchers.add(watcher);
      return watcher;
    };
    // 文件本身的监听：Docker 里只映射单个配置文件时，宿主机那边的写入只落在文件上，
    // 目录上的监听收不到这个事件。文件不存在或系统不允许时先不管，目录上一有动静再重开
    let fileWatcher: fs.FSWatcher | undefined;
    const watchFile = (): void => {
      fileWatcher?.close();
      fileWatcher = undefined;
      try {
        fileWatcher = track(fs.watch(this.filePath, () => schedule()));
      } catch {
        // 忽略
      }
    };
    try {
      // 目录上的监听管两件事：文件内容变化，以及文件被编辑器整体替换（rename）
      track(
        fs.watch(dir, (_event, filename) => {
          if (!filename || filename !== base) return;
          watchFile();
          schedule();
        }),
      );
    } catch (err) {
      handlers.onError(new ConfigError(`无法监听配置目录 ${dir}: ${String(err)}`));
      return () => {};
    }
    watchFile();
    return () => {
      clearTimeout(timer);
      for (const watcher of watchers) watcher.close();
    };
  }
}
