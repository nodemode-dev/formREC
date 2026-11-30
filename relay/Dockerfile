# A FormRec relay. Build from the repository root:
#   docker build -f relay/Dockerfile -t formrec-relay .
#   docker run -p 8780:8780 -v formrec-relay:/data -e FORMREC_RELAY_URL=https://relay.example.com formrec-relay
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
# The relay never opens a browser, so no browser download is needed for the build.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY assets ./assets
COPY demos ./demos
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    FORMREC_RELAY_DATA=/data \
    PORT=8780
COPY package.json package-lock.json LICENSE NOTICE.md THIRD-PARTY-NOTICES.txt ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 8780
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8780)+'/relay-api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/src/cli.js", "relay"]
