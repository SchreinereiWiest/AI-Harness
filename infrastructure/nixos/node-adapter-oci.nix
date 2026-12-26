{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.harness-node-adapter-oci;
  native = config.services.harness-node-adapter;
  name = "harness-node-adapter";
  network = "harness-adapter-private";
  bridge = "har-adapter0";
  netService = "harness-adapter-network";
  containerService = "docker-" + name;
  address = cfg.network.address;
  endpoint = builtins.match "https://[a-zA-Z0-9.-]+:([0-9]{1,5})" native.gateway.url;
  gatewayPort = if endpoint == null then 0 else lib.toInt (builtins.head endpoint);
  ipv4 = lib.types.strMatching "[0-9]{1,3}(\\.[0-9]{1,3}){3}";
  subnet = lib.types.strMatching "[0-9]{1,3}(\\.[0-9]{1,3}){3}/[0-9]{1,2}";
  runtimePath = "/run/harness-adapter";
  statePath = "/var/lib/harness-adapter";
  hostState = "/var/lib/harness-adapter-oci";
  credentialPath = "/run/harness-credentials";
  jsonConfig = pkgs.writeText "harness-node-adapter-oci.json" (builtins.toJSON {
    inherit (native) alias port context output timeout tools;
    listen = address;
    gateway_url = native.gateway.url;
    gateway_ip = native.gateway.ip;
    run_dir = runtimePath;
    state = statePath;
    ca = "/etc/harness-adapter/ca.pem";
    model_calls = native.modelCalls;
    tool_calls = native.toolCalls;
    text_approved = native.textApproved;
    tools_approved = native.toolsApproved;
  });
in
{
  options.services.harness-node-adapter-oci = {
    enable = lib.mkEnableOption "the OCI variant of the Harness Node adapter";
    image = lib.mkOption {
      type = lib.types.strMatching "ghcr.io/schreinereiwiest/ai-harness/node-adapter@sha256:[a-f0-9]{64}";
      description = "Immutable digest reference published by the owner through build.sh.";
    };
    hostPort = lib.mkOption { type = lib.types.ints.between 1024 65535; default = 18442; };
    memoryMiB = lib.mkOption { type = lib.types.ints.between 512 8192; default = 2048; };
    network = {
      subnet = lib.mkOption { type = subnet; default = "172.30.240.0/29"; };
      gateway = lib.mkOption { type = ipv4; default = "172.30.240.1"; };
      address = lib.mkOption { type = ipv4; default = "172.30.240.2"; };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      { assertion = !native.enable; message = "Select only one Harness Node adapter variant."; }
      { assertion = pkgs.stdenv.hostPlatform.system == "x86_64-linux";
        message = "The published Harness Node adapter image targets linux/amd64."; }
      { assertion = config.virtualisation.oci-containers.backend == "docker" && config.virtualisation.docker.enable
          && !config.virtualisation.docker.rootless.enable && config.networking.nftables.enable;
        message = "Harness OCI requires the rootful Docker backend and active host nftables."; }
      { assertion = gatewayPort > 0 && gatewayPort <= 65535 &&
          !(builtins.elem native.gateway.ip [ cfg.network.address cfg.network.gateway ]);
        message = "Harness OCI requires a separate pinned HTTPS gateway."; }
      { assertion = native.output < native.context && lib.unique native.tools == native.tools
          && (native.tools != [ ]) == (native.toolCalls > 0)
          && (native.tools == [ ] || (native.textApproved && native.toolsApproved));
        message = "Harness OCI context and tool budgets must match the verified capabilities."; }
      { assertion = lib.all (path: !lib.hasPrefix "/nix/store/" path) [
          native.credentials.proxyTokenFile native.credentials.gatewayTokenFile
        ]; message = "Harness credentials must be provisioned outside the Nix store."; }
    ];

    systemd.tmpfiles.rules = [ "d ${hostState} 0700 10000 10000 -" ];

    virtualisation.oci-containers.containers.${name} = {
      inherit (cfg) image;
      ports = [ "127.0.0.1:${toString cfg.hostPort}:${toString native.port}" ];
      volumes = [
        "${jsonConfig}:/etc/harness-adapter/config.json:ro"
        "${native.gateway.caFile}:/etc/harness-adapter/ca.pem:ro"
        "${native.credentials.proxyTokenFile}:${credentialPath}/hermes-proxy-token:ro"
        "${native.credentials.gatewayTokenFile}:${credentialPath}/harness-gateway-token:ro"
        "${hostState}:${statePath}:rw"
      ];
      extraOptions = [
        "--platform=linux/amd64"
        "--network=${network}" "--ip=${address}"
        "--dns=127.0.0.1"
        "--read-only" "--cap-drop=ALL" "--security-opt=no-new-privileges"
        "--user=10000:10000" "--pids-limit=128"
        "--memory=${toString cfg.memoryMiB}m" "--stop-timeout=15"
        "--tmpfs=/tmp:rw,nosuid,nodev,size=256m,mode=1777"
        "--tmpfs=${runtimePath}:rw,nosuid,nodev,size=16m,mode=0700,uid=10000,gid=10000"
      ];
    };

    # Early DROP applies whether Docker installs iptables or nftables forwarding rules.
    networking.nftables.tables.harness_adapter_oci = {
      family = "inet";
      content = ''
        chain adapter_forward {
          type filter hook forward priority -10; policy accept;
          iifname "${bridge}" ip saddr ${address} ip daddr ${native.gateway.ip} tcp dport ${toString gatewayPort} ct state { new, established } accept
          iifname "${bridge}" drop
          oifname "${bridge}" ip saddr ${native.gateway.ip} ip daddr ${address} tcp sport ${toString gatewayPort} ct state established accept
          oifname "${bridge}" drop
        }
        chain adapter_host_input {
          type filter hook input priority -10; policy accept;
          iifname "${bridge}" ip saddr ${address} tcp sport ${toString native.port} ct state established accept
          iifname "${bridge}" drop
        }
      '';
    };

    systemd.services.${netService} = {
      description = "Check the dedicated Harness adapter bridge and egress guard";
      requires = [ "docker.service" "nftables.service" ];
      after = [ "docker.service" "nftables.service" ];
      before = [ "${containerService}.service" ];
      path = [ config.virtualisation.docker.package pkgs.nftables pkgs.jq ];
      serviceConfig = { Type = "oneshot"; RemainAfterExit = true; };
      script = ''
        nft list table inet harness_adapter_oci >/dev/null
        if ! docker network inspect ${network} >/dev/null 2>&1; then
          docker network create --driver bridge --ipv6=false \
            --subnet ${cfg.network.subnet} --gateway ${cfg.network.gateway} \
            --opt com.docker.network.bridge.name=${bridge} \
            --label ai-harness.adapter=managed ${network} >/dev/null
        fi
        docker network inspect ${network} | jq -e '.[0]
          | .Driver == "bridge" and .EnableIPv6 == false and .Internal == false
            and .Labels["ai-harness.adapter"] == "managed"
            and .Options["com.docker.network.bridge.name"] == "${bridge}"
            and .IPAM.Config == [{"Subnet":"${cfg.network.subnet}","Gateway":"${cfg.network.gateway}"}]
            and ([.Containers[]? | .Name] | all(. == "${name}"))' >/dev/null
      '';
    };
    systemd.services.${containerService} = {
      requires = [ "${netService}.service" ];
      after = [ "${netService}.service" ];
      bindsTo = [ "nftables.service" ];
    };
  };
}
