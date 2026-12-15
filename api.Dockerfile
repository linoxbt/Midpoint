# The Midpoint API (Next.js route handlers: price signer, attestation log,
# deals lists, Blinks, faucet), as deployed on Railway. The pages are served
# from Netlify; see netlify.toml. No secret is baked into the image: Railway
# injects them at run time.
FROM node:22-bookworm-slim
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo
COPY . .
# NEXT_PUBLIC_* values are inlined at build time, so the build sees them.
ARG NEXT_PUBLIC_SOLANA_CLUSTER NEXT_PUBLIC_RPC_URL NEXT_PUBLIC_PROGRAM_ID NEXT_PUBLIC_APP_URL FRONTEND_ORIGIN
RUN pnpm install --frozen-lockfile && pnpm --filter @midpoint/app build
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["sh", "-c", "pnpm --filter @midpoint/scripts migrate && pnpm --filter @midpoint/app start"]
