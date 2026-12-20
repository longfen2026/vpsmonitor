import type { Config } from '../config/schema.ts';
import { ConfigError } from '../config/schema.ts';
import { buildNotifiers } from './service.ts';
import type { Notifier } from './types.ts';

export type TelegramSettings = NonNullable<Config['notifications']['telegram']>;

/** 看板表单里的 Telegram 字段，用户输入的都可能是任意类型。 */
export interface TelegramDraft {
  bot_token?: unknown;
  chat_id?: unknown;
  proxy?: unknown;
  api_root?: unknown;
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function httpUrl(value: string, field: string): string | undefined {
  if (!value) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${field} 不是合法的网址: ${value}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${field} 必须以 http:// 或 https:// 开头`);
  }
  return value;
}

/**
 * 把看板表单里的字段变成可用的 Telegram 配置；Bot Token 和 Chat ID 都留空表示关闭 Telegram。
 * 只填一半、或填了代理却没填账号，都直接报错，免得保存出一份永远发不出去的配置。
 */
export function parseTelegramDraft(raw: unknown): TelegramSettings | null {
  const input = (raw && typeof raw === 'object' ? raw : {}) as TelegramDraft;
  const botToken = text(input.bot_token);
  const chatId = text(input.chat_id);
  const proxy = httpUrl(text(input.proxy), 'HTTP 代理');
  const apiRoot = httpUrl(text(input.api_root), 'API 地址');
  if (!botToken && !chatId) {
    if (proxy || apiRoot) throw new ConfigError('请先填写 Bot Token 和 Chat ID，再填代理或 API 地址');
    return null;
  }
  if (!botToken || !chatId) throw new ConfigError('Telegram 需要同时填写 Bot Token 和 Chat ID');
  if (!botToken.includes(':') || /\s/.test(botToken)) {
    throw new ConfigError('Bot Token 格式不对，应形如 123456789:AAxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  }
  if (/\s/.test(chatId)) throw new ConfigError('Chat ID 不能包含空格');
  return { bot_token: botToken, chat_id: chatId, ...(proxy ? { proxy } : {}), ...(apiRoot ? { api_root: apiRoot } : {}) };
}

const DISABLED = JSON.stringify({ disabled: true });

/** 存进状态库的字符串；关掉时也要留下痕迹，否则会回退到 config.yaml 里的旧设置。 */
export function telegramToMeta(settings: TelegramSettings | null): string {
  return settings ? JSON.stringify(settings) : DISABLED;
}

/**
 * 读状态库里存的 Telegram 设置：undefined 表示没在看板里设置过（回退到 config.yaml），
 * null 表示在看板里明确关掉了。内容损坏时按“没设置过”处理。
 */
export function telegramFromMeta(raw: string | null): TelegramSettings | null | undefined {
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && (parsed as { disabled?: unknown }).disabled === true) return null;
    return parseTelegramDraft(parsed);
  } catch {
    return undefined;
  }
}

/** 用指定的一份 Telegram 设置构建通知渠道，其余渠道（webhook）仍取自配置。 */
export function buildNotifiersFor(config: Config, telegram: TelegramSettings | null): Notifier[] {
  return buildNotifiers({ ...config, notifications: { ...config.notifications, telegram: telegram ?? undefined } });
}
