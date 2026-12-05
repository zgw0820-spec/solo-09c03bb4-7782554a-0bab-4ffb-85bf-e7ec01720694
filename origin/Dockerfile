# 样例制品库源站镜像（零 npm 依赖）
FROM node:20-alpine
WORKDIR /app

COPY package.json /app/package.json
COPY origin/package.json /app/origin/package.json
COPY origin/src /app/origin/src

ENV ORIGIN_PORT=9000 \
    SEED_PACKAGE_NAMES=existing-pkg.bin,gsb-base-1.0.0.tar.gz

EXPOSE 9000

CMD ["node", "/app/origin/src/server.js"]
