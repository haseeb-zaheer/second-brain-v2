FROM node:22.22.2-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/ ./src/
USER node
CMD ["node", "src/server.js"]
