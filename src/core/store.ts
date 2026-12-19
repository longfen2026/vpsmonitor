import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import type { EventInput, EventRecord, ItemState, SourceState } from './types.ts';

type Row = Record<string, SQLOutputValue>;

const num = (value: SQLOutputValue | undefined): number | null => (typeof value === 'number' ? value : null);
const str = (value: SQLOutputValue | undefined): string | null => (typeof value === 'string' ? value : null);
const bool = (value: SQLOutputValue | undefined): boolean => value === 1;

const ITEM_COLUMNS =
  'key, source_id, item_id, name, status, quantity, price, url, first_seen_at, last_seen_at, changed_at, last_notified_at, notify_pending';

function toItem(row: Row): ItemState {
  return {
    key: str(row['key']) ?? '',
    sourceId: str(row['source_id']) ?? '',
    itemId: str(row['item_id']) ?? '',
    name: str(row['name']) ?? '',
    status: (str(row['status']) as ItemState['status'] | null) ?? 'unknown',
    quantity: num(row['quantity']),
    price: str(row['price']),
    url: str(row['url']),
    firstSeenAt: num(row['first_seen_at']) ?? 0,
    lastSeenAt: num(row['last_seen_at']) ?? 0,
    changedAt: num(row['changed_at']) ?? 0,
    lastNotifiedAt: num(row['last_notified_at']),
    notifyPending: bool(row['notify_pending']),
  };
}

function toSource(row: Row): SourceState {
  return {
    id: str(row['id']) ?? '',
    status: (str(row['status']) as SourceState['status'] | null) ?? 'pending',
    consecutiveErrors: num(row['consecutive_errors']) ?? 0,
    alertSent: bool(row['alert_sent']),
    lastAttemptAt: num(row['last_attempt_at']),
    lastOkAt: num(row['last_ok_at']),
    lastError: str(row['last_error']),
    latencyMs: num(row['latency_ms']),
  };
}

function toEvent(row: Row): EventRecord {
  return {
    id: num(row['id']) ?? 0,
    ts: num(row['ts']) ?? 0,
    type: (str(row['type']) as EventRecord['type'] | null) ?? 'restock',
    sourceId: str(row['source_id']) ?? '',
    itemName: str(row['item_name']),
    quantity: num(row['quantity']),
    message: str(row['message']) ?? '',
    notified: bool(row['notified']),
    notifyError: str(row['notify_error']),
  };
}

const EVENT_COLUMNS = 'id, ts, type, source_id, item_name, quantity, message, notified, notify_error';

/** 监控状态与事件流，落在一个 SQLite 文件里；容器重启后状态沿用，不会重复通知。 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS item_state (
        key TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        quantity INTEGER,
        price TEXT,
        url TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        changed_at INTEGER NOT NULL,
        last_notified_at INTEGER,
        notify_pending INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS item_state_source ON item_state(source_id);
      CREATE TABLE IF NOT EXISTS source_state (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        alert_sent INTEGER NOT NULL DEFAULT 0,
        last_attempt_at INTEGER,
        last_ok_at INTEGER,
        last_error TEXT,
        latency_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        item_name TEXT,
        quantity INTEGER,
        message TEXT NOT NULL,
        notified INTEGER NOT NULL DEFAULT 0,
        notify_error TEXT
      );
    `);
  }

  getItem(key: string): ItemState | undefined {
    const row = this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM item_state WHERE key = ?`).get(key) as Row | undefined;
    return row ? toItem(row) : undefined;
  }

  saveItem(item: ItemState): void {
    this.db
      .prepare(
        `INSERT INTO item_state (${ITEM_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           name = excluded.name, status = excluded.status, quantity = excluded.quantity, price = excluded.price,
           url = excluded.url, last_seen_at = excluded.last_seen_at, changed_at = excluded.changed_at,
           last_notified_at = excluded.last_notified_at, notify_pending = excluded.notify_pending`,
      )
      .run(
        item.key,
        item.sourceId,
        item.itemId,
        item.name,
        item.status,
        item.quantity,
        item.price,
        item.url,
        item.firstSeenAt,
        item.lastSeenAt,
        item.changedAt,
        item.lastNotifiedAt,
        item.notifyPending ? 1 : 0,
      );
  }

  itemsForSource(sourceId: string): ItemState[] {
    return (this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM item_state WHERE source_id = ?`).all(sourceId) as Row[]).map(toItem);
  }

  allItems(): ItemState[] {
    return (this.db.prepare(`SELECT ${ITEM_COLUMNS} FROM item_state`).all() as Row[]).map(toItem);
  }

  getSource(id: string): SourceState {
    const row = this.db.prepare('SELECT * FROM source_state WHERE id = ?').get(id) as Row | undefined;
    return row ? toSource(row) : {
      id,
      status: 'pending',
      consecutiveErrors: 0,
      alertSent: false,
      lastAttemptAt: null,
      lastOkAt: null,
      lastError: null,
      latencyMs: null,
    };
  }

  saveSource(state: SourceState): void {
    this.db
      .prepare(
        `INSERT INTO source_state (id, status, consecutive_errors, alert_sent, last_attempt_at, last_ok_at, last_error, latency_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status, consecutive_errors = excluded.consecutive_errors, alert_sent = excluded.alert_sent,
           last_attempt_at = excluded.last_attempt_at, last_ok_at = excluded.last_ok_at,
           last_error = excluded.last_error, latency_ms = excluded.latency_ms`,
      )
      .run(
        state.id,
        state.status,
        state.consecutiveErrors,
        state.alertSent ? 1 : 0,
        state.lastAttemptAt,
        state.lastOkAt,
        state.lastError,
        state.latencyMs,
      );
  }

  addEvent(input: EventInput): EventRecord {
    const result = this.db
      .prepare('INSERT INTO events (ts, type, source_id, item_name, quantity, message, notified, notify_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        input.ts,
        input.type,
        input.sourceId,
        input.itemName,
        input.quantity,
        input.message,
        input.notified ? 1 : 0,
        input.notifyError,
      );
    const id = Number(result.lastInsertRowid);
    return { ...input, id };
  }

  /** id 大于 sinceId 的事件，按 id 升序返回，用于看板断线后补发。 */
  eventsSince(sinceId: number, limit = 300): EventRecord[] {
    const rows = this.db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE id > ? ORDER BY id DESC LIMIT ?`)
      .all(sinceId, limit) as Row[];
    return rows.map(toEvent).reverse();
  }

  recentEvents(limit = 50): EventRecord[] {
    return (this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM events ORDER BY id DESC LIMIT ?`).all(limit) as Row[]).map(toEvent);
  }

  pruneEvents(keep = 2000): void {
    this.db.prepare('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?').run(keep);
  }

  close(): void {
    this.db.close();
  }
}
