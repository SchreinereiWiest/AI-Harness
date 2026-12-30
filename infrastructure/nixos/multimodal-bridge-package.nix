{ python313, writeShellApplication }:
let
  python = python313.withPackages (ps: [
    ps.aiohttp
    ps.open-clip-torch
    ps.pillow
    ps.safetensors
  ]);
in
writeShellApplication {
  name = "harness-multimodal-bridge";
  text = ''
    exec ${python}/bin/python3 -sB ${../../apps/multimodal-bridge/server.py} "$@"
  '';
}
