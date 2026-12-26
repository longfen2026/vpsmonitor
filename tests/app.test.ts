import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { App } from '../src/app.ts';
import { rmDir } from './helpers.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询直到条件成立；超时抛错。时序类断言用它代替固定等待，机器负载高时也稳定。 */
async function until(condition: () => boolean, what: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`等待 ${timeoutMs}ms 后仍未成立：${what}`);
    await sleep(20);
  }
}

const page = (planA: number | null, planB = 0): string =>
  `<html><head><title>测试商店 - Demo</title></head><body>
    <div class="item"><span class="n">PLAN-A</span>${planA !== null ? `<span class="q">qty ${planA}</span>` : ''}</div>
    <div class="item"><span class="n">PLAN-B</span><span class="q">qty ${planB}</span></div>
  </body></html>`;

function yaml(stateDir: string, port: number, extraSource = ''): string {
  return `
web:
  enabled: false
global:
  interval: 60ms
  min_interval: 20ms
  host_gap: 10ms
  state_dir: ${stateDir}
  on_start: notify
notify:
  renotify_after: 0s
  error_after: 2
sources:
  - id: local
    name: 本地商店
    type: html
    url: http://127.0.0.1:${port}/
    expect: 测试商店
    items:
      selector: .item
      name: .n
      quantity: 'qty (\\d+)'
${extraSource}`;
}

test('App 端到端：本地页面 → 调度 → 勾选监控 → 状态机 → 事件 → 热重载', async (t: TestContext) => {
  let body = page(3);
  let status = 200;
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.statusCode = status;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'vpsmonitor-test-')).replace(/\\/g, '/');
  const configPath = path.join(dir, 'config.yaml');
  writeFileSync(configPath, yaml(dir, port));
  const app = new App({ configPath, env: {} });
  t.after(async () => {
    await app.stop();
    rmDir(dir);
  });
  await app.start();
  const events = () => app.store.recentEvents(50).reverse().map((event) => [event.type, event.notified] as const);
  const types = () => events().map(([type]) => type);
  const firstSource = () => app.snapshot().sources[0];

  await until(() => firstSource()?.status === 'ok' && app.snapshot().items.length === 2, '首轮检查完成');
  let snap = app.snapshot();
  assert.equal(snap.configError, null);
  assert.equal(snap.sources.length, 1);
  assert.equal(snap.sources[0]?.nextRunAt !== null, true);
  assert.deepEqual(snap.items.map((item) => [item.name, item.status, item.quantity, item.monitored, item.stale]), [
    ['PLAN-A', 'in_stock', 3, false, false],
    ['PLAN-B', 'out_of_stock', 0, false, false],
  ]);
  assert.equal(snap.summary.inStock, 1);
  assert.equal(snap.summary.monitored, 0);
  assert.equal(snap.sources[0]?.monitoredCount, 0);
  assert.deepEqual(snap.settings.notifiers, []);
  assert.deepEqual(events(), [], '默认什么都不监控：有货也只记录状态，不产生事件');

  // 勾选 PLAN-A；它此刻有货，不通知，等缺货后再补货才提醒
  const planA = snap.items.find((item) => item.name === 'PLAN-A')!;
  assert.equal(app.setMonitored([planA.key, 'local::nope'], true), 1);
  assert.equal(app.setMonitored([planA.key], true), 0, '重复勾选不算改动');
  assert.equal(snap.sources[0]?.vendor, '本地商店', '没写 vendor 时用整个名称');
  snap = app.snapshot();
  assert.equal(snap.summary.monitored, 1);
  assert.equal(snap.sources[0]?.monitoredCount, 1);
  assert.deepEqual(events(), [['monitor_changed', false]]);

  body = page(0);
  await until(() => app.snapshot().items[0]?.status === 'out_of_stock' && types().includes('sold_out'), '售罄被记录');
  assert.deepEqual(types(), ['monitor_changed', 'sold_out']);

  body = page(5);
  await until(() => app.snapshot().items[0]?.quantity === 5 && types().filter((type) => type === 'restock').length === 1, '补货被记录');
  assert.deepEqual(types(), ['monitor_changed', 'sold_out', 'restock'], '未配置通知渠道：事件照记，但标记未送达');
  assert.deepEqual(events().at(-1), ['restock', false]);

  status = 503;
  await until(() => (firstSource()?.consecutiveErrors ?? 0) >= 2 && types().includes('source_error'), '连续失败后告警', 6000);
  snap = app.snapshot();
  assert.equal(snap.sources[0]?.status, 'error');
  assert.equal(snap.sources[0]?.lastError, 'HTTP 503');
  assert.equal(snap.summary.sourcesError, 1);
  assert.equal(types().filter((type) => type === 'source_error').length, 1, '恢复前只告警一次');
  const badHits = hits;

  status = 200;
  body = page(0);
  await until(() => firstSource()?.status === 'ok' && types().includes('source_recovered'), '恢复');
  // 恢复时页面已是缺货，所以此前在售的 PLAN-A 被记为售罄
  assert.deepEqual(
    types().slice(types().indexOf('source_error')),
    ['source_error', 'source_recovered', 'sold_out'],
  );

  // 取消监控后，缺货 → 有货不再记事件
  const planB = app.snapshot().items.find((item) => item.name === 'PLAN-B')!;
  assert.equal(app.setMonitored([planB.key], true), 1);
  assert.equal(app.setMonitored([planB.key], false), 1);
  const quietFrom = events().length;
  body = page(0, 7);
  let hitNow = hits;
  await until(() => app.snapshot().items[1]?.quantity === 7 && hits >= hitNow + 6, 'PLAN-B 有货后再轮询几轮');
  assert.equal(events().length, quietFrom, '取消监控后 PLAN-B 缺货 → 有货不记事件');
  assert.equal(app.snapshot().summary.monitored, 1, '只剩 PLAN-A 在监控');

  // 取消全部监控：数据源暂停轮询，不再发请求，页面变化也不记事件
  assert.equal(app.setMonitored([planA.key], false), 1);
  await until(() => app.snapshot().sources[0]?.polling === false, '没有监控项后暂停轮询');
  assert.equal(app.snapshot().summary.monitored, 0);
  await sleep(150);
  hitNow = hits;
  body = page(3, 3);
  await sleep(300);
  assert.equal(hits, hitNow, '暂停轮询后不再发请求');

  // 重新勾选：立即抓一次，状态跟上后恢复轮询（PLAN-A 缺货 → 有货记为补货）
  const restocks = () => types().filter((type) => type === 'restock');
  assert.equal(app.setMonitored([planA.key], true), 1);
  await until(() => app.snapshot().sources[0]?.polling === true, '勾选后恢复轮询');
  await until(() => app.snapshot().items[0]?.status === 'in_stock' && restocks().length === 2, '勾选后立即检查并记补货');
  assert.equal(app.snapshot().items[0]?.quantity, 3);

  // 选中时已经有货的套餐不通知：只记一条“开始监控”，之后缺货、补货才提醒
  assert.equal(app.setMonitored([planB.key], true), 1, 'PLAN-B 此刻有货');
  hitNow = hits;
  await until(() => hits >= hitNow + 6, '选中时已经有货，再轮询几轮');
  assert.equal(restocks().length, 2, '选中时有货：不通知，也不记补货');
  assert.equal(app.setMonitored([planB.key], false), 1);
  body = page(0, 7);
  await until(() => app.snapshot().items[0]?.status === 'out_of_stock' && types().filter((type) => type === 'sold_out').length === 3, '缺货被记录');
  body = page(4, 7);
  await until(() => restocks().length === 3, '补货被记录');

  // 热重载：新增一个数据源
  writeFileSync(
    configPath,
    yaml(dir, port, `  - id: second\n    name: 第二个商店\n    type: html\n    url: http://127.0.0.1:${port}/other\n    expect: 测试商店\n    items: { selector: .item, name: .n, quantity: 'qty (\\d+)' }\n`),
  );
  await until(
    () => app.snapshot().sources.length === 2 && app.snapshot().sources[1]?.status === 'ok',
    '新增数据源生效并完成首轮检查',
  );
  snap = app.snapshot();
  assert.equal(snap.configError, null);
  assert.deepEqual(snap.sources.map((source) => source.id), ['local', 'second']);
  assert.deepEqual(snap.sources.map((source) => source.vendor), ['本地商店', '第二个商店']);
  assert.deepEqual(snap.items.filter((item) => item.sourceId === 'second').map((item) => item.name), ['PLAN-A', 'PLAN-B']);
  assert.equal(app.snapshot().summary.monitored, 1, '新数据源的套餐默认不监控');

  // 非法配置：沿用上一份有效配置并上报错误
  writeFileSync(configPath, 'sources: [ { id: "broken" ');
  await until(() => app.snapshot().configError !== null, '配置错误被上报');
  snap = app.snapshot();
  assert.equal(snap.sources.length, 2, '非法配置不应影响正在运行的数据源');
  assert.ok(hits > badHits + 4, `应有持续轮询，实际请求 ${hits} 次`);

  await app.stop();
  // 停止瞬间已在途的请求可能在服务端稍后才落地，先等它落下，再确认请求数不再增长
  await sleep(150);
  const hitsAfterStop = hits;
  await sleep(300);
  assert.equal(hits, hitsAfterStop, 'stop 后不再轮询');
  await app.stop();
});

test('App：在看板里改轮询间隔并保存，下一次检查立即按新间隔排定', async (t: TestContext) => {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page(0));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), 'vpsmonitor-test-')).replace(/\\/g, '/');
  const configPath = path.join(dir, 'config.yaml');
  const configWith = (interval: string) => yaml(dir, port).replace('interval: 60ms', `interval: ${interval}`);
  writeFileSync(configPath, configWith('60ms'));
  const app = new App({ configPath, env: {} });
  t.after(async () => {
    await app.stop();
    rmDir(dir);
  });
  await app.start();
  await until(() => app.snapshot().sources[0]?.status === 'ok', '首轮检查完成');
  // 勾选一个套餐，这个源才会持续抓取（没有监控项的源查过一次后就暂停，不再发请求）
  const planA = app.snapshot().items[0]!;
  assert.equal(app.setMonitored([planA.key], true), 1);
  const waiting = () => app.snapshot().sources[0]?.running === false;
  await until(() => hits >= 2 && waiting(), '勾选后的立即检查完成');

  // 调长：下一轮从上一次检查结束的时刻起按新间隔算，不再是原来的时间点
  const seen = hits;
  app.saveConfigText(configWith('400ms'));
  let snap = app.snapshot();
  assert.equal(snap.settings.interval, 400);
  const wait = snap.sources[0]!.nextRunAt! - snap.generatedAt;
  assert.ok(wait > 300, `改长后应等约 400ms 再查，实际只等 ${wait}ms`);
  assert.equal(hits, seen, '改间隔本身不发请求');

  // 等这一轮（按 400ms 的节奏）跑完、循环回到等待状态
  await until(() => hits >= seen + 1 && waiting(), '按新节奏跑完下一轮');
  const seenAgain = hits;
  app.saveConfigText(configWith('20ms'));
  snap = app.snapshot();
  assert.equal(snap.settings.interval, 20);
  assert.ok(snap.sources[0]!.nextRunAt! - snap.generatedAt <= 25, '改短后下一轮马上就到，不用等完原来的 400ms');
  assert.equal(hits, seenAgain, '改间隔本身不发请求');
  await until(() => hits >= seenAgain + 3, '之后按新间隔高频检查', 500);
});
