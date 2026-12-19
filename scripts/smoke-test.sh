#!/usr/bin/env bash
# 镜像冒烟测试：在有 Docker 的机器上跑（GitHub Actions 的 runner；开发机没有 Docker）。
#
# 用法：scripts/smoke-test.sh <镜像引用>
#
# 验证的是“最简运行”：只映射 8080 端口，其余全用镜像自带的默认值。为了不去访问被监控的真实站点，
# 启动时映射一份测试配置进来，里面只有一个指向本机空端口的数据源——顺带验证了“映射外部配置文件”这种用法。
set -euo pipefail

IMAGE="${1:?用法: smoke-test.sh <镜像引用>}"
NAME=vpsmonitor-smoke
URL=http://127.0.0.1:8080
WORK="$(mktemp -d)"
trap 'docker rm -f -v "$NAME" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

say() { printf '\n==> %s\n' "$*"; }

say '镜像自带的默认值'
test "$(docker run --rm --entrypoint printenv "$IMAGE" VPSMONITOR_STATE_DIR)" = '/data'
test "$(docker run --rm --entrypoint printenv "$IMAGE" TZ)" = 'Asia/Shanghai'
# 时区要对 Node 真正生效，而不只是一个环境变量
docker run --rm --entrypoint node "$IMAGE" -e '
  const text = new Date().toString();
  console.log(`  容器内时间：${text}`);
  process.exit(/GMT\+0800/.test(text) ? 0 : 1);
'

say '内置的默认配置能按默认值加载'
docker run --rm "$IMAGE" validate

say '只映射端口启动'
cat > "$WORK/config.yaml" <<'YAML'
global:
  interval: 1h
sources:
  - id: smoke
    name: 冒烟测试 · 第一版
    type: html
    url: http://127.0.0.1:9/
    interval: 1h
    items: { selector: '.item', name: '.n' }
YAML
docker run -d --name "$NAME" -p 8080:8080 -v "$WORK/config.yaml:/app/config/config.yaml:ro" "$IMAGE" >/dev/null

ready=''
for _ in $(seq 1 30); do
  if curl -fsS --max-time 2 "$URL/healthz" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [ -z "$ready" ]; then
  echo '看板没有在 30 秒内就绪，容器日志：'
  docker logs "$NAME" 2>&1 || true
  exit 1
fi
echo "  /healthz：$(curl -fsS "$URL/healthz")"
page="$(curl -fsS "$URL/")"
grep -q 'VPS 库存看板' <<< "$page" && echo '  看板页面：正常'
# 这份测试配置里没有写 state_dir：状态库仍然落到 /data，说明镜像自带的环境变量默认值起了作用
docker exec "$NAME" sh -c 'ls /data' | grep -q 'vpsmonitor.db' && echo '  状态库：已写入 /data'

say '映射进来的配置文件原地修改后自动热重载'
sed 's/第一版/第二版/' "$WORK/config.yaml" > "$WORK/next.yaml"
cat "$WORK/next.yaml" > "$WORK/config.yaml" # 原地覆盖，保持同一个文件（inode）
reloaded=''
for _ in $(seq 1 20); do
  status="$(curl -fsS "$URL/api/status" 2>/dev/null || true)"
  if grep -q '冒烟测试 · 第二版' <<< "$status"; then reloaded=1; break; fi
  sleep 1
done
if [ -z "$reloaded" ]; then
  echo '修改配置 20 秒后没有热重载，容器日志：'
  docker logs "$NAME" 2>&1 || true
  exit 1
fi
echo '  配置已热重载：数据源名称变成了“冒烟测试 · 第二版”'

say '容器日志'
docker logs "$NAME" 2>&1 || true

say '冒烟测试通过'
