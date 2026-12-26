import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Scheduler } from '../src/core/scheduler.ts';
import { Store } from '../src/core/store.ts';
import type { EventInput, ItemState, SourceState } from '../src/core/types.ts';
import { makeConfig, tempDir, tempStore } from './helpers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const item = (patch: Partial<ItemState> = {}): ItemState => ({
  key: 's1::a',
  sourceId: 's1',
  itemId: 'a',
  name: 'A',
  status: 'in_stock',
  quantity: 3,
  price: '¥9',
  url: 'https://e.com/a',
  firstSeenAt: 1,
  lastSeenAt: 2,
  changedAt: 2,
  lastNotifiedAt: 2,
  notifyPending: false,
  monitored: false,
  ...patch,
});

test('Store：监控项、数据源状态、事件的读写与排序', (t) => {
  const { store } = tempStore(t);
  assert.equal(store.getItem('s1::a'), undefined);

  store.saveItem(item());
  assert.deepEqual(store.getItem('s1::a'), item());
  store.saveItem(item({ name: 'A2', status: 'out_of_stock', quantity: 0, notifyPending: true, lastNotifiedAt: null }));
  assert.equal(store.getItem('s1::a')?.name, 'A2');
  assert.equal(store.getItem('s1::a')?.notifyPending, true);
  assert.equal(store.getItem('s1::a')?.lastNotifiedAt, null);
  store.saveItem(item({ key: 's2::b', sourceId: 's2', itemId: 'b' }));
  assert.deepEqual(store.itemsForSource('s1').map((row) => row.key), ['s1::a']);
  assert.equal(store.allItems().length, 2);

  assert.deepEqual(store.getSource('s1'), {
    id: 's1', status: 'pending', consecutiveErrors: 0, alertSent: false,
    lastAttemptAt: null, lastOkAt: null, lastError: null, latencyMs: null,
  });
  const state: SourceState = {
    id: 's1', status: 'error', consecutiveErrors: 2, alertSent: true,
    lastAttemptAt: 10, lastOkAt: 5, lastError: 'HTTP 500', latencyMs: 7,
  };
  store.saveSource(state);
  assert.deepEqual(store.getSource('s1'), state);

  const input = (patch: Partial<EventInput> = {}): EventInput => ({
    ts: 1, type: 'restock', sourceId: 's1', itemName: 'A', quantity: 3, message: '补货：A', notified: true, notifyError: null, ...patch,
  });
  assert.deepEqual(store.addEvent(input()), { ...input(), id: 1 });
  store.addEvent(input({ type: 'sold_out', notified: false }));
  const third = store.addEvent(input({ type: 'source_error', itemName: null, quantity: null }));
  assert.equal(third.id, 3);
  assert.deepEqual(store.eventsSince(0).map((event) => event.id), [1, 2, 3], '按 id 升序，便于补发');
  assert.deepEqual(store.eventsSince(1).map((event) => event.id), [2, 3]);
  assert.deepEqual(store.eventsSince(0, 2).map((event) => event.id), [2, 3], 'limit 作用于最近的事件');
  assert.deepEqual(store.recentEvents(2).map((event) => event.id), [3, 2]);
  assert.equal(store.recentEvents()[0]?.itemName, null);
  store.pruneEvents(1);
  assert.deepEqual(store.recentEvents().map((event) => event.id), [3]);
});

test('Store：monitored 只在入库时写入，之后由 setMonitored 批量改', (t) => {
  const { store } = tempStore(t);
  store.saveItem(item({ key: 's1::a', monitored: true }));
  store.saveItem(item({ key: 's1::b' }));
  assert.equal(store.getItem('s1::a')?.monitored, true);
  assert.equal(store.getItem('s1::b')?.monitored, false);

  // 检查流程每轮都会 saveItem，不能把用户的勾选覆盖掉
  store.saveItem(item({ key: 's1::a', monitored: false, lastSeenAt: 3 }));
  assert.equal(store.getItem('s1::a')?.monitored, true, '更新已有行时不改 monitored');
  assert.equal(store.getItem('s1::a')?.lastSeenAt, 3);

  assert.equal(store.setMonitored(['s1::a', 's1::b', 's1::nope'], true), 1, '只算真正改动的行');
  assert.equal(store.getItem('s1::b')?.monitored, true);
  assert.equal(store.setMonitored(['s1::a', 's1::b'], false), 2);
  assert.deepEqual(store.allItems().map((row) => row.monitored), [false, false]);
  assert.equal(store.setMonitored([], true), 0);
});

test('Store：旧版本状态库（没有 monitored 列）打开时自动补列，默认都不监控', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE item_state (
      key TEXT PRIMARY KEY, source_id TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
      quantity INTEGER, price TEXT, url TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
      changed_at INTEGER NOT NULL, last_notified_at INTEGER, notify_pending INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO item_state VALUES ('s1::a', 's1', 'a', 'A', 'in_stock', 3, '¥9', 'https://e.com/a', 1, 2, 2, 2, 0);
  `);
  old.close();

  const store = new Store(path.join(dir, 'old.db'));
  t.after(() => {
    try {
      store.close();
    } catch {
      // 测试体里已经关过
    }
  });
  assert.deepEqual(store.getItem('s1::a'), item());
  store.saveItem(item({ key: 's1::b', sourceId: 's1', itemId: 'b', name: 'B' }));
  assert.equal(store.setMonitored(['s1::a'], true), 1);
  assert.deepEqual(store.allItems().map((row) => [row.key, row.monitored]), [
    ['s1::a', true],
    ['s1::b', false],
  ]);
  store.close();
});

test('Scheduler：按间隔循环，同主机请求自动错开', async (t) => {
  const config = makeConfig({
    global: { min_interval: '5ms', host_gap: '60ms', concurrency: 3 },
    sources: [
      { id: 'a', name: 'A', type: 'html', url: 'https://h1.com/a', interval: '20ms', items: { selector: '.i', name: '.n' } },
      { id: 'b', name: 'B', type: 'html', url: 'https://h1.com/b', interval: '20ms', items: { selector: '.i', name: '.n' } },
      { id: 'c', name: 'C', type: 'html', url: 'https://h2.com/c', interval: '20ms', items: { selector: '.i', name: '.n' } },
    ],
  });
  const calls: Array<{ id: string; at: number }> = [];
  const cycles: string[] = [];
  const scheduler = new Scheduler({
    getSources: () => config.sources,
    getConfig: () => config,
    execute: async (source) => {
      calls.push({ id: source.id, at: Date.now() });
      return 'ok';
    },
    onCycle: (id) => cycles.push(id),
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  // 同主机两个源按 host_gap=60ms 交替。轮询到各跑满 4 次为止，避免机器负载高时固定等待不够
  const times = (id: string) => calls.filter((call) => call.id === id).map((call) => call.at);
  await until(() => ['a', 'b', 'c'].every((id) => times(id).length >= 4), 5000);
  await scheduler.stop();

  for (const id of ['a', 'b', 'c']) assert.ok(times(id).length >= 4, `${id} 应执行至少 4 次，实际 ${times(id).length}`);
  const sameHost = times('a').concat(times('b')).sort((x, y) => x - y);
  assert.ok(sameHost.length >= 8);
  for (let i = 1; i < sameHost.length; i += 1) {
    assert.ok((sameHost[i] ?? 0) - (sameHost[i - 1] ?? 0) >= 50, `同主机请求间隔应接近 host_gap=60ms`);
  }
  assert.equal(cycles.length, calls.length);
  assert.equal(scheduler.status('a'), undefined, '停止后不再有循环状态');
});

test('Scheduler：连续失败按指数退避，trigger 立即执行，sync 增删数据源', async (t) => {
  let config = makeConfig({
    global: { min_interval: '5ms', host_gap: '1ms' },
    sources: [
      { id: 'bad', name: 'Bad', type: 'html', url: 'https://h.com/bad', interval: '40ms', items: { selector: '.i', name: '.n' } },
      { id: 'good', name: 'Good', type: 'html', url: 'https://h.com/good', interval: '40ms', items: { selector: '.i', name: '.n' } },
      { id: 'slow', name: 'Slow', type: 'html', url: 'https://h.com/slow', interval: '30s', items: { selector: '.i', name: '.n' } },
    ],
  });
  const calls: Record<string, number> = { bad: 0, good: 0 };
  const scheduler = new Scheduler({
    getSources: () => config.sources,
    getConfig: () => config,
    execute: async (source) => {
      calls[source.id] = (calls[source.id] ?? 0) + 1;
      return source.id === 'bad' ? 'error' : 'ok';
    },
    random: () => 0.5,
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  // bad 的间隔 40 → 80 → 160 → 320ms，第 4 次最早在 560ms；等到那时 good（固定 40ms）应已跑了好几倍
  await until(() => (calls.bad ?? 0) >= 4, 6000);
  const badRuns = calls.bad ?? 0;
  assert.ok(badRuns >= 4, `bad 应至少跑到第 4 次，实际 ${badRuns}`);
  assert.ok((calls.good ?? 0) >= badRuns * 2.5, `good 应明显多于退避中的 bad：good=${calls.good} bad=${badRuns}`);
  assert.equal(scheduler.status('bad')?.failures, badRuns, '每次都失败，失败数等于执行数');
  assert.equal(calls.slow, 1, '30s 间隔的源此时只跑过第一次');

  assert.equal(scheduler.trigger('slow'), true);
  await until(() => (calls.slow ?? 0) >= 2, 1500);
  assert.equal(calls.slow, 2, 'trigger 后应立即多跑一次');
  assert.equal(scheduler.trigger('missing'), false);

  config = makeConfig({
    global: { min_interval: '5ms', host_gap: '1ms' },
    sources: [{ id: 'new', name: 'New', type: 'html', url: 'https://h.com/new', interval: '20ms', items: { selector: '.i', name: '.n' } }],
  });
  scheduler.sync();
  await until(() => (calls.new ?? 0) >= 4, 3000);
  assert.equal(scheduler.status('bad'), undefined, '被删除的源应停止');
  assert.ok((calls.new ?? 0) >= 4, '新增的源应开始轮询');
  const again = calls.new ?? 0;
  await scheduler.stop();
  await sleep(80);
  assert.equal(calls.new, again, 'stop 后不再执行');
});

test('Scheduler：skipped 不计失败也不回调 onCycle，trigger 以 force 执行', async (t) => {
  const config = makeConfig({
    global: { min_interval: '5ms', host_gap: '1ms' },
    sources: [
      { id: 'idle', name: 'Idle', type: 'html', url: 'https://h.com/idle', interval: '30s', items: { selector: '.i', name: '.n' } },
    ],
  });
  const calls: Array<{ at: number; force: boolean }> = [];
  const cycles: string[] = [];
  let skipping = true;
  const scheduler = new Scheduler({
    getSources: () => config.sources,
    getConfig: () => config,
    execute: async (_source, _signal, opts) => {
      calls.push({ at: Date.now(), force: opts.force });
      return skipping && !opts.force ? 'skipped' : 'ok';
    },
    onCycle: (id) => cycles.push(id),
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  await until(() => calls.length >= 1, 1500);
  assert.equal(calls[0]?.force, false);
  assert.equal(cycles.length, 0, '跳过不算一轮检查，不通知看板');
  assert.equal(scheduler.status('idle')?.failures, 0, '跳过不增加失败数');

  // 手动触发：即使仍满足跳过的条件也要真的执行一次，并清掉失败数
  skipping = true;
  assert.equal(scheduler.trigger('idle'), true);
  await until(() => calls.length >= 2, 1500);
  assert.equal(calls[1]?.force, true, '触发的那一轮带 force');
  assert.equal(cycles.length, 1, '真正执行了才回调 onCycle');
  assert.equal(scheduler.status('idle')?.failures, 0);

  // 有监控项后不再跳过：之后的轮次照常执行
  skipping = false;
  assert.equal(scheduler.trigger('idle'), true);
  await until(() => cycles.length >= 2, 1500);
  assert.equal(scheduler.status('idle')?.failures, 0);
});

test('Scheduler：热重载只改间隔时不重新检查，下一次检查按新间隔重排', async (t) => {
  const items = { selector: '.i', name: '.n' };
  const global = (interval: string) => ({ min_interval: '5ms', host_gap: '1ms', interval });
  const source = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, type: 'html', url: `https://h.com/${id}`, items, ...extra });
  // own 写了自己的 interval；inherit 没写，跟随 global.interval
  let config = makeConfig({ global: global('2s'), sources: [source('own', { interval: '2s' }), source('inherit')] });
  const calls: Record<string, number> = { own: 0, inherit: 0 };
  const ran = (id: string) => calls[id] ?? 0;
  const scheduler = new Scheduler({
    getSources: () => config.sources,
    getConfig: () => config,
    execute: async (source) => {
      calls[source.id] = (calls[source.id] ?? 0) + 1;
      return 'ok';
    },
    random: () => 0.5, // 抖动为零，间隔就是配置值
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  await until(() => ran('own') >= 1 && ran('inherit') >= 1, 1500);
  const nextIn = (id: string) => (scheduler.status(id)?.nextRunAt ?? 0) - Date.now();

  // 改源自己的 interval：不重启（重启会立刻多发一次请求），只是下一轮提前到 300ms 后
  config = makeConfig({ global: global('2s'), sources: [source('own', { interval: '300ms' }), source('inherit')] });
  scheduler.sync();
  assert.ok(nextIn('own') <= 300 && nextIn('own') > 200, `own 应在约 300ms 后再查，实际还要等 ${nextIn('own')}ms`);
  await sleep(60);
  assert.equal(calls.own, 1, '改间隔本身不触发检查');
  assert.equal(nextIn('inherit') > 1500, true, '写了自己 interval 的源不受别人改动的影响');
  await until(() => ran('own') >= 3, 1000);

  // 改 global.interval：跟随它的源不用等满原来的 2s，新间隔早已到期就马上补一轮
  config = makeConfig({ global: global('300ms'), sources: [source('own', { interval: '300ms' }), source('inherit')] });
  scheduler.sync();
  assert.ok(nextIn('inherit') <= 300, `跟随 global 的源应按新间隔重排，实际还要等 ${nextIn('inherit')}ms`);
  await until(() => ran('inherit') >= 3, 900);

  // 改长：从上一次检查结束的时刻起按新间隔等，之后这段时间里不再有请求
  config = makeConfig({ global: global('5s'), sources: [source('own', { interval: '300ms' }), source('inherit')] });
  scheduler.sync();
  assert.ok(nextIn('inherit') > 4000, `改长后应等到约 5s 再查，实际还要等 ${nextIn('inherit')}ms`);
  const seen = ran('inherit');
  await sleep(400);
  assert.equal(ran('inherit'), seen, '改长后旧的检查时间点不应再触发');

  // 间隔以外的改动（比如换了地址）仍然立即重启
  config = makeConfig({ global: global('5s'), sources: [source('own', { interval: '300ms' }), source('inherit', { url: 'https://h.com/other' })] });
  scheduler.sync();
  await until(() => ran('inherit') >= seen + 1, 500);
});

test('Store：hasMonitored 按数据源判断有没有选中监控的套餐', (t) => {
  const { store } = tempStore(t);
  store.saveItem(item({ key: 's1::a', monitored: true }));
  store.saveItem(item({ key: 's1::b' }));
  store.saveItem(item({ key: 's2::c', sourceId: 's2', itemId: 'c' }));
  assert.equal(store.hasMonitored('s1'), true);
  assert.equal(store.hasMonitored('s2'), false);
  assert.equal(store.hasMonitored('missing'), false);

  store.setMonitored(['s1::a'], false);
  assert.equal(store.hasMonitored('s1'), false, '取消后不再有监控项');
  store.setMonitored(['s2::c'], true);
  assert.equal(store.hasMonitored('s2'), true);
});

/** 轮询直到条件成立；超时抛错。时序类测试用它代替固定等待。 */
async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待 ${timeoutMs}ms 后条件仍未成立`);
    await sleep(10);
  }
}
