export type ItemStatus = 'in_stock' | 'out_of_stock' | 'unknown';
export type SourceStatus = 'pending' | 'ok' | 'error';

/** 一次抓取里解析出的单个监控项。quantity 与 available 至多一个有值；都没有表示页面没给库存信息。 */
export interface Observation {
  id: string;
  name: string;
  quantity: number | null;
  available: boolean | null;
  price: string | null;
  url: string | null;
}

export type CheckResult =
  | { ok: true; observations: Observation[]; latencyMs: number; fetchedAt: number; finalUrl: string }
  | { ok: false; error: string; latencyMs: number; fetchedAt: number };

export interface ItemState {
  key: string;
  sourceId: string;
  itemId: string;
  name: string;
  status: ItemStatus;
  quantity: number | null;
  price: string | null;
  url: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
  changedAt: number;
  lastNotifiedAt: number | null;
  /** 上一次补货通知发送失败，下一轮仍在有货时补发 */
  notifyPending: boolean;
  /**
   * 是否选中监控。页面上的套餐全部入库以便在看板上挑选，但只有选中的才产生补货/售罄事件和通知。
   * 一个数据源下没有任何 monitored 的套餐时，调度器会暂停抓取它。
   */
  monitored: boolean;
}

export interface SourceState {
  id: string;
  status: SourceStatus;
  consecutiveErrors: number;
  /** 连续失败达到阈值后已发过告警，恢复前不再重复发 */
  alertSent: boolean;
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  latencyMs: number | null;
}

export type EventType = 'restock' | 'sold_out' | 'source_error' | 'source_recovered' | 'notify_failed' | 'monitor_changed';

export interface EventRecord {
  id: number;
  ts: number;
  type: EventType;
  sourceId: string;
  itemName: string | null;
  quantity: number | null;
  message: string;
  notified: boolean;
  notifyError: string | null;
}

export type EventInput = Omit<EventRecord, 'id'>;
