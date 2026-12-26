{
  runCommand,
  writeShellApplication,
  closureInfo,
  bubblewrap,
  hermesVenv,
}:
let
  code = runCommand "harness-node-adapter-python-0.1.0" { } ''
    mkdir -p "$out"
    mkdir -p "$out/harness_node_adapter"
    install -m 0644 ${../../apps/node-adapter/src}/harness_node_adapter/*.py "$out/harness_node_adapter/"
  '';
  closure = closureInfo { rootPaths = [ hermesVenv ]; };
  python = "${hermesVenv}/bin/python3";
in
writeShellApplication {
  name = "harness-node-adapter";
  text = ''
    export PYTHONPATH=${code}
    exec ${python} -sB -c 'from harness_node_adapter.server import main; main()' \
      --bubblewrap ${bubblewrap}/bin/bwrap \
      --python ${python} \
      --closure ${closure}/store-paths \
      --code ${code} "$@"
  '';
  derivationArgs.passthru = { inherit python closure code bubblewrap; };
}
