{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.harness-node-adapter;
  runtime = "/run/" + cfg.runtimeDirectory;
  state = "/var/lib/" + cfg.stateDirectory;
  configuration = pkgs.writeText "harness-node-adapter.json" (builtins.toJSON {
    inherit (cfg) alias listen port context output timeout tools;
    gateway_url = cfg.gateway.url;
    gateway_ip = cfg.gateway.ip;
    run_dir = runtime;
    inherit state;
    ca = cfg.gateway.caFile;
    model_calls = cfg.modelCalls;
    tool_calls = cfg.toolCalls;
    text_approved = cfg.textApproved;
    tools_approved = cfg.toolsApproved;
  });
  directoryName = lib.types.strMatching "[a-z][a-z0-9-]{0,20}";
in
{
  options.services.harness-node-adapter = {
    enable = lib.mkEnableOption "the isolated Harness Node adapter for the pinned Hermes release";
    package = lib.mkOption { type = lib.types.package; description = "The adapter package from the AI Harness flake."; };
    listen = lib.mkOption { type = lib.types.enum [ "127.0.0.1" "::1" ]; default = "127.0.0.1"; };
    port = lib.mkOption { type = lib.types.ints.between 1024 65535; default = 18442; };
    alias = lib.mkOption { type = lib.types.strMatching "[A-Za-z0-9_.:-]{1,128}"; };
    stateDirectory = lib.mkOption { type = directoryName; default = "harness-node-adapter"; };
    runtimeDirectory = lib.mkOption { type = directoryName; default = "harness-adapter"; };
    concurrency = lib.mkOption { type = lib.types.enum [ 1 ]; default = 1; };
    timeout = lib.mkOption { type = lib.types.ints.between 30 900; default = 180; };
    context = lib.mkOption { type = lib.types.ints.between 64000 65536; default = 65536; };
    output = lib.mkOption { type = lib.types.ints.between 64 2048; default = 256; };
    modelCalls = lib.mkOption { type = lib.types.ints.between 1 12; default = 6; };
    toolCalls = lib.mkOption { type = lib.types.ints.between 0 8; default = 0; };
    tools = lib.mkOption {
      type = lib.types.listOf (lib.types.enum [ "demo_status" "demo_draft" ]);
      default = [ ];
    };
    textApproved = lib.mkOption { type = lib.types.bool; default = false; };
    toolsApproved = lib.mkOption { type = lib.types.bool; default = false; };
    gateway = {
      url = lib.mkOption { type = lib.types.strMatching "https://[a-zA-Z0-9.-]+:[0-9]{1,5}"; };
      ip = lib.mkOption { type = lib.types.strMatching "[0-9]{1,3}(\\.[0-9]{1,3}){3}"; };
      caFile = lib.mkOption { type = lib.types.strMatching "/.*"; };
    };
    credentials = {
      proxyTokenFile = lib.mkOption { type = lib.types.strMatching "/.*"; };
      gatewayTokenFile = lib.mkOption { type = lib.types.strMatching "/.*"; };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      { assertion = cfg.output < cfg.context; message = "Harness output must fit the context."; }
      { assertion = lib.unique cfg.tools == cfg.tools && (cfg.tools != [ ]) == (cfg.toolCalls > 0);
        message = "Harness tool names must be distinct and match the tool-call budget."; }
      { assertion = cfg.tools == [ ] || (cfg.textApproved && cfg.toolsApproved);
        message = "Harness tools require the text and tool approvals."; }
      { assertion = lib.all (path: !lib.hasPrefix "/nix/store/" path) [
          cfg.credentials.proxyTokenFile cfg.credentials.gatewayTokenFile
        ]; message = "Harness credentials must be provisioned outside the Nix store."; }
    ];

    systemd.services.harness-node-adapter = {
      description = "Isolated AI Harness Hermes Node adapter";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      serviceConfig = {
        Type = "simple";
        ExecStart = "${lib.getExe cfg.package} --config ${configuration}";
        LoadCredential = [
          "hermes-proxy-token:${cfg.credentials.proxyTokenFile}"
          "harness-gateway-token:${cfg.credentials.gatewayTokenFile}"
        ];
        DynamicUser = true;
        StateDirectory = cfg.stateDirectory;
        StateDirectoryMode = "0700";
        RuntimeDirectory = cfg.runtimeDirectory;
        RuntimeDirectoryMode = "0700";
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = "5s";
        TimeoutStopSec = "10s";
        KillMode = "control-group";
        TasksMax = 128;
        MemoryMax = "2G";
        NoNewPrivileges = true;
        CapabilityBoundingSet = "";
        AmbientCapabilities = "";
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectKernelLogs = true;
        ProtectControlGroups = true;
        LockPersonality = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        SystemCallArchitectures = "native";
        # Bubblewrap needs Netlink while creating the inner loopback interface.
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" "AF_NETLINK" ];
        IPAddressDeny = "any";
        IPAddressAllow = [ "localhost" cfg.gateway.ip ];
      };
    };
  };
}
