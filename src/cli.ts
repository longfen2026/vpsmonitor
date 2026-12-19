import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import { App } from './app.ts';
import { loadConfigFile } from './config/loader.ts';
import { DEFAULT_USER_AGENT, type Config, type Source } from './config/schema.ts';
import { sleep } from './core/async.ts';
import { normalizeText } from './core/checkers/html.ts';
import { runCheck } from './core/checkers/index.ts';
import { classify } from './core/engine.ts';
import { closeHttp, fetchText } from './core/http.ts';
import type { CheckResult, ItemStatus } from './core/types.ts';
import { errorMessage, log } from './log.ts';
import { buildNotifiers, NotificationService } from './notify/index.ts';

const HELP = `vpsmonitor — VPS 库存监控

用法: node dist/cli.js [命令] [选项]

命令:
  run                    启动监控（默认命令）
  check [--source ID]    立即检查一轮并打印结果；不改状态、不发通知
  probe <URL>            抓取页面并列出库存文案所在元素，帮助定位选择器
  notify test            发送一条测试通知
  validate               校验配置文件并打印摘要
  help                   显示本帮助

选项:
  --config <路径>        配置文件，默认 config/config.yaml（或环境变量 VPSMONITOR_CONFIG）
  --json                 check: 以 JSON 输出结果
  --match <正则>         probe: 匹配库存文案的正则
  --selector <CSS>       probe: 按选择器列出监控项
  --header "K: V"        probe: 附加请求头，可重复
`;

type OptionValue = string | boolean | string[];

interface CliArgs {
  command: string;
  positional: string[];
  options: Record<string, OptionValue>;
}

function parseArgs(argv: string[]): CliArgs {
  const first = argv[0];
  const hasCommand = first !== undefined && !first.startsWith('-');
  const rest = hasCommand ? argv.slice(1) : argv;
  const positional: string[] = [];
  const options: Record<string, OptionValue> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      options[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = rest[i + 1];
    const value: OptionValue = next !== undefined && !next.startsWith('--') ? (i += 1, next) : true;
    const previous = options[key];
    options[key] = previous === undefined ? value : [...list(previous), ...(typeof value === 'string' ? [value] : [])];
  }
  return { command: hasCommand ? (first as string) : 'run', positional, options };
}

function list(value: OptionValue | undefined): string[] {
  if (value === undefined || typeof value === 'boolean') return [];
  return Array.isArray(value) ? value : [value];
}

function pick(options: Record<string, OptionValue>, key: string): string | undefined {
  const value = options[key];
  return typeof value === 'string' ? value : undefined;
}

/** 东亚宽字符按 2 列计，让中文在表格里对齐。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6);
    width += wide ? 2 : 1;
  }
  return width;
}

function pad(text: string, width: number): string {
  const fill = width - displayWidth(text);
  return fill > 0 ? text + ' '.repeat(fill) : text;
}

const STATUS_LABEL: Record<ItemStatus, string> = { in_stock: '有货', out_of_stock: '缺货', unknown: '未知' };

function printCheck(config: Config, source: Source, result: CheckResult): void {
  if (!result.ok) {
    process.stdout.write(`✗ ${source.name}  失败: ${result.error}\n`);
    return;
  }
  process.stdout.write(`✓ ${source.name}  ${result.observations.length} 项 · ${result.latencyMs}ms\n`);
  const minStock = source.notify?.min_stock ?? config.notify.min_stock;
  for (const observation of result.observations) {
    const status = classify(observation, minStock);
    const stock =
      observation.quantity !== null ? `库存 ${observation.quantity}` : status === 'in_stock' ? '有货' : '页面未提供库存';
    process.stdout.write(`    ${pad(STATUS_LABEL[status], 4)}  ${pad(observation.name, 28)}  ${pad(stock, 22)}  ${observation.price ?? ''}\n`);
  }
}

async function runCmd(configPath: string): Promise<number> {
  const app = new App({ configPath });
  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`收到 ${signal}，正在停止…`);
    app
      .stop()
      .then(() => closeHttp())
      .then(
        () => {
          process.exitCode = 0;
        },
        (err) => {
          log.error(`停止时出错: ${errorMessage(err)}`);
          process.exitCode = 1;
        },
      );
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  try {
    await app.start();
  } catch (err) {
    log.error(`启动失败: ${errorMessage(err)}`);
    await app.stop();
    return 1;
  }
  // 一直运行到收到信号
  return new Promise<number>(() => {});
}

async function checkCmd(configPath: string, args: CliArgs): Promise<number> {
  const config = loadConfigFile(configPath);
  const only = pick(args.options, 'source');
  const sources = only ? config.sources.filter((source) => source.id === only) : config.sources;
  if (sources.length === 0) {
    log.error(`找不到数据源: ${only}`);
    return 1;
  }
  const json = args.options.json === true;
  const results: Array<{ source: Source; result: CheckResult }> = [];
  let lastHost = '';
  let lastFinishedAt = 0;
  for (const source of sources) {
    // 同一主机的请求之间保持 host_gap，和调度器一致
    const host = new URL(source.url).host;
    if (host === lastHost) await sleep(Math.max(0, config.global.host_gap - (Date.now() - lastFinishedAt)));
    const result = await runCheck(source, { config });
    results.push({ source, result });
    lastHost = host;
    lastFinishedAt = Date.now();
    if (!json) printCheck(config, source, result);
  }
  if (json) {
    process.stdout.write(
      JSON.stringify(results.map(({ source, result }) => ({ id: source.id, name: source.name, ...result })), null, 2) + '\n',
    );
  }
  return results.some((entry) => !entry.result.ok) ? 1 : 0;
}

const DEFAULT_PROBE_MATCH = String.raw`库存|缺货|售罄|有货|\d+\s*(可用|Available)|Out of Stock|Sold Out|In Stock`;

const PROBE_MAX_DEPTH = 8;

/** 元素的 tag.class#id；key 去掉 id，便于跨卡片按类名聚合。 */
function describe($: CheerioAPI, node: Element): { display: string; key: string } {
  const $node = $(node);
  const classes = ($node.attr('class') ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((name) => `.${name}`)
    .join('');
  const id = $node.attr('id');
  return { display: node.tagName + classes + (id ? `#${id}` : ''), key: node.tagName + classes };
}

async function probeCmd(args: CliArgs): Promise<number> {
  const url = args.positional[0];
  if (!url) {
    log.error('用法: probe <URL> [--match 正则] [--selector CSS] [--header "K: V"]');
    return 2;
  }
  const headers: Record<string, string> = {};
  for (const raw of list(args.options.header)) {
    const colon = raw.indexOf(':');
    if (colon > 0) headers[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
  }
  const selector = pick(args.options, 'selector');
  const match = new RegExp(pick(args.options, 'match') ?? DEFAULT_PROBE_MATCH, 'g');
  const response = await fetchText({ url, headers, timeoutMs: 30_000, userAgent: DEFAULT_USER_AGENT });
  process.stdout.write(`HTTP ${response.status} · ${response.body.length} 字符 · ${response.latencyMs}ms · ${response.finalUrl}\n`);
  const $ = cheerio.load(response.body);

  if (selector) {
    const nodes = $(selector);
    process.stdout.write(`选择器 "${selector}" 匹配 ${nodes.length} 个节点\n`);
    nodes.slice(0, 5).each((index, el) => {
      process.stdout.write(`  [${index}] ${normalizeText($(el).text()).slice(0, 200)}\n`);
    });
    return nodes.length > 0 ? 0 : 1;
  }

  // 逐个文本节点找命中，同时按“真实元素”累计它内部有几处命中（类名相同的不同卡片不能混在一起）
  const hits: Array<{ text: string; chain: Element[] }> = []; // chain 由内到外
  const containment = new Map<Element, number>();
  $('*').each((_, el) => {
    if (!('children' in el)) return;
    for (const child of el.children) {
      if (child.type !== 'text') continue;
      const text = child.data ?? '';
      match.lastIndex = 0;
      if (!match.test(text)) continue;
      const chain: Element[] = [];
      for (let node = child.parent; node && node.type === 'tag' && chain.length < PROBE_MAX_DEPTH; node = node.parent) {
        chain.push(node);
        containment.set(node, (containment.get(node) ?? 0) + 1);
      }
      hits.push({ text, chain });
    }
  });
  hits.slice(0, 30).forEach((hit) => {
    const path = hit.chain.slice(0, 4).map((node) => describe($, node).display).join(' > ');
    process.stdout.write(`  ${path || '(根)'}\n      "${normalizeText(hit.text).slice(0, 80)}"\n`);
  });
  if (hits.length > 30) process.stdout.write(`  … 共 ${hits.length} 处命中\n`);
  if (hits.length === 0) {
    process.stdout.write('没有命中任何文本，可用 --match 换一个正则，或 --selector 直接查看选择器结果\n');
  }

  // 从库存元素往外走，停在第一个“装了多处库存”的容器前：它里面恰好只装这一处的那层，就是一张卡片
  const cards = new Map<string, { count: number; inner: string }>();
  for (const hit of hits) {
    const boundary = hit.chain.findIndex((node) => (containment.get(node) ?? 0) > 1);
    if (boundary < 1) continue;
    const key = hit.chain.slice(boundary).reverse().map((node) => describe($, node).key).join(' > ');
    const entry = cards.get(key) ?? {
      count: 0,
      inner: hit.chain.slice(0, boundary).reverse().map((node) => describe($, node).display).join(' > '),
    };
    entry.count += 1;
    cards.set(key, entry);
  }
  const ranked = [...cards.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 5);
  if (ranked.length > 0) {
    process.stdout.write('疑似监控项容器（items.selector 从这里选；缩进行是它内部的库存元素路径）:\n');
    for (const [key, entry] of ranked) {
      process.stdout.write(`  ${key}   （${entry.count} 张）\n      ${entry.inner}\n`);
    }
  } else if (hits.length > 0) {
    process.stdout.write('页面上只有一处库存文案，没法推断卡片容器，可用 --selector 逐个试\n');
  }
  return 0;
}

async function notifyCmd(configPath: string, args: CliArgs): Promise<number> {
  if (args.positional[0] !== 'test') {
    log.error('用法: notify test');
    return 2;
  }
  const config = loadConfigFile(configPath);
  const service = new NotificationService(buildNotifiers(config));
  const outcome = await service.broadcast({
    title: 'vpsmonitor 测试通知',
    lines: ['收到这条消息，说明通知渠道配置正确。'],
  });
  if (!outcome.ok) {
    log.error(`测试通知发送失败: ${outcome.error}`);
    return 1;
  }
  log.info(`测试通知已发送到: ${service.names.join(', ')}${outcome.error ? `（部分渠道失败: ${outcome.error}）` : ''}`);
  return 0;
}

async function validateCmd(configPath: string): Promise<number> {
  const config = loadConfigFile(configPath);
  const names = buildNotifiers(config).map((notifier) => notifier.name);
  log.info(
    `配置有效：${config.sources.length} 个数据源，默认间隔 ${config.global.interval}ms，通知渠道 ${names.length > 0 ? names.join(', ') : '（未配置）'}`,
  );
  for (const source of config.sources) {
    log.info(`  ${source.id}  ${source.name}  [${source.type}]  每 ${source.interval ?? config.global.interval}ms`);
  }
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === 'help' || args.command === '--help' || args.command === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  const envFile = process.env.ENV_FILE ?? '.env';
  if (fs.existsSync(envFile)) {
    try {
      process.loadEnvFile(envFile);
    } catch (err) {
      log.warn(`读取 ${envFile} 失败: ${errorMessage(err)}`);
    }
  }
  const configPath = pick(args.options, 'config') ?? process.env.VPSMONITOR_CONFIG ?? 'config/config.yaml';
  try {
    switch (args.command) {
      case 'run':
        return await runCmd(configPath);
      case 'check':
        return await checkCmd(configPath, args);
      case 'probe':
        return await probeCmd(args);
      case 'notify':
        return await notifyCmd(configPath, args);
      case 'validate':
        return await validateCmd(configPath);
      default:
        process.stdout.write(`未知命令: ${args.command}\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    log.error(errorMessage(err));
    return 1;
  } finally {
    if (args.command !== 'run') await closeHttp();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const here = fileURLToPath(import.meta.url);
  const there = path.resolve(entry);
  return process.platform === 'win32' ? here.toLowerCase() === there.toLowerCase() : here === there;
}

if (isMainModule()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      log.error(errorMessage(err));
      process.exitCode = 1;
    },
  );
}
