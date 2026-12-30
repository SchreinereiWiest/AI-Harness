{
  description = "AI Harness native Hermes Node adapter and Speech Bridge";

  inputs = {
    hermes.url = "github:NousResearch/hermes-agent/064c0c9df2d1df27a813b5978bcd11fd757dcb2d";
    nixpkgs.follows = "hermes/nixpkgs";
  };

  outputs =
    {
      self,
      hermes,
      nixpkgs,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
    in
    {
      packages = nixpkgs.lib.genAttrs systems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          package = pkgs.callPackage ./infrastructure/nixos/node-adapter-package.nix {
            hermesVenv = hermes.packages.${system}.minimal.hermesVenv;
            hermesRevision = hermes.rev;
            sourceRevision = self.rev or self.dirtyRev or "local-path";
          };
        in
        {
          default = package;
          harness-node-adapter = package;
          harness-node = pkgs.callPackage ./infrastructure/nixos/node-enrollment-package.nix { };
          harness-multimodal-bridge = pkgs.callPackage ./infrastructure/nixos/multimodal-bridge-package.nix { };
          harness-speech-bridge = pkgs.callPackage ./infrastructure/nixos/speech-bridge-package.nix { };
        }
      );
      nixosModules.default =
        { pkgs, ... }:
        {
          imports = [ ./infrastructure/nixos/node-adapter.nix ];
          services.harness-node-adapter.package =
            nixpkgs.lib.mkDefault
              self.packages.${pkgs.stdenv.hostPlatform.system}.default;
        };
      nixosModules.node-enrollment =
        { pkgs, lib, ... }:
        {
          imports = [ ./infrastructure/nixos/node-enrollment.nix ];
          services.harness-node-enrollment.package =
            lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.harness-node;
        };
      nixosModules.multimodal-bridge =
        { pkgs, lib, ... }:
        {
          imports = [ ./infrastructure/nixos/multimodal-bridge.nix ];
          services.harness-multimodal-bridge.package =
            lib.mkDefault (pkgs.callPackage ./infrastructure/nixos/multimodal-bridge-package.nix { });
        };
      nixosModules.speech-bridge =
        { pkgs, ... }:
        {
          imports = [ ./infrastructure/nixos/speech-bridge.nix ];
          services.harness-speech-bridge.package =
            nixpkgs.lib.mkDefault
              self.packages.${pkgs.stdenv.hostPlatform.system}.harness-speech-bridge;
        };
    };
}
