import type { Config, Source } from '../config/schema.ts';
import { log } from '../log.ts';
import { AbortError, isAbort, Semaphore, sleep } from './async.ts';

export type CheckOutcome = 'ok' | 'error' | 'skipped';

export interface SchedulerDeps {
  getSources: () => Source[];
  getConfig: () => Config;
  /**
   * 执行一次检查；返回 'error' 时调度器按指数退避拉长下一轮间隔，'skipped'（没有监控项，没发请求）
   * 不计失败、也不回调 onCycle。force 表示这是用户手动触发的检查，不能跳过。停止时通过 signal 取消在途请求。
   */
  execute: (source: Source, signal: AbortSignal, opts: { force: boolean }) => Promise<CheckOutcome>;
  /** 每轮检查结束后回调，用于看板刷新 */
  onCycle?: (sourceId: string) => void;
  now?: () => number;
  random?: () => number;
}

export interface LoopStatus {
  nextRunAt: number;
  running: boolean;
  /** 连续失败次数，决定退避倍数 */
  failures: number;
}

interface Loop {
  source: Source;
  /** 当前使用的间隔：源自己的 interval，没写则是当时的 global.interval。热重载时比较它，决定要不要重排 */
  interval: number;
  abort: AbortController;
  done: Promise<void>;
  failures: number;
  /** 上一次检查结束的时刻，下一轮从它起算 */
  lastDoneAt: number;
  nextRunAt: number;
  running: boolean;
  /** 下一轮是被 trigger 唤醒的：执行时要求不能跳过 */
  force: boolean;
  wake: (() => void) | undefined;
  /** 只在等待下一轮期间有值：按 loop.nextRunAt 重新上定时器 */
  rearm: (() => void) | undefined;
}

const MAX_BACKOFF_MS = 10 * 60_000;

/** 两个源除了 interval 以外是否完全相同（JSON.stringify 会丢掉值为 undefined 的键）。 */
function sameExceptInterval(a: Source, b: Source): boolean {
  return JSON.stringify({ ...a, interval: undefined }) === JSON.stringify({ ...b, interval: undefined });
}

/**
 * 每个数据源一个独立循环。全局并发有上限，同一主机的请求自动错开 host_gap，
 * 连续失败时间隔翻倍（上限 10 分钟）。启动时同主机的源会在前几轮自然错开。
 */
export class Scheduler {
  private readonly deps: SchedulerDeps;
  private readonly loops = new Map<string, Loop>();
  private readonly semaphore: Semaphore;
  private readonly hostLastRequest = new Map<string, number>();
  private readonly now: () => number;
  private readonly random: () => number;
  private stopping = false;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.semaphore = new Semaphore(deps.getConfig().global.concurrency);
  }

  start(): void {
    this.stopping = false;
    this.sync();
  }

  /**
   * 配置热重载后调用：新增的源启动，删掉的源停止，配置变了的源按新配置重启。
   * 只是间隔变了的源（改了自己的 interval，或者它跟随的 global.interval）不重启，只重排下一轮。
   */
  sync(): void {
    this.semaphore.setLimit(this.deps.getConfig().global.concurrency);
    const wanted = new Map(this.deps.getSources().map((source) => [source.id, source]));
    for (const id of [...this.loops.keys()]) {
      if (!wanted.has(id)) void this.stopLoop(id);
    }
    for (const source of wanted.values()) {
      const existing = this.loops.get(source.id);
      if (existing) {
        const unchanged = JSON.stringify(existing.source) === JSON.stringify(source);
        if (unchanged && existing.interval === this.intervalOf(source)) continue;
        if (unchanged || sameExceptInterval(existing.source, source)) {
          this.reschedule(existing, source);
          continue;
        }
        void this.stopLoop(source.id);
      }
      if (!this.stopping) this.startLoop(source);
    }
  }

  /** 让某个源立即检查一轮；正在检查中则忽略。返回是否已触发。 */
  trigger(sourceId: string): boolean {
    const loop = this.loops.get(sourceId);
    if (!loop || loop.running || this.stopping) return false;
    const wake = loop.wake;
    if (!wake) return false;
    // 手动触发：即使这个源当前没有监控项也要真的抓一次（用来刷新套餐列表）
    loop.force = true;
    wake();
    return true;
  }

  status(sourceId: string): LoopStatus | undefined {
    const loop = this.loops.get(sourceId);
    if (!loop) return undefined;
    return { nextRunAt: loop.nextRunAt, running: loop.running, failures: loop.failures };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const pending = [...this.loops.keys()].map((id) => this.stopLoop(id));
    await Promise.all(pending);
  }

  private startLoop(source: Source): void {
    const started = this.now();
    const loop: Loop = {
      source,
      interval: this.intervalOf(source),
      abort: new AbortController(),
      done: Promise.resolve(),
      failures: 0,
      lastDoneAt: started,
      nextRunAt: started,
      running: false,
      force: false,
      wake: undefined,
      rearm: undefined,
    };
    loop.done = this.run(loop);
    this.loops.set(source.id, loop);
  }

  /**
   * 间隔变了：从上一次检查结束的时刻起，按新间隔重新算下一轮。
   * 正在等待就重新上定时器；正在检查的话不用管，检查结束后本来就会按新间隔计算。
   */
  private reschedule(loop: Loop, source: Source): void {
    loop.source = source;
    loop.interval = this.intervalOf(source);
    loop.nextRunAt = loop.lastDoneAt + this.delayFor(loop);
    loop.rearm?.();
  }

  private async stopLoop(sourceId: string): Promise<void> {
    const loop = this.loops.get(sourceId);
    if (!loop) return;
    this.loops.delete(sourceId);
    loop.abort.abort();
    await loop.done;
  }

  private async run(loop: Loop): Promise<void> {
    const { signal } = loop.abort;
    while (!signal.aborted) {
      loop.running = true;
      let outcome: CheckOutcome = 'ok';
      const force = loop.force;
      loop.force = false;
      try {
        await this.respectHostGap(loop.source, signal);
        await this.semaphore.acquire(signal);
        try {
          outcome = await this.deps.execute(loop.source, signal, { force });
        } finally {
          this.semaphore.release();
        }
      } catch (err) {
        if (isAbort(err)) break;
        // execute 自身不该抛错；真抛了也不能让循环死掉
        log.error(`检查过程异常 ${loop.source.name}: ${err instanceof Error ? err.message : String(err)}`);
        outcome = 'error';
      }
      // 跳过（这个源没有监控项）既不算失败，也不通知看板，只是按正常节奏等待下一轮
      if (outcome !== 'skipped') {
        loop.failures = outcome === 'ok' ? 0 : loop.failures + 1;
        this.deps.onCycle?.(loop.source.id);
      }
      loop.running = false;
      loop.lastDoneAt = this.now();
      loop.nextRunAt = loop.lastDoneAt + this.delayFor(loop);
      // 检查期间收到停止信号的话，abort 事件已经发过，waitUntil 等不到它，这里直接退出
      if (signal.aborted) break;
      try {
        await this.waitUntil(loop, signal);
      } catch (err) {
        if (isAbort(err)) break;
        throw err;
      }
    }
    loop.running = false;
  }

  /** 这个源使用的间隔：自己的 interval，没写则用 global.interval。 */
  private intervalOf(source: Source): number {
    return source.interval ?? this.deps.getConfig().global.interval;
  }

  /** 失败退避后的间隔（含 ±5% 抖动），不低于配置的间隔。 */
  private delayFor(loop: Loop): number {
    const base = loop.interval;
    const backoff = Math.min(base * 2 ** Math.min(loop.failures, 4), MAX_BACKOFF_MS);
    return Math.round(Math.max(backoff, base) * (0.95 + this.random() * 0.1));
  }

  /** 同一主机两次请求至少间隔 host_gap；多个源同时启动时在这里排队错开。 */
  private async respectHostGap(source: Source, signal: AbortSignal): Promise<void> {
    const host = new URL(source.url).host;
    const gap = this.deps.getConfig().global.host_gap;
    while (!signal.aborted) {
      const waitMs = (this.hostLastRequest.get(host) ?? 0) + gap - this.now();
      if (waitMs <= 0) {
        this.hostLastRequest.set(host, this.now());
        return;
      }
      await sleep(waitMs, signal);
    }
    throw new AbortError();
  }

  private waitUntil(loop: Loop, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        loop.wake = undefined;
        loop.rearm = undefined;
      };
      const finish = () => {
        settle();
        resolve();
      };
      const onAbort = () => {
        settle();
        reject(new AbortError());
      };
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(finish, Math.max(0, loop.nextRunAt - this.now()));
      };
      arm();
      loop.wake = finish;
      loop.rearm = arm;
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
