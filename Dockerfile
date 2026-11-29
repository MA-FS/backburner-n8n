# Sandbox + console image (vendor mocks, LLM gateway, demo console).
FROM node:24.22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY contracts ./contracts
COPY fixtures/seed/packs.ts ./fixtures/seed/packs.ts
RUN npx tsc -p tsconfig.build.json && npm prune --omit=dev

FROM node:24.22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY fixtures ./fixtures
COPY workflows ./workflows
USER node
EXPOSE 3000
CMD ["node", "dist/src/server.js"]
