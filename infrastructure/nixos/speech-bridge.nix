{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.harness-speech-bridge;
  name = "harness-speech-bridge";
  table = "harness_speech_bridge";
  guard = "${name}-firewall.service";
  firewall = "nftables.service";
  uid = toString cfg.uid;
  family = host: if host == "::1" then "ip6" else "ip";
  addresses = host: "${family host} saddr ${host} ${family host} daddr ${host}";
  port = (toString cfg.listener.port);
  providers = [
    cfg.stt
    cfg.tts
  ];
  clients = lib.concatMapStringsSep ", " toString (lib.unique (cfg.operatorUids ++ [ cfg.caddyUid ]));
  allowProvider = endpoint: ''
    oifname "lo" ${addresses endpoint.host} tcp dport ${toString endpoint.port} ct direction original ct state { new, established } counter accept
  '';
  serviceEndpoint = endpoint: { inherit (endpoint) host port; };
  configuration = pkgs.writeText "${name}.json" (
    builtins.toJSON {
      listener = cfg.listener;
      stt = serviceEndpoint cfg.stt;
      tts = serviceEndpoint cfg.tts;
      inherit (cfg)
        language
        model
        voice
        limits
        ;
      stt_version = cfg.stt.version;
      tts_version = cfg.tts.version;
      runtime_dir = "/run/${name}";
    }
  );
  command = "${lib.getExe cfg.package} --config ${configuration}";
  verifyFirewall = pkgs.writeShellScript "verify-${name}-firewall" ''
    for chain in input output speech_output; do
      ${lib.getExe pkgs.nftables} list chain inet ${table} "$chain" >/dev/null || exit 1
    done
  '';
  localHost = lib.types.enum [
    "127.0.0.1"
    "::1"
  ];
  localPort = lib.types.ints.between 1024 65535;
  localPath = lib.types.strMatching "/[A-Za-z0-9_./-]+";
  artifact = lib.types.strMatching "[A-Za-z0-9_.-]{1,128}";
  bounded =
    lower: upper: default:
    lib.mkOption {
      type = lib.types.ints.between lower upper;
      inherit default;
    };
  endpointOptions = defaultPort: {
    host = lib.mkOption {
      type = localHost;
      default = "127.0.0.1";
    };
    port = lib.mkOption {
      type = localPort;
      default = defaultPort;
    };
  };
  providerOptions =
    defaultPort:
    endpointOptions defaultPort
    // {
      unit = lib.mkOption {
        type = lib.types.strMatching "[A-Za-z0-9_.@-]+[.]service";
        description = "The existing local Wyoming systemd service.";
      };
      version = lib.mkOption {
        type = lib.types.nullOr (lib.types.strMatching "[A-Za-z0-9_.+-]{1,128}");
        default = null;
        description = "Expected Wyoming program version from describe/info.";
      };
    };
  guardDependencies = {
    bindsTo = [
      firewall
      guard
    ];
    partOf = [
      firewall
      guard
    ];
    after = [
      firewall
      guard
    ];
  };
  sandbox = {
    User = name;
    Group = name;
    UMask = "0077";
    NoNewPrivileges = true;
    CapabilityBoundingSet = "";
    AmbientCapabilities = "";
    ProtectSystem = "strict";
    ProtectHome = true;
    PrivateDevices = true;
    ProtectKernelTunables = true;
    ProtectKernelModules = true;
    ProtectKernelLogs = true;
    ProtectControlGroups = true;
    ProtectProc = "invisible";
    RestrictAddressFamilies = [
      "AF_INET"
      "AF_INET6"
    ];
    RestrictNamespaces = true;
    RestrictSUIDSGID = true;
    RestrictRealtime = true;
    LockPersonality = true;
    SystemCallArchitectures = "native";
    SystemCallFilter = [
      "@system-service"
      "~io_uring_setup"
    ];
    IPAddressDeny = "any";
    IPAddressAllow = [ "localhost" ];
    TemporaryFileSystem = [ "/tmp:rw,nosuid,nodev,noexec,size=16M,mode=0700,uid=${uid},gid=${uid}" ];
    ReadOnlyPaths = [ "/var/tmp" ];
    InaccessiblePaths = [
      "-/dev/shm"
      "-/dev/mqueue"
      "-/run/dbus"
      "-/run/systemd"
      "-/run/user"
      "-/nix/var/nix/daemon-socket"
    ];
    LimitCORE = 0;
    LimitNOFILE = 128;
    TasksMax = 48;
    CPUQuota = cfg.resources.cpuQuota;
    MemoryMax = cfg.resources.memoryMax;
    MemorySwapMax = 0;
    KillMode = "control-group";
    TimeoutStopSec = "15s";
  };
in
{
  options.services.harness-speech-bridge = {
    enable = lib.mkEnableOption "the native Harness Speech Bridge";
    package = lib.mkOption { type = lib.types.package; };
    uid = lib.mkOption {
      type = lib.types.ints.positive;
      default = 971;
    };
    caddyUid = lib.mkOption { type = lib.types.ints.positive; };
    operatorUids = lib.mkOption {
      type = lib.types.listOf lib.types.ints.unsigned;
      default = [ 0 ];
    };
    listener = endpointOptions 18444;
    stt = providerOptions 10300;
    tts = providerOptions 10200;
    language = lib.mkOption {
      type = lib.types.enum [ "de" ];
      default = "de";
    };
    model = lib.mkOption {
      type = artifact;
      default = "small-int8";
    };
    voice = lib.mkOption {
      type = artifact;
      default = "de_DE-thorsten-medium";
    };
    credentials.proxyTokenFile = lib.mkOption { type = localPath; };
    resources = {
      cpuQuota = lib.mkOption {
        type = lib.types.strMatching "[1-9][0-9]*%";
        default = "200%";
      };
      memoryMax = lib.mkOption {
        type = lib.types.strMatching "[1-9][0-9]*[MG]";
        default = "512M";
      };
    };
    limits = {
      stt_upload_bytes = bounded 44 8388608 8388608;
      stt_audio_seconds = bounded 1 30 30;
      tts_text_chars = bounded 1 1000 1000;
      tts_audio_seconds = bounded 1 30 30;
      stt_concurrency = bounded 1 4 1;
      tts_concurrency = bounded 1 4 1;
      request_timeout_seconds = bounded 1 60 30;
      connect_timeout_ms = bounded 50 5000 1000;
      discovery_timeout_ms = bounded 50 5000 2000;
      discovery_cache_seconds = bounded 1 60 15;
    };
    preflight = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = true;
      };
      denyTCP = lib.mkOption {
        type = lib.types.listOf (lib.types.strMatching "(127[.]0[.]0[.]1|[[]::1[]]):[0-9]{4,5}");
        default = [ ];
        description = "Operator-provided IPv4/IPv6 loopback test listeners to verify under the bridge UID.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = config.networking.nftables.enable && !config.networking.nftables.flushRuleset;
        message = "Speech Bridge requires managed nftables rules without a global flush.";
      }
      {
        assertion = !(lib.elem cfg.uid (cfg.operatorUids ++ [ cfg.caddyUid ]));
        message = "Speech Bridge requires a distinct service UID.";
      }
      {
        assertion =
          lib.length (
            lib.unique [
              cfg.listener.port
              cfg.stt.port
              cfg.tts.port
            ]
          ) == 3;
        message = "Speech Bridge requires distinct HTTP, STT and TTS ports.";
      }
      {
        assertion = cfg.stt.unit != cfg.tts.unit;
        message = "Speech Bridge requires separate STT and TTS service units.";
      }
      {
        assertion = !(lib.hasPrefix "/nix/store/" cfg.credentials.proxyTokenFile);
        message = "Speech Bridge needs a protected credential path outside the Nix store.";
      }
      {
        assertion = cfg.limits.connect_timeout_ms <= cfg.limits.discovery_timeout_ms;
        message = "Speech Bridge connect timeout must fit within discovery.";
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
          iifname != "lo" tcp dport ${port} counter drop
        }
        chain output {
          type filter hook output priority -10; policy accept;
          oifname "lo" ${family cfg.listener.host} daddr ${cfg.listener.host} tcp dport ${port} meta skuid != { ${clients} } counter drop
          oifname "lo" ${family cfg.listener.host} saddr ${cfg.listener.host} tcp sport ${port} ct direction reply meta skuid != ${uid} counter drop
          meta skuid ${uid} jump speech_output
        }
        chain speech_output {
          oifname "lo" ${addresses cfg.listener.host} tcp sport ${port} ct direction reply ct state established counter accept
          ${lib.concatMapStrings allowProvider providers}
          counter drop
        }
      '';
    };

    systemd.services.${name} = guardDependencies // {
      description = "Native AI Harness Speech Bridge";
      wantedBy = [ "multi-user.target" ];
      wants = map (provider: provider.unit) providers;
      after = guardDependencies.after ++ map (provider: provider.unit) providers;
      serviceConfig = sandbox // {
        Type = "exec";
        ExecStart = command;
        LoadCredential = "speech-proxy-token:${cfg.credentials.proxyTokenFile}";
        RuntimeDirectory = name;
        RuntimeDirectoryMode = "0700";
        RuntimeDirectoryPreserve = "yes";
        Restart = "on-failure";
        RestartSec = "5s";
      };
    };

    systemd.services."${name}-firewall" = {
      description = "Verify the Speech Bridge nftables guard";
      bindsTo = [ firewall ];
      partOf = [ firewall ];
      after = [ firewall ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = verifyFirewall;
      };
    };

    systemd.services."${name}-preflight" = lib.mkIf cfg.preflight.enable (
      guardDependencies
      // {
        description = "Check the Speech Bridge sandbox under its service UID";
        environment.TMPDIR = "/tmp";
        serviceConfig = sandbox // {
          Type = "oneshot";
          ExecStart =
            command
            + " --verify-boundary "
            + lib.escapeShellArgs (
              lib.concatMap (endpoint: [
                "--deny-tcp"
                endpoint
              ]) cfg.preflight.denyTCP
            );
          TimeoutStartSec = "10s";
        };
      }
    );
  };
}
