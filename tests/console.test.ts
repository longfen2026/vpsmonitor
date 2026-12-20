import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { App } from '../src/app.ts';
import { ConfigError } from '../src/config/schema.ts';
import { rmDir } from './helpers.ts';

interface ConfigOptions {
  token?: string;
  telegram?: boolean;
  webhooks?: boolean;
  extraSources?: string;
}

/** 一份可以反复生成的最小配置；web 关掉，测试里不真的监听端口。 */
function configYaml(stateDir: string, opts: ConfigOptions = {}): string {
  const lines = ['web:', '  enabled: false'];
  if (opts.token) lines.push(`  token: ${opts.token}`);
  if (opts.telegram || opts.webhooks) {
    lines.push('notifications:');
    if (opts.telegram) {
      lines.push('  telegram:', "    bot_token: '1:yaml'", "    chat_id: '@yaml'");
    }
    if (opts.webhooks) {
      lines.push('  webhook:', '    - name: bark', '      url: https://e.com/hook', '    - url: https://e.com/hook2');
    }
  }
  lines.push(
    'global:',
    `  state_dir: ${stateDir}`,
    'sources:',
    '  - id: s1',
    '    name: 商店 · 分组',
    '    type: html',
    '    url: https://e.com/a',
    '    items: { selector: ".item", name: ".n" }',
  );
  if (opts.extraSources) lines.push(opts.extraSources);
  return `${lines.join('\n')}\n`;
}

/**
 * 临时目录 + 配置文件；open() 每次新建一个 App（同一个状态库），用来验证重启后设置还在。
 * 返回的 app 不会真的 start()：调度和看板都不需要，测的是初始化 / 设置相关的方法。
 */
function setup(t: TestContext): { dir: string; configPath: string; open: (text?: string) => App } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vpsmonitor-test-')).replace(/\\/g, '/');
  const configPath = path.join(dir, 'config.yaml');
  writeFileSync(configPath, configYaml(dir));
  const apps: App[] = [];
  t.after(async () => {
    for (const app of apps) await app.stop();
    rmDir(dir);
  });
  return {
    dir,
    configPath,
    open: (text) => {
      if (text !== undefined) writeFileSync(configPath, text);
      const app = new App({ configPath, env: {} });
      apps.push(app);
      return app;
    },
  };
}

test('App：初始化状态与令牌，设置后立即生效且重启后仍然记得', async (t) => {
  const { open } = setup(t);
  const app = open();
  assert.deepEqual(app.setupStatus(), { tokenSource: null, authRequired: false, initialized: false });
  assert.equal(app.webAuth.required(), false);
  assert.equal(app.webAuth.verify(undefined), true, '没有令牌时谁都能访问');

  assert.throws(() => app.setWebToken('abc'), (err: unknown) => err instanceof ConfigError && /至少 4 位/.test(err.message));
  assert.throws(() => app.setWebToken('ab cd'), /不能包含空白/);
  app.setWebToken('console-token');

  assert.deepEqual(app.setupStatus(), { tokenSource: 'console', authRequired: true, initialized: false });
  assert.equal(app.webAuth.required(), true);
  assert.equal(app.webAuth.verify('console-token'), true);
  assert.equal(app.webAuth.verify('console-toke'), false);
  assert.equal(app.webAuth.verify(undefined), false);
  assert.ok(!app.store.getMeta('web_token_hash')?.includes('console-token'), '状态库里不存明文');
  assert.throws(() => app.setWebToken('another-token'), /已经设置过了/);

  await app.stop();
  const reopened = open();
  assert.deepEqual(reopened.setupStatus(), { tokenSource: 'console', authRequired: true, initialized: false });
  assert.equal(reopened.webAuth.verify('console-token'), true);
});

const fromYaml = 'from-yaml-token';

test('App：config.yaml 里已有 web.token 的既有部署直接算已初始化', async (t) => {
  const { dir, open } = setup(t);
  const app = open(configYaml(dir, { token: fromYaml }));
  assert.deepEqual(app.setupStatus(), { tokenSource: 'config', authRequired: true, initialized: true });
  assert.equal(app.webAuth.verify(fromYaml), true);
  assert.equal(app.webAuth.verify('from-yam'), false);
  assert.throws(() => app.setWebToken('console-token'), /已经设置过了/);
});

test('App：在看板里导入配置，校验通过后立即生效并完成初始化', async (t) => {
  const { dir, configPath, open } = setup(t);
  const app = open();
  const next = configYaml(dir, {
    extraSources: '  - id: s2\n    name: 另一家\n    type: html\n    url: https://e.com/b\n    items: { selector: ".item", name: ".n" }',
  });

  const config = app.saveConfigText(next);
  assert.equal(config.sources.length, 2);
  assert.equal(readFileSync(configPath, 'utf8'), next, '原样写回 config.yaml');
  assert.equal(app.config.sources.length, 2, '不用等文件监听就生效');
  assert.equal(app.loader.current.sources.length, 2);
  assert.deepEqual(app.setupStatus(), { tokenSource: null, authRequired: false, initialized: true });
  assert.deepEqual(app.snapshot().sources.map((source) => source.name), ['商店 · 分组', '另一家']);

  // 非法内容：报错，文件和运行中的配置都不变
  assert.throws(
    () => app.saveConfigText('sources: [ { id: "a" '),
    (err: unknown) => err instanceof ConfigError && /不是合法的 YAML/.test(err.message),
  );
  assert.equal(readFileSync(configPath, 'utf8'), next);
  assert.equal(app.config.sources.length, 2);
  assert.equal(app.setupStatus().initialized, true, '导入失败不影响初始化状态');
});

test('App：通知设置在看板里覆盖 config.yaml，可关闭，也可用草稿试发', async (t) => {
  const { dir, open } = setup(t);
  const app = open(configYaml(dir, { telegram: true, webhooks: true }));
  assert.deepEqual(app.notificationSettings(), {
    telegram: { bot_token: '1:yaml', chat_id: '@yaml' },
    source: 'config',
    webhooks: [
      { name: 'bark', url: 'https://e.com/hook' },
      { name: 'webhook #2', url: 'https://e.com/hook2' },
    ],
  });
  assert.deepEqual(app.snapshot().settings.notifiers, ['telegram', 'bark', 'webhook']);

  const saved = app.saveNotificationSettings({ bot_token: ' 2:console ', chat_id: ' 42 ' });
  assert.equal(saved.source, 'console');
  assert.deepEqual(saved.telegram, { bot_token: '2:console', chat_id: '42' });
  assert.deepEqual(app.snapshot().settings.notifiers, ['telegram', 'bark', 'webhook'], '换了账号还是同一个渠道');
  assert.equal(app.config.notifications.telegram?.bot_token, '1:yaml', '不改 config.yaml');

  // 两个字段留空 = 在看板里关掉 Telegram，即使 config.yaml 里还留着
  assert.deepEqual(app.saveNotificationSettings({ bot_token: '', chat_id: '' }), {
    telegram: null,
    source: 'console',
    webhooks: [
      { name: 'bark', url: 'https://e.com/hook' },
      { name: 'webhook #2', url: 'https://e.com/hook2' },
    ],
  });
  assert.deepEqual(app.snapshot().settings.notifiers, ['bark', 'webhook']);

  assert.throws(() => app.saveNotificationSettings({ bot_token: '1:x' }), /同时填写 Bot Token 和 Chat ID/);
  assert.throws(() => app.saveNotificationSettings({ bot_token: '1:x', chat_id: '2', proxy: 'ftp://p' }), /http/);

  await app.stop();
  const reopened = open();
  assert.equal(reopened.notificationSettings().source, 'console');
  assert.equal(reopened.notificationSettings().telegram, null, '重启后仍然是关掉的状态');
});

test('App：测试通知按草稿试发，不落库', async (t) => {
  const { open } = setup(t);
  const received: Array<{ url: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      received.push({ url: req.url ?? '', body });
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const app = open();
  assert.deepEqual(await app.testNotify(), { ok: false, error: '未配置任何通知渠道' });
  await assert.rejects(app.testNotify({ bot_token: '1:x' }), /同时填写 Bot Token 和 Chat ID/);

  // 草稿里的 api_root 指向本地假接口，验证真的发出去了
  const outcome = await app.testNotify({ bot_token: '1:draft', chat_id: '99', api_root: `http://127.0.0.1:${port}` });
  assert.deepEqual(outcome, { ok: true });
  assert.equal(received.length, 1);
  assert.equal(received[0]?.url, '/bot1:draft/sendMessage');
  const payload = JSON.parse(received[0]?.body ?? '{}') as { chat_id?: string; text?: string };
  assert.equal(payload.chat_id, '99');
  assert.match(payload.text ?? '', /vpsmonitor 测试通知/);
  assert.deepEqual(app.notificationSettings(), { telegram: null, source: 'none', webhooks: [] }, '草稿不落库');
  assert.deepEqual(app.snapshot().settings.notifiers, []);
});
