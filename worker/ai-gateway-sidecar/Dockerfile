# Experiential's AI-gateway sidecar, as a build stage for the platform's api image
# (platform docker/api/Dockerfile, build arg HELICONE_AIGW_SIDECAR_IMAGE). Build from
# the repository root:
#   docker build -f worker/ai-gateway-sidecar/Dockerfile -t ai-gateway-sidecar .
# The platform copies /opt/helicone-aigw (a Node binary and the bundled sidecar) into
# the Helicone proxy service's container, where it listens on loopback only: /build
# puts provider credentials on a request, so it must never leave the pod.
# The final stage is Debian (glibc), the same libc as the platform's api image.
FROM public.ecr.aws/docker/library/node:22-alpine AS build
WORKDIR /repo
COPY . .
RUN yarn install --frozen-lockfile --ignore-scripts \
 && cd worker && node ai-gateway-sidecar/build.mjs /out/sidecar.mjs

FROM public.ecr.aws/docker/library/node:22-bookworm-slim
RUN mkdir -p /opt/helicone-aigw/bin \
 && cp /usr/local/bin/node /opt/helicone-aigw/bin/node
COPY --from=build /out/sidecar.mjs /opt/helicone-aigw/sidecar.mjs
USER node
ENV AIGW_SIDECAR_HOST=127.0.0.1 AIGW_SIDECAR_PORT=8797
CMD ["/opt/helicone-aigw/bin/node", "/opt/helicone-aigw/sidecar.mjs"]
