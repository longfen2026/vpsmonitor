# 三阶段：装依赖 → 编译 → 运行。依赖全部是纯 JS，没有原生编译，构建不依赖编译工具链。
# 当前只支持服务端渲染的页面 / JSON 接口；需要无头浏览器的站点暂未支持。
#
# 前两个阶段固定在构建机上执行（--platform=$BUILDPLATFORM）：交叉构建 arm64 镜像时，
# npm 和 tsc 不必在模拟环境里跑，只有最后的运行阶段按目标平台生成。产物都是纯 JS，
# 所以在 amd64 上装出来的 node_modules 放进 arm64 镜像同样能用。

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY ui ./ui
COPY scripts ./scripts
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
# 最简运行只需要映射端口：docker run -d -p 8080:8080 <镜像>。下面两项是镜像自带的默认值，都可以用 -e 覆盖。
# VPSMONITOR_STATE_DIR 让配置里没写 state_dir 的自定义配置也把状态库存到 /data（/app 对 node 用户不可写）
ENV TZ=Asia/Shanghai \
    VPSMONITOR_STATE_DIR=/data
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/scripts/healthcheck.mjs ./scripts/healthcheck.mjs
# 内置仓库里的默认配置。它只含 ${变量名} 占位，不含密钥（密钥放 .env 或环境变量，不要写进 config.yaml）。
# 要用自己的配置时，把宿主机上含 config.yaml 的目录映射到 /app/config，映射后会盖掉这份内置配置。
# 属主设为 node：看板的配置编辑器要能改写这份文件（首次运行向导导入配置也写它）
COPY --chown=node:node config/config.yaml ./config/config.yaml
# 以非 root 运行；/data 必须归 node 用户所有，所以状态库用具名卷挂载它
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["run"]
