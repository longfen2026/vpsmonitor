import { fetch, getGlobalDispatcher, ProxyAgent, type Dispatcher } from 'undici';
import { sleep } from './async.ts';

export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
    this.status = status;
  }
}

export interface FetchRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  proxy?: string;
  userAgent: string;
  signal?: AbortSignal;
}

export interface FetchResponse {
  status: number;
  body: string;
  finalUrl: string;
  latencyMs: number;
  contentType: string;
}

class FetchFailure extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'FetchFailure';
    this.retryable = retryable;
  }
}

const RETRY_DELAY_MS = 500;
const dispatchers = new Map<string, Dispatcher>();

/** 关闭所有连接池（含全局 keep-alive），让一次性命令能立即退出。 */
export async function closeHttp(): Promise<void> {
  await Promise.allSettled([...dispatchers.values(), getGlobalDispatcher()].map((dispatcher) => dispatcher.close()));
  dispatchers.clear();
}

function dispatcherFor(proxy: string | undefined): Dispatcher | undefined {
  if (!proxy) return undefined;
  let dispatcher = dispatchers.get(proxy);
  if (!dispatcher) {
    dispatcher = new ProxyAgent({ uri: proxy });
    dispatchers.set(proxy, dispatcher);
  }
  return dispatcher;
}

async function attempt(req: FetchRequest): Promise<FetchResponse> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(req.timeoutMs);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  try {
    const res = await fetch(req.url, {
      method: req.method ?? 'GET',
      headers: {
        'user-agent': req.userAgent,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...req.headers,
      },
      body: req.body,
      dispatcher: dispatcherFor(req.proxy),
      redirect: 'follow',
      signal,
    });
    const body = await res.text();
    if (!res.ok) throw new HttpStatusError(res.status);
    return {
      status: res.status,
      body,
      finalUrl: res.url,
      latencyMs: Date.now() - started,
      contentType: res.headers.get('content-type') ?? '',
    };
  } catch (err) {
    if (err instanceof HttpStatusError) throw err;
    if (req.signal?.aborted) throw new FetchFailure('请求已取消', false);
    if (timeout.aborted) throw new FetchFailure(`请求超时（${req.timeoutMs}ms）`, false);
    // 目标站偶发直接断开连接，这类错误值得再试一次
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
    throw new FetchFailure(`请求失败: ${cause instanceof Error ? cause.message : String(cause)}`, true);
  }
}

/** 带浏览器请求头、超时和可选代理的文本抓取。非 2xx 抛 HttpStatusError；网络错误默认重试一次。 */
export async function fetchText(req: FetchRequest, options: { retries?: number } = {}): Promise<FetchResponse> {
  const retries = options.retries ?? 1;
  let lastError: unknown;
  for (let attemptIndex = 0; attemptIndex <= retries; attemptIndex += 1) {
    if (attemptIndex > 0) await sleep(RETRY_DELAY_MS, req.signal);
    try {
      return await attempt(req);
    } catch (err) {
      lastError = err;
      if (!(err instanceof FetchFailure) || !err.retryable) break;
    }
  }
  throw lastError;
}
