# ==========================================================================
# Droguería Específica — Dockerfile multi-stage (Fase 1)
#
# Runtime de la app: Debian 13 "trixie" (NO Alpine para Next.js).
# Postgres usa Alpine en docker-compose (patrón validado).
#
# Stages:
#   base     -> node trixie + pnpm 12.4.1 (Corepack)
#   deps     -> instala dependencias (frozen lockfile)
#   builder  -> prisma generate + next build (standalone)
#   migrate  -> aplica migraciones (corre y termina; usado por compose)
#   seed     -> carga datos iniciales (corre y termina; usado por compose)
#   runner   -> imagen final mínima (trixie-slim), usuario no-root
# ==========================================================================

# ---------- base ----------
FROM node:24.22.1-trixie AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@12.4.1 --activate
WORKDIR /app

# ---------- deps ----------
FROM base AS deps
# Manifiestos + schema de Prisma (el postinstall corre `prisma generate` y los
# build scripts del allowlist —incluido @prisma/engines— bajan el schema engine
# que Migrate necesita, en BUILD como root; así Migrate corre sin red ni write).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/web/package.json ./apps/web/package.json
COPY apps/web/prisma.config.ts ./apps/web/prisma.config.ts
COPY apps/web/prisma ./apps/web/prisma
# install tolera builds ignorados (exit 0); luego `rebuild` ejecuta los build
# scripts del allowlist (incl. @prisma/engines -> schema engine para Migrate).
RUN pnpm install --frozen-lockfile --config.strict-dep-builds=false \
 && pnpm rebuild

# ---------- builder ----------
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY . .
# build = `prisma generate && next build` (ver apps/web/package.json)
# La versión se incrusta ANTES de compilar: `NEXT_PUBLIC_*` se resuelve en
# tiempo de build, así que el bundle del cliente queda marcado con el commit que
# lo generó. Pasarla en runtime no serviría — el cliente ya está compilado.
#
# No se lee de `.git`: la imagen final no lo tiene, y depender de él ataría el
# build a que el contexto sea un repositorio.
ARG APP_VERSION=unknown
ENV NEXT_PUBLIC_APP_VERSION=$APP_VERSION
RUN pnpm --filter @drogueria/web build

# ---------- migrate ----------
# Aplica migraciones antes de levantar la web. Sin secretos en build:
# DATABASE_URL se inyecta en runtime (docker-compose).
FROM deps AS migrate
# deps ya tiene prisma.config.ts, el schema, las migraciones y el schema engine.
# Ejecutamos el shim de Prisma (node_modules/.bin/prisma) directo vía su shebang
# (sin pnpm) para evitar el "deps status check" de runtime (re-install) y las
# descargas de corepack.
WORKDIR /app/apps/web
USER node
CMD ["node_modules/.bin/prisma", "migrate", "deploy"]

# ---------- seed ----------
# Ejecuta el seed después de las migraciones. Usa builder porque seed.ts importa
# código de la app y el Prisma Client generado durante el build.
FROM builder AS seed
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
CMD ["node_modules/.bin/prisma", "db", "seed"]

# ---------- audited repair ----------
# La reparación importa servicios de la app y el Prisma Client generado, igual
# que el seed. Un target basado en `deps` compila migraciones pero no contiene
# esos módulos y falla recién durante una ventana operativa.
FROM builder AS repair
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/repair-product-identity.ts"]

# ---------- Orion code spelling normalization (rename only; no merge) ----------
FROM builder AS repair-codes
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/normalize-orion-codes.ts"]

# ---------- Orion same-core merge (WINDOW 3) ----------
FROM builder AS repair-merges
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/merge-orion-conflicts.ts"]

# ---------- Reclaim pending claims that exceed physical stock ----------
FROM builder AS repair-claims
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/reconcile-pending-claims.ts"]

# ---------- One-time #332 repair: physical-total batches + real reservations ----------
FROM builder AS repair-invariant
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/repair-inventory-invariant.ts"]

# ---------- S9: release phantom reservations of an explicit pending list ----------
# Dry-run by default. `--apply` needs CONFIRM_REPAIR_APPLY plus DEPLOY_TARGET ==
# HOST_HOSTNAME, both passed per invocation with `docker compose run -e`.
FROM builder AS release-phantom-claims
WORKDIR /app/apps/web
ENV PATH="/app/apps/web/node_modules/.bin:/app/node_modules/.bin:$PATH"
USER node
ENTRYPOINT ["node_modules/.bin/tsx", "prisma/release-phantom-claims.ts"]

# ---------- runner ----------
FROM node:24.22.1-trixie-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# Endurecimiento de la imagen que se despliega (lo exige el escaneo de Trivy
# en CI, que bloquea HIGH/CRITICAL con parche disponible):
# - `apt-get upgrade`: la imagen oficial de Node se publica con los paquetes de
#   Debian de ese día; los parches de seguridad posteriores (+deb13uN) llegan
#   por trixie-security y solo entran si se actualizan al construir.
# - Se quitan npm y Corepack: el runner ejecuta `node server.js` y nada más.
#   El npm que trae la imagen arrastra sus propias dependencias vulnerables
#   (tar, ip-address, brace-expansion), y lo que no está instalado no se puede
#   explotar. El healthcheck y deploy.sh solo usan `node`.
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# Salida standalone (incluye server.js + node_modules mínimos).
COPY --from=builder --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=builder --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=node:node /app/apps/web/public ./apps/web/public

USER node
EXPOSE 3000

# DATABASE_URL es validado por la app (fail-fast) en runtime, no en build.
CMD ["node", "apps/web/server.js"]
