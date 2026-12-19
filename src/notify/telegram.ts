import { fetch, ProxyAgent, type Dispatcher } from 'undici';
import type { Notifier, OutgoingMessage } from './types.ts';

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface TelegramOptions {
  botToken: string;
  chatId: string;
  /** 访问 Telegram API 的 HTTP 代理，国内机器需要 */
  proxy?: string;
  /** 自建 API 反代地址，默认官方 */
  apiRoot?: string;
}

export class TelegramNotifier implements Notifier {
  readonly name = 'telegram';
  private readonly opts: TelegramOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly dispatcher: Dispatcher | undefined;

  constructor(opts: TelegramOptions, fetchImpl: typeof fetch = fetch) {
    this.opts = opts;
    this.fetchImpl = fetchImpl;
    this.dispatcher = opts.proxy ? new ProxyAgent({ uri: opts.proxy }) : undefined;
  }

  async send(message: OutgoingMessage): Promise<void> {
    // Telegram 单条消息上限 4096 字符，套餐很多时只列前 60 个
    const text = [`<b>${escapeHtml(message.title)}</b>`, ...message.lines.slice(0, 60).map(escapeHtml)].join('\n');
    const payload: Record<string, unknown> = {
      chat_id: this.opts.chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    };
    if (message.url) {
      payload.reply_markup = { inline_keyboard: [[{ text: message.urlText ?? '打开链接', url: message.url }]] };
    }
    const endpoint = `${this.opts.apiRoot ?? 'https://api.telegram.org'}/bot${this.opts.botToken}/sendMessage`;
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as { description?: string };
    if (!res.ok) {
      throw new Error(`Telegram ${res.status}: ${data.description ?? res.statusText}`);
    }
  }
}
