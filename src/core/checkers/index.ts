import type { Config, Source } from '../../config/schema.ts';
import { errorMessage } from '../../log.ts';
import { fetchText } from '../http.ts';
import type { CheckResult } from '../types.ts';
import { parseHtmlItems } from './html.ts';
import { parseJsonBody, parseJsonItems } from './json.ts';

export { ParseError } from './html.ts';
export { extract, normalizeText, pageText, parseExtractSpec } from './html.ts';

export interface CheckContext {
  config: Config;
  signal?: AbortSignal;
}

export async function runCheck(source: Source, ctx: CheckContext): Promise<CheckResult> {
  const fetchedAt = Date.now();
  try {
    const response = await fetchText({
      url: source.url,
      method: source.method,
      headers: source.headers,
      body: source.body,
      timeoutMs: source.timeout ?? ctx.config.global.timeout,
      proxy: source.proxy,
      userAgent: ctx.config.global.user_agent,
      signal: ctx.signal,
    });
    // 页面上的套餐全部返回；哪些算监控由状态库里的勾选（或 watch 预选）决定
    const observations =
      source.type === 'html'
        ? parseHtmlItems(response.body, source, response.finalUrl)
        : parseJsonItems(parseJsonBody(response.body), source);
    return { ok: true, observations, latencyMs: response.latencyMs, fetchedAt, finalUrl: response.finalUrl };
  } catch (err) {
    return { ok: false, error: errorMessage(err), latencyMs: Date.now() - fetchedAt, fetchedAt };
  }
}
