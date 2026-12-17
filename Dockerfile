# Build with: docker build --target runtime -t <service> .  (the registry defaults to Verdaccio on the host; override with --build-arg NPM_REGISTRY=...)
FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base
ARG NPM_REGISTRY=http://host.docker.internal:4873
WORKDIR /app
RUN npm install -g pnpm@12.21.0 && echo "@barpraza:registry=$NPM_REGISTRY" > .npmrc
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS dev
RUN pnpm install --frozen-lockfile
COPY . .
CMD ["pnpm", "dev"]

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
RUN pnpm install --frozen-lockfile --prod

FROM node:22-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --only-upgrade libpam0g libpam-modules libpam-modules-bin libpam-runtime libzstd1 zlib1g bsdutils libblkid1 libc-bin libc6 libmount1 libsmartcols1 libuuid1 login mount passwd util-linux util-linux-extra && rm -rf /var/lib/apt/lists/*
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json routes.yaml ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://localhost:'+(process.env.PORT||3000)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
