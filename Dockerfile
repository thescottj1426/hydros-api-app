# Multi-stage: compile with tsc in a build stage, run plain Node in the runtime stage so
# tsx and devDependencies never ship in the running container.

FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY db/schema.sql ./dist/worker/schema.sql
CMD ["node", "dist/worker/index.js"]
