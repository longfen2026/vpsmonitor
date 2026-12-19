import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Config, Source } from '../src/config/schema.ts';
import { buildRestockMessage, classify, Engine, itemKey, matchesWatch } from '../src/core/engine.ts';
import type { EventRecord, Observation } from '../src/core/types.ts';
import type { OutgoingMessage, SendOutcome } from '../src/notify/types.ts';
import { makeConfig, sourceOf, tempStore } from './helpers.ts';

const START = 1_700_000_000_000;
const MINUTE = 60_000;

const obs = (id: string, quantity: number | null, available: boolean | null = null): Observation => ({
  id,
  name: id,
  quantity,
  available,
  price: '¥9.99',
  url: `https://example.com/${id}`,
});

type SendResult = SendOutcome | ((message: OutgoingMessage) => SendOutcome);

/** 带 watch 预选规则的数据源：命中的套餐第一次出现就自动监控（无界面部署时用它代替看板勾选）。 */
const watched = (pattern = '.*'): Record<string, unknown> => ({
  sources: [
    {
      id: 's1',
      name: 'S1',
      type: 'html',
      url: 'https://example.com/a',
      watch: [pattern],
      items: { selector: '.item', name: '.n', quantity: 'qty (\\d+)' },
    },
  ],
});

function setup(t: TestContext, patch: Record<string, unknown> = {}) {
  const { store } = tempStore(t);
  const sent: Array<{ message: OutgoingMessage; source: Source }> = [];
  const events: EventRecord[] = [];
  let now = START;
  let config = makeConfig(patch);
  let sendResult: SendResult = { ok: true };
  const send = async (message: OutgoingMessage, source: Source): Promise<SendOutcome> => {
    sent.push({ message, source });
    return typeof sendResult === 'function' ? sendResult(message) : sendResult;
  };
  const engine = new Engine({
    store,
    getConfig: () => config,
    send,
    emit: (event) => events.push(event),
    now: () => now,
  });
  const key = (id: string): string => itemKey('s1', id);
  return {
    store,
    sent,
    events,
    ok: (observations: Observation[], source: Source = sourceOf(config)) =>
      engine.applyResult(source, { ok: true, observations, latencyMs: 12, fetchedAt: now, finalUrl: source.url }),
    fail: (error = 'HTTP 403', source: Source = sourceOf(config)) =>
      engine.applyResult(source, { ok: false, error, latencyMs: 3, fetchedAt: now }),
    advance: (ms: number) => {
      now += ms;
    },
    setSend: (next: SendResult) => {
      sendResult = next;
    },
    setConfig: (next: Config) => {
      config = next;
    },
    watch: (...ids: string[]) => engine.setMonitored(ids.map(key), true),
    unwatch: (...ids: string[]) => engine.setMonitored(ids.map(key), false),
    engine: () => new Engine({ store, getConfig: () => config, send, emit: (event) => events.push(event), now: () => now }),
  };
}

const restocks = (events: EventRecord[]) => events.filter((event) => event.type === 'restock');

test('classify：数字优先（负数算缺货），其次 available，都没有则未知', () => {
  assert.equal(classify({ quantity: 0, available: null }, 1), 'out_of_stock');
  assert.equal(classify({ quantity: 1, available: null }, 1), 'in_stock');
  assert.equal(classify({ quantity: -3, available: null }, 1), 'out_of_stock');
  assert.equal(classify({ quantity: 1, available: null }, 2), 'out_of_stock', 'min_stock=2 时库存 1 不算有货');
  assert.equal(classify({ quantity: null, available: true }, 1), 'in_stock');
  assert.equal(classify({ quantity: null, available: false }, 1), 'out_of_stock');
  assert.equal(classify({ quantity: null, available: null }, 1), 'unknown');
  assert.equal(itemKey('s1', 'a'), 's1::a');
});

test('matchesWatch：对 "id 名称" 整体匹配，任一规则命中即预选', () => {
  const rules = { watch: ['Malayisia-(512|1024)M', '^product9 '] };
  assert.equal(matchesWatch(rules, { id: 'product1', name: 'Malayisia-512M' }), true);
  assert.equal(matchesWatch(rules, { id: 'product9', name: '任意名称' }), true);
  assert.equal(matchesWatch(rules, { id: 'product2', name: 'Malayisia-2048M' }), false);
  assert.equal(matchesWatch({ watch: undefined }, { id: 'a', name: 'a' }), false, '没配 watch 就不预选');
});

test('默认都不监控：页面上的套餐照常记录库存，但不产生任何事件和通知', async (t) => {
  const h = setup(t);
  await h.ok([obs('a', 3), obs('b', 0), obs('c', null)]);
  assert.equal(h.sent.length, 0);
  assert.equal(h.events.length, 0);
  assert.deepEqual(
    ['a', 'b', 'c'].map((id) => [h.store.getItem(`s1::${id}`)?.status, h.store.getItem(`s1::${id}`)?.monitored]),
    [
      ['in_stock', false],
      ['out_of_stock', false],
      ['unknown', false],
    ],
  );
  assert.equal(h.store.getSource('s1').status, 'ok');
  // 没选中的套餐缺货 → 有货也不算补货
  h.advance(MINUTE);
  await h.ok([obs('a', 0), obs('b', 5), obs('c', null)]);
  assert.equal(h.sent.length, 0);
  assert.equal(h.events.length, 0);
  assert.equal(h.store.getItem('s1::b')?.changedAt, START + MINUTE, '状态变化时间照常更新');
});

test('勾选后才监控：选中时已有货的不通知，缺货后再补货才提醒', async (t) => {
  const h = setup(t);
  await h.ok([obs('a', 3)]);
  assert.equal(h.watch('a', 'nope'), 1, '不存在的 key 不算');
  assert.equal(h.store.getItem('s1::a')?.monitored, true);
  assert.deepEqual(h.events.map((event) => [event.type, event.message, event.notified]), [['monitor_changed', '开始监控：a', false]]);
  assert.equal(h.sent.length, 0, '选中时有货：用户刚在看板上看到，不通知');

  h.advance(MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 0, '持续有货不重复提醒');
  assert.equal(h.watch('a'), 0, '已经是监控状态，不算改动');
  assert.equal(h.events.length, 1);

  await h.ok([obs('a', 0)]);
  assert.deepEqual(h.events.map((event) => event.type), ['monitor_changed', 'sold_out']);
  h.advance(MINUTE);
  await h.ok([obs('a', 2)]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]?.message.title, '补货提醒 · S1');
  assert.deepEqual(restocks(h.events).map((event) => event.message), ['补货：a（库存 2）']);

  // 取消监控后回到只记录状态
  assert.equal(h.unwatch('a'), 1);
  await h.ok([obs('a', 0)]);
  await h.ok([obs('a', 9)]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.events.map((event) => [event.type, event.message]).slice(-1), [['monitor_changed', '取消监控：a']]);
});

test('批量勾选记一条事件；取消后不再补发之前失败的通知，重新选中也不补发', async (t) => {
  const h = setup(t);
  await h.ok(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => obs(id, 0)));
  assert.equal(h.watch('a', 'b', 'c', 'd', 'e', 'f'), 6);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]?.message, '开始监控：a、b、c、d、e 等 6 个套餐');
  assert.equal(h.watch('a', 'b'), 0, '已经在监控中，不算改动，也不记事件');
  assert.equal(h.events.length, 1);
  assert.equal(h.unwatch('a', 'b'), 2);
  assert.equal(h.events[1]?.message, '取消监控：a、b');

  // 制造一条待补发的通知
  h.setSend({ ok: false, error: 'telegram: network' });
  await h.ok([obs('c', 1)]);
  assert.equal(h.store.getItem('s1::c')?.notifyPending, true);
  assert.equal(h.unwatch('c'), 1);
  assert.equal(h.store.getItem('s1::c')?.notifyPending, false);
  h.setSend({ ok: true });
  assert.equal(h.watch('c'), 1);
  await h.ok([obs('c', 1)]);
  assert.equal(h.sent.length, 1, '只有第一次那回发送失败的通知，之后没有补发');
  assert.equal(h.events.filter((event) => event.type === 'restock').length, 1);
});

test('watch 预选：命中的套餐第一次出现就监控，有货的发“当前有货”', async (t) => {
  const h = setup(t, watched());
  await h.ok([obs('a', 3), obs('b', 0), obs('c', null)]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]?.message, {
    title: '当前有货 · S1',
    lines: ['a', '库存：3', '¥9.99'],
    url: 'https://example.com/a',
    urlText: '立即购买',
  });
  assert.deepEqual(restocks(h.events).map((event) => [event.message, event.notified]), [['当前有货：a（库存 3）', true]]);
  assert.equal(h.store.getItem('s1::a')?.lastNotifiedAt, START);
  assert.equal(h.store.getItem('s1::b')?.status, 'out_of_stock');
  assert.equal(h.store.getItem('s1::c')?.status, 'unknown');
  assert.equal(h.store.getSource('s1').status, 'ok');
});

test('watch 只预选命中的套餐；取消监控后规则不会把它再选回来', async (t) => {
  const h = setup(t, watched('^a '));
  await h.ok([obs('a', 0), obs('b', 0)]);
  assert.equal(h.store.getItem('s1::a')?.monitored, true);
  assert.equal(h.store.getItem('s1::b')?.monitored, false);
  await h.ok([obs('a', 1), obs('b', 1)]);
  assert.deepEqual(h.sent.map((entry) => entry.message.lines), [['a', '库存：1', '¥9.99']], '没预选的 b 有货也不通知');
  h.unwatch('a');
  await h.ok([obs('a', 0)]);
  await h.ok([obs('a', 1)]);
  assert.equal(h.store.getItem('s1::a')?.monitored, false);
  assert.equal(h.sent.length, 1, '取消监控后不再通知');
});

test('on_start: silent 时首次只记录基线，之后的补货才通知', async (t) => {
  const h = setup(t, { ...watched(), global: { on_start: 'silent' } });
  await h.ok([obs('a', 3), obs('b', 0)]);
  assert.equal(h.sent.length, 0);
  h.advance(MINUTE);
  await h.ok([obs('a', 3), obs('b', 0)]);
  assert.equal(h.sent.length, 0, '持续有货不重复通知');
  h.advance(MINUTE);
  await h.ok([obs('a', 3), obs('b', 2)]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]?.message.title, '补货提醒 · S1');
  assert.equal(restocks(h.events).length, 1);
});

test('售罄默认只记事件；开了 on_sold_out 才发通知', async (t) => {
  const h = setup(t, { ...watched(), global: { on_start: 'silent' } });
  await h.ok([obs('a', 3)]);
  await h.ok([obs('a', 0)]);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.events.map((event) => [event.type, event.message]), [['sold_out', '售罄：a']]);
  assert.equal(h.store.getItem('s1::a')?.changedAt, START);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 1, '再次有货是补货');
  h.setConfig(makeConfig({ ...watched(), global: { on_start: 'silent' }, notify: { on_sold_out: true } }));
  await h.ok([obs('a', 0)]);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]?.message.title, '已售罄 · S1');
});

test('持续有货按 renotify_after 重复提醒，0 表示不重复', async (t) => {
  const h = setup(t, watched());
  await h.ok([obs('a', 3)]);
  h.advance(29 * MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 1, '未到间隔不重复');
  h.advance(2 * MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 2, '超过 30 分钟再次提醒');
  assert.equal(h.store.getItem('s1::a')?.lastNotifiedAt, START + 31 * MINUTE);

  const quiet = setup(t, { ...watched(), notify: { renotify_after: '0s' } });
  await quiet.ok([obs('a', 3)]);
  quiet.advance(5 * 60 * MINUTE);
  await quiet.ok([obs('a', 3)]);
  assert.equal(quiet.sent.length, 1);
});

test('通知发送失败：记一次失败事件，下一轮补发成功后不再重复记', async (t) => {
  const h = setup(t, watched());
  h.setSend({ ok: false, error: 'telegram: Telegram 400: chat not found' });
  await h.ok([obs('a', 3)]);
  assert.deepEqual(restocks(h.events).map((event) => [event.notified, event.notifyError]), [[false, 'telegram: Telegram 400: chat not found']]);
  assert.equal(h.store.getItem('s1::a')?.notifyPending, true);
  assert.equal(h.store.getItem('s1::a')?.lastNotifiedAt, null);

  h.advance(MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 2, '补发');
  assert.equal(restocks(h.events).length, 1, '重复失败不刷事件');

  h.setSend({ ok: true });
  h.advance(MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 3);
  assert.equal(h.store.getItem('s1::a')?.notifyPending, false);
  assert.equal(h.store.getItem('s1::a')?.lastNotifiedAt, START + 2 * MINUTE);
  assert.equal(restocks(h.events).length, 1, '补发成功不新增事件');
});

test('同一轮多个补货合并成一条消息，事件逐个记录', async (t) => {
  const h = setup(t, watched());
  await h.ok([obs('a', 3), obs('b', 1), obs('c', null)]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0]?.message, { title: '当前有货 · S1', lines: ['• a ×3', '• b ×1'], url: 'https://example.com/a', urlText: '前往购买' });
  assert.equal(restocks(h.events).length, 2);
  const multi = buildRestockMessage(sourceOf(makeConfig()), [
    { item: { ...h.store.getItem('s1::a')! }, firstSight: false, retry: false },
    { item: { ...h.store.getItem('s1::b')!, quantity: null }, firstSight: false, retry: false },
  ]);
  assert.equal(multi.title, '补货提醒 · S1');
  assert.deepEqual(multi.lines, ['• a ×3', '• b']);
});

test('页面里消失的在售套餐视为售罄：没选中的只改状态，不记事件', async (t) => {
  const h = setup(t, { ...watched(), global: { on_start: 'silent' } });
  await h.ok([obs('a', 3), obs('b', 3)]);
  h.advance(MINUTE);
  await h.ok([obs('b', 3)]);
  assert.equal(h.store.getItem('s1::a')?.status, 'out_of_stock');
  assert.deepEqual(h.events.map((event) => event.message), ['售罄：a']);

  h.unwatch('b');
  assert.deepEqual(h.events.map((event) => event.message), ['售罄：a', '取消监控：b']);
  await h.ok([]);
  assert.equal(h.store.getItem('s1::b')?.status, 'out_of_stock', '没选中的套餐下架后同样标记为缺货');
  assert.equal(h.events.length, 2, '但不产生售罄事件');
});

test('数据源连续失败才告警，只告警一次，恢复后通知并复位', async (t) => {
  const h = setup(t);
  await h.fail('HTTP 403');
  await h.fail('HTTP 403');
  assert.equal(h.events.length, 0, '未到 error_after 不告警');
  assert.equal(h.store.getSource('s1').consecutiveErrors, 2);
  assert.equal(h.store.getSource('s1').status, 'error');
  await h.fail('HTTP 403');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]?.message.title, '监控异常 · S1');
  assert.deepEqual(h.sent[0]?.message.lines, ['连续 3 次检查失败', 'HTTP 403']);
  assert.equal(h.events[0]?.type, 'source_error');
  await h.fail('HTTP 403');
  await h.fail('HTTP 403');
  assert.equal(h.sent.length, 1, '恢复前不重复告警');
  await h.ok([obs('a', 0)]);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]?.message.title, '监控已恢复 · S1');
  assert.deepEqual(h.events.map((event) => event.type), ['source_error', 'source_recovered']);
  assert.equal(h.store.getSource('s1').consecutiveErrors, 0);
  assert.equal(h.store.getSource('s1').alertSent, false);
  assert.equal(h.store.getSource('s1').lastError, null);
});

test('on_error: false 时只记事件不发通知', async (t) => {
  const h = setup(t, { notify: { on_error: false } });
  for (let i = 0; i < 4; i += 1) await h.fail();
  assert.equal(h.sent.length, 0);
  assert.equal(h.events.length, 1);
});

test('状态入库后重建引擎不会重复通知', async (t) => {
  const h = setup(t, watched());
  await h.ok([obs('a', 3)]);
  const engine = h.engine();
  const source = sourceOf(makeConfig(watched()));
  h.advance(1000);
  await engine.applyResult(source, { ok: true, observations: [obs('a', 3)], latencyMs: 1, fetchedAt: START + 1000, finalUrl: source.url });
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.getItem('s1::a')?.lastSeenAt, START + 1000);
});

test('状态入库后重建引擎：勾选过的套餐保持监控，没勾选的仍然不通知', async (t) => {
  const h = setup(t);
  await h.ok([obs('a', 0), obs('b', 0)]);
  h.watch('a');
  const engine = h.engine();
  const source = sourceOf(makeConfig());
  h.advance(1000);
  await engine.applyResult(source, { ok: true, observations: [obs('a', 1), obs('b', 1)], latencyMs: 1, fetchedAt: START + 1000, finalUrl: source.url });
  assert.deepEqual(h.sent.map((entry) => entry.message.lines), [['a', '库存：1', '¥9.99']]);
});
