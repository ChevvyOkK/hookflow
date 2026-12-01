# One image for every service: the monorepo is built once, the command picks the process.
# Deliberately simple (dev dependencies stay in the image); slimming it is a later concern.
FROM node:22-alpine
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/dashboard/package.json apps/dashboard/
COPY packages/db/package.json packages/db/
COPY packages/core/package.json packages/core/
COPY packages/sdk/package.json packages/sdk/
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
RUN chown -R node:node /app
USER node
