import * as cheerio from 'cheerio';
import type { Cheerio, CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { HtmlSource } from '../../config/schema.ts';
import type { Observation } from '../types.ts';

export class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** "a.btn@href" → { selector: "a.btn", attr: "href" }；"@id" 取监控项自身属性；没有 @ 则取文本。 */
export function parseExtractSpec(spec: string): { selector: string; attr: string | null } {
  const match = /^(.*?)@([A-Za-z-]+)$/.exec(spec);
  if (!match) return { selector: spec, attr: null };
  return { selector: match[1] ?? '', attr: match[2] ?? null };
}

export function extract($el: Cheerio<AnyNode>, spec: string): string | null {
  const { selector, attr } = parseExtractSpec(spec);
  const target = selector ? $el.find(selector).first() : $el;
  if (target.length === 0) return null;
  const value = attr ? target.attr(attr) : target.text();
  if (value === undefined) return null;
  const cleaned = attr ? value.trim() : normalizeText(value);
  return cleaned || null;
}

/** 整页文本（含 <title>），用于 expect 健全性检查。 */
export function pageText($: CheerioAPI): string {
  return normalizeText($.root().text());
}

function toNumber(raw: string): number | null {
  const value = Number(raw.replace(/,/g, ''));
  return Number.isFinite(value) ? value : null;
}

function resolveUrl(href: string, base: string): string | null {
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * 把商品列表页解析成监控项。取库存的顺序：
 * quantity 正则抓数字 → out_of_stock_selector 命中记 0 → out_of_stock 文案记 0 → in_stock 文案记“有货（数量未知）”。
 * 全都没命中则 quantity 与 available 都为空，表示页面没给库存信息。
 */
export function parseHtmlItems(html: string, source: HtmlSource, finalUrl: string): Observation[] {
  const $ = cheerio.load(html);
  if (source.expect && !new RegExp(source.expect).test(pageText($))) {
    throw new ParseError(`页面未出现 expect 文案 "${source.expect}"，可能被拦截或页面已改版`);
  }
  const spec = source.items;
  const nodes = $(spec.selector);
  if (nodes.length === 0) {
    throw new ParseError(`选择器 "${spec.selector}" 没有匹配到任何监控项`);
  }
  const quantityRe = spec.quantity ? new RegExp(spec.quantity) : null;
  const outOfStockRe = spec.out_of_stock ? new RegExp(spec.out_of_stock) : null;
  const inStockRe = spec.in_stock ? new RegExp(spec.in_stock) : null;

  const observations: Observation[] = [];
  nodes.each((_, el) => {
    const $el = $(el);
    const name = extract($el, spec.name);
    if (!name) return;
    const text = normalizeText($el.text());
    let quantity: number | null = null;
    let available: boolean | null = null;
    const quantityMatch = quantityRe?.exec(text);
    if (quantityMatch) quantity = toNumber(quantityMatch[1] ?? quantityMatch[0]);
    if (quantity === null && spec.out_of_stock_selector && $el.find(spec.out_of_stock_selector).length > 0) quantity = 0;
    if (quantity === null && outOfStockRe?.test(text)) quantity = 0;
    if (quantity === null && inStockRe?.test(text)) available = true;
    const rawUrl = spec.url ? extract($el, spec.url) : null;
    observations.push({
      id: (spec.id ? extract($el, spec.id) : null) ?? name,
      name,
      quantity,
      available,
      price: spec.price ? extract($el, spec.price) : null,
      url: rawUrl ? resolveUrl(rawUrl, finalUrl) : null,
    });
  });
  if (observations.length === 0) {
    throw new ParseError(`匹配到 ${nodes.length} 个节点，但没有一个能取出名称（name: "${spec.name}"）`);
  }
  return observations;
}
