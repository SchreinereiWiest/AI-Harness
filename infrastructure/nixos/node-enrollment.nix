{ config, lib, options, pkgs, ... }:
let
  cfg = config.services.harness-node-enrollment;
  stateDir = "/var/lib/harness-node";
  proxyPolicy = pkgs.writeText "harness-node-proxy.json" (builtins.toJSON {
    inherit (cfg.proxy) host listen sources services relay;
  });
  emptyProxy = pkgs.writeText "harness-node-proxy-bootstrap.json" (builtins.toJSON {
    admin = { listen = "unix/${stateDir}/caddy-admin.sock"; config.persist = false; };
    logging.logs.default = { level = "ERROR"; writer.output = "discard"; };
  });
  local = kind: file: "${stateDir}/local/${kind}/${file}";
  args = [
    "--state" "/var/lib/harness-node"
    "--origin" cfg.origin
    "--ca" cfg.caFile
    "--desired-key" cfg.desiredKeyFile
  ]
  ++ lib.optionals (cfg.serverName != null) [ "--server-name" cfg.serverName ]
  ++ lib.optional (cfg.relay || cfg.proxy.relay != null) "--relay"
  ++ lib.optionals cfg.proxy.enable [ "--proxy-policy" "${proxyPolicy}" ]
  ++ lib.optionals (cfg.nvidiaSmi != null) [ "--nvidia-smi" cfg.nvidiaSmi ]
  ++ lib.concatMap (service: [ "--allow-service" service ]) cfg.allowedServices;
in
{
  options.services.harness-node-enrollment = {
    enable = lib.mkEnableOption "AI Harness native node enrollment";
    package = lib.mkOption { type = lib.types.package; };
    origin = lib.mkOption { type = lib.types.strMatching "https://[a-zA-Z0-9.:-]+"; };
    caFile = lib.mkOption { type = lib.types.str; };
    nodeCaFile = lib.mkOption { type = lib.types.str; default = cfg.caFile; };
    desiredKeyFile = lib.mkOption { type = lib.types.str; };
    serverName = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    relay = lib.mkEnableOption "the local relay certificate";
    nvidiaSmi = lib.mkOption { type = lib.types.nullOr lib.types.str; default = null; };
    allowedServices = lib.mkOption {
      type = lib.types.listOf (lib.types.enum [
        "COMPUTE_OLLAMA" "COMPUTE_TELEMETRY" "COMPUTE_INFERENCE"
        "COMPUTE_HERMES" "COMPUTE_SPEECH" "COMPUTE_COMFY" "COMPUTE_MULTIMODAL"
      ]);
      default = [ ];
    };
    controlPlaneNetworks = lib.mkOption { type = lib.types.listOf lib.types.str; };
    uid = lib.mkOption { type = lib.types.ints.positive; default = 976; };
    proxy = {
      enable = lib.mkEnableOption "the private managed Caddy transport";
      host = lib.mkOption { type = lib.types.str; };
      listen = lib.mkOption { type = lib.types.str; };
      sources = lib.mkOption { type = lib.types.listOf lib.types.str; };
      services = lib.mkOption {
        type = lib.types.attrsOf (lib.types.submodule {
          options = {
            prefix = lib.mkOption { type = lib.types.strMatching "(/[a-zA-Z0-9_-]+)*"; };
            port = lib.mkOption { type = lib.types.ints.between 1024 65535; };
            localPort = lib.mkOption { type = lib.types.ints.between 1024 65535; };
          };
        });
        default = { };
      };
      relay = lib.mkOption {
        type = lib.types.nullOr (lib.types.submodule {
          options = {
            port = lib.mkOption { type = lib.types.ints.between 1024 65535; };
            gatewayAddress = lib.mkOption { type = lib.types.str; };
            gatewayPort = lib.mkOption { type = lib.types.ints.between 1024 65535; default = 9443; };
            gatewayName = lib.mkOption { type = lib.types.str; };
            gatewayCaFile = lib.mkOption { type = lib.types.str; };
          };
        });
        default = null;
      };
    };
  };

  config = lib.mkIf cfg.enable (lib.mkMerge [ {
    assertions = [
      { assertion = cfg.controlPlaneNetworks != [ ]; message = "Configure the node enrollment control-plane networks."; }
      { assertion = !cfg.proxy.enable || cfg.proxy.sources != [ ];
        message = "Configure the private source CIDRs for the Harness node proxy."; }
      { assertion = !cfg.proxy.enable || (cfg.serverName == cfg.proxy.host &&
          lib.all (name: builtins.elem name cfg.allowedServices) (builtins.attrNames cfg.proxy.services));
        message = "The managed proxy must use the enrolled DNS name and approved local providers."; }
      { assertion = cfg.allowedServices == [ ] || cfg.serverName != null; message = "Credential provisioning needs an approved node DNS name."; }
    ];
    users.groups.harness-node = { };
    users.users.harness-node = {
      isSystemUser = true;
      group = "harness-node";
      inherit (cfg) uid;
    };
    environment.systemPackages = [ cfg.package ];
    systemd.services.harness-node-management = {
      description = "AI Harness node management";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ] ++ lib.optional cfg.proxy.enable "harness-node-proxy.service";
      wants = [ "network-online.target" ] ++ lib.optional cfg.proxy.enable "harness-node-proxy.service";
      serviceConfig = {
        User = "harness-node";
        Group = "harness-node";
        StateDirectory = "harness-node";
        StateDirectoryMode = "0700";
        UMask = "0077";
        ExecStart = "${lib.getExe cfg.package} ${lib.escapeShellArgs args} manage";
        Restart = "on-failure";
        RestartSec = 10;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        NoNewPrivileges = true;
        CapabilityBoundingSet = "";
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
        IPAddressDeny = "any";
        IPAddressAllow = [ "localhost" ] ++ cfg.controlPlaneNetworks;
      };
    };
  }
  (lib.mkIf cfg.proxy.enable {
    systemd.services.harness-node-proxy = {
      description = "Private AI Harness provider and gateway TLS proxy";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      serviceConfig = {
        User = "harness-node";
        Group = "harness-node";
        StateDirectory = "harness-node";
        StateDirectoryMode = "0700";
        UMask = "0077";
        ExecStart = "${lib.getExe pkgs.caddy} run --config ${emptyProxy}";
        Restart = "on-failure";
        NoNewPrivileges = true;
        CapabilityBoundingSet = "";
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
        IPAddressDeny = "any";
        IPAddressAllow = [ "localhost" ] ++ cfg.controlPlaneNetworks ++ cfg.proxy.sources;
      };
    };
  })
  (lib.optionalAttrs (options.services ? harness-node-adapter) (lib.mkIf (cfg.proxy.enable && cfg.proxy.relay != null &&
    cfg.proxy.services ? COMPUTE_HERMES && config.services.harness-node-adapter.enable) {
    services.harness-node-adapter = {
      apiClientUid = lib.mkDefault cfg.uid;
      credentials.proxyTokenFile = lib.mkDefault (local "COMPUTE_HERMES" "proxy-token");
      credentials.gatewayTokenFile = lib.mkDefault (local "COMPUTE_HERMES" "gateway-token");
      gateway = {
        port = lib.mkDefault cfg.proxy.relay.port;
        unit = lib.mkDefault "harness-node-proxy.service";
        caFile = lib.mkDefault cfg.nodeCaFile;
      };
    };
    systemd.services.harness-node-adapter.after = [ "harness-node-management.service" ];
    systemd.paths.harness-node-adapter = {
      wantedBy = [ "multi-user.target" ];
      pathConfig.PathExists = local "COMPUTE_HERMES" "proxy-token";
    };
  }))
  (lib.optionalAttrs (options.services ? harness-speech-bridge) (lib.mkIf (cfg.proxy.enable &&
    cfg.proxy.services ? COMPUTE_SPEECH && config.services.harness-speech-bridge.enable) {
    services.harness-speech-bridge.caddyUid = lib.mkDefault cfg.uid;
    services.harness-speech-bridge.credentials.proxyTokenFile = lib.mkDefault (local "COMPUTE_SPEECH" "proxy-token");
    systemd.services.harness-speech-bridge.after = [ "harness-node-management.service" ];
    systemd.paths.harness-speech-bridge = {
      wantedBy = [ "multi-user.target" ];
      pathConfig.PathExists = local "COMPUTE_SPEECH" "proxy-token";
    };
  }))
  (lib.optionalAttrs (options.services ? harness-multimodal-bridge) (lib.mkIf (cfg.proxy.enable &&
    cfg.proxy.services ? COMPUTE_MULTIMODAL && config.services.harness-multimodal-bridge.enable) {
    services.harness-multimodal-bridge.credentialFile = lib.mkDefault (local "COMPUTE_MULTIMODAL" "proxy-token");
    systemd.services.harness-multimodal-bridge.after = [ "harness-node-management.service" ];
    systemd.paths.harness-multimodal-bridge = {
      wantedBy = [ "multi-user.target" ];
      pathConfig.PathExists = local "COMPUTE_MULTIMODAL" "proxy-token";
    };
  }))
  ]);
}
