import { fetch } from 'undici';
import type { Notifier, OutgoingMessage } from './types.ts';

export interface WebhookOptions {
  name?: string;
  url: string;
  headers?: Record<string, string>;
  /** 自定义请求体模板；{{title}} {{text}} {{url}} {{timestamp}} 会替换成 JSON 编码后的值 */
  body?: string;
}

/** 把任意 JSON 接口（Bark、飞书、钉钉、ntfy……）接进来：默认发标准 JSON，可用 body 模板改写成对方要的格式。 */
export class WebhookNotifier implements Notifier {
  readonly name: string;
  private readonly opts: WebhookOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: WebhookOptions, fetchImpl: typeof fetch = fetch) {
    this.opts = opts;
    this.name = opts.name ?? 'webhook';
    this.fetchImpl = fetchImpl;
  }

  async send(message: OutgoingMessage): Promise<void> {
    const payload = {
      title: message.title,
      text: [message.title, ...message.lines].join('\n'),
      lines: message.lines,
      url: message.url ?? null,
      timestamp: new Date().toISOString(),
    };
    const body = this.opts.body
      ? this.opts.body.replace(/\{\{(title|text|url|timestamp|lines)\}\}/g, (_match, key: string) =>
          JSON.stringify(payload[key as keyof typeof payload] ?? null),
        )
      : JSON.stringify(payload);
    const res = await this.fetchImpl(this.opts.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.opts.headers },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Webhook ${this.name} HTTP ${res.status}`);
    }
  }
}
