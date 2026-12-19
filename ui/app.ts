type ItemStatus = 'in_stock' | 'out_of_stock' | 'unknown';
type SourceStatus = 'pending' | 'ok' | 'error';
type EventType = 'restock' | 'sold_out' | 'source_error' | 'source_recovered' | 'notify_failed';
type Filter = 'all' | 'in_stock' | 'error';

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
  stale: boolean;
}

interface SourceRow {
  id: string;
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
}

interface Snapshot {
  generatedAt: number;
  configError: string | null;
  settings: { interval: number; on_start: string; notifiers: string[] };
  summary: { inStock: number; outOfStock: number; unknown: number; sourcesOk: number; sourcesError: number };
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

const TOKEN_KEY = 'vpsmonitor.token';
const EVENT_KEEP = 80;
const EVENT_TAGS: Record<EventType, string> = {
  restock: '补货',
  sold_out: '售罄',
  source_error: '异常',
  source_recovered: '恢复',
  notify_failed: '通知失败',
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
let live = false;
let reloadTimer: number | undefined;
let toastTimer: number | undefined;
let renderedAt = Date.now();
const freshKeys = new Set<string>();
const freshEvents = new Set<number>();
const seenSummary = { inStock: -1, outOfStock: -1, unknown: -1, sourcesError: -1 };

async function api(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (init.body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    showGate();
    throw new Error('需要访问令牌');
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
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
  byId<HTMLDivElement>('gate').hidden = false;
  byId<HTMLInputElement>('gateInput').focus();
}

function setLive(next: boolean): void {
  live = next;
  byId('liveDot').dataset.state = next ? 'live' : 'connecting';
  byId('liveText').textContent = next ? '实时' : '重连中';
}

async function loadStatus(): Promise<void> {
  try {
    const next = (await api('/api/status')) as Snapshot;
    const previous = snapshot;
    snapshot = next;
    if (previous) {
      for (const item of next.items) {
        const before = previous.items.find((candidate) => candidate.key === item.key);
        if (item.status === 'in_stock' && before?.status !== 'in_stock') markFresh(item.key);
      }
    }
    render();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), true);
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
  renderSources();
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
    `每 ${esc(durationLabel(settings.interval))} 巡检一次<span class="sep">·</span>` +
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
  set('counter-in', summary?.inStock, seenSummary.inStock);
  set('counter-out', summary?.outOfStock, seenSummary.outOfStock);
  set('counter-unknown', summary?.unknown, seenSummary.unknown);
  set('counter-error', summary?.sourcesError, seenSummary.sourcesError);
  byId('counter-error').closest('.counter')?.classList.toggle('has-error', (summary?.sourcesError ?? 0) > 0);
  if (summary) Object.assign(seenSummary, summary);
  document.title = summary && summary.inStock > 0 ? `（${summary.inStock} 个有货）VPS 库存看板` : 'VPS 库存看板';
}

function sourceOrder(a: SourceRow, b: SourceRow): number {
  const rank = (source: SourceRow): number =>
    source.inStockCount > 0 ? 0 : source.status === 'error' ? 1 : source.status === 'ok' ? 2 : 3;
  return rank(a) - rank(b) || b.inStockCount - a.inStockCount || a.name.localeCompare(b.name, 'zh-CN');
}

function itemOrder(a: ItemRow, b: ItemRow): number {
  const rank = { in_stock: 0, out_of_stock: 1, unknown: 2 } as const;
  return rank[a.status] - rank[b.status] || a.name.localeCompare(b.name);
}

function itemRow(item: ItemRow, source: SourceRow): string {
  const status =
    item.status === 'in_stock'
      ? '<span class="stamp">有货</span>'
      : item.status === 'out_of_stock'
        ? '<span class="status-text">缺货</span>'
        : '<span class="status-text unknown">未知</span>';
  const classes: string[] = [item.status];
  if (item.stale) classes.push('is-stale');
  if (freshKeys.has(item.key)) classes.push('is-fresh');
  return `<tr class="${classes.join(' ')}" data-key="${esc(item.key)}">
    <td class="name">${esc(item.name)}${item.stale ? ' <span class="status-text unknown">已下架</span>' : ''}</td>
    <td class="col-status">${status}</td>
    <td class="qty col-qty">${item.quantity !== null ? item.quantity : '—'}</td>
    <td class="price col-price">${esc(tidyPrice(item.price))}</td>
    <td class="col-buy"><a class="buy" href="${esc(item.url ?? source.url)}" target="_blank" rel="noopener noreferrer">购买 ↗</a></td>
  </tr>`;
}

function sourceCard(source: SourceRow, items: ItemRow[], index: number): string {
  const [site, ...rest] = source.name.split(' · ');
  const name = rest.join(' · ') || source.name;
  const parts: string[] = [];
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
  const error = source.lastError && source.status === 'error' ? `<div class="card-error">${esc(source.lastError)}</div>` : '';
  const hasStock = items.some((item) => item.status === 'in_stock');
  return `<article class="card${source.status === 'error' ? ' is-error' : ''}" data-source="${esc(source.id)}" data-status="${source.status}" style="--i:${index}">
    <header class="card-head">
      <div>
        <span class="card-site">${esc(site)}</span>
        <h3>${esc(name)}${hasStock ? ` <small>有货 ${source.inStockCount}</small>` : ''}</h3>
      </div>
      <div class="card-state"><span class="light-state"><span class="state-light"></span>${parts.join(' · ')}</span></div>
    </header>
    <div class="card-tools">
      <a href="${esc(source.url)}" target="_blank" rel="noopener noreferrer">商店 ↗</a>
      <button type="button" data-check="${esc(source.id)}" ${source.running ? 'disabled' : ''}>立即检查</button>
    </div>
    ${error}
    <table class="items">
      <thead><tr><th>套餐</th><th class="col-status">状态</th><th class="col-qty">库存</th><th class="col-price">价格</th><th class="col-buy"></th></tr></thead>
      <tbody>${items.map((item) => itemRow(item, source)).join('')}</tbody>
    </table>
  </article>`;
}

function renderSources(): void {
  const root = byId('sources');
  if (!snapshot) return;
  const needle = query.trim().toLowerCase();
  const visible = snapshot.sources
    .filter((source) => filter === 'all' || (filter === 'in_stock' ? source.inStockCount > 0 : source.status === 'error'))
    .filter((source) => {
      if (!needle) return true;
      const own = snapshot?.items.filter((item) => item.sourceId === source.id) ?? [];
      return source.name.toLowerCase().includes(needle) || own.some((item) => item.name.toLowerCase().includes(needle));
    })
    .sort(sourceOrder);
  root.innerHTML =
    visible.length === 0
      ? '<div class="empty">没有符合条件的数据源</div>'
      : visible
          .map((source, index) =>
            sourceCard(source, (snapshot?.items ?? []).filter((item) => item.sourceId === source.id).sort(itemOrder), index),
          )
          .join('');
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

// ---------- 交互 ----------

function bind(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      filter = button.dataset.filter as Filter;
      document.querySelectorAll('[data-filter]').forEach((peer) => peer.setAttribute('aria-selected', String(peer === button)));
      renderSources();
    });
  });

  byId<HTMLInputElement>('search').addEventListener('input', (event) => {
    query = (event.target as HTMLInputElement).value;
    renderSources();
  });

  byId('sources').addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-check]');
    if (!button) return;
    const id = button.dataset.check ?? '';
    button.disabled = true;
    api(`/api/sources/${encodeURIComponent(id)}/check`, { method: 'POST' })
      .then(() => scheduleReload())
      .catch((err: unknown) => toast(err instanceof Error ? err.message : String(err), true));
  });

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

  byId<HTMLFormElement>('gateForm').addEventListener('submit', (event) => {
    event.preventDefault();
    token = byId<HTMLInputElement>('gateInput').value.trim();
    localStorage.setItem(TOKEN_KEY, token);
    byId<HTMLDivElement>('gate').hidden = true;
    connectEvents();
    void loadStatus();
  });

  setInterval(() => {
    tick();
    // SSE 断开时兜底轮询
    if (!live) void loadStatus();
  }, 1000);
}

bind();
connectEvents();
void loadStatus();
