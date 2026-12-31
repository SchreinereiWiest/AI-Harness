{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.harness-node-adapter;
  name = "harness-node-adapter";
  table = "harness_adapter_native";
  relayPort = toString cfg.gateway.port;
  apiPort = toString cfg.port;
  apiFamily = if cfg.listen == "::1" then "ip6" else "ip";
  state = "/var/lib/" + cfg.stateDirectory;
  configuration =
    runDirectory:
    pkgs.writeText "harness-node-adapter.json" (
      builtins.toJSON {
        inherit (cfg)
          alias
          listen
          port
          context
          output
          timeout
          tools
          ;
        gateway_url = "https://127.0.0.1:${relayPort}";
        gateway_ip = "127.0.0.1";
        run_dir = "/run/" + runDirectory;
        inherit state;
        ca = cfg.gateway.caFile;
        model_calls = cfg.modelCalls;
        tool_calls = cfg.toolCalls;
        text_approved = cfg.textApproved;
        tools_approved = cfg.toolsApproved;
        manifest_key = cfg.manifestKeyFile;
        signed_application_tools = cfg.signedApplicationTools;
      }
    );
  packageCommand = lib.getExe cfg.package;
  configArg = runDirectory: "--config ${configuration runDirectory}";
  firewallUnit = "nftables.service";
  verifyFirewall = pkgs.writeShellScript "verify-harness-adapter-firewall" ''
    exec ${lib.getExe pkgs.nftables} list chain inet ${table} output >/dev/null
  '';
  dependency = "harness-adapter-firewall.service";
  commonUnit = {
    bindsTo = [
      firewallUnit
      dependency
      cfg.gateway.unit
    ];
    after = [
      firewallUnit
      dependency
      cfg.gateway.unit
    ];
    partOf = [ firewallUnit ];
  };
  hardening = {
    User = name;
    Group = name;
    LoadCredential = [
      "hermes-proxy-token:${cfg.credentials.proxyTokenFile}"
      "harness-gateway-token:${cfg.credentials.gatewayTokenFile}"
    ];
    RuntimeDirectoryMode = "0700";
    UMask = "0077";
    TasksMax = 128;
    CPUQuota = "200%";
    MemoryMax = "2G";
    MemorySwapMax = 0;
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    AmbientCapabilities = "";
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateTmp = true;
    PrivateDevices = true;
    ProtectKernelModules = true;
    ProtectControlGroups = true;
    ReadOnlyPaths = [
      "/sys"
      "/tmp"
      "/var/tmp"
      "-/dev/shm"
      "-/dev/mqueue"
    ];
    InaccessiblePaths = [
      "-/run/dbus"
      "-/run/systemd"
      "-/run/user"
      "-/run/docker.sock"
      "-/run/podman"
      "-/nix/var/nix/daemon-socket"
      "-/srv"
      "-/mnt"
      "-/media"
    ];
    LockPersonality = true;
    RestrictRealtime = true;
    RestrictSUIDSGID = true;
    SystemCallArchitectures = "native";
    # bwrap writes uid_map/gid_map in the calling procfs and mounts a new procfs.
    # A read-only /proc blocks the mapping, and masked procfs files can block the
    # child mount. Host tunables retain kernel DAC and capability checks. Deny
    # the kernel log syscall and hide host devices independently.
    SystemCallFilter = [ "~syslog" ];
    RestrictNamespaces = [
      "user"
      "mnt"
      "pid"
      "net"
      "ipc"
      "uts"
      "cgroup"
    ];
    # bwrap uses NETLINK_ROUTE to bring up lo in each run namespace.
    RestrictAddressFamilies = [
      "AF_UNIX"
      "AF_INET"
      "AF_INET6"
      "AF_NETLINK"
    ];
    IPAddressDeny = "any";
    IPAddressAllow = [ "localhost" ];
  };
  directoryName = lib.types.strMatching "[a-z][a-z0-9-]{0,20}";
  localPath = lib.types.strMatching "/[A-Za-z0-9_./-]+";
  deniedEndpoints = [
    "127.0.0.1:11434"
    "127.0.0.1:8443"
    "127.0.0.1:8642"
    "127.0.0.1:8080"
    "127.0.0.1:8188"
    "127.0.0.1:445"
    "127.0.0.1:${apiPort}"
    "[::1]:11434"
    "[::1]:${relayPort}"
    "192.0.2.1:443"
    "[2001:db8::1]:443"
  ]
  ++ cfg.gateway.denyTCP;
in
{
  options.services.harness-node-adapter = {
    enable = lib.mkEnableOption "the isolated native Harness Node adapter";
    package = lib.mkOption {
      type = lib.types.package;
    };
    runLock = lib.mkOption {
      type = lib.types.nullOr localPath;
      default = null;
    };
    uid = lib.mkOption {
      type = lib.types.ints.positive;
      default = 970;
    };
    apiClientUid = lib.mkOption { type = lib.types.ints.positive; };
    gateway = {
      port = lib.mkOption {
        type = lib.types.ints.between 1024 65535;
        default = 18443;
      };
      unit = lib.mkOption { type = lib.types.strMatching "[A-Za-z0-9_.-]+[.]service"; };
      caFile = lib.mkOption { type = localPath; };
      denyTCP = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
      };
    };
    listen = lib.mkOption {
      type = lib.types.enum [
        "127.0.0.1"
        "::1"
      ];
      default = "127.0.0.1";
    };
    port = lib.mkOption {
      type = lib.types.ints.between 1024 65535;
      default = 18442;
    };
    alias = lib.mkOption { type = lib.types.strMatching "[A-Za-z0-9_.:-]{1,128}"; };
    stateDirectory = lib.mkOption {
      type = directoryName;
      default = name;
    };
    runtimeDirectory = lib.mkOption {
      type = directoryName;
      default = "harness-adapter";
    };
    timeout = lib.mkOption {
      type = lib.types.ints.between 30 900;
      default = 180;
    };
    context = lib.mkOption {
      type = lib.types.ints.between 64000 65536;
      default = 65536;
    };
    output = lib.mkOption {
      type = lib.types.ints.between 64 8192;
      default = 256;
    };
    modelCalls = lib.mkOption {
      type = lib.types.ints.between 1 12;
      default = 6;
    };
    toolCalls = lib.mkOption {
      type = lib.types.ints.between 0 8;
      default = 0;
    };
    tools = lib.mkOption {
      type = lib.types.listOf (
        lib.types.enum [
          "design_library_metadata"
          "design_library_search"
          "design_tag_draft"
          "design_import_manifest"
          "trading_watchlists"
          "trading_watchlist_entries"
          "trading_instruments"
          "trading_reference_quote"
          "trading_portfolios"
          "trading_portfolio_positions"
          "trading_analysis"
          "trading_strategies"
          "trading_notes"
          "demo_status"
          "demo_draft"
          "cp_daily_briefing"
          "cp_project_status"
          "cp_customer_search"
          "cp_own_tasks"
          "cp_team_tasks"
          "cp_own_calendar"
          "cp_company_calendar"
          "cp_projects"
          "cp_customer_draft"
          "cp_project_draft"
          "cp_task_draft"
          "cp_measurement_draft"
          "cp_project_commit"
          "design_search"
          "design_tags"
          "design_image"
          "design_similar"
          "design_briefing"
          "design_import_prepare"
          "design_import_review"
          "home_state"
          "home_forecast"
          "home_light_draft"
          "home_light_set"
        ]
      );
      default = [ ];
    };
    textApproved = lib.mkOption {
      type = lib.types.bool;
      default = false;
    };
    manifestKeyFile = lib.mkOption {
      type = lib.types.nullOr localPath;
      default = null;
    };
    signedApplicationTools = lib.mkEnableOption "the application tool catalog from a signed Harness run manifest";
    toolsApproved = lib.mkOption {
      type = lib.types.bool;
      default = false;
    };
    credentials = {
      proxyTokenFile = lib.mkOption { type = localPath; };
      gatewayTokenFile = lib.mkOption { type = localPath; };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = config.networking.nftables.enable && !config.networking.nftables.flushRuleset;
        message = "Harness requires managed nftables rules without a global flush.";
      }
      {
        assertion = cfg.uid != cfg.apiClientUid && cfg.port != cfg.gateway.port;
        message = "Harness and Caddy must use distinct identities and listener ports.";
      }
      {
        assertion = cfg.output < cfg.context;
        message = "Harness output must fit the context.";
      }
      {
        assertion = lib.unique cfg.tools == cfg.tools && (cfg.tools != [ ] || cfg.signedApplicationTools) == (cfg.toolCalls > 0);
        message = "Harness tool names must be distinct and match the tool-call budget.";
      }
      {
        assertion = (cfg.tools == [ ] && !cfg.signedApplicationTools) || (cfg.textApproved && cfg.toolsApproved);
        message = "Harness tools require the text and tool approvals.";
      }
      {
        assertion = !cfg.signedApplicationTools || cfg.manifestKeyFile != null;
        message = "Signed application tools require the Harness manifest verification key.";
      }
      {
        assertion =
          cfg.credentials.proxyTokenFile != cfg.credentials.gatewayTokenFile
          && lib.all (path: !(lib.hasPrefix "/nix/store/" path)) [
            cfg.credentials.proxyTokenFile
            cfg.credentials.gatewayTokenFile
          ];
        message = "Harness credentials need distinct paths outside the Nix store.";
      }
    ];

    users.users.${name} = {
      isSystemUser = true;
      group = name;
      uid = cfg.uid;
    };
    users.groups.${name}.gid = cfg.uid;

    networking.nftables.tables.${table} = {
      family = "inet";
      content = ''
        chain input {
          type filter hook input priority -10; policy accept;
          iifname != "lo" tcp dport { ${apiPort}, ${relayPort} } counter drop
        }
        chain output {
          type filter hook output priority -10; policy accept;
          oifname "lo" ${apiFamily} daddr ${cfg.listen} tcp dport ${apiPort} meta skuid != ${toString cfg.apiClientUid} counter drop
          oifname "lo" ip daddr 127.0.0.1 tcp dport ${relayPort} meta skuid != ${toString cfg.uid} counter drop
          meta skuid ${toString cfg.uid} jump adapter
        }
        chain adapter {
          oifname "lo" ${apiFamily} saddr ${cfg.listen} ${apiFamily} daddr ${cfg.listen} tcp sport ${apiPort} ct direction reply ct state established counter accept
          oifname "lo" ip saddr 127.0.0.1 ip daddr 127.0.0.1 tcp dport ${relayPort} ct direction original ct state { new, established } counter accept
          counter drop
        }
      '';
    };

    systemd.services.harness-adapter-firewall = {
      description = "Verify the native Harness nftables guard";
      bindsTo = [ firewallUnit ];
      partOf = [ firewallUnit ];
      after = [ firewallUnit ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = [ verifyFirewall ];
      };
    };

    systemd.services.${name} = commonUnit // {
      description = "Isolated AI Harness Hermes Node adapter";
      wantedBy = [ "multi-user.target" ];
      unitConfig = {
        StartLimitIntervalSec = "2min";
        StartLimitBurst = 3;
      };
      serviceConfig = hardening // {
        Type = "exec";
        ExecStart =
          "${packageCommand} ${configArg cfg.runtimeDirectory}"
          + lib.optionalString (cfg.runLock != null) " --run-lock ${cfg.runLock}";
        StateDirectory = cfg.stateDirectory;
        StateDirectoryMode = "0700";
        RuntimeDirectory = cfg.runtimeDirectory;
        Restart = "on-failure";
        RestartSec = "10s";
        TimeoutStopSec = "15s";
        KillMode = "control-group";
      };
    };

    systemd.services.harness-node-adapter-preflight = commonUnit // {
      description = "Native Harness adapter preflight";
      serviceConfig = hardening // {
        Type = "oneshot";
        # The probe has no access to the persistent dispatch ledger.
        RuntimeDirectory = "${cfg.runtimeDirectory}-probe";
        ExecStart =
          "${packageCommand} ${configArg (cfg.runtimeDirectory + "-probe")} --preflight "
          + lib.escapeShellArgs (
            lib.concatMap (endpoint: [
              "--deny-tcp"
              endpoint
            ]) deniedEndpoints
          );
        TimeoutStartSec = "60s";
      };
    };
  };
}
