FROM docker.io/nixos/nix:2.34.8-amd64@sha256:c03c1081ba8fb98528dee2a677dee6f42bdddb6b90e1c14c67aba8c1e31ed4bb AS build
WORKDIR /src
COPY flake.nix flake.lock ./
COPY infrastructure/nixos/node-adapter-package.nix infrastructure/nixos/node-adapter.nix infrastructure/nixos/node-adapter-oci.nix infrastructure/nixos/
COPY apps/node-adapter/src/harness_node_adapter/*.py apps/node-adapter/src/harness_node_adapter/

# The disposable builder inherits Docker isolation. The runtime keeps its own Bubblewrap preflight.
RUN nix --extra-experimental-features 'nix-command flakes' --option sandbox false \
      build --no-update-lock-file --no-write-lock-file 'path:/src#harness-node-adapter' --out-link /adapter \
    && mkdir -p /image/nix/store /image/bin /image/etc /image/run /image/tmp /image/var/lib/harness-adapter \
    && nix-store --query --requisites /adapter > /closure \
    && while IFS= read -r path; do cp -a "$path" /image/nix/store/; done < /closure \
    && ln -s "$(readlink /adapter)/bin/harness-node-adapter" /image/bin/harness-node-adapter \
    && printf 'harness:x:10000:10000:Harness Node adapter:/nonexistent:/nonexistent\n' > /image/etc/passwd \
    && printf 'harness:x:10000:\n' > /image/etc/group \
    && chmod 1777 /image/tmp \
    && chown 10000:10000 /image/var/lib/harness-adapter

FROM scratch AS production
COPY --from=build /image/ /
ARG SOURCE_REVISION=unknown
LABEL org.opencontainers.image.source="https://github.com/SchreinereiWiest/AI-Harness" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.version="0.1.0" \
      de.ai-harness.hermes.revision="064c0c9df2d1df27a813b5978bcd11fd757dcb2d"
USER 10000:10000
EXPOSE 18442
HEALTHCHECK --interval=15s --timeout=3s --start-period=35s \
  CMD ["/bin/harness-node-adapter", "--container", "--check-health", "--config", "/etc/harness-adapter/config.json"]
ENTRYPOINT ["/bin/harness-node-adapter", "--container"]
CMD ["--config", "/etc/harness-adapter/config.json", "--credentials", "/run/harness-credentials"]
