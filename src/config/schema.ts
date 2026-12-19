import { z } from 'zod';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** 解析 "30s" / "5m" / "1h" / "500ms"，纯数字按秒计；返回毫秒。 */
export function parseDuration(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`时间间隔不合法: ${value}`);
    return Math.round(value * 1000);
  }
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(value.trim());
  if (!m) throw new Error(`无法解析时间间隔 "${value}"，可写成 30s、5m、1h`);
  return Math.round(Number(m[1]) * UNITS[m[2] ?? 's']!);
}

const duration = z.union([z.string(), z.number()]).transform((value, ctx) => {
  try {
    return parseDuration(value);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : String(err) });
    return z.NEVER;
  }
});

const regexStr = (what: string) =>
  z.string().min(1).refine(
    (s) => {
      try {
        new RegExp(s);
        return true;
      } catch {
        return false;
      }
    },
    { message: `${what} 不是合法的正则表达式` },
  );

const httpHeaders = z.record(z.string(), z.string());

const notifyOverrides = z.object({
  min_stock: z.number().int().positive().optional(),
  renotify_after: duration.optional(),
  on_sold_out: z.boolean().optional(),
});

const sourceCommon = {
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'id 只能包含字母、数字、- 和 _'),
  name: z.string().min(1),
  /** 厂商名，看板按它分区；不写则取 name 里 “厂商 · 分组” 的厂商部分 */
  vendor: z.string().min(1).optional(),
  url: z.url({ protocol: /^https?$/ }),
  method: z.enum(['GET', 'POST']).default('GET'),
  headers: httpHeaders.optional(),
  body: z.string().optional(),
  interval: duration.optional(),
  timeout: duration.optional(),
  proxy: z.url({ protocol: /^https?$/ }).optional(),
  expect: regexStr('expect').optional(),
  watch: z.array(regexStr('watch')).nonempty().optional(),
  notify: notifyOverrides.optional(),
};

// 取值写法："CSS选择器" 取文本，"CSS选择器@属性" 取属性，"@属性" 取监控项自身属性
const htmlItems = z.object({
  selector: z.string().min(1),
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  quantity: regexStr('quantity').optional(),
  out_of_stock: regexStr('out_of_stock').optional(),
  in_stock: regexStr('in_stock').optional(),
  out_of_stock_selector: z.string().min(1).optional(),
  price: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
});

// 取值写法：JSONPath，相对 list 选中的每一项求值，"$" 表示项本身
const jsonItems = z.object({
  list: z.string().min(1),
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  quantity: z.string().min(1).optional(),
  available: z.string().min(1).optional(),
  price: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
});

const htmlSource = z.object({ ...sourceCommon, type: z.literal('html'), items: htmlItems });
const jsonSource = z.object({ ...sourceCommon, type: z.literal('json'), items: jsonItems });

export const sourceSchema = z.discriminatedUnion('type', [htmlSource, jsonSource]);

export const configSchema = z
  .object({
    global: z.object({
      interval: duration,
      min_interval: duration,
      timeout: duration,
      concurrency: z.number().int().positive(),
      host_gap: duration,
      state_dir: z.string().min(1),
      on_start: z.enum(['notify', 'silent']),
      user_agent: z.string().min(1),
    }),
    notify: z.object({
      min_stock: z.number().int().positive(),
      renotify_after: duration,
      on_sold_out: z.boolean(),
      on_error: z.boolean(),
      error_after: z.number().int().positive(),
    }),
    notifications: z.object({
      telegram: z
        .object({
          bot_token: z.string().min(1),
          chat_id: z.string().min(1),
          proxy: z.url({ protocol: /^https?$/ }).optional(),
          api_root: z.url({ protocol: /^https?$/ }).optional(),
        })
        .optional(),
      webhook: z.array(
        z.object({
          name: z.string().optional(),
          url: z.url({ protocol: /^https?$/ }),
          headers: httpHeaders.optional(),
          body: z.string().optional(),
        }),
      ),
    }),
    web: z.object({
      enabled: z.boolean(),
      host: z.string().min(1),
      port: z.number().int().positive().max(65535),
      token: z.string().default(''),
    }),
    sources: z.array(sourceSchema).min(1),
  })
  .superRefine((cfg, ctx) => {
    const ids = new Set<string>();
    cfg.sources.forEach((source, i) => {
      if (ids.has(source.id)) {
        ctx.addIssue({ code: 'custom', path: ['sources', i, 'id'], message: `id 重复: ${source.id}` });
      }
      ids.add(source.id);
      if ((source.interval ?? cfg.global.interval) < cfg.global.min_interval) {
        ctx.addIssue({
          code: 'custom',
          path: ['sources', i, 'interval'],
          message: `间隔不能小于 global.min_interval（${cfg.global.min_interval}ms）`,
        });
      }
    });
  });

// 写在这里的默认值是解析前的原始写法，parseConfig 会先合并再校验
const RAW_DEFAULTS = {
  global: {
    interval: '60s',
    min_interval: '10s',
    timeout: '15s',
    concurrency: 3,
    host_gap: '2s',
    state_dir: './data',
    on_start: 'notify',
    user_agent: DEFAULT_USER_AGENT,
  },
  notify: { min_stock: 1, renotify_after: '30m', on_sold_out: false, on_error: true, error_after: 3 },
  notifications: { webhook: [] },
  web: { enabled: true, host: '0.0.0.0', port: 8080, token: '' },
};

function section(raw: Record<string, unknown>, key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const value = raw[key];
  // 优先级：配置文件里写的 > overrides（来自环境变量）> 内置默认值
  return {
    ...RAW_DEFAULTS[key as keyof typeof RAW_DEFAULTS],
    ...overrides,
    ...(value && typeof value === 'object' ? (value as Record<string, unknown>) : {}),
  };
}

/** 去掉值为空字符串的键：`${VAR:-}` 这种“留空即不启用”的写法靠它生效。 */
function pruneEmpty<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => pruneEmpty(item)) as T;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, child]) => child !== '');
    return Object.fromEntries(entries.map(([key, child]) => [key, pruneEmpty(child)])) as T;
  }
  return value;
}

export type Config = z.output<typeof configSchema>;
export type Source = z.output<typeof sourceSchema>;
export type HtmlSource = z.output<typeof htmlSource>;
export type JsonSource = z.output<typeof jsonSource>;

export class ConfigError extends Error {}

/** 校验并补全配置。配置文件里没写 state_dir 时，用环境变量 VPSMONITOR_STATE_DIR（镜像里设成了 /data），再不行才是 ./data。 */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('配置文件内容必须是一个 YAML 对象');
  }
  const input = raw as Record<string, unknown>;
  const stateDir = env.VPSMONITOR_STATE_DIR?.trim();
  const materialized = pruneEmpty({
    ...input,
    global: section(input, 'global', stateDir ? { state_dir: stateDir } : {}),
    notify: section(input, 'notify'),
    notifications: section(input, 'notifications'),
    web: section(input, 'web'),
  });
  const telegramRaw = materialized.notifications.telegram as Record<string, unknown> | undefined;
  if (telegramRaw && (!telegramRaw.bot_token || !telegramRaw.chat_id)) {
    // 两个都留空表示不启用 Telegram；只填一个则明确报错
    if (telegramRaw.bot_token || telegramRaw.chat_id) {
      throw new ConfigError('配置校验失败: notifications.telegram 需要同时配置 bot_token 和 chat_id');
    }
    delete materialized.notifications.telegram;
  }
  let config: Config;
  try {
    config = configSchema.parse(materialized);
  } catch (err) {
    if (err instanceof z.ZodError) throw new ConfigError(`配置校验失败:\n${z.prettifyError(err)}`);
    throw err;
  }
  return config;
}

/** 数据源所属的厂商：优先用 vendor，否则取 name 里 “厂商 · 分组” 的厂商部分，都没有就用整个 name。 */
export function vendorOf(source: Pick<Source, 'name' | 'vendor'>): string {
  return source.vendor ?? source.name.split(' · ')[0]?.trim() ?? source.name;
}
