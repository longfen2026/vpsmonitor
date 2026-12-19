import type { Config, Source } from '../config/schema.ts';
import { log } from '../log.ts';
import type { OutgoingMessage, SendOutcome } from '../notify/types.ts';
import type { Store } from './store.ts';
import type { CheckResult, EventInput, EventRecord, ItemState, ItemStatus, Observation } from './types.ts';

export type SendFn = (message: OutgoingMessage, source: Source) => Promise<SendOutcome>;

export interface EngineDeps {
  store: Store;
  getConfig: () => Config;
  send: SendFn;
  /** 每产生一条事件回调一次（日志、看板 SSE） */
  emit: (event: EventRecord) => void;
  now?: () => number;
}

interface Rules {
  minStock: number;
  renotifyAfter: number;
  onSoldOut: boolean;
  onError: boolean;
  errorAfter: number;
}

interface PendingNotify {
  item: ItemState;
  /** 第一次见到这个监控项时它就有货 */
  firstSight: boolean;
  /** 上一轮通知发送失败，这次是补发 */
  retry: boolean;
}

export const itemKey = (sourceId: string, itemId: string): string => `${sourceId}::${itemId}`;

/**
 * watch 规则对 "id 名称" 整体做正则匹配。命中的套餐第一次被发现时自动设为监控，
 * 之后以看板上的勾选为准（取消监控后不会被规则再选回来）。
 */
export function matchesWatch(source: Pick<Source, 'watch'>, observation: Pick<Observation, 'id' | 'name'>): boolean {
  if (!source.watch) return false;
  const text = `${observation.id} ${observation.name}`;
  return source.watch.some((pattern) => new RegExp(pattern).test(text));
}

/** 有数字看数字（≥ minStock 即有货，负数也算缺货）；没数字看 available；都没有就是未知。 */
export function classify(observation: Pick<Observation, 'quantity' | 'available'>, minStock: number): ItemStatus {
  const { quantity, available } = observation;
  if (quantity !== null) return quantity >= minStock ? 'in_stock' : 'out_of_stock';
  if (available === true) return 'in_stock';
  if (available === false) return 'out_of_stock';
  return 'unknown';
}

export function buildRestockMessage(source: Source, entries: PendingNotify[]): OutgoingMessage {
  const firstSight = entries.every((entry) => entry.firstSight);
  const title = `${firstSight ? '当前有货' : '补货提醒'} · ${source.name}`;
  if (entries.length === 1) {
    const { item } = entries[0]!;
    const lines = [item.name];
    lines.push(item.quantity !== null ? `库存：${item.quantity}` : '有货');
    if (item.price) lines.push(item.price);
    return { title, lines, url: item.url ?? source.url, urlText: '立即购买' };
  }
  return {
    title,
    lines: entries.map(({ item }) => `• ${item.name}${item.quantity !== null ? ` ×${item.quantity}` : ''}`),
    url: source.url,
    urlText: '前往购买',
  };
}

/** 把一次检查结果落到状态库：判定补货/售罄/异常，去重后决定是否发通知。 */
export class Engine {
  private readonly deps: EngineDeps;
  private readonly now: () => number;

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  async applyResult(source: Source, result: CheckResult): Promise<void> {
    if (!result.ok) {
      await this.applyError(source, result);
      return;
    }
    const now = this.now();
    const rules = this.rulesFor(source);
    const state = this.deps.store.getSource(source.id);

    if (state.consecutiveErrors > 0) {
      if (state.alertSent) {
        await this.announce(source, { type: 'source_recovered', message: `已恢复：${source.name} 检查正常` }, {
          title: `监控已恢复 · ${source.name}`,
          lines: ['检查已恢复正常'],
          url: source.url,
        });
      }
      state.consecutiveErrors = 0;
      state.alertSent = false;
    }
    Object.assign(state, {
      status: 'ok',
      lastAttemptAt: now,
      lastOkAt: now,
      latencyMs: result.latencyMs,
      lastError: null,
    });

    const toNotify: PendingNotify[] = [];
    const soldOuts: ItemState[] = [];
    const seen = new Set<string>();
    for (const observation of result.observations) {
      const status = classify(observation, rules.minStock);
      const key = itemKey(source.id, observation.id);
      seen.add(key);
      const prev = this.deps.store.getItem(key);
      const monitored = prev?.monitored ?? matchesWatch(source, observation);
      const item: ItemState = {
        key,
        sourceId: source.id,
        itemId: observation.id,
        name: observation.name,
        status,
        quantity: status === 'unknown' ? null : observation.quantity,
        price: observation.price,
        url: observation.url,
        firstSeenAt: prev?.firstSeenAt ?? now,
        lastSeenAt: now,
        changedAt: prev?.changedAt ?? now,
        lastNotifiedAt: prev?.lastNotifiedAt ?? null,
        notifyPending: false,
        monitored,
      };
      if (prev && status !== prev.status) item.changedAt = now;
      this.deps.store.saveItem(item);
      // 没选中的套餐只更新库存供看板展示，不产生事件和通知
      if (!monitored) continue;
      if (!prev) {
        if (status === 'in_stock' && this.deps.getConfig().global.on_start === 'notify') {
          toNotify.push({ item, firstSight: true, retry: false });
        }
      } else if (status !== prev.status) {
        if (status === 'in_stock') toNotify.push({ item, firstSight: false, retry: false });
        else if (prev.status === 'in_stock') soldOuts.push(prev);
      } else if (status === 'in_stock') {
        if (prev.notifyPending) toNotify.push({ item, firstSight: false, retry: true });
        else if (
          rules.renotifyAfter > 0 &&
          prev.lastNotifiedAt !== null &&
          now - prev.lastNotifiedAt >= rules.renotifyAfter
        ) {
          toNotify.push({ item, firstSight: false, retry: false });
        }
      }
    }
    // 这一轮没出现的在售套餐视为已售罄（很多商店缺货时直接下架）；只有选中的记事件
    for (const stale of this.deps.store.itemsForSource(source.id)) {
      if (seen.has(stale.key) || stale.status !== 'in_stock') continue;
      if (stale.monitored) soldOuts.push(stale);
      this.deps.store.saveItem({ ...stale, status: 'out_of_stock', quantity: null, changedAt: now, notifyPending: false });
    }
    this.deps.store.saveSource(state);
    await this.settle(source, soldOuts, toNotify, rules);
  }

  /**
   * 选中 / 取消监控一批套餐（看板上勾选），返回改动数量。
   * 选中时已经有货的套餐不通知：用户刚在看板上看到它有货，等它缺货后再补货才提醒。
   */
  setMonitored(keys: string[], monitored: boolean): number {
    const changed: ItemState[] = [];
    for (const key of keys) {
      const item = this.deps.store.getItem(key);
      if (item && item.monitored !== monitored) changed.push(item);
    }
    if (changed.length === 0) return 0;
    this.deps.store.setMonitored(
      changed.map((item) => item.key),
      monitored,
    );
    for (const item of changed) {
      // 取消后不再补发之前失败的通知；重新选中时也不补发旧的
      if (item.notifyPending) this.deps.store.saveItem({ ...item, monitored, notifyPending: false });
    }
    const names = changed.slice(0, 5).map((item) => item.name).join('、');
    const more = changed.length > 5 ? ` 等 ${changed.length} 个套餐` : '';
    this.record(changed[0]!.sourceId, {
      type: 'monitor_changed',
      message: `${monitored ? '开始监控' : '取消监控'}：${names}${more}`,
      notified: false,
    });
    return changed.length;
  }

  private async settle(
    source: Source,
    soldOuts: ItemState[],
    toNotify: PendingNotify[],
    rules: Rules,
  ): Promise<void> {
    if (soldOuts.length > 0) {
      const outcome = rules.onSoldOut
        ? await this.deps.send({ title: `已售罄 · ${source.name}`, lines: soldOuts.map((item) => `• ${item.name}`), url: source.url }, source)
        : null;
      for (const item of soldOuts) {
        this.record(source.id, {
          type: 'sold_out',
          itemName: item.name,
          message: `售罄：${item.name}`,
          notified: outcome?.ok ?? false,
          notifyError: outcome?.error ?? null,
        });
      }
    }
    if (toNotify.length === 0) return;

    const outcome = await this.deps.send(buildRestockMessage(source, toNotify), source);
    const now = this.now();
    for (const entry of toNotify) {
      const { item } = entry;
      if (outcome.ok) item.lastNotifiedAt = now;
      item.notifyPending = !outcome.ok;
      this.deps.store.saveItem(item);
      // 补发（上一轮通知失败）不再重复记事件：失败那次已经记过了，这里只打日志
      if (entry.retry) {
        if (outcome.ok) log.info(`补发通知成功 ${source.name} / ${item.name}`);
        else log.debug(`补发通知仍失败 ${source.name} / ${item.name}: ${outcome.error}`);
        continue;
      }
      this.record(source.id, {
        type: 'restock',
        itemName: item.name,
        quantity: item.quantity,
        message: `${entry.firstSight ? '当前有货' : '补货'}：${item.name}${
          item.quantity !== null ? `（库存 ${item.quantity}）` : ''
        }`,
        notified: outcome.ok,
        notifyError: outcome.ok ? null : (outcome.error ?? null),
      });
    }
  }

  private async applyError(source: Source, result: Extract<CheckResult, { ok: false }>): Promise<void> {
    const now = this.now();
    const rules = this.rulesFor(source);
    const state = this.deps.store.getSource(source.id);
    state.consecutiveErrors += 1;
    state.status = 'error';
    state.lastAttemptAt = now;
    state.lastError = result.error;
    state.latencyMs = result.latencyMs;
    if (state.consecutiveErrors >= rules.errorAfter && !state.alertSent) {
      state.alertSent = true;
      const outcome = rules.onError
        ? await this.deps.send(
            {
              title: `监控异常 · ${source.name}`,
              lines: [`连续 ${state.consecutiveErrors} 次检查失败`, result.error],
              url: source.url,
            },
            source,
          )
        : null;
      this.record(source.id, {
        type: 'source_error',
        message: `监控异常：${source.name} 连续 ${state.consecutiveErrors} 次检查失败（${result.error}）`,
        notified: outcome?.ok ?? false,
        notifyError: outcome?.error ?? null,
      });
    } else {
      log.warn(`检查失败 ${source.name}（连续 ${state.consecutiveErrors} 次）: ${result.error}`);
    }
    this.deps.store.saveSource(state);
  }

  private async announce(
    source: Source,
    input: { type: EventInput['type']; message: string },
    message: OutgoingMessage | null,
  ): Promise<void> {
    const outcome = message ? await this.deps.send(message, source) : null;
    this.record(source.id, {
      type: input.type,
      message: input.message,
      notified: outcome?.ok ?? false,
      notifyError: outcome?.error ?? null,
    });
  }

  private record(
    sourceId: string,
    input: Pick<EventInput, 'type' | 'message' | 'notified'> & Partial<Pick<EventInput, 'itemName' | 'quantity' | 'notifyError'>>,
  ): void {
    const event = this.deps.store.addEvent({
      itemName: null,
      quantity: null,
      notifyError: null,
      ...input,
      ts: this.now(),
      sourceId,
    });
    log.info(event.message, { type: event.type, notified: event.notified });
    if (event.notifyError) log.error(`通知未送达: ${event.notifyError}`);
    this.deps.emit(event);
  }

  private rulesFor(source: Source): Rules {
    const notify = this.deps.getConfig().notify;
    const overrides = source.notify ?? {};
    return {
      minStock: overrides.min_stock ?? notify.min_stock,
      renotifyAfter: overrides.renotify_after ?? notify.renotify_after,
      onSoldOut: overrides.on_sold_out ?? notify.on_sold_out,
      onError: notify.on_error,
      errorAfter: notify.error_after,
    };
  }
}
