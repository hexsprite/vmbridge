# VM Bridge in a container: what Railway's VM Bridge template builds and runs (see docs/railway.md). It builds the
# same single executable a release has, from this checkout, so a template update is the commit it was built from.

# The Bun that package.json's packageManager names.
FROM oven/bun:1.4.4 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile
RUN bun run compile

FROM debian:trixie-slim
# openssh-client: VM Bridge reaches Vast.ai and AWS VMs with ssh, and makes its key with ssh-keygen.
# procps: `ps` tells a pid file left by the last container apart from a live VM Bridge.
# tini: passes the stop signal on to VM Bridge, which puts idle VMs to sleep before it exits, and reaps ssh's processes.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssh-client procps tini \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/dist/vmbridge /usr/local/bin/vmbridge
COPY LICENSE THIRD_PARTY_NOTICES.md /usr/share/doc/vmbridge/
RUN ln -s vmbridge /usr/local/bin/vb

# Everything VM Bridge saves: the database, SSH keys and, without VMBRIDGE_ENCRYPTION_KEY, the encryption key. Mount
# a volume here, or it is lost on every redeploy. Volumes are owned by root, so VM Bridge runs as root.
ENV VMBRIDGE_HOME=/data
# Every network in the container, since the host's proxy forwards to it. VM Bridge listens on PORT when the host sets it.
ENV VMBRIDGE_HOST=0.0.0.0
EXPOSE 3774

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "exec vmbridge run --port \"${PORT:-3774}\""]
