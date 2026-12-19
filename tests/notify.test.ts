import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotificationService, TelegramNotifier, WebhookNotifier } from '../src/notify/index.ts';
import type { Notifier, OutgoingMessage } from '../src/notify/types.ts';

type Call = { url: string; init: RequestInit };

function mockFetch(respond: (call: Call) => Response): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const message: OutgoingMessage = { title: '补货提醒 · S1', lines: ['A <b>&', '库存：2'], url: 'https://e.com/a', urlText: '立即购买' };

test('TelegramNotifier：HTML 转义、内联购买按钮、接口路径', async () => {
  const { fetchImpl, calls } = mockFetch(() => json(200, { ok: true, result: { message_id: 1 } }));
  const notifier = new TelegramNotifier({ botToken: '123:abc', chatId: '@chan' }, fetchImpl);
  assert.equal(notifier.name, 'telegram');
  await notifier.send(message);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, 'https://api.telegram.org/bot123:abc/sendMessage');
  const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
  assert.equal(body.text, '<b>补货提醒 · S1</b>\nA &lt;b&gt;&amp;\n库存：2');
  assert.equal(body.chat_id, '@chan');
  assert.equal(body.parse_mode, 'HTML');
  assert.equal(body.disable_web_page_preview, true);
  assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: '立即购买', url: 'https://e.com/a' }]] });
});

test('TelegramNotifier：非 2xx 抛出接口返回的描述；可选代理与自建 API', async () => {
  const { fetchImpl, calls } = mockFetch(() => json(400, { ok: false, description: 'Bad Request: chat not found' }));
  const notifier = new TelegramNotifier({ botToken: 't', chatId: '1', proxy: 'http://127.0.0.1:7890', apiRoot: 'https://tg.example.com' }, fetchImpl);
  await assert.rejects(notifier.send({ title: 'x', lines: [] }), /Telegram 400: Bad Request: chat not found/);
  assert.equal(calls[0]?.url, 'https://tg.example.com/bott/sendMessage');
  assert.ok(calls[0]?.init.dispatcher, '配置了代理应带 dispatcher');
});

test('WebhookNotifier：默认发 JSON，body 模板做 JSON 编码替换', async () => {
  const { fetchImpl, calls } = mockFetch(() => new Response(null, { status: 204 }));
  const plain = new WebhookNotifier({ url: 'https://e.com/hook', headers: { Authorization: 'Bearer x' } }, fetchImpl);
  await plain.send(message);
  const payload = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
  assert.deepEqual(payload, {
    title: '补货提醒 · S1', text: '补货提醒 · S1\nA <b>&\n库存：2', lines: ['A <b>&', '库存：2'], url: 'https://e.com/a', timestamp: payload.timestamp,
  });
  assert.equal((calls[0]?.init.headers as Record<string, string>)['content-type'], 'application/json');
  assert.equal((calls[0]?.init.headers as Record<string, string>)['authorization'], undefined);
  assert.equal((calls[0]?.init.headers as Record<string, string>)['Authorization'], 'Bearer x');

  const templated = new WebhookNotifier({ name: 'feishu', url: 'https://e.com/hook', body: '{"msg_type":"text","content":{"text":{{text}}},"url":{{url}}}' }, fetchImpl);
  await templated.send(message);
  assert.equal(calls[1]?.init.body, '{"msg_type":"text","content":{"text":"补货提醒 · S1\\nA <b>&\\n库存：2"},"url":"https://e.com/a"}');
  assert.equal(templated.name, 'feishu');

  const failing = new WebhookNotifier({ url: 'https://e.com/hook' }, mockFetch(() => json(500, {})).fetchImpl);
  await assert.rejects(failing.send(message), /Webhook webhook HTTP 500/);
});

test('NotificationService：未配置渠道、成功、失败重试、部分失败、限速间隔', async () => {
  const noSleep = async () => {};
  const empty = new NotificationService([], { sleep: noSleep });
  assert.equal(empty.configured, false);
  assert.deepEqual(await empty.broadcast(message), { ok: false, error: '未配置任何通知渠道' });

  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  let attempts = 0;
  const flaky: Notifier = { name: 'flaky', send: async () => { attempts += 1; if (attempts < 3) throw new Error('boom'); } };
  const dead: Notifier = { name: 'dead', send: async () => { throw new Error('no route'); } };
  const service = new NotificationService([flaky, dead], { retries: 2, sleep });
  assert.deepEqual(service.names, ['flaky', 'dead']);
  assert.deepEqual(await service.broadcast(message), { ok: true, error: 'dead: no route' }, '有渠道成功即算送达，但仍带出失败原因');
  assert.equal(attempts, 3);
  assert.deepEqual([...sleeps].sort((a, b) => a - b), [1000, 1000, 2000, 2000], '每个渠道按 1s / 2s 退避重试');

  sleeps.length = 0;
  const allDead = new NotificationService([dead], { retries: 1, sleep });
  assert.deepEqual(await allDead.broadcast(message), { ok: false, error: 'dead: no route' });
  assert.deepEqual(sleeps, [1000]);

  // 同一渠道相邻两条至少间隔 1.1s
  sleeps.length = 0;
  const sent: string[] = [];
  const ok: Notifier = { name: 'tg', send: async (m) => { sent.push(m.title); } };
  const paced = new NotificationService([ok], { sleep });
  await Promise.all([paced.broadcast(message), paced.broadcast({ title: 'second', lines: [] })]);
  assert.deepEqual(sent, ['补货提醒 · S1', 'second'], '同一渠道内串行');
  assert.ok(sleeps.some((ms) => ms > 1000 && ms <= 1100), `第二条消息前应等待约 1.1s，实际 ${sleeps.join(',')}`);
});
