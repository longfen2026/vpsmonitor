import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHtmlItems } from '../src/core/checkers/html.ts';
import { ConfigLoader, ConfigWriteError, expandEnv, loadConfigFile } from '../src/config/loader.ts';
import { ConfigError, DEFAULT_USER_AGENT, parseConfig, parseDuration, vendorOf } from '../src/config/schema.ts';
import { fixture, makeConfig, tempDir } from './helpers.ts';

test('vendorOf：优先 vendor，否则取 “厂商 · 分组” 的厂商部分', () => {
  assert.equal(vendorOf({ name: 'PoloCloud · 独立服务器' }), 'PoloCloud');
  assert.equal(vendorOf({ name: 'VPS.SOY · 深港IX', vendor: '大豆' }), '大豆');
  assert.equal(vendorOf({ name: '本地商店' }), '本地商店');
  assert.equal(vendorOf({ name: 'a · b · c' }), 'a');
});

test('parseDuration 支持单位与纯数字', () => {
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('30s'), 30_000);
  assert.equal(parseDuration('5m'), 300_000);
  assert.equal(parseDuration('1h'), 3_600_000);
  assert.equal(parseDuration(' 2.5m '), 150_000);
  assert.equal(parseDuration(45), 45_000);
  assert.equal(parseDuration('0s'), 0);
  assert.throws(() => parseDuration('soon'), /无法解析时间间隔/);
  assert.throws(() => parseDuration(-1), /不合法/);
});

test('parseConfig 填充全部默认值', () => {
  const config = parseConfig({ sources: [{ id: 'a', name: 'A', type: 'html', url: 'https://e.com', items: { selector: '.x', name: '.n' } }] });
  assert.equal(config.global.interval, 60_000);
  assert.equal(config.global.min_interval, 10_000);
  assert.equal(config.global.timeout, 15_000);
  assert.equal(config.global.concurrency, 3);
  assert.equal(config.global.host_gap, 2_000);
  assert.equal(config.global.state_dir, './data');
  assert.equal(config.global.on_start, 'notify');
  assert.equal(config.global.user_agent, DEFAULT_USER_AGENT);
  assert.deepEqual(config.notify, { min_stock: 1, renotify_after: 1_800_000, on_sold_out: false, on_error: true, error_after: 3 });
  assert.deepEqual(config.notifications, { webhook: [] });
  assert.deepEqual(config.web, { enabled: true, host: '0.0.0.0', port: 8080, token: '' });
  assert.equal(config.sources[0]?.method, 'GET');
});

test('state_dir：配置里写了以配置为准，没写用环境变量 VPSMONITOR_STATE_DIR，再没有才是 ./data', (t) => {
  const raw = { sources: [{ id: 'a', name: 'A', type: 'html', url: 'https://e.com', items: { selector: '.x', name: '.n' } }] };
  assert.equal(parseConfig(raw, {}).global.state_dir, './data');
  assert.equal(parseConfig(raw, { VPSMONITOR_STATE_DIR: '  ' }).global.state_dir, './data', '环境变量只有空白时视为没设置');
  assert.equal(parseConfig(raw, { VPSMONITOR_STATE_DIR: '/data' }).global.state_dir, '/data');
  assert.equal(parseConfig({ ...raw, global: { state_dir: '/elsewhere' } }, { VPSMONITOR_STATE_DIR: '/data' }).global.state_dir, '/elsewhere');

  // 从文件加载时同样生效：镜像里映射进来的自定义配置不写 state_dir，状态库也会落到 /data
  const dir = tempDir(t);
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, 'sources:\n  - id: a\n    name: A\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n');
  assert.equal(loadConfigFile(file, { VPSMONITOR_STATE_DIR: '/data' }).global.state_dir, '/data');
  assert.equal(loadConfigFile(file, {}).global.state_dir, './data');
});

test('parseConfig：间隔过短、id 重复、正则非法、缺字段都给出可读错误', () => {
  const source = { id: 'a', name: 'A', type: 'html', url: 'https://e.com', items: { selector: '.x', name: '.n' } };
  assert.throws(() => parseConfig({ sources: [{ ...source, interval: '5s' }] }), /不能小于 global.min_interval/);
  assert.equal(parseConfig({ sources: [{ ...source, interval: '10s' }] }).sources[0]?.interval, 10_000, '等于下限是允许的');
  assert.throws(() => parseConfig({ sources: [source, source] }), /id 重复: a/);
  assert.throws(() => parseConfig({ sources: [{ ...source, expect: '(' }] }), /合法的正则/);
  assert.throws(() => parseConfig({ sources: [{ ...source, url: 'ftp://e.com' }] }), /url/);
  assert.throws(() => parseConfig({ sources: [{ ...source, id: ' bad id ' }] }), /id/);
  assert.throws(() => parseConfig({ sources: [] }), /sources/);
  assert.throws(() => parseConfig([]), /YAML 对象/);
});

test('Telegram：都留空不启用，只填一个报错', () => {
  const base = { sources: [{ id: 'a', name: 'A', type: 'html', url: 'https://e.com', items: { selector: '.x', name: '.n' } }] };
  assert.deepEqual(parseConfig({ ...base, notifications: { telegram: { bot_token: '', chat_id: '', proxy: '' } } }).notifications, { webhook: [] });
  assert.throws(() => parseConfig({ ...base, notifications: { telegram: { bot_token: '123:abc' } } }), /同时配置 bot_token 和 chat_id/);
  const enabled = parseConfig({ ...base, notifications: { telegram: { bot_token: '123:abc', chat_id: '@me' } } });
  assert.deepEqual(enabled.notifications.telegram, { bot_token: '123:abc', chat_id: '@me' });
});

test('expandEnv 展开 ${VAR} 与 ${VAR:-默认值}，缺失时列出变量名', () => {
  const env = { TOKEN: 't1', EMPTY: '' };
  assert.deepEqual(expandEnv({ a: '${TOKEN}', b: '${MISSING:-x y}', c: 'prefix ${TOKEN} suffix', d: 5, e: ['${TOKEN}'] }, env), {
    a: 't1', b: 'x y', c: 'prefix t1 suffix', d: 5, e: ['t1'],
  });
  assert.equal(expandEnv({ a: '${EMPTY:-fallback}' }, env).a, 'fallback', '空字符串视为未设置，使用默认值');
  assert.throws(() => expandEnv({ a: '${A}', b: '${B}' }, {}), /缺少环境变量: A, B/);
  assert.throws(() => expandEnv({ a: '${A}' }, {}), ConfigError);
});

test('loadConfigFile：YAML 锚点与合并键、环境变量、错误提示', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.yaml');
  writeFileSync(
    file,
    [
      'notifications:',
      '  telegram:',
      '    bot_token: ${BOT_TOKEN}',
      '    chat_id: ${CHAT_ID}',
      'x-site: &site',
      '  type: html',
      '  items: &items',
      '    selector: ".item"',
      "    name: '.n'",
      "    quantity: '(\\d+)'",
      'web:',
      '  enabled: false',
      'sources:',
      '  - id: a',
      '    name: A',
      '    url: https://e.com/a',
      '    <<: *site',
      '  - id: b',
      '    name: B',
      '    type: html',
      '    url: https://e.com/b',
      '    interval: 2m',
      '    items: *items',
      '',
    ].join('\n'),
  );
  assert.throws(() => loadConfigFile(file, {}), /缺少环境变量: BOT_TOKEN, CHAT_ID/);
  const config = loadConfigFile(file, { BOT_TOKEN: 'tok', CHAT_ID: '42' });
  assert.equal(config.notifications.telegram?.bot_token, 'tok');
  assert.equal(config.sources.length, 2);
  assert.deepEqual(
    config.sources.map((source) => [source.id, source.type, source.interval]),
    [['a', 'html', undefined], ['b', 'html', 120_000]],
    '没写 interval 的源留空，运行时用 global.interval',
  );
  assert.deepEqual(config.sources[0]?.items, { selector: '.item', name: '.n', quantity: '(\\d+)' });

  writeFileSync(file, 'sources: [ { id: "a" ');
  assert.throws(() => loadConfigFile(file, {}), /不是合法的 YAML/);
  writeFileSync(file, 'sources: []\n');
  assert.throws(() => loadConfigFile(file, {}), /配置校验失败[\s\S]*sources/);
  assert.throws(() => loadConfigFile(path.join(dir, 'nope.yaml'), {}), /找不到配置文件 .*VPSMONITOR_CONFIG.*镜像内置的默认配置/);
});

test('loadConfigFile：几十个数据源共用锚点时不应触发别名数量上限', (t) => {
  // 每个数据源用掉 2 个别名（合并键 + items），几十个就超过 yaml 库默认的 100；上限放宽到能容纳几百个数据源
  const dir = tempDir(t);
  const file = path.join(dir, 'config.yaml');
  const sources = Array.from({ length: 60 }, (_, i) => `  - id: s${i}\n    name: S${i}\n    url: https://e.com/${i}\n    <<: *base`).join('\n');
  writeFileSync(
    file,
    [
      'web:',
      '  enabled: false',
      'x-base: &base',
      '  type: html',
      '  items: &items',
      '    selector: ".item"',
      "    name: '.n'",
      'sources:',
      sources,
      '',
    ].join('\n'),
  );
  const config = loadConfigFile(file, {});
  assert.equal(config.sources.length, 60);
  assert.deepEqual(config.sources[59]?.items, { selector: '.item', name: '.n' });
});

test('ConfigLoader：reload 与 watch', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, 'web:\n  enabled: false\nsources:\n  - id: a\n    name: A\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n');
  const loader = new ConfigLoader(file, {});
  assert.equal(loader.current.sources.length, 1);
  writeFileSync(file, 'web:\n  enabled: false\nsources:\n  - id: a\n    name: A2\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n');
  assert.equal(loader.reload().sources[0]?.name, 'A2');

  const changes: string[] = [];
  const errors: string[] = [];
  const unwatch = loader.watch({
    onChange: (config) => changes.push(`change:${config.sources[0]?.name}`),
    onError: (err) => errors.push(err.message),
  });
  t.after(unwatch);
  writeFileSync(file, 'sources: [ { id: "a" ');
  await new Promise((resolve) => setTimeout(resolve, 600));
  writeFileSync(file, 'web:\n  enabled: false\nsources:\n  - id: a\n    name: A3\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(changes, ['change:A3']);
  assert.equal(errors.length, 1, '非法配置应通过 onError 上报');
  assert.match(errors[0] ?? '', /不是合法的 YAML/);
  assert.equal(loader.current.sources[0]?.name, 'A3', '非法配置不覆盖当前配置，合法配置生效');

  // 编辑器式的保存（先写临时文件，再改名覆盖）同样触发重载，之后继续原地修改也仍然有效
  const content = (name: string): string =>
    `web:\n  enabled: false\nsources:\n  - id: a\n    name: ${name}\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n`;
  const tmp = path.join(dir, 'config.yaml.tmp');
  writeFileSync(tmp, content('A4'));
  renameSync(tmp, file);
  await new Promise((resolve) => setTimeout(resolve, 600));
  writeFileSync(file, content('A5'));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(changes, ['change:A3', 'change:A4', 'change:A5']);
  assert.equal(errors.length, 1, '替换文件不算错误');
});

test('ConfigLoader：saveConfigText 校验后原子写入，非法内容不覆盖原文件', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.yaml');
  const original = 'web:\n  enabled: false\nsources:\n  - id: a\n    name: A\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n';
  writeFileSync(file, original);
  const loader = new ConfigLoader(file, {});

  const next = 'web:\n  enabled: false\nsources:\n  - id: b\n    name: B\n    type: html\n    url: https://e.com\n    items: { selector: ".i", name: ".n" }\n';
  assert.equal(loader.saveConfigText(next).sources[0]?.id, 'b');
  assert.equal(readFileSync(file, 'utf8'), next, '原样写入');
  assert.equal(loader.current.sources[0]?.id, 'b', '保存后当前配置同步更新');
  assert.deepEqual(loader.reload().sources.map((source) => source.id), ['b']);
  assert.deepEqual(readdirSync(dir), ['config.yaml'], '不留临时文件');

  assert.throws(() => loader.saveConfigText('sources: [ { id: "a" '), /不是合法的 YAML/);
  assert.throws(() => loader.saveConfigText('sources: []\n'), /配置校验失败/);
  assert.equal(readFileSync(file, 'utf8'), next, '校验失败不落盘');
  assert.equal(loader.current.sources.length, 1);

  // 写入失败（只读挂载、权限不足）单独归类，看板据此返回 500 而不是 400
  rmSync(file);
  mkdirSync(file);
  assert.throws(
    () => loader.saveConfigText(next),
    (err: unknown) => err instanceof ConfigWriteError && new RegExp(`保存 .*config\\.yaml 失败`).test(err.message),
  );
  assert.equal(loader.current.sources.length, 1, '写入失败不影响当前配置');
});

test('仓库默认配置：两家商店的全部分组都在，默认没有任何预选规则', () => {
  const config = loadConfigFile(fileURLToPath(new URL('../config/config.yaml', import.meta.url)), {});
  assert.equal(config.sources.length, 34, 'VPS.SOY 7 个商品组 + PoloCloud 27 个分组');
  assert.equal(config.web.port, 8080);
  assert.equal(config.notifications.telegram, undefined, '未设置环境变量时 Telegram 不启用');
  assert.ok(config.global.timeout >= 30_000, '国内访问 PoloCloud 较慢，超时不应低于 30s');
  assert.equal(config.sources.some((source) => source.watch), false, '默认所有套餐都不监控，靠看板勾选');
  assert.deepEqual([...new Set(config.sources.map((source) => source.vendor))], ['VPS.SOY', 'PoloCloud']);

  let total = 0;
  for (const source of config.sources) {
    if (source.type !== 'html') throw new Error(`${source.id} 应为 html 类型`);
    assert.ok(source.expect, `${source.id} 应配置 expect 做健全性检查`);
    const url = new URL(source.url);
    const file = url.searchParams.has('gid')
      ? `vpssoy/f1g${url.searchParams.get('gid')}.html`
      : `polocloud/${url.searchParams.get('rp')?.split('/').pop()}.html`;
    const items = parseHtmlItems(fixture(...file.split('/')), source, source.url);
    assert.ok(items.length > 0, `${source.id} 应至少解析出一个监控项`);
    total += items.length;
    const numbered = items.filter((item) => item.quantity !== null).length;
    if (numbered > 0) {
      // 有库存数字的分组不写 interval，跟随 global.interval：在看板里改默认间隔就能调它们的频率
      assert.equal(source.interval, undefined, `${source.id} 有库存数字，应跟随 global.interval`);
    } else {
      assert.equal(source.interval, 300_000, `${source.id} 没有库存数字，应降到 5 分钟一次`);
    }
  }
  assert.equal(total, 202, '样本页面里的套餐总数变了的话，重新抓取样本并更新这个数字');
  assert.equal(
    config.sources.filter((source) => source.interval === undefined).length,
    21,
    'VPS.SOY 7 个 + PoloCloud 14 个分组跟随 global.interval，其余 13 个自己写了 5m',
  );
});
