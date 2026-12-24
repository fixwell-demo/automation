FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

WORKDIR /app
COPY src/ src/

USER node
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-8080}/__control/health" || exit 1
CMD ["node", "src/server.ts"]
