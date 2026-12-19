// 容器健康检查：请求本机看板的 /healthz。改了 web.port 时用 HEALTHCHECK_URL 指向新端口。
const url = process.env.HEALTHCHECK_URL ?? 'http://127.0.0.1:8080/healthz';
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  process.exit(0);
} catch (err) {
  console.error(`healthcheck failed: ${err.message}`);
  process.exit(1);
}
