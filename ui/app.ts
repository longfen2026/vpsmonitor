type ItemStatus = 'in_stock' | 'out_of_stock' | 'unknown';
type SourceStatus = 'pending' | 'ok' | 'error';
type EventType = 'restock' | 'sold_out' | 'source_error' | 'source_recovered' | 'notify_failed' | 'monitor_changed';
type Filter = 'all' | 'monitored' | 'in_stock' | 'error';
type WatchScope = 'source' | 'vendor';

interface ItemRow {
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
  notifyPending: boolean;
  monitored: boolean;
  stale: boolean;
}

interface SourceRow {
  id: string;
  vendor: string;
  name: string;
  url: string;
  type: string;
  interval: number;
  status: SourceStatus;
  consecutiveErrors: number;
  alertSent: boolean;
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  latencyMs: number | null;
  nextRunAt: number | null;
  running: boolean;
  backoffFailures: number;
  itemCount: number;
  inStockCount: number;
  unknownCount: number;
  monitoredCount: number;
  /** 是否还在轮询；没有监控任何套餐的分组会暂停抓取 */
  polling: boolean;
}

interface Snapshot {
  generatedAt: number;
  configError: string | null;
  settings: { interval: number; on_start: string; notifiers: string[] };
  summary: { monitored: number; inStock: number; outOfStock: number; unknown: number; sourcesOk: number; sourcesError: number };
  sources: SourceRow[];
  items: ItemRow[];
}

interface EventRow {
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

/** 一个分组（数据源）在当前筛选下要显示的内容 */
interface SourceView {
  source: SourceRow;
  rows: ItemRow[];
  expanded: boolean;
  /** 筛选、搜索视图里命中的分组一律展开，不提供“收起” */
  collapsible: boolean;
}

interface VendorView {
  name: string;
  total: number;
  monitored: number;
  inStock: number;
  sources: SourceView[];
}

interface SetupStatus {
  tokenSource: 'console' | 'config' | null;
  authRequired: boolean;
  initialized: boolean;
}

interface TelegramSettings {
  bot_token: string;
  chat_id: string;
  proxy?: string;
  api_root?: string;
}

interface NotificationSettings {
  telegram: TelegramSettings | null;
  source: 'console' | 'config' | 'none';
  webhooks: Array<{ name: string; url: string }>;
}

type SetupStep = 'token' | 'config';

const TOKEN_KEY = 'vpsmonitor.token';
const EVENT_KEEP = 80;
const EVENT_TAGS: Record<EventType, string> = {
  restock: '补货',
  sold_out: '售罄',
  source_error: '异常',
  source_recovered: '恢复',
  notify_failed: '通知失败',
  monitor_changed: '监控',
};

const esc = (value: unknown): string => {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, (ch) => map[ch] ?? ch);
};

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`缺少节点 #${id}`);
  return node as T;
};

function initialToken(): string {
  const fromUrl = new URLSearchParams(location.search).get('token');
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    return fromUrl;
  }
  return localStorage.getItem(TOKEN_KEY) ?? '';
}

function rel(ts: number | null, now = Date.now()): string {
  if (ts === null) return '从未';
  const diff = Math.max(0, now - ts);
  if (diff < 5_000) return '刚刚';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function countdown(target: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((target - now) / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

const clock = (ts: number): string => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

/** 站点给的价格文本空白不一（“¥ 11.00 元 / 月”），收紧成 “¥11.00 元/月”。 */
function tidyPrice(price: string | null): string {
  return (price ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([¥￥$])\s*/g, '$1')
    .replace(/\s*\/\s*/g, '/')
    .trim();
}

function durationLabel(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  return `${Math.round(ms / 1000)} 秒`;
}

let snapshot: Snapshot | null = null;
let events: EventRow[] = [];
let lastEventId = 0;
let filter: Filter = 'all';
let query = '';
let token = initialToken();
let stream: EventSource | null = null;
let setup: SetupStatus | null = null;
let dashboardStarted = false;
let live = false;
let reloadTimer: number | undefined;
let toastTimer: number | undefined;
let watchTimer: number | undefined;
let renderedAt = Date.now();
/** 上一次布局的指纹：没变就只更新分组内部，页面不会因为状态刷新而跳动 */
let layoutKey: string | null = null;
/** 鼠标按在页面上时暂缓重绘，避免点到一半 DOM 被换掉 */
let pointerHeld = false;
let renderPending = false;
const freshKeys = new Set<string>();
const freshEvents = new Set<number>();
const seenSummary = { monitored: -1, inStock: -1, outOfStock: -1, sourcesError: -1 };
const manualOpen = new Set<string>();
const manualClose = new Set<string>();
const signatures = new Map<string, string>();
/** 已经勾选但服务端还没确认的选择：queued 等待发送，unconfirmed 已发出。期间拉到的旧状态先叠加上它们 */
const queued = new Map<string, boolean>();
const unconfirmed = new Map<string, boolean>();

async function api(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401 && !path.startsWith('/api/setup/')) {
    showGate();
    throw new Error('需要访问令牌');
  }
  const payload: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = payload && typeof payload === 'object' ? (payload as { error?: unknown }).error : undefined;
    throw new Error(typeof detail === 'string' && detail ? detail : `HTTP ${res.status}`);
  }
  return payload;
}

function toast(text: string, isError = false): void {
  const node = byId<HTMLDivElement>('toast');
  node.textContent = text;
  node.classList.toggle('is-error', isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.hidden = true;
  }, 4000);
}

function showGate(): void {
  byId<HTMLDivElement>('setup').hidden = true;
  byId<HTMLDivElement>('gate').hidden = false;
  byId<HTMLInputElement>('gateInput').focus();
}

function hideGate(): void {
  byId<HTMLDivElement>('gate').hidden = true;
}

function setLive(next: boolean): void {
  live = next;
  byId('liveDot').dataset.state = next ? 'live' : 'connecting';
  byId('liveText').textContent = next ? '实时' : '重连中';
}

/** 监控计数全部由套餐推导，本地改了勾选后重算一遍即可。 */
function recount(snap: Snapshot): void {
  const bySource = new Map<string, number>();
  let total = 0;
  for (const item of snap.items) {
    if (!item.monitored) continue;
    total += 1;
    bySource.set(item.sourceId, (bySource.get(item.sourceId) ?? 0) + 1);
  }
  snap.summary.monitored = total;
  for (const source of snap.sources) {
    source.monitoredCount = bySource.get(source.id) ?? 0;
    // 刚勾上 / 刚取消的分组先按本地状态标注，等服务端结果回来再校正
    source.polling = source.monitoredCount > 0 || source.itemCount === 0 || source.lastOkAt === null;
  }
}

async function loadStatus(): Promise<boolean> {
  try {
    const next = (await api('/api/status')) as Snapshot;
    let touched = false;
    for (const [key, monitored] of [...unconfirmed, ...queued]) {
      const item = next.items.find((candidate) => candidate.key === key);
      if (item && item.monitored !== monitored) {
        item.monitored = monitored;
        touched = true;
      }
    }
    if (touched) recount(next);
    const previous = snapshot;
    snapshot = next;
    if (previous) {
      const before = new Map(previous.items.map((item) => [item.key, item.status]));
      for (const item of next.items) {
        if (item.status === 'in_stock' && before.get(item.key) !== 'in_stock') markFresh(item.key);
      }
    }
    render();
    return true;
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), true);
    return false;
  }
}

function markFresh(key: string): void {
  freshKeys.add(key);
  window.setTimeout(() => {
    freshKeys.delete(key);
    document.querySelectorAll(`tr[data-key="${CSS.escape(key)}"].is-fresh`).forEach((node) => node.classList.remove('is-fresh'));
  }, 7000);
}

function scheduleReload(): void {
  clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => void loadStatus(), 150);
}

function connectEvents(): void {
  stream?.close();
  const params = new URLSearchParams({ since: String(lastEventId) });
  if (token) params.set('token', token);
  stream = new EventSource(`/api/events?${params}`);
  stream.addEventListener('open', () => setLive(true));
  stream.addEventListener('status', () => scheduleReload());
  stream.addEventListener('event', (message) => {
    const event = JSON.parse((message as MessageEvent).data) as EventRow;
    if (event.id <= lastEventId) return;
    lastEventId = event.id;
    events = [...events, event].slice(-EVENT_KEEP);
    if (event.type === 'restock') {
      freshEvents.add(event.id);
      window.setTimeout(() => {
        freshEvents.delete(event.id);
        document.querySelector(`li[data-event="${event.id}"]`)?.classList.remove('is-fresh');
      }, 5000);
    }
    renderEvents();
  });
  stream.addEventListener('error', () => setLive(false));
}

// ---------- 渲染 ----------

function render(): void {
  renderedAt = Date.now();
  renderBanner();
  renderSubtitle();
  renderCounters();
  renderBoard();
  // 事件列表平时只在收到新事件时重画；一条都没有时要补上“暂无动态”的占位
  if (events.length === 0) renderEvents();
  tick();
}

function renderBanner(): void {
  const banner = byId<HTMLDivElement>('banner');
  const error = snapshot?.configError ?? null;
  banner.hidden = !error;
  banner.textContent = error ? `配置热重载失败，正在沿用上一份有效配置：\n${error}` : '';
}

function renderSubtitle(): void {
  if (!snapshot) return;
  const { settings } = snapshot;
  const channels = settings.notifiers.length > 0 ? settings.notifiers.join(' / ') : '未配置（有货只记录到看板）';
  byId('subtitle').innerHTML =
    `<span title="默认间隔。自己配置了 interval 的分组不跟随它，看板上会标出「每 N 一次」">每 ${esc(
      durationLabel(settings.interval),
    )} 巡检一次</span><span class="sep">·</span>` +
    `通知渠道：${esc(channels)}<span class="sep">·</span>` +
    `更新于 <span data-rel="generatedAt">${esc(rel(snapshot.generatedAt, renderedAt))}</span>`;
}

function renderCounters(): void {
  const summary = snapshot?.summary;
  const set = (id: string, value: number | undefined, previous: number): void => {
    const node = byId<HTMLElement>(id);
    node.textContent = value === undefined ? '–' : String(value);
    if (value !== undefined && previous >= 0 && value !== previous) {
      node.classList.remove('bump');
      void node.offsetWidth;
      node.classList.add('bump');
      window.setTimeout(() => node.classList.remove('bump'), 300);
    }
  };
  set('counter-monitored', summary?.monitored, seenSummary.monitored);
  set('counter-in', summary?.inStock, seenSummary.inStock);
  set('counter-out', summary?.outOfStock, seenSummary.outOfStock);
  set('counter-error', summary?.sourcesError, seenSummary.sourcesError);
  byId('counter-error').closest('.counter')?.classList.toggle('has-error', (summary?.sourcesError ?? 0) > 0);
  byId<HTMLDivElement>('hint').hidden = !snapshot || snapshot.items.length === 0 || (summary?.monitored ?? 0) > 0;
  if (summary) Object.assign(seenSummary, summary);
  document.title = summary && summary.inStock > 0 ? `（${summary.inStock} 个有货）VPS 库存看板` : 'VPS 库存看板';
}

/** name 写成 “厂商 · 分组” 时取分组名，否则原样返回。 */
const groupName = (source: SourceRow): string => source.name.split(' · ').slice(1).join(' · ') || source.name;

function itemOrder(a: ItemRow, b: ItemRow): number {
  const rank = { in_stock: 0, out_of_stock: 1, unknown: 2 } as const;
  return rank[a.status] - rank[b.status] || a.name.localeCompare(b.name, 'zh-CN');
}

/** 筛选 + 搜索 + 展开状态 → 厂商 → 分组 的显示结构。 */
function computeView(): VendorView[] {
  if (!snapshot) return [];
  const needle = query.trim().toLowerCase();
  const searching = needle !== '';
  const bySource = new Map<string, ItemRow[]>();
  for (const item of snapshot.items) {
    const list = bySource.get(item.sourceId);
    if (list) list.push(item);
    else bySource.set(item.sourceId, [item]);
  }
  const vendors = new Map<string, VendorView>();
  for (const source of snapshot.sources) {
    if (filter === 'monitored' && source.monitoredCount === 0) continue;
    if (filter === 'in_stock' && source.inStockCount === 0) continue;
    if (filter === 'error' && source.status !== 'error') continue;
    const all = (bySource.get(source.id) ?? []).sort(itemOrder);
    const ownHit = source.name.toLowerCase().includes(needle) || source.vendor.toLowerCase().includes(needle);
    const matching = searching && !ownHit ? all.filter((item) => item.name.toLowerCase().includes(needle)) : all;
    if (searching && matching.length === 0) continue;
    let rows = matching;
    if (!searching) {
      if (filter === 'monitored') rows = all.filter((item) => item.monitored);
      else if (filter === 'in_stock') rows = all.filter((item) => item.status === 'in_stock');
    }
    // 筛选或搜索时命中的分组全部展开；平时有监控项、有现货或出错的默认展开，其余折叠成一行，用户手动开合的优先
    const filtered = searching || filter !== 'all';
    const auto = source.monitoredCount > 0 || source.inStockCount > 0 || source.status === 'error';
    const expanded = filtered || (!manualClose.has(source.id) && (auto || manualOpen.has(source.id)));
    let vendor = vendors.get(source.vendor);
    if (!vendor) {
      vendor = { name: source.vendor, total: 0, monitored: 0, inStock: 0, sources: [] };
      vendors.set(source.vendor, vendor);
    }
    vendor.sources.push({ source, rows, expanded, collapsible: !filtered });
    vendor.total += source.itemCount;
    vendor.monitored += source.monitoredCount;
    vendor.inStock += source.inStockCount;
  }
  // 展开的排在前面，其余保持配置顺序（sort 是稳定的）
  for (const vendor of vendors.values()) vendor.sources.sort((a, b) => Number(b.expanded) - Number(a.expanded));
  return [...vendors.values()];
}

function stateParts(source: SourceRow): string[] {
  const parts: string[] = [];
  if (!source.polling) {
    parts.push('未监控任何套餐，已暂停轮询');
    parts.push(
      `<span data-rel="${source.lastAttemptAt ?? ''}">${esc(rel(source.lastAttemptAt, renderedAt))}</span>`,
    );
    return parts;
  }
  if (source.status === 'pending') parts.push('等待首次检查');
  else if (source.status === 'error') parts.push(`连续失败 ${source.consecutiveErrors} 次`);
  else parts.push('正常');
  parts.push(`<span data-rel="${source.lastAttemptAt ?? ''}">${esc(rel(source.lastAttemptAt, renderedAt))}</span>`);
  if (source.latencyMs !== null) parts.push(`${source.latencyMs}ms`);
  parts.push(
    source.running
      ? '检查中…'
      : `<span data-countdown="${source.nextRunAt ?? ''}">${source.nextRunAt !== null ? `${countdown(source.nextRunAt, renderedAt)}后再查` : ''}</span>`,
  );
  return parts;
}

const vendorMetaText = (vendor: VendorView): string =>
  `${vendor.sources.length} 个分组 · 共 ${vendor.total} 个套餐 · 监控 ${vendor.monitored} · 有货 ${vendor.inStock}`;

const watchButton = (scope: WatchScope, id: string, monitored: boolean, disabled: boolean, label: string): string =>
  `<button type="button" data-watch-scope="${scope}" data-id="${esc(id)}" data-monitored="${monitored ? '1' : '0'}"${
    disabled ? ' disabled' : ''
  }>${label}</button>`;

const vendorDisabled = (vendor: VendorView, monitored: boolean): boolean =>
  monitored ? vendor.monitored >= vendor.total : vendor.monitored === 0;

/** 分组自己配置了 interval、和默认间隔不同时的说明（如「每 5 分钟一次」）；跟随 global.interval 的返回空串。 */
function ownInterval(source: SourceRow): string {
  return snapshot && source.interval !== snapshot.settings.interval ? `每 ${durationLabel(source.interval)}一次` : '';
}

const OWN_INTERVAL_TITLE = '这个分组自己配置了 interval，不跟随 global.interval；要调它的频率改配置里它自己的 interval';

function vendorSection(vendor: VendorView): string {
  const cards = vendor.sources.filter((entry) => entry.expanded);
  const folds = vendor.sources.filter((entry) => !entry.expanded);
  const sourceElement = (entry: SourceView): string =>
    entry.expanded
      ? `<article class="card${entry.source.status === 'error' ? ' is-error' : ''}" data-source="${esc(entry.source.id)}" data-status="${entry.source.status}" data-polling="${entry.source.polling ? '1' : '0'}">${cardInner(entry)}</article>`
      : `<div class="fold" data-source="${esc(entry.source.id)}" data-status="${entry.source.status}" data-polling="${entry.source.polling ? '1' : '0'}" role="button" tabindex="0" aria-expanded="false">${foldInner(entry)}</div>`;
  return `<section class="vendor" data-vendor="${esc(vendor.name)}">
    <header class="vendor-head">
      <div>
        <h2>${esc(vendor.name)}</h2>
        <p class="vendor-meta" data-vendor-meta>${esc(vendorMetaText(vendor))}</p>
      </div>
      <div class="vendor-actions" data-vendor-actions data-vendor="${esc(vendor.name)}">
        ${watchButton('vendor', vendor.name, true, vendorDisabled(vendor, true), '全部监控')}
        ${watchButton('vendor', vendor.name, false, vendorDisabled(vendor, false), '取消全部')}
      </div>
    </header>
    ${cards.length > 0 ? `<div class="cards">${cards.map(sourceElement).join('')}</div>` : ''}
    ${folds.length > 0 ? `<div class="folds">${folds.map(sourceElement).join('')}</div>` : ''}
  </section>`;
}

function itemRow(item: ItemRow, source: SourceRow): string {
  const status =
    item.status === 'in_stock'
      ? '<span class="stamp">有货</span>'
      : item.status === 'out_of_stock'
        ? '<span class="status-text">缺货</span>'
        : '<span class="status-text unknown">无库存信息</span>';
  const classes: string[] = [item.status];
  if (item.monitored) classes.push('is-monitored');
  if (item.stale) classes.push('is-stale');
  if (freshKeys.has(item.key)) classes.push('is-fresh');
  return `<tr class="${classes.join(' ')}" data-key="${esc(item.key)}">
    <td class="col-watch"><label class="watch" title="${item.monitored ? '取消监控' : '监控这个套餐：有货时通知'}"><input type="checkbox" data-watch="${esc(item.key)}" aria-label="监控 ${esc(item.name)}"${
      item.monitored ? ' checked' : ''
    } /><span class="watch-box"></span></label></td>
    <td class="name">${esc(item.name)}${item.stale ? ' <span class="status-text unknown">已下架</span>' : ''}</td>
    <td class="col-status">${status}</td>
    <td class="qty col-qty">${item.quantity !== null ? item.quantity : '—'}</td>
    <td class="price col-price">${esc(tidyPrice(item.price))}</td>
    <td class="col-buy"><a class="buy" href="${esc(item.url ?? source.url)}" target="_blank" rel="noopener noreferrer">购买 ↗</a></td>
  </tr>`;
}

function cardInner(entry: SourceView): string {
  const { source, rows } = entry;
  const own = ownInterval(source);
  const chips =
    (source.monitoredCount > 0 ? ` <small class="chip-watch">监控 ${source.monitoredCount}</small>` : '') +
    (source.polling ? '' : ' <small class="chip-paused">已暂停</small>') +
    (source.inStockCount > 0 ? ` <small>有货 ${source.inStockCount}</small>` : '') +
    (own ? ` <small class="chip-interval" title="${OWN_INTERVAL_TITLE}">${esc(own)}</small>` : '');
  const error = source.lastError && source.status === 'error' ? `<div class="card-error">${esc(source.lastError)}</div>` : '';
  const empty = source.status === 'pending' ? '等待首次检查' : '没有解析到套餐';
  return `<header class="card-head">
      <h3>${esc(groupName(source))}${chips}</h3>
      <div class="card-state"><span class="light-state"><span class="state-light"></span>${stateParts(source).join(' · ')}</span></div>
    </header>
    <div class="card-tools">
      ${watchButton('source', source.id, true, source.itemCount - source.monitoredCount === 0, '本组全部监控')}
      ${watchButton('source', source.id, false, source.monitoredCount === 0, '本组取消监控')}
      <button type="button" data-check="${esc(source.id)}"${source.running ? ' disabled' : ''}>立即检查</button>
      <a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">商店 ↗</a>
      ${entry.collapsible ? `<button type="button" data-fold="${esc(source.id)}">收起</button>` : ''}
    </div>
    ${error}
    <table class="items">
      <thead><tr><th class="col-watch">监控</th><th>套餐</th><th class="col-status">状态</th><th class="col-qty">库存</th><th class="col-price">价格</th><th class="col-buy"></th></tr></thead>
      <tbody>${
        rows.length > 0
          ? rows.map((item) => itemRow(item, source)).join('')
          : `<tr><td colspan="6" class="no-rows">${empty}</td></tr>`
      }</tbody>
    </table>`;
}

function foldInner(entry: SourceView): string {
  const { source } = entry;
  const state = !source.polling
    ? '已暂停轮询'
    : source.status === 'pending'
      ? '等待首次检查'
      : source.status === 'error'
        ? `连续失败 ${source.consecutiveErrors} 次`
        : '正常';
  const stock =
    source.itemCount > 0 && source.inStockCount === 0 && source.itemCount === source.unknownCount
      ? '无库存信息'
      : source.inStockCount > 0
        ? `有货 ${source.inStockCount}`
        : '';
  const meta = [
    `共 ${source.itemCount} 个套餐`,
    source.monitoredCount > 0 ? `监控 ${source.monitoredCount}` : '',
    stock,
    ownInterval(source),
  ]
    .filter(Boolean)
    .join(' · ');
  return `<span class="fold-mark" aria-hidden="true">▸</span>
    <span class="fold-name">${esc(groupName(source))}</span>
    <span class="fold-meta">${esc(meta)}</span>
    <span class="fold-state"><span class="state-light"></span>${state} · <span data-rel="${source.lastAttemptAt ?? ''}">${esc(
      rel(source.lastAttemptAt, renderedAt),
    )}</span></span>`;
}

function sourceSignature(entry: SourceView): string {
  const { source } = entry;
  return JSON.stringify([
    source.status,
    source.consecutiveErrors,
    source.running,
    source.lastAttemptAt,
    source.latencyMs,
    source.nextRunAt,
    source.lastError,
    source.monitoredCount,
    source.inStockCount,
    source.unknownCount,
    source.polling,
    // 自定义间隔的标记取决于「自己的 interval」和「global.interval」是否相同
    source.interval,
    snapshot?.settings.interval,
    entry.rows.map((row) => [row.key, row.status, row.quantity, row.stale, row.monitored, row.price, row.url]),
  ]);
}

function focusedWatch(): string | null {
  const active = document.activeElement;
  return active instanceof HTMLInputElement && active.matches('input[data-watch]') ? (active.dataset.watch ?? null) : null;
}

function renderBoard(): void {
  const root = byId('vendors');
  if (!snapshot) return;
  if (pointerHeld) {
    renderPending = true;
    return;
  }
  renderPending = false;
  const view = computeView();
  const focus = focusedWatch();
  const key = JSON.stringify(
    view.map((vendor) => [vendor.name, vendor.sources.map((entry) => [entry.source.id, entry.expanded, entry.rows.map((row) => row.key)])]),
  );
  if (key !== layoutKey) {
    layoutKey = key;
    signatures.clear();
    root.innerHTML =
      view.length === 0
        ? '<div class="empty">没有符合条件的分组</div>'
        : view.map((vendor) => vendorSection(vendor)).join('');
    for (const vendor of view) for (const entry of vendor.sources) signatures.set(entry.source.id, sourceSignature(entry));
  } else {
    for (const vendor of view) {
      const section = root.querySelector<HTMLElement>(`section.vendor[data-vendor="${CSS.escape(vendor.name)}"]`);
      if (!section) continue;
      const meta = section.querySelector<HTMLElement>("[data-vendor-meta]");
      if (meta) meta.textContent = vendorMetaText(vendor);
      for (const button of section.querySelectorAll<HTMLButtonElement>("[data-vendor-actions] [data-watch-scope]")) {
        button.disabled = vendorDisabled(vendor, button.dataset.monitored === '1');
      }
      for (const entry of vendor.sources) {
        const signature = sourceSignature(entry);
        if (signatures.get(entry.source.id) === signature) continue;
        signatures.set(entry.source.id, signature);
        const element = root.querySelector<HTMLElement>(`[data-source="${CSS.escape(entry.source.id)}"]`);
        if (!element) continue;
        element.dataset.status = entry.source.status;
        element.dataset.polling = entry.source.polling ? '1' : '0';
        element.innerHTML = entry.expanded ? cardInner(entry) : foldInner(entry);
      }
    }
  }
  if (focus) root.querySelector<HTMLInputElement>(`input[data-watch="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function eventRow(event: EventRow): string {
  const tag = event.type === 'restock' && event.message.startsWith('当前有货') ? '有货' : EVENT_TAGS[event.type];
  const note = !event.notified && event.notifyError ? `<span class="note">通知未送达：${esc(event.notifyError)}</span>` : '';
  const fresh = freshEvents.has(event.id) ? ' is-fresh' : '';
  return `<li class="event${fresh}" data-event="${event.id}" data-type="${event.type}">
    <time>${clock(event.ts)}</time>
    <div><span class="tag">${tag}</span>${esc(event.message)}${note}</div>
  </li>`;
}

function renderEvents(): void {
  byId('events').innerHTML = events.length === 0 ? '<li class="event"><time>—</time><div>暂无动态</div></li>' : [...events].reverse().map(eventRow).join('');
}

/** 每秒只刷新相对时间和倒计时文本，不重建列表。 */
function tick(): void {
  const now = Date.now();
  document.querySelectorAll<HTMLElement>('[data-rel]').forEach((node) => {
    const ts = node.dataset.rel === 'generatedAt' ? (snapshot?.generatedAt ?? NaN) : Number(node.dataset.rel);
    node.textContent = Number.isNaN(ts) || ts <= 0 ? '从未' : rel(ts, now);
  });
  document.querySelectorAll<HTMLElement>('[data-countdown]').forEach((node) => {
    const ts = Number(node.dataset.countdown);
    node.textContent = Number.isNaN(ts) || ts <= 0 ? '' : `${countdown(ts, now)}后再查`;
  });
}

// ---------- 选择监控 ----------

function setWatch(key: string, monitored: boolean): void {
  queued.set(key, monitored);
  unconfirmed.delete(key);
  if (snapshot) {
    const item = snapshot.items.find((candidate) => candidate.key === key);
    if (item) {
      item.monitored = monitored;
      recount(snapshot);
    }
  }
}

/** 某个分组或某个厂商里，还没处于目标状态的套餐。 */
function keysFor(scope: WatchScope, id: string, monitored: boolean): string[] {
  if (!snapshot) return [];
  const sources = new Set(snapshot.sources.filter((source) => source.vendor === id).map((source) => source.id));
  return snapshot.items
    .filter((item) => item.monitored !== monitored && (scope === 'source' ? item.sourceId === id : sources.has(item.sourceId)))
    .map((item) => item.key);
}

async function flushWatch(): Promise<void> {
  clearTimeout(watchTimer);
  if (queued.size === 0) return;
  const batch = new Map(queued);
  queued.clear();
  for (const [key, value] of batch) unconfirmed.set(key, value);
  const groups = new Map<boolean, string[]>();
  for (const [key, value] of batch) groups.set(value, [...(groups.get(value) ?? []), key]);
  try {
    for (const [monitored, keys] of groups) {
      await api('/api/items/monitor', { method: 'POST', body: JSON.stringify({ keys, monitored }) });
    }
  } catch (err) {
    toast(`保存监控选择失败：${err instanceof Error ? err.message : String(err)}`, true);
  } finally {
    for (const [key, value] of batch) {
      if (unconfirmed.get(key) === value) unconfirmed.delete(key);
    }
    // 以服务端结果为准（失败时借此回滚）
    await loadStatus();
  }
}

function scheduleWatch(): void {
  render();
  clearTimeout(watchTimer);
  watchTimer = window.setTimeout(() => void flushWatch(), 250);
}

// ---------- 初始化向导 / 设置面板 ----------

function openPanel(id: string): void {
  byId<HTMLDivElement>(id).hidden = false;
}

function closePanel(id: string): void {
  byId<HTMLDivElement>(id).hidden = true;
}

function panelError(id: string, message: string | null): void {
  const node = byId<HTMLParagraphElement>(id);
  node.textContent = message ?? '';
  node.hidden = !message;
}

function startDashboard(): void {
  if (dashboardStarted) return;
  dashboardStarted = true;
  hideGate();
  connectEvents();
  void loadStatus();
}

/** 首次打开控制台：先设令牌，再导入 config.yaml，两步都完成才算初始化。 */
function openSetup(step: SetupStep): void {
  hideGate();
  openPanel('setup');
  byId<HTMLElement>('setupTokenStep').hidden = step !== 'token';
  byId<HTMLElement>('setupConfigStep').hidden = step !== 'config';
  for (const item of byId<HTMLOListElement>('setupSteps').querySelectorAll('li')) {
    const name = item.dataset.step;
    item.dataset.state = name === step ? 'active' : step === 'config' && name === 'token' ? 'done' : 'pending';
  }
  const target = step === 'token' ? byId<HTMLInputElement>('setupTokenInput') : byId<HTMLTextAreaElement>('setupConfigText');
  target.focus();
}

async function fetchConfig(): Promise<{ path: string; text: string }> {
  return (await api('/api/config')) as { path: string; text: string };
}

/** 把当前 config.yaml 读进向导，用户多数情况下只需确认一下就能继续。 */
async function prefillSetupConfig(): Promise<void> {
  const area = byId<HTMLTextAreaElement>('setupConfigText');
  if (area.value.trim() !== '') return;
  try {
    const { path, text } = await fetchConfig();
    area.value = text;
    byId<HTMLSpanElement>('setupFileName').textContent = path ? `已载入 ${path}` : '已载入当前配置';
  } catch {
    // 读不到就让用户自己粘贴 / 选择文件
  }
}

async function submitSetupToken(): Promise<void> {
  const input = byId<HTMLInputElement>('setupTokenInput');
  const button = byId<HTMLButtonElement>('setupTokenSubmit');
  const value = input.value.trim();
  panelError('setupTokenError', null);
  if (!value) {
    panelError('setupTokenError', '请填写访问令牌');
    return;
  }
  button.disabled = true;
  try {
    const result = (await api('/api/setup/token', {
      method: 'POST',
      body: JSON.stringify({ token: value }),
    })) as { token: string; status?: SetupStatus };
    // 服务端只回这一次明文，存到本机就不用每次都输
    token = result.token;
    localStorage.setItem(TOKEN_KEY, token);
    if (result.status) setup = result.status;
    input.value = '';
    openSetup('config');
    await prefillSetupConfig();
  } catch (err) {
    panelError('setupTokenError', err instanceof Error ? err.message : String(err));
  } finally {
    button.disabled = false;
  }
}

async function submitSetupConfig(): Promise<void> {
  const area = byId<HTMLTextAreaElement>('setupConfigText');
  const button = byId<HTMLButtonElement>('setupConfigSubmit');
  panelError('setupConfigError', null);
  if (!area.value.trim()) {
    panelError('setupConfigError', '请粘贴或导入 config.yaml 的内容');
    return;
  }
  button.disabled = true;
  try {
    const result = (await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ text: area.value }),
    })) as { status?: SetupStatus };
    setup = result.status ?? (setup ? { ...setup, initialized: true } : null);
    closePanel('setup');
    toast('配置已保存，初始化完成');
    startDashboard();
  } catch (err) {
    panelError('setupConfigError', err instanceof Error ? err.message : String(err));
  } finally {
    button.disabled = false;
  }
}

async function readFileInto(input: HTMLInputElement, target: HTMLTextAreaElement): Promise<void> {
  const file = input.files?.[0];
  if (!file) return;
  target.value = await file.text();
  const label = byId<HTMLSpanElement>('setupFileName');
  label.textContent = file.name;
  panelError('setupConfigError', null);
}

// ---------- 通知设置 ----------

function notifyDraft(): Record<string, string> {
  return {
    bot_token: byId<HTMLInputElement>('tgToken').value,
    chat_id: byId<HTMLInputElement>('tgChat').value,
    proxy: byId<HTMLInputElement>('tgProxy').value,
    api_root: byId<HTMLInputElement>('tgApiRoot').value,
  };
}

function fillNotifyForm(settings: NotificationSettings): void {
  const tg = settings.telegram;
  byId<HTMLInputElement>('tgToken').value = tg?.bot_token ?? '';
  byId<HTMLInputElement>('tgChat').value = tg?.chat_id ?? '';
  byId<HTMLInputElement>('tgProxy').value = tg?.proxy ?? '';
  byId<HTMLInputElement>('tgApiRoot').value = tg?.api_root ?? '';
  byId<HTMLParagraphElement>('notifySource').textContent =
    settings.source === 'console'
      ? '当前用的是看板里保存的设置，它覆盖 config.yaml 里的 Telegram 配置。'
      : settings.source === 'config'
        ? '当前沿用 config.yaml 里的 Telegram 配置；保存后改由看板管理。'
        : '还没有配置 Telegram。填好 Bot Token 和 Chat ID 后保存即可开始推送。';
  byId<HTMLUListElement>('hookList').innerHTML = settings.webhooks
    .map((hook) => `<li><span class="hook-name">${esc(hook.name)}</span><span class="hook-url">${esc(hook.url)}</span></li>`)
    .join('');
  byId('webhookBox').hidden = settings.webhooks.length === 0;
}

async function openNotify(): Promise<void> {
  panelError('notifyError', null);
  openPanel('notifyPanel');
  try {
    fillNotifyForm((await api('/api/settings/notifications')) as NotificationSettings);
  } catch (err) {
    panelError('notifyError', err instanceof Error ? err.message : String(err));
  }
}

async function saveNotify(): Promise<void> {
  const button = byId<HTMLButtonElement>('notifySave');
  panelError('notifyError', null);
  button.disabled = true;
  try {
    const settings = (await api('/api/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify(notifyDraft()),
    })) as NotificationSettings;
    fillNotifyForm(settings);
    toast('通知设置已保存');
    scheduleReload();
  } catch (err) {
    panelError('notifyError', err instanceof Error ? err.message : String(err));
  } finally {
    button.disabled = false;
  }
}

/** 按表单里当前的（可能还没保存的）设置试发一条。 */
async function testNotifyFromForm(): Promise<void> {
  const button = byId<HTMLButtonElement>('notifyTest');
  panelError('notifyError', null);
  button.disabled = true;
  try {
    const outcome = (await api('/api/notify/test', {
      method: 'POST',
      body: JSON.stringify(notifyDraft()),
    })) as { ok: boolean; error?: string };
    if (outcome.ok) toast(`测试通知已发送${outcome.error ? `（部分渠道失败：${outcome.error}）` : ''}`);
    else panelError('notifyError', `发送失败：${outcome.error ?? '未知原因'}`);
  } catch (err) {
    panelError('notifyError', err instanceof Error ? err.message : String(err));
  } finally {
    button.disabled = false;
  }
}

// ---------- 配置编辑 ----------

async function reloadConfigText(): Promise<void> {
  const meta = byId<HTMLSpanElement>('configMeta');
  try {
    const { path, text } = await fetchConfig();
    byId<HTMLTextAreaElement>('configText').value = text;
    byId<HTMLSpanElement>('configPath').textContent = path || 'config.yaml';
    meta.textContent = `已读取 ${text.split('\n').length} 行`;
    panelError('configError', null);
  } catch (err) {
    meta.textContent = '';
    panelError('configError', err instanceof Error ? err.message : String(err));
  }
}

async function openConfig(): Promise<void> {
  panelError('configError', null);
  openPanel('configPanel');
  await reloadConfigText();
}

async function saveConfigFromPanel(): Promise<void> {
  const button = byId<HTMLButtonElement>('configSave');
  const area = byId<HTMLTextAreaElement>('configText');
  panelError('configError', null);
  button.disabled = true;
  try {
    await api('/api/config', { method: 'PUT', body: JSON.stringify({ text: area.value }) });
    byId<HTMLSpanElement>('configMeta').textContent = `已保存 ${area.value.split('\n').length} 行`;
    toast('配置已保存并生效');
    scheduleReload();
  } catch (err) {
    panelError('configError', err instanceof Error ? err.message : String(err));
  } finally {
    button.disabled = false;
  }
}

// ---------- 交互 ----------

function toggleFold(sourceId: string, expand: boolean): void {
  if (expand) {
    manualOpen.add(sourceId);
    manualClose.delete(sourceId);
  } else {
    manualClose.add(sourceId);
    manualOpen.delete(sourceId);
  }
  render();
}

function bind(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      filter = button.dataset.filter as Filter;
      document.querySelectorAll('[data-filter]').forEach((peer) => peer.setAttribute('aria-selected', String(peer === button)));
      render();
    });
  });

  byId<HTMLInputElement>('search').addEventListener('input', (event) => {
    query = (event.target as HTMLInputElement).value;
    render();
  });

  const root = byId('vendors');

  root.addEventListener('change', (event) => {
    const input = (event.target as HTMLElement | null)?.closest<HTMLInputElement>('input[data-watch]');
    if (!input) return;
    setWatch(input.dataset.watch ?? '', input.checked);
    scheduleWatch();
  });

  root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const check = target.closest<HTMLButtonElement>('[data-check]');
    if (check) {
      const id = check.dataset.check ?? '';
      check.disabled = true;
      api(`/api/sources/${encodeURIComponent(id)}/check`, { method: 'POST' })
        .then(() => scheduleReload())
        .catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), true));
      return;
    }
    const scopeButton = target.closest<HTMLButtonElement>('[data-watch-scope]');
    if (scopeButton) {
      const scope = scopeButton.dataset.watchScope;
      if (scope !== 'source' && scope !== 'vendor') return;
      const monitored = scopeButton.dataset.monitored === '1';
      const keys = keysFor(scope, scopeButton.dataset.id ?? '', monitored);
      if (keys.length === 0) return;
      for (const key of keys) setWatch(key, monitored);
      void flushWatch();
      return;
    }
    const collapse = target.closest<HTMLButtonElement>('[data-fold]');
    if (collapse) {
      toggleFold(collapse.dataset.fold ?? '', false);
      return;
    }
    const fold = target.closest<HTMLElement>('.fold');
    if (fold) toggleFold(fold.dataset.source ?? '', true);
  });

  root.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const fold = (event.target as HTMLElement).closest<HTMLElement>('.fold');
    if (!fold) return;
    event.preventDefault();
    toggleFold(fold.dataset.source ?? '', true);
  });

  // 指针按住期间不重绘，松开后再补上，避免点到一半列表被刷新换掉
  root.addEventListener('pointerdown', () => {
    pointerHeld = true;
  });
  const release = (): void => {
    if (!pointerHeld) return;
    pointerHeld = false;
    if (!renderPending) return;
    renderPending = false;
    // click 事件在 pointerup 之后才派发：此刻就换 DOM，刚按下的按钮会收不到 click，所以延后一拍
    window.setTimeout(render, 0);
  };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);

  byId<HTMLButtonElement>('testNotify').addEventListener('click', (_event) => {
    const button = byId<HTMLButtonElement>('testNotify');
    button.disabled = true;
    api('/api/notify/test', { method: 'POST' })
      .then((result) => {
        const outcome = result as { ok: boolean; error?: string };
        toast(outcome.ok ? `测试通知已发送${outcome.error ? `（部分渠道失败：${outcome.error}）` : ''}` : `发送失败：${outcome.error ?? ''}`, !outcome.ok);
      })
      .catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), true))
      .finally(() => {
        button.disabled = false;
      });
  });

  byId<HTMLButtonElement>('openNotify').addEventListener('click', () => void openNotify());
  byId<HTMLButtonElement>('openConfig').addEventListener('click', () => void openConfig());
  byId<HTMLButtonElement>('notifySave').addEventListener('click', () => void saveNotify());
  byId<HTMLButtonElement>('notifyTest').addEventListener('click', () => void testNotifyFromForm());
  byId<HTMLButtonElement>('configSave').addEventListener('click', () => void saveConfigFromPanel());
  byId<HTMLButtonElement>('configReload').addEventListener('click', () => void reloadConfigText());

  document.querySelectorAll<HTMLButtonElement>('[data-close]').forEach((button) => {
    button.addEventListener('click', () => closePanel(button.dataset.close ?? ''));
  });

  for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
    panel.addEventListener('mousedown', (event) => {
      if (event.target === panel) closePanel(panel.id);
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    for (const panel of document.querySelectorAll<HTMLElement>('.panel')) {
      if (!panel.hidden) closePanel(panel.id);
    }
  });

  // 向导：第一步存令牌，第二步导入配置；表单提交由当前可见的步骤处理
  byId<HTMLFormElement>('setupForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!byId<HTMLElement>('setupTokenStep').hidden) void submitSetupToken();
    else void submitSetupConfig();
  });
  byId<HTMLInputElement>('setupFile').addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    void readFileInto(input, byId<HTMLTextAreaElement>('setupConfigText'));
  });

  byId<HTMLFormElement>('notifyForm').addEventListener('submit', (event) => {
    event.preventDefault();
    void saveNotify();
  });

  byId<HTMLFormElement>('gateForm').addEventListener('submit', (event) => {
    event.preventDefault();
    token = byId<HTMLInputElement>('gateInput').value.trim();
    localStorage.setItem(TOKEN_KEY, token);
    byId<HTMLInputElement>('gateInput').value = '';
    startDashboard();
  });

  setInterval(() => {
    tick();
    // SSE 断开时兜底轮询
    if (live || !dashboardStarted) return;
    void loadStatus();
  }, 1000);

  // 入场动画只在第一次打开时播，之后筛选、勾选引起的重排不再闪
  window.setTimeout(() => document.body.classList.remove('is-entering'), 1600);
}

/** 打开看板时先问服务端初始化到哪一步：没令牌就走向导，有令牌但没初始化就接着导入配置。 */
async function boot(): Promise<void> {
  bind();
  try {
    setup = (await api('/api/setup/status')) as SetupStatus;
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), true);
  }
  if (!setup || !setup.initialized) {
    openSetup(setup && setup.tokenSource !== null ? 'config' : 'token');
    if (setup && setup.tokenSource !== null) await prefillSetupConfig();
    return;
  }
  // 已经初始化过：有令牌就先验一下本机存的那份还能不能用
  if (setup.authRequired) {
    const ok = await loadStatus();
    if (!ok) return; // 令牌不对，loadStatus 里已经弹出门了
    startDashboard();
    return;
  }
  startDashboard();
}

void boot();
