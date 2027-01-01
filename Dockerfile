FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run lint && npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4174 FATE_DATABASE_DIR=/app/data FATE_AGENT_WORKSPACES_ROOT=/app/workspace FATE_TRUST_PROXY=1 OLLAMA_ENABLED=false
WORKDIR /app
RUN groupadd --system fate && useradd --system --gid fate --home /app fate
COPY --from=build --chown=fate:fate /app/package.json /app/package-lock.json ./
COPY --from=build --chown=fate:fate /app/node_modules ./node_modules
COPY --from=build --chown=fate:fate /app/dist ./dist
RUN mkdir -p /app/data /app/workspace && chown -R fate:fate /app/data /app/workspace
USER fate
EXPOSE 4174
VOLUME ["/app/data", "/app/workspace"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "const port=process.env.PORT||4174;fetch('http://127.0.0.1:'+port+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
