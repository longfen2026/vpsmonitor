import type { Config } from '../config/schema.ts';
import { errorMessage } from '../log.ts';
import { TelegramNotifier } from './telegram.ts';
import type { Notifier, OutgoingMessage, SendOutcome } from './types.ts';
import { WebhookNotifier } from './webhook.ts';

export function buildNotifiers(config: Config): Notifier[] {
  const notifiers: Notifier[] = [];
  const { telegram, webhook } = config.notifications;
  if (telegram) {
    notifiers.push(
      new TelegramNotifier({
        botToken: telegram.bot_token.trim(),
        chatId: telegram.chat_id.trim(),
        proxy: telegram.proxy,
        apiRoot: telegram.api_root,
      }),
    );
  }
  for (const hook of webhook) notifiers.push(new WebhookNotifier(hook));
  return notifiers;
}

export interface NotificationOptions {
  /** 首次失败后的重试次数 */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 把一条消息发到所有渠道。单个渠道内串行且相邻两条至少间隔 1.1s（Telegram 限流），
 * 发送失败按 1s / 2s / 4s 退避重试；只要有一个渠道成功就算送达。
 */
export class NotificationService {
  private readonly notifiers: Notifier[];
  private readonly chains = new Map<string, Promise<SendOutcome>>();
  private readonly lastSent = new Map<string, number>();
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(notifiers: Notifier[], opts: NotificationOptions = {}) {
    this.notifiers = notifiers;
    this.retries = opts.retries ?? 2;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = opts.now ?? Date.now;
  }

  get configured(): boolean {
    return this.notifiers.length > 0;
  }

  get names(): string[] {
    return this.notifiers.map((notifier) => notifier.name);
  }

  async broadcast(message: OutgoingMessage): Promise<SendOutcome> {
    if (!this.configured) return { ok: false, error: '未配置任何通知渠道' };
    const outcomes = await Promise.all(this.notifiers.map((notifier) => this.enqueue(notifier, message)));
    const failures = outcomes.filter((outcome) => !outcome.ok);
    if (failures.length === 0) return { ok: true };
    const error = failures.map((failure) => failure.error).join('; ');
    return failures.length === outcomes.length ? { ok: false, error } : { ok: true, error };
  }

  private enqueue(notifier: Notifier, message: OutgoingMessage): Promise<SendOutcome> {
    const task = (this.chains.get(notifier.name) ?? Promise.resolve({ ok: true }))
      .catch(() => ({ ok: true }))
      .then(async () => {
        const wait = (this.lastSent.get(notifier.name) ?? 0) + 1100 - this.now();
        if (wait > 0) await this.sleep(wait);
        const outcome = await this.withRetry(notifier, message);
        this.lastSent.set(notifier.name, this.now());
        return outcome;
      });
    this.chains.set(notifier.name, task);
    return task;
  }

  private async withRetry(notifier: Notifier, message: OutgoingMessage): Promise<SendOutcome> {
    let lastError = '';
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      if (attempt > 0) await this.sleep(1000 * 2 ** (attempt - 1));
      try {
        await notifier.send(message);
        return { ok: true };
      } catch (err) {
        lastError = `${notifier.name}: ${errorMessage(err)}`;
      }
    }
    return { ok: false, error: lastError };
  }
}
