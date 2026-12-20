import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import type { NotificationSettingsView, SetupStatus, StatusSnapshot } from '../src/app.ts';
import type { EventRecord } from '../src/core/types.ts';
import { WebServer, type WebDeps } from '../src/web/server.ts';

const TOKEN = 's3cret';

function snapshot(): StatusSnapshot {
  return {
    generatedAt: 1,
    configError: null,
    settings: { interval: 60_000, on_start: 'notify', notifiers: ['telegram'] },
    summary: { monitored: 0, inStock: 1, outOfStock: 0, unknown: 0, sourcesOk: 1, sourcesError: 0 },
    sources: [],
    items: [],
  };
}

async function start(t: TestContext, token = TOKEN): Promise<{ base: string; deps: WebDeps }> {
  let listener: ((event: EventRecord) => void) | undefined;
  const events: EventRecord[] = [
    { id: 1, ts: 1, type: 'restock', sourceId: 's1', itemName: 'A', quantity: 2, message: '补货：A', notified: true, notifyError: null },
    { id: 2, ts: 2, type: 'sold_out', sourceId: 's1', itemName: 'A', quantity: null, message: '售罄：A', notified: false, notifyError: null },
  ];
  const calls: Array<[string[], boolean]> = [];
  const deps: WebDeps = {
    snapshot: () => snapshot(),
    eventsSince: (since) => events.filter((event) => event.id > since),
    subscribe: (handler) => {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    onStatus: () => () => {},
    trigger: () => true,
    hasSource: (id) => id === 's1',
    setMonitored: (keys, monitored) => {
      calls.push([keys, monitored]);
      return keys.length;
    },
    testNotify: async () => ({ ok: true }),
    host: '127.0.0.1',
    port: 0,
    token,
  };
  const server = new WebServer(deps);
  await server.listen();
  t.after(() => server.close());
  // 测试内部通过闭包触发一次事件推送
  (deps as WebDeps & { __emit?: (event: EventRecord) => void }).__emit = (event) => listener?.(event);
  (deps as WebDeps & { __calls?: Array<[string[], boolean]> }).__calls = calls;
  return { base: server.address, deps };
}

const auth = { authorization: `Bearer ${TOKEN}` };

const postJson = (base: string, path: string, body: unknown, headers: Record<string, string> = auth): Promise<Response> =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('WebServer：勾选监控接口批量设置，参数不对返回 400', async (t) => {
  const { base, deps } = await start(t);
  assert.equal((await postJson(base, '/api/items/monitor', { keys: ['s1::a'], monitored: true }, {})).status, 401, '未带 token');

  const ok = await postJson(base, '/api/items/monitor', { keys: ['s1::a', 's1::b'], monitored: true });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { updated: 2 });
  assert.deepEqual((deps as WebDeps & { __calls: Array<[string[], boolean]> }).__calls, [[['s1::a', 's1::b'], true]]);

  const none = await postJson(base, '/api/items/monitor', { keys: [], monitored: false });
  assert.deepEqual(await none.json(), { updated: 0 }, '空列表是合法的空操作');

  for (const bad of [
    { keys: 's1::a', monitored: true },
    { keys: ['s1::a'] },
    { keys: ['s1::a'], monitored: 'yes' },
    { keys: [1], monitored: true },
    { monitored: true },
  ]) {
    const res = await postJson(base, '/api/items/monitor', bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.match(String((await res.json() as { error?: unknown }).error), /keys/);
  }
  const broken = await fetch(`${base}/api/items/monitor`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(broken.status, 400, '不是合法 JSON');
});

test('WebServer：healthz 免鉴权，/api/* 需要 token', async (t) => {
  const { base } = await start(t);
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  assert.equal((await fetch(`${base}/api/status`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${base}/api/status?token=wrong`)).status, 401);
  assert.equal((await fetch(`${base}/api/status`, { headers: auth })).status, 200);
  assert.equal((await fetch(`${base}/api/status?token=${TOKEN}`)).status, 200, 'EventSource 只能用查询参数带 token');
  assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: `vpsmonitor_token=${TOKEN}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/status`, { headers: { 'x-auth-token': TOKEN } })).status, 200);
});

test('WebServer：手动检查与测试通知接口', async (t) => {
  const { base } = await start(t);
  const missing = await fetch(`${base}/api/sources/nope/check`, { method: 'POST', headers: auth });
  assert.equal(missing.status, 404);
  const triggered = await fetch(`${base}/api/sources/s1/check`, { method: 'POST', headers: auth });
  assert.equal(triggered.status, 202);
  assert.deepEqual(await triggered.json(), { started: true });
  const notify = await fetch(`${base}/api/notify/test`, { method: 'POST', headers: auth });
  assert.equal(notify.status, 200);
  assert.deepEqual(await notify.json(), { ok: true });
});

test('WebServer：SSE 先补发历史事件，再实时推送', async (t) => {
  const { base, deps } = await start(t);
  const res = await fetch(`${base}/api/events?token=${TOKEN}&since=0`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = res.body?.getReader();
  assert.ok(reader);
  t.after(() => reader.cancel());
  const decoder = new TextDecoder();

  const first = decoder.decode((await reader.read()).value);
  assert.match(first, /event: event\ndata: \{"id":1,/);
  assert.match(first, /"id":2,/);
  assert.match(first, /event: status/);

  (deps as WebDeps & { __emit: (event: EventRecord) => void }).__emit({
    id: 3, ts: 3, type: 'source_error', sourceId: 's1', itemName: null, quantity: null, message: '监控异常', notified: false, notifyError: null,
  });
  let got = '';
  for (let i = 0; i < 5 && !got.includes('"id":3'); i += 1) {
    const chunk = await reader.read();
    if (chunk.done) break;
    got += decoder.decode(chunk.value);
  }
  assert.match(got, /event: event\ndata: \{"id":3,/);

  const sinceOne = await fetch(`${base}/api/events?token=${TOKEN}&since=1`);
  const reader2 = sinceOne.body?.getReader();
  assert.ok(reader2);
  const text = decoder.decode((await reader2.read())?.value);
  assert.ok(!text.includes('"id":1,') && text.includes('"id":2,'), 'since 之后的才补发');
  await reader2.cancel();
});

test('WebServer：token 为空时不鉴权；构建产物存在时提供看板页面', async (t) => {
  const { base } = await start(t, '');
  assert.equal((await fetch(`${base}/api/status`)).status, 200);
  const ui = fileURLToPath(new URL('../dist/ui/index.html', import.meta.url));
  if (!existsSync(ui)) {
    t.skip('dist/ui 未构建，跳过静态页面检查');
    return;
  }
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /VPS 库存看板/);
  const script = await fetch(`${base}/app.js`);
  assert.equal(script.status, 200);
  assert.equal((await fetch(`${base}/server.js`)).status, 404, '服务端代码不应作为静态文件暴露');
});

test('WebServer：初始化与运行期接口按动态鉴权放行，并能改配置和通知设置', async (t) => {
  let status: SetupStatus = { tokenSource: null, authRequired: false, initialized: false };
  let configText = 'web:\n  token: ""\n';
  const saved: unknown[] = [];
  const drafts: unknown[] = [];
  let notifications: NotificationSettingsView = { telegram: null, source: 'none', webhooks: [] };

  const { base, deps } = await start(t, '');
  Object.assign(deps, {
    auth: {
      required: () => status.authRequired,
      verify: (provided: string | undefined) => provided === 'console-token',
    },
    setupStatus: () => status,
    setWebToken: (value: string) => {
      if (value.length < 4) throw new Error('令牌太短');
      status = { tokenSource: 'console', authRequired: true, initialized: status.initialized };
    },
    configPath: '/app/config/config.yaml',
    configText: () => configText,
    saveConfigText: (text: string) => {
      saved.push(text);
      configText = text;
      status = { ...status, initialized: true };
      return {} as never;
    },
    notificationSettings: () => notifications,
    saveNotificationSettings: (draft: unknown) => {
      drafts.push(draft);
      notifications = { ...notifications, telegram: { bot_token: '1:a', chat_id: '2' } };
      return notifications;
    },
  } satisfies Partial<WebDeps>);

  // 尚未设置令牌：公开接口免鉴权，业务接口也能访问（与老配置 token 为空一致）
  assert.deepEqual(await (await fetch(`${base}/api/setup/status`)).json(), status);
  assert.equal((await fetch(`${base}/api/status`)).status, 200);

  // 设置令牌后立即生效，旧请求没带令牌被拒
  const setToken = await fetch(`${base}/api/setup/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'console-token' }),
  });
  assert.equal(setToken.status, 200);
  assert.deepEqual(await setToken.json(), { token: 'console-token', status });
  assert.equal((await fetch(`${base}/api/setup/status`)).status, 200, '状态接口始终公开');
  assert.equal((await fetch(`${base}/api/status`)).status, 401);
  const auth = { authorization: 'Bearer console-token' };

  // 未完成初始化也能读配置（向导预填），写入后 initialized 变 true
  const before = await fetch(`${base}/api/config`, { headers: auth });
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), { path: '/app/config/config.yaml', text: configText });
  const put = await fetch(`${base}/api/config`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'web:\n  token: "x"\n' }),
  });
  assert.equal(put.status, 200);
  assert.equal(saved.length, 1);
  assert.equal((await put.json() as { status: SetupStatus }).status.initialized, true);

  // 通知设置：读取、保存、测试草稿
  const settings = await fetch(`${base}/api/settings/notifications`, { headers: auth });
  assert.deepEqual(await settings.json(), notifications);
  const putSettings = await fetch(`${base}/api/settings/notifications`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ bot_token: '1:a', chat_id: '2' }),
  });
  assert.equal(putSettings.status, 200);
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0], { bot_token: '1:a', chat_id: '2' });

  const test = await fetch(`${base}/api/notify/test`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ bot_token: '', chat_id: '' }),
  });
  assert.equal(test.status, 200);
});
