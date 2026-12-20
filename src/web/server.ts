import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { NotificationSettingsView, SetupStatus, StatusSnapshot } from '../app.ts';
import { ConfigWriteError } from '../config/loader.ts';
import { ConfigError, type Config } from '../config/schema.ts';
import type { EventRecord } from '../core/types.ts';
import { log } from '../log.ts';
import type { SendOutcome } from '../notify/types.ts';
import { sameSecret, type WebAuth } from './auth.ts';

export interface WebDeps {
  snapshot: () => StatusSnapshot;
  eventsSince: (sinceId: number) => EventRecord[];
  subscribe: (listener: (event: EventRecord) => void) => () => void;
  /** 每轮检查结束后触发，提示看板重新拉取状态 */
  onStatus: (listener: () => void) => () => void;
  trigger: (sourceId: string) => boolean;
  hasSource: (sourceId: string) => boolean;
  /** 看板勾选：选中 / 取消监控一批套餐（key 为 "sourceId::itemId"），返回改动数量 */
  setMonitored: (keys: string[], monitored: boolean) => number;
  /** 发送测试通知；传入草稿时按草稿里的 Telegram 设置试发，不落库 */
  testNotify: (draft?: unknown) => Promise<SendOutcome>;
  host: string;
  port: number;
  /** 静态令牌；为空则不鉴权（传了 auth 时以 auth 为准） */
  token: string;
  /** 动态鉴权：控制台首次设置的令牌即时生效，不需要重启 */
  auth?: WebAuth;
  setupStatus?: () => SetupStatus;
  setWebToken?: (token: string) => void;
  configPath?: string;
  configText?: () => string;
  saveConfigText?: (text: string) => Config;
  notificationSettings?: () => NotificationSettingsView;
  saveNotificationSettings?: (draft: unknown) => NotificationSettingsView;
}

// 看板静态资源在 <root>/dist/ui；src/ 与 dist/ 下层级相同，开发态和构建态路径一致
const UI_DIR = fileURLToPath(new URL('../../dist/ui/', import.meta.url));
const TOKEN_COOKIE = 'vpsmonitor_token';
const HEARTBEAT_MS = 20_000;
/** 一次勾选请求最多涉及的套餐数，防误用 */
const MAX_MONITOR_KEYS = 2000;
/** 配置编辑器要能容纳几百个数据源的 YAML */
const BODY_LIMIT = 5 * 1024 * 1024;
/** 首次运行向导和登录框调用的公开接口（/api/setup/token 自己在接口里检查是否允许设置） */
const PUBLIC_API = new Set(['/api/setup/status', '/api/setup/token']);

function providedToken(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  const query = req.query as { token?: unknown };
  if (typeof query.token === 'string') return query.token;
  const header = req.headers['x-auth-token'];
  if (typeof header === 'string') return header;
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === TOKEN_COOKIE) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 看板接口 + 静态页面。设置 token 后，/api/* 需要 Bearer / ?token= / cookie 任一方式携带。 */
export class WebServer {
  private readonly deps: WebDeps;
  private readonly app: FastifyInstance;
  private readonly sseClients = new Set<ServerResponse>();

  constructor(deps: WebDeps) {
    this.deps = deps;
    this.app = this.build();
  }

  private needsAuth(): boolean {
    return this.deps.auth ? this.deps.auth.required() : this.deps.token !== '';
  }

  async listen(): Promise<void> {
    const { host, port } = this.deps;
    await this.app.listen({ host, port });
    const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    const guarded = this.needsAuth();
    log.info(`看板已启动: http://${shown}:${port}${guarded ? '（访问需携带 WEB_TOKEN）' : ''}`);
    if (!guarded && host !== '127.0.0.1' && host !== 'localhost') {
      log.warn('还没设置访问令牌，看板接口没有鉴权；打开看板按提示设置，或配置 WEB_TOKEN');
    }
  }

  /** 实际监听地址（port 为 0 时由系统分配，测试里用）。 */
  get address(): string {
    const addr = this.app.server.address();
    if (addr === null || typeof addr === 'string') return '';
    return `http://127.0.0.1:${addr.port}`;
  }

  async close(): Promise<void> {
    // SSE 连接不会自己结束，先断开再关服务，否则 close 会一直等
    for (const res of this.sseClients) res.end();
    this.sseClients.clear();
    await this.app.close();
  }

  private build(): FastifyInstance {
    const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT });

    const authRequired = () => {
      const auth = this.deps.auth;
      return auth ? auth.required() : this.deps.token !== '';
    };
    const acceptToken = (provided: string | undefined) => {
      const auth = this.deps.auth;
      if (auth) return auth.verify(provided);
      return provided !== undefined && sameSecret(provided, this.deps.token);
    };

    app.addHook('preHandler', async (req, reply) => {
      const [pathname] = req.url.split('?');
      if (!pathname || !pathname.startsWith('/api/')) return undefined;
      if (PUBLIC_API.has(pathname)) return undefined;
      if (!authRequired()) return undefined;
      const provided = providedToken(req);
      if (provided !== undefined && acceptToken(provided)) return undefined;
      return reply.code(401).send({ error: 'unauthorized' });
    });

    app.get('/healthz', async () => ({ ok: true }));

    app.get('/api/status', async () => this.deps.snapshot());

    // ---- 首次运行向导 ----

    app.get('/api/setup/status', async (): Promise<SetupStatus> => {
      if (this.deps.setupStatus) return this.deps.setupStatus();
      const hasToken = this.deps.token !== '';
      return { tokenSource: hasToken ? 'config' : null, authRequired: hasToken, initialized: true };
    });

    app.post('/api/setup/token', async (req, reply) => {
      const setWebToken = this.deps.setWebToken;
      if (!setWebToken) return reply.code(409).send({ error: '当前实例不支持在看板里设置访问令牌' });
      const body = req.body as { token?: unknown } | undefined;
      const raw = body && typeof body === 'object' ? body.token : undefined;
      if (typeof raw !== 'string' || raw.trim() === '') {
        return reply.code(400).send({ error: '请填写访问令牌' });
      }
      try {
        setWebToken(raw.trim());
      } catch (err) {
        if (err instanceof ConfigError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      // 明文只在这里返回一次，交给浏览器自己记住
      return { token: raw.trim(), status: this.deps.setupStatus?.() };
    });

    // ---- 配置文件读写 ----

    app.get('/api/config', async (_req, reply) => {
      if (!this.deps.configText) return reply.code(409).send({ error: '当前实例不支持在看板里编辑配置' });
      try {
        return { path: this.deps.configPath ?? '', text: this.deps.configText() };
      } catch (err) {
        return reply.code(500).send({ error: errorText(err) });
      }
    });

    app.put('/api/config', async (req, reply) => {
      const saveConfigText = this.deps.saveConfigText;
      if (!saveConfigText) return reply.code(409).send({ error: '当前实例不支持在看板里编辑配置' });
      const body = req.body as { text?: unknown } | undefined;
      const text = body && typeof body === 'object' ? body.text : undefined;
      if (typeof text !== 'string') {
        return reply.code(400).send({ error: '请求体应为 { "text": string }' });
      }
      try {
        saveConfigText(text);
      } catch (err) {
        // ConfigWriteError 继承 ConfigError，先判写入失败（磁盘 / 权限）
        if (err instanceof ConfigWriteError) return reply.code(500).send({ error: err.message });
        if (err instanceof ConfigError) return reply.code(400).send({ error: err.message });
        throw err;
      }
      return { ok: true, path: this.deps.configPath ?? '', status: this.deps.setupStatus?.() };
    });

    // ---- 通知设置 ----

    app.get('/api/settings/notifications', async (_req, reply) => {
      if (!this.deps.notificationSettings) return reply.code(409).send({ error: '当前实例不支持在看板里修改通知设置' });
      return this.deps.notificationSettings();
    });

    app.put('/api/settings/notifications', async (req, reply) => {
      const saveNotificationSettings = this.deps.saveNotificationSettings;
      if (!saveNotificationSettings) return reply.code(409).send({ error: '当前实例不支持在看板里修改通知设置' });
      try {
        return saveNotificationSettings(req.body);
      } catch (err) {
        if (err instanceof ConfigError) return reply.code(400).send({ error: err.message });
        throw err;
      }
    });

    app.get('/api/events', async (req, reply) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const write = (event: string, data: unknown) => {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      // 断线重连时先补发 missed 的事件
      const since = Number((req.query as { since?: unknown }).since ?? 0);
      for (const event of this.deps.eventsSince(Number.isFinite(since) ? Math.max(0, since) : 0)) write('event', event);
      write('status', {});
      const unsubscribeEvents = this.deps.subscribe((event) => write('event', event));
      const unsubscribeStatus = this.deps.onStatus(() => write('status', {}));
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, HEARTBEAT_MS);
      this.sseClients.add(res);
      req.raw.on('close', () => {
        clearInterval(heartbeat);
        unsubscribeEvents();
        unsubscribeStatus();
        this.sseClients.delete(res);
      });
    });

    app.post('/api/sources/:id/check', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!this.deps.hasSource(id)) return reply.code(404).send({ error: 'unknown source' });
      const started = this.deps.trigger(id);
      return reply.code(started ? 202 : 409).send({ started });
    });

    app.post('/api/items/monitor', async (req, reply) => {
      // 请求体：{ "keys": ["sourceId::itemId", ...], "monitored": true | false }
      const body = req.body as { keys?: unknown; monitored?: unknown } | undefined;
      const { keys, monitored } = body && typeof body === 'object' ? body : {};
      if (
        !Array.isArray(keys) ||
        keys.length > MAX_MONITOR_KEYS ||
        !keys.every((key) => typeof key === 'string') ||
        typeof monitored !== 'boolean'
      ) {
        return reply.code(400).send({ error: '请求体应为 { "keys": string[], "monitored": boolean }' });
      }
      return { updated: this.deps.setMonitored(keys as string[], monitored) };
    });

    app.post('/api/notify/test', async (req, reply) => {
      const body = req.body;
      // 通知设置页可以带上还没保存的草稿试发
      const draft = body !== null && typeof body === 'object' ? body : undefined;
      const outcome = await this.deps.testNotify(draft);
      return reply.code(outcome.ok ? 200 : 502).send(outcome);
    });

    if (fs.existsSync(path.join(UI_DIR, 'index.html'))) {
      app.register(fastifyStatic, { root: UI_DIR });
    } else {
      app.get('/', async (_req, reply) =>
        reply.type('text/plain; charset=utf-8').send('看板静态资源尚未构建：运行 npm run build 后刷新（Docker 镜像内已包含）。接口 /api/status 不受影响。'),
      );
    }

    return app;
  }
}
