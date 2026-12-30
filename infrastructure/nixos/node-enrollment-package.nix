{ writeShellApplication, python3, openssl }:
writeShellApplication {
  name = "harness-node";
  runtimeInputs = [ openssl ];
  text = ''
    exec ${python3}/bin/python3 ${../../apps/node-enrollment}/harness_node.py "$@"
  '';
}
