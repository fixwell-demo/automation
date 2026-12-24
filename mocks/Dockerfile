FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /app
COPY src/ src/

USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/__control/health" || exit 1
CMD ["node", "src/server.ts"]
