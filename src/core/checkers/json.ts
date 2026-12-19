import { JSONPath } from 'jsonpath-plus';
import type { JsonSource } from '../../config/schema.ts';
import type { Observation } from '../types.ts';
import { ParseError } from './html.ts';

type UnknownRecord = Record<string, unknown>;

function query(path: string, json: unknown): unknown[] {
  return JSONPath({ path, json }) as unknown[];
}

/** JSONPath 写法相对于 list 选中的每一项求值；"$" 表示项本身。 */
function pick(entry: unknown, path: string | undefined): unknown {
  if (!path) return undefined;
  if (path === '$') return entry;
  return query(path, entry)[0];
}

function asText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

export function parseJsonItems(data: unknown, source: JsonSource): Observation[] {
  const spec = source.items;
  const matches = query(spec.list, data);
  // list 写成 "$.offers" 这种直接命中数组的写法时，取数组本身作为列表
  const list = matches.length === 1 && Array.isArray(matches[0]) && !spec.list.includes('*')
    ? (matches[0] as unknown[])
    : matches;
  if (list.length === 0) {
    throw new ParseError(`list 路径 "${spec.list}" 没有选中任何监控项`);
  }
  const observations: Observation[] = [];
  for (const entry of list) {
    const name = asText(pick(entry, spec.name));
    if (!name) continue;
    const rawQuantity = pick(entry, spec.quantity);
    const quantity = rawQuantity === null || rawQuantity === undefined ? null : Number(rawQuantity);
    const rawAvailable = pick(entry, spec.available);
    observations.push({
      id: asText(pick(entry, spec.id)) ?? name,
      name,
      quantity: quantity !== null && Number.isFinite(quantity) ? quantity : null,
      available: rawAvailable === undefined || rawAvailable === null ? null : rawAvailable === true || rawAvailable === 'true',
      price: asText(pick(entry, spec.price)),
      url: asText(pick(entry, spec.url)),
    });
  }
  if (observations.length === 0) {
    throw new ParseError(`list 选中 ${list.length} 项，但没有一项能取出名称（name: "${spec.name}"）`);
  }
  return observations;
}

export function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body) as UnknownRecord | unknown[];
  } catch {
    throw new ParseError('响应不是合法的 JSON');
  }
}
