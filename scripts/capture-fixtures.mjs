// 抓取目标站点的商品页，裁剪成只含 <title> 和商品列表的样本，供单元测试使用。
// 用法: node scripts/capture-fixtures.mjs   （站点改版后重新运行即可刷新样本）
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));

const POLOCLOUD_GROUPS = [
  'dedicated-server', 'jp-pro-vps', 'uspro-vps', 'uk-premium-vps', 'hk-premium-vps', 'hk-standard-vps',
  'germany-standard-vps', 'hk-lite-vps', 'mo-hklite-vps', 'tw-hklite-vps', 'jp-lite-vps', 'tw-lite-vps',
  'sgp-lite-vps', 'uk-lite-vps', 'us-lite-vps', 'ctm-vds', 'hinet-vds', 'hklite-web-vps', 'kr-nat',
  'tmnet-nat', 'hinet-nat', 'jpntt6-vps', 'sglite6-vps', 'hklite-ipv6-vps', 'uslite-ipv6-vps', 'tw-ipv6-vps',
  'polomail',
];
const VPS_SOY_GROUPS = [8, 5, 6, 4, 2, 3, 7];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchHtml(url) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastError = err;
      console.log(`  重试 ${attempt}/4 ${url}: ${err.message} ${err.cause?.code ?? ''}`);
      await sleep(3000 * attempt);
    }
  }
  throw new Error(`${url} 抓取失败: ${lastError.message}`);
}

/** WHMCS/Lagom 页面：只留 <title> 和 <div id="products"> 列表（到推荐弹窗之前）。 */
function slimPolocloud(html) {
  const title = html.match(/<title>[\s\S]*?<\/title>/)?.[0] ?? '';
  const start = html.indexOf('<div class="section products" id="products">');
  if (start === -1) throw new Error('未找到 #products 容器，页面结构可能变了');
  const modal = html.indexOf('id="recommendationsModal"', start);
  const end = modal === -1 ? html.length : html.lastIndexOf('<div class="modal', modal);
  return `${title}\n${html.slice(start, end)}\n`;
}

async function capture(dir, entries, gapMs) {
  await mkdir(dir, { recursive: true });
  for (const [name, url, slim] of entries) {
    const html = await fetchHtml(url);
    await writeFile(`${dir}/${name}.html`, slim(html));
    console.log(`✓ ${name}  ${html.length} → ${slim(html).length} 字符`);
    await sleep(gapMs);
  }
}

await capture(at('../tests/fixtures/polocloud/'), POLOCLOUD_GROUPS.map((slug) => [
  slug,
  `https://polocloud.net/index.php?rp=/store/${slug}`,
  slimPolocloud,
]), 1500);
await capture(at('../tests/fixtures/vpssoy/'), [
  ...VPS_SOY_GROUPS.map((gid) => [`f1g${gid}`, `https://www.vps.soy/cart?fid=1&gid=${gid}`, (html) => html]),
  ['empty-f2', 'https://www.vps.soy/cart?fid=2', (html) => html],
], 1500);
