import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Config, Source } from '../src/config/schema.ts';
import { buildRestockMessage, classify, Engine, itemKey } from '../src/core/engine.ts';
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

function setup(t: TestContext, patch: Record<string, unknown> = {}) {
  const { store } = tempStore(t);
  const sent: Array<{ message: OutgoingMessage; source: Source }> = [];
  const events: EventRecord[] = [];
  let now = START;
  let config = makeConfig(patch);
  let sendResult: SendResult = { ok: true };
  const engine = new Engine({
    store,
    getConfig: () => config,
    send: async (message, source) => {
      sent.push({ message, source });
      return typeof sendResult === 'function' ? sendResult(message) : sendResult;
    },
    emit: (event) => events.push(event),
    now: () => now,
  });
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
    engine: () => new Engine({
      store,
      getConfig: () => config,
      send: async (message, source) => {
        sent.push({ message, source });
        return typeof sendResult === 'function' ? sendResult(message) : sendResult;
      },
      emit: (event) => events.push(event),
      now: () => now,
    }),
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

test('首次启动：有货的套餐发“当前有货”，缺货和未知的不发', async (t) => {
  const h = setup(t);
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

test('on_start: silent 时首次只记录基线，之后的补货才通知', async (t) => {
  const h = setup(t, { global: { on_start: 'silent' } });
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
  const h = setup(t, { global: { on_start: 'silent' } });
  await h.ok([obs('a', 3)]);
  await h.ok([obs('a', 0)]);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.events.map((event) => [event.type, event.message]), [['sold_out', '售罄：a']]);
  assert.equal(h.store.getItem('s1::a')?.changedAt, START);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 1, '再次有货是补货');
  h.setConfig(makeConfig({ global: { on_start: 'silent' }, notify: { on_sold_out: true } }));
  await h.ok([obs('a', 0)]);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1]?.message.title, '已售罄 · S1');
});

test('持续有货按 renotify_after 重复提醒，0 表示不重复', async (t) => {
  const h = setup(t);
  await h.ok([obs('a', 3)]);
  h.advance(29 * MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 1, '未到间隔不重复');
  h.advance(2 * MINUTE);
  await h.ok([obs('a', 3)]);
  assert.equal(h.sent.length, 2, '超过 30 分钟再次提醒');
  assert.equal(h.store.getItem('s1::a')?.lastNotifiedAt, START + 31 * MINUTE);

  const quiet = setup(t, { notify: { renotify_after: '0s' } });
  await quiet.ok([obs('a', 3)]);
  quiet.advance(5 * 60 * MINUTE);
  await quiet.ok([obs('a', 3)]);
  assert.equal(quiet.sent.length, 1);
});

test('通知发送失败：记一次失败事件，下一轮补发成功后不再重复记', async (t) => {
  const h = setup(t);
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
  const h = setup(t);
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

test('页面里消失的在售套餐视为售罄', async (t) => {
  const h = setup(t, { global: { on_start: 'silent' } });
  await h.ok([obs('a', 3), obs('b', 3)]);
  h.advance(MINUTE);
  await h.ok([obs('b', 3)]);
  assert.equal(h.store.getItem('s1::a')?.status, 'out_of_stock');
  assert.deepEqual(h.events.map((event) => event.message), ['售罄：a']);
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
  const h = setup(t);
  await h.ok([obs('a', 3)]);
  const engine = h.engine();
  const source = sourceOf(makeConfig());
  h.advance(1000);
  await engine.applyResult(source, { ok: true, observations: [obs('a', 3)], latencyMs: 1, fetchedAt: START + 1000, finalUrl: source.url });
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.getItem('s1::a')?.lastSeenAt, START + 1000);
});
