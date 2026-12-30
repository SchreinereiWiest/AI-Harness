# Use with the Harness flake's node-enrollment module and the appropriate local provider modules.
{ harness }:
let
  profile = { host, address, providers, relay ? null }: {
    imports = [ harness.nixosModules.node-enrollment ];
    networking.hostName = host;
    services.harness-node-enrollment = {
      enable = true;
      origin = "https://enrollment.example.invalid";
      caFile = "/etc/harness/enrollment-ca.pem";
      nodeCaFile = "/etc/harness/node-ca.pem";
      desiredKeyFile = "/etc/harness/control-plane-public.pem";
      serverName = host + ".compute.example.invalid";
      controlPlaneNetworks = [ "10.214.24.0/28" ];
      allowedServices = builtins.attrNames providers;
      proxy = {
        inherit relay;
        enable = true;
        host = host + ".compute.example.invalid";
        listen = address;
        sources = [ "10.214.24.0/28" ];
        services = providers;
      };
    };
  };
in {
  agent = profile {
    host = "synthetic-agent";
    address = "10.214.24.5";
    providers = {
      COMPUTE_HERMES = { prefix = "/hermes"; port = 8443; localPort = 18081; };
      COMPUTE_SPEECH = { prefix = "/speech"; port = 8443; localPort = 18444; };
    };
    relay = {
      port = 18443;
      gatewayAddress = "10.214.24.7";
      gatewayName = "agent-gateway.example.invalid";
      gatewayCaFile = "/etc/harness/gateway-ca.pem";
    };
  };
  compute = profile {
    host = "synthetic-compute";
    address = "10.214.24.6";
    providers = {
      COMPUTE_OLLAMA = { prefix = "/ollama"; port = 8443; localPort = 11434; };
      COMPUTE_INFERENCE = { prefix = "/inference"; port = 8443; localPort = 11434; };
      COMPUTE_TELEMETRY = { prefix = "/gpu"; port = 8443; localPort = 9400; };
    };
  };
}
