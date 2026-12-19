// 把 ui/ 下的看板页面打包到 dist/ui/：TS 打成一个 bundle，HTML 和 CSS 原样复制。
// 静态资源与服务端编译产物（dist/）分目录，避免 server.js 被当成静态文件暴露。
import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));

await mkdir(at('../dist/ui/'), { recursive: true });
await build({
  entryPoints: [at('../ui/app.ts')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  legalComments: 'none',
  outfile: at('../dist/ui/app.js'),
});
for (const name of ['index.html', 'style.css']) {
  await copyFile(at(`../ui/${name}`), at(`../dist/ui/${name}`));
}
console.log('看板静态资源已构建到 dist/ui');
