import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { StatusSnapshot } from '../app.ts';
import type { EventRecord } from '../core/types.ts';
import { log } from '../log.ts';
import type { SendOutcome } from '../notify/types.ts';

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
  testNotify: () => Promise<SendOutcome>;
  host: string;
  port: number;
  /** 为空则不鉴权 */
  token: string;
}

// 看板静态资源在 <root>/dist/ui；src/ 与 dist/ 下层级相同，开发态和构建态路径一致
const UI_DIR = fileURLToPath(new URL('../../dist/ui/', import.meta.url));
const TOKEN_COOKIE = 'vpsmonitor_token';
const HEARTBEAT_MS = 20_000;
/** 一次勾选请求最多涉及的套餐数，防误用 */
const MAX_MONITOR_KEYS = 2000;

function sameSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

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

/** 看板接口 + 静态页面。设置 token 后，/api/* 需要 Bearer / ?token= / cookie 任一方式携带。 */
export class WebServer {
  private readonly deps: WebDeps;
  private readonly app: FastifyInstance;
  private readonly sseClients = new Set<ServerResponse>();

  constructor(deps: WebDeps) {
    this.deps = deps;
    this.app = this.build();
  }

  async listen(): Promise<void> {
    const { host, port, token } = this.deps;
    await this.app.listen({ host, port });
    const shown = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
    log.info(`看板已启动: http://${shown}:${port}${token ? '（访问需携带 WEB_TOKEN）' : ''}`);
    if (!token && host !== '127.0.0.1' && host !== 'localhost') {
      log.warn('未设置 WEB_TOKEN，看板接口没有鉴权；请勿把端口直接暴露到公网');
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
    const app = Fastify({ logger: false });
    const { token } = this.deps;

    app.addHook('preHandler', async (req, reply) => {
      if (!token || !req.url.startsWith('/api/')) return undefined;
      const provided = providedToken(req);
      if (provided !== undefined && sameSecret(provided, token)) return undefined;
      return reply.code(401).send({ error: 'unauthorized' });
    });

    app.get('/healthz', async () => ({ ok: true }));

    app.get('/api/status', async () => this.deps.snapshot());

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

    app.post('/api/notify/test', async (_req, reply) => {
      const outcome = await this.deps.testNotify();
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
