{
  lib,
  runCommand,
  writeShellApplication,
  closureInfo,
  bubblewrap,
  openssl,
  hermesVenv,
  hermesRevision,
  sourceRevision,
}:
let
  project = (builtins.fromTOML (builtins.readFile ../../apps/node-adapter/pyproject.toml)).project;
  code = runCommand "harness-node-adapter-python-${project.version}" { } ''
    mkdir -p "$out/harness_node_adapter"
    install -m 0644 ${../../apps/node-adapter/src}/harness_node_adapter/*.py "$out/harness_node_adapter/"
  '';
  closure = closureInfo { rootPaths = [ hermesVenv ]; };
  python = "${hermesVenv}/bin/python3";
  launcher = writeShellApplication {
    name = project.name;
    runtimeInputs = [ openssl ];
    text = ''
      export PYTHONPATH=${code}
      exec ${python} -sB -c 'from harness_node_adapter.server import main; main()' \
        --bubblewrap ${bubblewrap}/bin/bwrap \
        --python ${python} \
        --closure ${closure}/store-paths \
        --code ${code} "$@"
    '';
  };
in
runCommand "${project.name}-${project.version}"
  {
    passthru = {
      deploymentContract = 1;
      inherit
        python
        closure
        code
        bubblewrap
        ;
    };
    meta.mainProgram = project.name;
  }
  ''
    mkdir -p "$out/bin" "$out/share/harness-node-adapter"
    ln -s ${lib.getExe launcher} "$out/bin/${project.name}"
    PYTHONPATH=${code} ${python} -sB - "$out/share/harness-node-adapter/release.json" <<'PY'
    import json
    from pathlib import Path
    import sys
    from harness_node_adapter import BRIDGE_PIN, HERMES_COMMIT
    from harness_node_adapter.adapter import STATE_SCHEMA

    if HERMES_COMMIT != ${builtins.toJSON hermesRevision}:
        raise SystemExit("The Hermes input and adapter compatibility pin differ.")
    Path(sys.argv[1]).write_text(json.dumps({
        "package": ${builtins.toJSON project.name},
        "version": ${builtins.toJSON project.version},
        "sourceRevision": ${builtins.toJSON sourceRevision},
        "hermesRevision": HERMES_COMMIT,
        "bridgePin": BRIDGE_PIN,
        "stateSchema": STATE_SCHEMA,
    }) + "\n")
    PY
  ''
