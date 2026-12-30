{ config, lib, pkgs, ... }:
let
  cfg = config.services.harness-multimodal-bridge;
in
{
  options.services.harness-multimodal-bridge = {
    enable = lib.mkEnableOption "the private Harness OpenCLIP bridge";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Package providing harness-multimodal-bridge";
    };
    settingsFile = lib.mkOption {
      type = lib.types.str;
      description = "Path to deployment settings for a verified local OpenCLIP checkpoint";
    };
    credentialFile = lib.mkOption {
      type = lib.types.str;
      description = "Path to the private service Bearer credential";
    };
  };
  config = lib.mkIf cfg.enable {
    systemd.services.harness-multimodal-bridge = {
      description = "Private Harness OpenCLIP bridge";
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} --config ${lib.escapeShellArg cfg.settingsFile} --credential %d/bearer";
        LoadCredential = "bearer:${cfg.credentialFile}";
        DynamicUser = true;
        SupplementaryGroups = [ "video" "render" ];
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        IPAddressDeny = "any";
        IPAddressAllow = "localhost";
        RestrictAddressFamilies = [ "AF_UNIX" "AF_INET" "AF_INET6" ];
        Restart = "on-failure";
        TimeoutStopSec = 125;
      };
    };
  };
}
