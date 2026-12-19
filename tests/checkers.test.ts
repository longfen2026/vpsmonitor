import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HtmlSource } from '../src/config/schema.ts';
import { extract, normalizeText, pageText, parseExtractSpec, parseHtmlItems, ParseError } from '../src/core/checkers/html.ts';
import { parseJsonItems } from '../src/core/checkers/json.ts';
import { applyWatch } from '../src/core/checkers/index.ts';
import { fixture, makeConfig, sourceOf } from './helpers.ts';

const BASE = 'https://polocloud.net/index.php?rp=/store/dedicated-server';

function htmlSource(patch: Record<string, unknown> = {}): HtmlSource {
  return {
    ...sourceOf(makeConfig()),
    url: BASE,
    expect: '独立服务器 - PoloCloud',
    items: {
      selector: "div.package[id^='product']",
      id: '@id',
      name: 'h3.package-title',
      quantity: '(\\d+)\\s*(可用|Available)',
      out_of_stock: '缺货|Out of Stock|售罄',
      out_of_stock_selector: 'a.btn-order-now.disabled',
      price: '.price-amount',
      url: 'a.btn-order-now@href',
    },
    ...patch,
  } as HtmlSource;
}

const SYNTHETIC = `
<title>测试商店 - Demo</title>
<div class="section products" id="products">
  <div class="package" id="product1">
    <h3 class="package-title">PLAN-A</h3>
    <div class="price"><div class="price-amount">¥9.99 CNY</div></div>
    <a href="/store/g/plan-a" class="btn btn-order-now " id="product1-order-button">立即订购</a>
    <div class="package-qty"> 3 可用 </div>
  </div>
  <div class="package" id="product2">
    <h3 class="package-title">PLAN-B</h3>
    <div class="price"><div class="price-amount">¥19.99 CNY</div></div>
    <a href="/store/g/plan-b" class="btn btn-order-now disabled" id="product2-order-button">立即订购</a>
    <div class="package-qty"> 0 可用 </div>
  </div>
  <div class="package" id="product3">
    <h3 class="package-title">PLAN-C</h3>
    <a href="/store/g/plan-c" class="btn btn-order-now " id="product3-order-button">立即订购</a>
  </div>
  <div class="package" id="product4">
    <h3 class="package-title">PLAN-D</h3>
    <span class="badge">缺货</span>
    <a href="/store/g/plan-d" class="btn btn-order-now " id="product4-order-button">立即订购</a>
  </div>
  <div class="package" id="product5">
    <h3 class="package-title">PLAN-E</h3>
    <span class="badge">In Stock</span>
    <a href="javascript:void(0)" class="btn btn-order-now " id="product5-order-button">立即订购</a>
  </div>
  <div class="package" id="product6"></div>
</div>`;

test('parseExtractSpec 区分文本、属性与自身属性', () => {
  assert.deepEqual(parseExtractSpec('h3.title'), { selector: 'h3.title', attr: null });
  assert.deepEqual(parseExtractSpec('a.btn@href'), { selector: 'a.btn', attr: 'href' });
  assert.deepEqual(parseExtractSpec('@id'), { selector: '', attr: 'id' });
});

test('normalizeText / pageText 折叠空白', async () => {
  const cheerio = await import('cheerio');
  const $ = cheerio.load('<title> T </title><body><p>a\n  b</p></body>');
  assert.equal(normalizeText(' a \n\t b '), 'a b');
  assert.equal(pageText($), 'T a b');
  assert.equal(extract($('.package'), 'h3@data-x'), null);
});

test('html：数字、缺货文案、缺货元素、有货文案、无信息五种情况', () => {
  const source = htmlSource({ expect: '测试商店', items: { ...htmlSource().items, in_stock: 'In Stock|有货' } });
  const items = parseHtmlItems(SYNTHETIC, source, BASE);

  const byName = new Map(items.map((item) => [item.name, item]));
  assert.deepEqual([...byName.keys()], ['PLAN-A', 'PLAN-B', 'PLAN-C', 'PLAN-D', 'PLAN-E'], '没有名称的节点应被跳过');
  assert.deepEqual(byName.get('PLAN-A'), {
    id: 'product1', name: 'PLAN-A', quantity: 3, available: null, price: '¥9.99 CNY', url: 'https://polocloud.net/store/g/plan-a',
  });
  assert.equal(byName.get('PLAN-B')?.quantity, 0, '「0 可用」是数字 0');
  assert.equal(byName.get('PLAN-C')?.quantity, null, '没有库存标识 → 未知');
  assert.equal(byName.get('PLAN-C')?.available, null);
  assert.equal(byName.get('PLAN-D')?.quantity, 0, '缺货文案 → 0');
  assert.equal(byName.get('PLAN-E')?.quantity, null, '有货文案不产生数字');
  assert.equal(byName.get('PLAN-E')?.available, true, '有货文案 → available');
  assert.equal(byName.get('PLAN-E')?.url, null, 'javascript: 链接不应作为购买地址');
});

test('html：out_of_stock_selector 单独生效', () => {
  const source = htmlSource({ expect: undefined, items: { selector: '.package', name: 'h3', out_of_stock_selector: '.sold-out' } });
  const items = parseHtmlItems(
    '<div class="package"><h3>A</h3><i class="sold-out"></i></div><div class="package"><h3>B</h3></div>',
    source,
    'https://example.com/',
  );
  assert.deepEqual(items.map((item) => [item.name, item.quantity]), [['A', 0], ['B', null]]);
});

test('html：expect 未命中、选择器无匹配、全部取不到名称都报 ParseError', () => {
  const source = htmlSource();
  assert.throws(() => parseHtmlItems('<title>别的地方</title><div></div>', source, BASE), /expect 文案/);
  assert.throws(() => parseHtmlItems('<title>独立服务器 - PoloCloud</title>', source, BASE), /没有匹配到任何监控项/);
  assert.throws(() => parseHtmlItems('<title>独立服务器 - PoloCloud</title><div class="package" id="product9"></div>', source, BASE), /取出名称/);
  assert.ok(new ParseError('x') instanceof Error);
});

test('PoloCloud 真实样本：独立服务器 8 个套餐，库存为非负整数', () => {
  // 样本采集于 2026-12-19；数字会随补货变化，所以只断言结构
  const items = parseHtmlItems(fixture('polocloud', 'dedicated-server.html'), htmlSource(), BASE);
  assert.equal(items.length, 8);
  assert.deepEqual(
    items.map((item) => item.name),
    ['HK-Dedicated-A1', 'HK-Dedicated-A2', 'HK-Dedicated-F', 'HK-Dedicated-G', 'HK-Dedicated-A3', 'HK-Dedicated-B', 'HK-Dedicated-D', 'HK-Dedicated-E'],
  );
  for (const [index, item] of items.entries()) {
    assert.match(item.id, /^product\d+$/);
    assert.ok(item.quantity !== null && Number.isInteger(item.quantity) && item.quantity >= 0, `${item.name} 库存应为非负整数`);
    assert.match(item.price ?? '', /^¥[\d,.]+ CNY$/);
    assert.equal(item.url, `${BASE}/hk-dedicated-${['a1', 'a2', 'f', 'g', 'a3', 'b', 'd', 'e'][index]}`);
  }
});

test('PoloCloud 真实样本：未开库存控制的分组全部是未知', () => {
  const page = fixture('polocloud', 'hk-lite-vps.html');
  const items = parseHtmlItems(page, htmlSource({ expect: '香港Lite VPS - PoloCloud' }), 'https://polocloud.net/index.php?rp=/store/hk-lite-vps');
  assert.equal(items.length, 10);
  assert.equal(items[0]?.name, 'HKLite-512M');
  assert.equal(items[0]?.url, 'https://polocloud.net/index.php?rp=/store/hk-lite-vps/hklite-512m');
  assert.ok(items.every((item) => item.quantity === null && item.available === null));
});

test('PoloCloud 真实样本：分组 slug 拼错时 expect 兜底报错', () => {
  // 站方对不存在的 slug 会静默返回默认分组页，靠 expect 识别
  const page = fixture('polocloud', 'dedicated-server.html');
  assert.throws(() => parseHtmlItems(page, htmlSource({ expect: '香港Lite VPS - PoloCloud' }), BASE), /expect 文案/);
});

test('watch 按 "id 名称" 过滤，一条不中即报错', () => {
  const page = fixture('polocloud', 'tmnet-nat.html');
  const source = htmlSource({ expect: '马来西亚TMNet NAT - PoloCloud', watch: ['Malayisia-(512|1024)M'] });
  const all = parseHtmlItems(page, htmlSource({ expect: '马来西亚TMNet NAT - PoloCloud' }), BASE);
  assert.equal(all.length, 4);
  assert.deepEqual(applyWatch(all, source.watch).map((item) => item.name), ['Malayisia-512M', 'Malayisia-1024M']);
  assert.deepEqual(applyWatch(all, undefined).length, 4);
  assert.deepEqual(applyWatch(all, ['不存在的套餐']), []);
});

test('VPS.SOY 真实样本：深港IX 三个套餐，库存可为负数', () => {
  const source = htmlSource({
    url: 'https://www.vps.soy/cart?fid=1&gid=8',
    expect: '购物车',
    items: { selector: 'div.card.cartitem', name: 'h4', quantity: '库存[:：]\\s*(-?\\d+)', out_of_stock_selector: "img[src*='saleout']", price: 'div.text-right' },
  });
  const items = parseHtmlItems(fixture('vpssoy', 'f1g8.html'), source, source.url);
  assert.deepEqual(items.map((item) => [item.name, item.price]), [
    ['深港IX-PRO', '¥ 11.00 元 / 月'],
    ['深港IX-Ultra', '¥ 20.00 元 / 月'],
    ['深港IX-MINI', '¥ 4.50 元 / 月'],
  ]);
  for (const item of items) {
    assert.ok(item.quantity !== null && Number.isInteger(item.quantity), '库存应为整数');
    assert.equal(item.id, item.name, '没有 id 时用名称做标识');
    assert.equal(item.url, null, 'VPS.SOY 没有单套餐链接');
  }
});

test('VPS.SOY 真实样本：空购物车页解析出 0 项 → ParseError', () => {
  const source = htmlSource({ expect: '购物车', items: { selector: 'div.card.cartitem', name: 'h4', quantity: '库存[:：]\\s*(-?\\d+)' } });
  assert.throws(() => parseHtmlItems(fixture('vpssoy', 'empty-f2.html'), source, 'https://www.vps.soy/cart?fid=2'), /没有匹配到任何监控项/);
});

test('json：list 展开为多项，字段按 JSONPath 取值', () => {
  const config = makeConfig({
    sources: [{
      id: 'j', name: 'J', type: 'json', url: 'https://example.com/api.json',
      items: { list: '$.offers[*]', id: '$.product_id', name: '$.name', quantity: '$.stock', available: '$.available', price: '$.price', url: '$.cart_url' },
    }],
  });
  const data = {
    offers: [
      { product_id: 1, name: 'A', stock: 4, price: '$5', cart_url: '/a' },
      { product_id: 2, name: 'B', stock: 0 },
      { product_id: 3, name: 'C', available: true },
      { product_id: 4, name: 'D', available: false },
      { product_id: 5, name: '' },
    ],
  };
  const items = parseJsonItems(data, config.sources[0] as Extract<typeof config.sources[number], { type: 'json' }>);
  assert.deepEqual(items, [
    { id: '1', name: 'A', quantity: 4, available: null, price: '$5', url: '/a' },
    { id: '2', name: 'B', quantity: 0, available: null, price: null, url: null },
    { id: '3', name: 'C', quantity: null, available: true, price: null, url: null },
    { id: '4', name: 'D', quantity: null, available: false, price: null, url: null },
  ]);
  // list 直接写成数组字段也能识别
  const asArray = parseJsonItems(data, { ...(config.sources[0] as object), items: { list: '$.offers', name: '$.name' } } as never);
  assert.equal(asArray.length, 4);
  assert.throws(() => parseJsonItems({ offers: [] }, config.sources[0] as never), /没有选中任何监控项/);
});
