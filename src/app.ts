import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { ConfigLoader } from './config/loader.ts';
import { ConfigError, vendorOf, type Config, type Source } from './config/schema.ts';
import { runCheck } from './core/checkers/index.ts';
import { Engine } from './core/engine.ts';
import { Scheduler, type CheckOutcome } from './core/scheduler.ts';
import { Store } from './core/store.ts';
import type { EventRecord, ItemState, SourceState } from './core/types.ts';
import { log } from './log.ts';
import { NotificationService, type SendOutcome } from './notify/index.ts';
import {
  buildNotifiersFor,
  parseTelegramDraft,
  telegramFromMeta,
  telegramToMeta,
  type TelegramSettings,
} from './notify/settings.ts';
import { hashToken, sameSecret, verifyTokenHash, type WebAuth } from './web/auth.ts';
import { WebServer } from './web/server.ts';

export interface AppOptions {
  configPath: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface SourceRow extends SourceState {
  vendor: string;
  name: string;
  url: string;
  type: Source['type'];
  interval: number;
  nextRunAt: number | null;
  running: boolean;
  backoffFailures: number;
  itemCount: number;
  inStockCount: number;
  /** 页面上没有库存数字的套餐数 */
  unknownCount: number;
  monitoredCount: number;
  /** 调度器是否还在真的抓取这个源：没有监控项（且已经抓到过套餐）时为 false，暂停轮询 */
  polling: boolean;
}

export interface ItemRow extends ItemState {
  /** 最近一次成功检查的页面里已经没有这个套餐 */
  stale: boolean;
}

export interface StatusSnapshot {
  generatedAt: number;
  configError: string | null;
  settings: { interval: number; on_start: string; notifiers: string[] };
  summary: {
    monitored: number;
    inStock: number;
    outOfStock: number;
    unknown: number;
    sourcesOk: number;
    sourcesError: number;
  };
  sources: SourceRow[];
  items: ItemRow[];
}

export interface NotificationSettingsView {
  telegram: TelegramSettings | null;
  /** console：已在看板里设置（覆盖 config.yaml）；config：沿用 config.yaml；none：两边都没配 */
  source: 'console' | 'config' | 'none';
  webhooks: Array<{ name: string; url: string }>;
}

export interface SetupStatus {
  /** 令牌来源：console=看板里设置并持久化；config=config.yaml 的 web.token；null=还没有令牌 */
  tokenSource: 'console' | 'config' | null;
  /** 当前 /api/* 是否需要令牌 */
  authRequired: boolean;
  /** 已在看板导入过配置，初始化完成 */
  initialized: boolean;
}

const META_TOKEN_HASH = 'web_token_hash';
const META_TELEGRAM = 'telegram';
const META_INITIALIZED = 'initialized';

type Listener<T> = (payload: T) => void;

/** 把配置、存储、调度、引擎、通知和看板装配到一起。 */
export class App {
  readonly options: AppOptions;
  readonly loader: ConfigLoader;
  readonly store: Store;
  private notifications: NotificationService;
  private applied: Config;
  private configError: string | null = null;
  private unwatch: (() => void) | undefined;
  private web: WebServer | undefined;
  private stopped = false;
  private started = false;
  private readonly eventListeners = new Set<Listener<EventRecord>>();
  private readonly statusListeners = new Set<Listener<void>>();
  private readonly engine: Engine;
  private readonly scheduler: Scheduler;
  private readonly now: () => number;

  /** 看板每次请求现查：首次在控制台设置的令牌不用重启就能生效。 */
  readonly webAuth: WebAuth = {
    required: () => this.tokenHash() !== null || this.applied.web.token !== '',
    verify: (provided) => {
      const hash = this.tokenHash();
      if (hash !== null) return provided !== undefined && verifyTokenHash(provided, hash);
      const configToken = this.applied.web.token;
      if (configToken !== '') return provided !== undefined && sameSecret(provided, configToken);
      return true;
    },
  };

  constructor(options: AppOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.loader = new ConfigLoader(options.configPath, options.env);
    this.applied = this.loader.current;
    this.store = new Store(path.join(this.applied.global.state_dir, 'vpsmonitor.db'));
    // 已经在 config.yaml 里写了 web.token 的既有部署不用再走一遍导入向导
    if (this.store.getMeta(META_INITIALIZED) === null && this.applied.web.token !== '') {
      this.store.setMeta(META_INITIALIZED, '1');
    }
    this.notifications = this.rebuildNotifications();
    this.engine = new Engine({
      store: this.store,
      getConfig: () => this.applied,
      send: (message) => this.notifications.broadcast(message),
      emit: (event) => this.publish(event),
      now: this.now,
    });
    this.scheduler = new Scheduler({
      getSources: () => this.applied.sources,
      getConfig: () => this.applied,
      execute: (source, signal, opts) => this.check(source, signal, opts),
      onCycle: () => this.notifyStatus(),
      now: this.now,
    });
  }

  get config(): Config {
    return this.applied;
  }

  /**
   * 某个数据源是否还在真正轮询：只有选中了监控套餐的源才持续抓取。
   * 从没抓到过套餐的源（新加的、或者一直失败的）继续试，否则用户永远没机会勾选。
   */
  isPolling(sourceId: string): boolean {
    if (this.store.hasMonitored(sourceId)) return true;
    return this.store.getSource(sourceId).lastOkAt === null;
  }

  /**
   * 抓取一次并交给引擎处理；不经过调度器，CLI 的 check 和看板的“立即检查”也走这里。
   * 调度器定时轮询时，没有监控项且已抓到过套餐的源直接跳过，不发请求。
   */
  async check(source: Source, signal?: AbortSignal, opts: { force?: boolean } = {}): Promise<CheckOutcome> {
    if (opts.force !== true && !this.isPolling(source.id)) return 'skipped';
    const result = await runCheck(source, { config: this.applied, signal });
    if (!result.ok && signal?.aborted) {
      // 停止过程中被取消的检查不算失败，不写状态
      return 'error';
    }
    if (!result.ok) log.debug(`检查 ${source.name}: ${result.error}`);
    else log.debug(`检查 ${source.name}: ${result.observations.length} 项, ${result.latencyMs}ms`);
    await this.engine.applyResult(source, result);
    return result.ok ? 'ok' : 'error';
  }

  /**
   * 看板勾选：选中 / 取消监控一批套餐（key 为 "sourceId::itemId"），返回改动数量。
   * 刚选中的源如果正因没有监控项而暂停，立刻抓一次把状态补齐（也顺带恢复轮询）。
   */
  setMonitored(keys: string[], monitored: boolean): number {
    const changed = this.engine.setMonitored(keys, monitored);
    if (changed > 0) {
      // 勾选后立刻检查一次：暂停轮询的源要马上补状态，正常轮询的源也提前一轮
      if (monitored) {
        const sourceIds = new Set(keys.map((key) => key.slice(0, Math.max(0, key.indexOf('::')))));
        for (const sourceId of sourceIds) {
          if (sourceId !== '') this.scheduler.trigger(sourceId);
        }
      }
      this.notifyStatus();
    }
    return changed;
  }

  async start(): Promise<void> {
    const config = this.applied;
    this.unwatch = this.loader.watch({
      onChange: (next) => this.onConfigChange(next),
      onError: (err) => {
        this.configError = err.message;
        log.error(err.message);
        this.notifyStatus();
      },
    });
    if (!this.notifications.configured) {
      log.warn('未配置任何通知渠道：检测到有货只会记录到看板和事件流');
    }
    log.info(`开始监控 ${config.sources.length} 个数据源`, {
      interval: `${config.global.interval}ms`,
      notifiers: this.notifications.names,
    });
    this.started = true;
    this.scheduler.start();
    if (config.web.enabled) {
      this.web = new WebServer({
        snapshot: () => this.snapshot(),
        eventsSince: (sinceId) => this.store.eventsSince(sinceId),
        subscribe: (listener) => this.subscribe(listener),
        onStatus: (listener) => this.onStatus(listener),
        trigger: (sourceId) => this.scheduler.trigger(sourceId),
        hasSource: (sourceId) => this.applied.sources.some((source) => source.id === sourceId),
        setMonitored: (keys, monitored) => this.setMonitored(keys, monitored),
        testNotify: (draft) => this.testNotify(draft),
        auth: this.webAuth,
        setupStatus: () => this.setupStatus(),
        setWebToken: (token) => this.setWebToken(token),
        configText: () => this.loader.readConfigText(),
        saveConfigText: (text) => this.saveConfigText(text),
        notificationSettings: () => this.notificationSettings(),
        saveNotificationSettings: (draft) => this.saveNotificationSettings(draft),
        configPath: this.options.configPath,
        host: config.web.host,
        port: config.web.port,
        token: config.web.token,
      });
      await this.web.listen();
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.unwatch?.();
    await this.scheduler.stop();
    await this.web?.close();
    this.store.close();
    log.info('已停止');
  }

  snapshot(): StatusSnapshot {
    const config = this.applied;
    const items = this.store.allItems();
    const known = new Set(config.sources.map((source) => source.id));
    const live = items.filter((item) => known.has(item.sourceId));
    const count = (status: ItemState['status']) => live.filter((item) => item.status === status).length;
    const sources: SourceRow[] = config.sources.map((source) => {
      const state = this.store.getSource(source.id);
      const loop = this.scheduler.status(source.id);
      const sourceItems = live.filter((item) => item.sourceId === source.id);
      return {
        ...state,
        vendor: vendorOf(source),
        name: source.name,
        url: source.url,
        type: source.type,
        interval: source.interval ?? config.global.interval,
        nextRunAt: loop?.nextRunAt ?? null,
        running: loop?.running ?? false,
        backoffFailures: loop?.failures ?? 0,
        itemCount: sourceItems.length,
        inStockCount: sourceItems.filter((item) => item.status === 'in_stock').length,
        unknownCount: sourceItems.filter((item) => item.status === 'unknown').length,
        monitoredCount: sourceItems.filter((item) => item.monitored).length,
        polling: this.isPolling(source.id),
      };
    });
    const lastOkAtBySource = new Map(sources.map((source) => [source.id, source.lastOkAt]));
    const itemRows: ItemRow[] = live.map((item) => {
      const lastOkAt = lastOkAtBySource.get(item.sourceId) ?? null;
      return { ...item, stale: lastOkAt !== null && item.lastSeenAt < lastOkAt };
    });
    return {
      generatedAt: this.now(),
      configError: this.configError,
      settings: {
        interval: config.global.interval,
        on_start: config.global.on_start,
        notifiers: this.notifications.names,
      },
      summary: {
        monitored: live.filter((item) => item.monitored).length,
        inStock: count('in_stock'),
        outOfStock: count('out_of_stock'),
        unknown: count('unknown'),
        sourcesOk: sources.filter((source) => source.status === 'ok').length,
        sourcesError: sources.filter((source) => source.status === 'error').length,
      },
      sources,
      items: itemRows,
    };
  }

  subscribe(listener: Listener<EventRecord>): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStatus(listener: Listener<void>): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  async testNotify(draft?: unknown): Promise<SendOutcome> {
    let notifier = this.notifications;
    if (draft !== undefined) {
      // 通知设置页的“发送测试”：先按表单里尚未保存的内容试发一次
      const telegram = parseTelegramDraft(draft);
      notifier = new NotificationService(buildNotifiersFor(this.applied, telegram), { retries: 0 });
    }
    return notifier.broadcast({
      title: 'vpsmonitor 测试通知',
      lines: ['收到这条消息，说明通知渠道配置正确。'],
    });
  }

  /** 首次打开看板时的初始化进度。 */
  setupStatus(): SetupStatus {
    const tokenSource = this.tokenHash() !== null ? 'console' : this.applied.web.token !== '' ? 'config' : null;
    return {
      tokenSource,
      authRequired: tokenSource !== null,
      initialized: this.store.getMeta(META_INITIALIZED) === '1',
    };
  }

  /**
   * 在控制台设置访问令牌：校验后只存加盐哈希，明文交给前端记住。
   * 已经设置过（看板或 config.yaml）时不再允许覆盖。
   */
  setWebToken(token: string): void {
    if (this.tokenHash() !== null || this.applied.web.token !== '') {
      throw new ConfigError('访问令牌已经设置过了');
    }
    if (token.length < 4 || /\s/.test(token)) {
      throw new ConfigError('访问令牌至少 4 位，且不能包含空白字符');
    }
    this.store.setMeta(META_TOKEN_HASH, hashToken(token));
  }

  /** 导入配置：校验并原子写入 config.yaml，随后立即应用（不等文件监听），完成初始化。 */
  saveConfigText(text: string): Config {
    const next = this.loader.saveConfigText(text);
    this.store.setMeta(META_INITIALIZED, '1');
    this.applyConfig(next);
    return next;
  }

  notificationSettings(): NotificationSettingsView {
    const overridden = telegramFromMeta(this.store.getMeta(META_TELEGRAM));
    const telegram = overridden !== undefined ? overridden : (this.applied.notifications.telegram ?? null);
    return {
      telegram,
      source: overridden !== undefined ? 'console' : telegram ? 'config' : 'none',
      webhooks: this.applied.notifications.webhook.map((hook, index) => ({
        name: hook.name ?? `webhook${index === 0 ? '' : ` #${index + 1}`}`,
        url: hook.url,
      })),
    };
  }

  /**
   * 保存 Telegram 设置到状态库（不改 config.yaml），立即重建通知渠道。
   * 两个字段都留空表示在看板里关闭 Telegram，即使 config.yaml 里还留着旧设置。
   */
  saveNotificationSettings(draft: unknown): NotificationSettingsView {
    const telegram = parseTelegramDraft(draft);
    this.store.setMeta(META_TELEGRAM, telegramToMeta(telegram));
    this.notifications = this.rebuildNotifications();
    if (!this.notifications.configured) {
      log.warn('未配置任何通知渠道：检测到有货只会记录到看板和事件流');
    }
    this.notifyStatus();
    return this.notificationSettings();
  }

  private tokenHash(): string | null {
    return this.store.getMeta(META_TOKEN_HASH);
  }

  private activeTelegram(): TelegramSettings | null {
    const overridden = telegramFromMeta(this.store.getMeta(META_TELEGRAM));
    return overridden !== undefined ? overridden : (this.applied.notifications.telegram ?? null);
  }

  private rebuildNotifications(): NotificationService {
    return new NotificationService(buildNotifiersFor(this.applied, this.activeTelegram()));
  }

  private applyConfig(next: Config): void {
    const previous = this.applied;
    this.applied = next;
    this.notifications = this.rebuildNotifications();
    if (this.started) this.scheduler.sync();
    this.configError = null;
    log.info(`配置已热重载：${next.sources.length} 个数据源`, {
      interval: `${next.global.interval}ms`,
      notifiers: this.notifications.names,
    });
    if (
      previous.web.enabled !== next.web.enabled ||
      previous.web.host !== next.web.host ||
      previous.web.port !== next.web.port ||
      previous.web.token !== next.web.token
    ) {
      log.warn('web 配置（开关 / 端口 / 令牌）修改后需要重启才能生效');
    }
    if (!this.notifications.configured) log.warn('未配置任何通知渠道：检测到有货只会记录到看板和事件流');
    this.notifyStatus();
  }

  private onConfigChange(next: Config): void {
    this.applyConfig(next);
  }

  private publish(event: EventRecord): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private notifyStatus(): void {
    for (const listener of this.statusListeners) listener();
  }
}
