# The Experiential log builder: the Helicone proxy service's sidecar
# (platform explabs/helicone/log_builder.py). Build from the repository root:
#   docker build -f worker/log-builder/Dockerfile -t log-builder .
# Loopback only, no credential, no outbound call: it turns a finished request into
# the worker's HeliconeLog with Helicone's own code (src/lib/experiential/logBuilder.ts).
FROM public.ecr.aws/docker/library/node:22-alpine AS build
WORKDIR /repo
COPY . .
RUN yarn install --frozen-lockfile --ignore-scripts \
 && cd worker && node log-builder/build.mjs /out/server.mjs

FROM public.ecr.aws/docker/library/node:22-alpine
COPY --from=build /out/server.mjs /app/server.mjs
USER node
ENV LOG_BUILDER_MAIN=1 LOG_BUILDER_PORT=8790
CMD ["node", "/app/server.mjs"]
