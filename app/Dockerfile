FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY public ./public
COPY docs ./docs
COPY default-data ./default-data
COPY scripts/container-entrypoint.sh /usr/local/bin/character-studio-entrypoint

RUN chmod +x /usr/local/bin/character-studio-entrypoint \
  && mkdir -p /app/data /app/default-data \
  && chown -R node:node /app/data

ENV NODE_ENV=production
EXPOSE 3000 3004
ENTRYPOINT ["tini", "--", "character-studio-entrypoint"]
CMD ["node", "src/server.js"]
