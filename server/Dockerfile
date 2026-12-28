# Moox v5 服务端镜像（多阶段：build → dist + 同一 build 阶段裁剪后的生产 node_modules 运行时）。
# 构建上下文：仓库根（docker-compose.yml build.context = ".."，dockerfile = "server/Dockerfile"）。
# 原因：extract.ts / safe-fetch.ts 单源 import ../../../client-core/private-host.js，tsup 构建期需读取该源文件；
# 经 bundle 后 dist/index.js 为单文件（仅 better-sqlite3/pino/nodemailer 为 external），运行时无需 client-core 目录。
# 从仓库根直接构建：docker build -t moox-server -f server/Dockerfile .

FROM node:22-slim AS build
WORKDIR /app
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json server/tsup.config.ts server/drizzle.config.ts ./
COPY server/src ./src
COPY server/migrations ./migrations
# 共享纯 ESM 单源模块：extract.ts 在 /app/src/services/，../../../client-core 解析到 /client-core
COPY client-core /client-core
# 先构建再裁剪生产依赖（npm prune 会移除 tsup/typescript 等 devDependencies，顺序不可颠倒）
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
ENV NODE_ENV=production
# 交付契约（P-118 方案 a）：官方镜像内置发行版 Chromium，SPA 渲染救援开箱可用。
# Debian Chromium 自带 chrome-sandbox setuid helper，配合非 root USER node 保留沙箱隔离（默认不加 --no-sandbox）。
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV MOOX_RENDER_BROWSER=/usr/bin/chromium

WORKDIR /app
# 生产依赖直接从同一 build 阶段复制：同基础镜像同 glibc ABI，better-sqlite3 已编译好的 .node 原生绑定一并带走，
# runtime 阶段不再执行任何 npm 安装/下载（已用 build 阶段 npm prune 裁剪掉 devDependencies）。
COPY server/package.json server/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
# 产物 + 迁移 SQL + 静态 Web 资源（resolveWebDir 兜底路径：dist/../src/web）
COPY --from=build /app/dist ./dist
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/src/web ./src/web
# 数据卷挂载点（SQLite WAL + outbox）：非 root 用户 node 可写
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]
EXPOSE 8787
USER node
# 生产必须注入 MOOX_AUTH_SECRET（缺失拒绝启动，见 src/config.ts fail-fast）
# 渲染运行提示：受限容器若禁用 user namespaces 且 setuid sandbox 不可用，Chrome 沙箱可能启动失败；
# 渲染失败会自动回落静态抽取。切勿在生产用 root+--no-sandbox 兜底（需沙箱降级仅限隔离测试设 MOOX_RENDER_NO_SANDBOX=1）。
CMD ["node", "dist/index.js"]
