FROM node:24-bookworm-slim AS studio
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile
COPY apps ./apps
COPY packages ./packages
COPY vite.config.ts ./
RUN pnpm build && pnpm prune --prod

FROM python:3.12-slim-bookworm
COPY --from=ghcr.io/astral-sh/uv:0.13.12 /uv /usr/local/bin/uv
COPY --from=studio /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
ENV HOST=0.0.0.0 PORT=4174 UV_LINK_MODE=copy PYTHONDONTWRITEBYTECODE=1
COPY services/compiler/pyproject.toml services/compiler/uv.lock ./services/compiler/
RUN uv sync --project services/compiler --locked --no-dev --no-cache --compile-bytecode
COPY services/compiler/contour_core ./services/compiler/contour_core
COPY --from=studio /app/node_modules ./node_modules
COPY --from=studio /app/apps/studio/dist ./apps/studio/dist
COPY apps/server ./apps/server
COPY packages ./packages
COPY scripts/run.mjs ./scripts/run.mjs
COPY package.json ./
USER 10001:10001
EXPOSE 4174
CMD ["node", "scripts/run.mjs", "start"]
