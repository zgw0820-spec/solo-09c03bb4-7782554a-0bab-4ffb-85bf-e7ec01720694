# 分站门控代理镜像（零 npm 依赖，仅拷贝源码）
FROM node:20-alpine
WORKDIR /app

COPY package.json /app/package.json
COPY proxy/package.json /app/proxy/package.json
COPY proxy/src /app/proxy/src

ENV PROXY_PORT=8080 \
    PROXY_DEFAULT_WAIT_MS=1500

EXPOSE 8080

# 容器内由 compose 注入 ORIGIN_URL=http://origin:9000
CMD ["node", "/app/proxy/src/server.js"]
