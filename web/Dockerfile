# 试传页服务镜像：静态页面 + 试传任务 API + 共享原始 HTTP 客户端
FROM node:20-alpine
WORKDIR /app

COPY package.json /app/package.json
COPY web/package.json /app/web/package.json
COPY web/src /app/web/src
COPY web/public /app/web/public
COPY lib /app/lib

ENV WEB_PORT=8088 \
    PUBLIC_DIR=/app/web/public \
    PROXY_URL=http://proxy:8080

EXPOSE 8088

CMD ["node", "/app/web/src/server.js"]
