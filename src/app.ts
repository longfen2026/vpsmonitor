import path from 'node:path';
import { ConfigLoader } from './config/loader.ts';
import { vendorOf, type Config, type Source } from './config/schema.ts';
import { runCheck } from './core/checkers/index.ts';
import { Engine } from './core/engine.ts';
import { Scheduler } from './core/scheduler.ts';
import { Store } from './core/store.ts';
import type { EventRecord, ItemState, SourceState } from './core/types.ts';
import { log } from './log.ts';
import { buildNotifiers, NotificationService, type SendOutcome } from './notify/index.ts';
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
  private readonly eventListeners = new Set<Listener<EventRecord>>();
  private readonly statusListeners = new Set<Listener<void>>();
  private readonly engine: Engine;
  private readonly scheduler: Scheduler;
  private readonly now: () => number;

  constructor(options: AppOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.loader = new ConfigLoader(options.configPath, options.env);
    this.applied = this.loader.current;
    this.store = new Store(path.join(this.applied.global.state_dir, 'vpsmonitor.db'));
    this.notifications = new NotificationService(buildNotifiers(this.applied));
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
      execute: (source, signal) => this.check(source, signal),
      onCycle: () => this.notifyStatus(),
      now: this.now,
    });
  }

  get config(): Config {
    return this.applied;
  }

  /** 抓取一次并交给引擎处理；不经过调度器，CLI 的 check 和看板的“立即检查”也走这里。 */
  async check(source: Source, signal?: AbortSignal): Promise<'ok' | 'error'> {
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

  /** 看板勾选：选中 / 取消监控一批套餐（key 为 "sourceId::itemId"），返回改动数量。 */
  setMonitored(keys: string[], monitored: boolean): number {
    const changed = this.engine.setMonitored(keys, monitored);
    if (changed > 0) this.notifyStatus();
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
        testNotify: () => this.testNotify(),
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

  async testNotify(): Promise<SendOutcome> {
    return this.notifications.broadcast({
      title: 'vpsmonitor 测试通知',
      lines: ['收到这条消息，说明通知渠道配置正确。'],
    });
  }

  private onConfigChange(next: Config): void {
    const previous = this.applied;
    this.applied = next;
    this.notifications = new NotificationService(buildNotifiers(next));
    this.scheduler.sync();
    this.configError = null;
    log.info(`配置已热重载：${next.sources.length} 个数据源`, { notifiers: this.notifications.names });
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

  private publish(event: EventRecord): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private notifyStatus(): void {
    for (const listener of this.statusListeners) listener();
  }
}
