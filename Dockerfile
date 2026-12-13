# ── 构建阶段 ──────────────────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /home

# 安装编译原生模块所需的基础工具链 (python3/make/g++)，支持镜像源故障自愈与多轮重试
RUN for i in 1 2 3 4 5; do \
        (apk update && apk add --no-cache python3 make g++) && exit_code=0 && break || exit_code=$?; \
        echo "apk install failed with code $exit_code, switching to fallback mirror and retrying ($i/5)..."; \
        sed -i 's/dl-cdn.alpinelinux.org/mirrors.edge.kernel.org/g' /etc/apk/repositories 2>/dev/null || true; \
        sleep 3; \
    done; \
    if [ "$exit_code" -ne 0 ]; then echo "Failed to install build dependencies"; exit $exit_code; fi

# 先复制依赖清单，充分利用 Docker 层缓存
COPY package.json yarn.lock ./
COPY frontend/package.json frontend/package-lock.json* ./frontend/

# 安装根项目与前端全量依赖（含 devDependencies，编译 TypeScript 与 Vite 构建需要）
RUN yarn install --ignore-engines && cd frontend && (npm ci || npm install --no-audit --no-fund)

# 复制源码并编译
COPY . .

# 清理 vender 内非运行时目录（docs/example/test 等），避免带入最终镜像
RUN rm -rf vender/cloud189-sdk/docs vender/cloud189-sdk/example \
           vender/cloud189-sdk/test vender/cloud189-sdk/.git \
           vender/cloud189-sdk/.vscode vender/cloud189-sdk/.github

# 编译 TypeScript 后端与 Vue3 前端并同步静态资源（含二维码核心库与 dist/public）
RUN npx tsc && cp src/utils/qrcode-core.min.js dist/utils/qrcode-core.min.js && \
    cd frontend && npm run build && cd .. && \
    mkdir -p dist/public && cp -r frontend/dist/* dist/public/

# 原地裁剪 node_modules 为纯生产依赖（不重新下载，只删除 devDependencies）
# 同时清理编译中间产物与非运行时文件，进一步瘦身镜像体积：
RUN yarn install --production --ignore-engines && \
    yarn cache clean && \
    rm -rf node_modules/.cache \
           node_modules/typeorm/browser \
           node_modules/better-sqlite3/deps \
           node_modules/better-sqlite3/src \
           node_modules/better-sqlite3/prebuilds \
           node_modules/better-sqlite3/build/Release/obj.target \
           node_modules/better-sqlite3/build/Release/.deps && \
    find node_modules \( -name "*.d.ts" -o -name "*.d.ts.map" -o -name "*.js.map" -o -name "*.tsbuildinfo" -o -name "*.flow" \) -delete && \
    find node_modules \( -name "README*" -o -name "CHANGELOG*" -o -name "LICENSE*" -o -name "HISTORY*" \) -not -path "*/bin/*" -delete 2>/dev/null || true && \
    find node_modules -type d \( -name "test" -o -name "tests" -o -name "__tests__" -o -name "docs" -o -name "example" -o -name "examples" -o -name ".github" \) -prune -exec rm -rf {} + 2>/dev/null || true

# ── 生产阶段 ──────────────────────────────────────────────────────────────────
FROM node:22-alpine AS production

WORKDIR /home

ARG APP_VERSION=dev

# 安装系统运行时包、设置时区、安装 su-exec 降权工具并创建持久化目录（媒体探针已改用内置 mediainfo.js WASM，无需安装 ffmpeg）
RUN for i in 1 2 3 4 5; do \
        (apk update && apk add --no-cache ca-certificates tzdata su-exec) && exit_code=0 && break || exit_code=$?; \
        echo "apk install failed with code $exit_code, switching to fallback mirror and retrying ($i/5)..."; \
        sed -i 's/dl-cdn.alpinelinux.org/mirrors.edge.kernel.org/g' /etc/apk/repositories 2>/dev/null || true; \
        sleep 3; \
    done; \
    if [ "$exit_code" -ne 0 ]; then echo "Failed to install production dependencies"; exit $exit_code; fi && \
    ln -sf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime && \
    echo "Asia/Shanghai" > /etc/timezone && \
    mkdir -p /home/data /home/strm

# 直接复制 Builder 中已裁剪的 node_modules 与编译产物（包含 dist/public）
COPY --from=builder /home/node_modules ./node_modules
COPY --from=builder /home/dist ./dist
COPY --from=builder /home/package.json ./

# 引入容器权限自愈入口脚本（清理可能存在的 Windows CRLF 换行符）
COPY docker-entrypoint.sh /usr/local/bin/
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && \
    chmod +x /usr/local/bin/docker-entrypoint.sh

ENV TZ=Asia/Shanghai
ENV NODE_ENV=production
ENV npm_config_cache=/tmp/.npm
ENV APP_VERSION=${APP_VERSION}

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

VOLUME ["/home/data", "/home/strm"]
EXPOSE 3000
ENTRYPOINT ["docker-entrypoint.sh"]
# 直接 exec 启动 node，避免 npm 常驻父进程占用额外内存，并启用紧凑堆内存策略
CMD ["sh", "-c", "node ./node_modules/typeorm/cli.js migration:run -d dist/database/index.js && exec node --max-old-space-size=256 --optimize-for-size dist/index.js"]
