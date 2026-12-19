import type { Config, Source } from '../../config/schema.ts';
import { errorMessage } from '../../log.ts';
import { fetchText } from '../http.ts';
import type { CheckResult, Observation } from '../types.ts';
import { parseHtmlItems, ParseError } from './html.ts';
import { parseJsonBody, parseJsonItems } from './json.ts';

export { ParseError } from './html.ts';
export { extract, normalizeText, pageText, parseExtractSpec } from './html.ts';

export interface CheckContext {
  config: Config;
  signal?: AbortSignal;
}

/** watch 规则对 "id name" 整体做正则匹配；一条都不命中视为配置错误，而不是“没有商品”。 */
export function applyWatch(observations: Observation[], watch: string[] | undefined): Observation[] {
  if (!watch) return observations;
  const rules = watch.map((pattern) => new RegExp(pattern));
  return observations.filter((observation) => rules.some((rule) => rule.test(`${observation.id} ${observation.name}`)));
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
    const parsed =
      source.type === 'html'
        ? parseHtmlItems(response.body, source, response.finalUrl)
        : parseJsonItems(parseJsonBody(response.body), source);
    const observations = applyWatch(parsed, source.watch);
    if (source.watch && observations.length === 0) {
      throw new ParseError(`watch 规则没有匹配到任何监控项（页面解析出 ${parsed.length} 项）`);
    }
    return { ok: true, observations, latencyMs: response.latencyMs, fetchedAt, finalUrl: response.finalUrl };
  } catch (err) {
    return { ok: false, error: errorMessage(err), latencyMs: Date.now() - fetchedAt, fetchedAt };
  }
}
