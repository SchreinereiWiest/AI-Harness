# Nativer Hermes Node-Adapter

Der NixOS-Dienst läuft unter einer statischen, unprivilegierten Service-UID. Diese UID identifiziert den Adapter in den nftables-Output-Regeln. Der Adapter nimmt auf Loopback Anfragen des Caddy-Servicekontos an und erreicht das getrennte HTTPS-Relay ausschließlich auf dessen Loopback-Port. Das Relay überprüft das Zertifikat und den Hostnamen des internen Harness-Endpunkts. Auf der Node verwaltet systemd die beiden unterschiedlichen Adapter-Tokens als Credentials.

`nixosModules.default` stellt den Dienst mit dem nativen Package dieser Flake bereit. Die Node-Konfiguration stellt das getrennte Relay, dessen Netzwerkregeln und den persistenten Run-Lock bereit. deploy-rs verwendet den Lock für die Aktivierung und führt den systemd-Preflight sowie einen HTTP-Healthcheck durch.

~~~nix
{
  networking.nftables.enable = true;
  services.harness-node-adapter = {
    enable = true;
    alias = "agent-model";
    apiClientUid = 239; # Beispiel. UID des vorhandenen Caddy-Dienstes verwenden.
    gateway = {
      unit = "harness-adapter-relay.service";
      caFile = "/etc/ai-harness/node-adapter/relay-ca.pem";
    };
    credentials = {
      proxyTokenFile = "/run/secrets/harness-hermes-proxy";
      gatewayTokenFile = "/run/secrets/harness-agent-callback";
    };
  };
}
~~~

Der Adapter prüft vor dem Lauschen die gepinnte Hermes-Runtime inklusive effektivem Toolset. Pro Run startet Bubblewrap eigene User-, PID-, Mount- und Netzwerk-Namespaces mit eigener Procfs-Instanz. Die Runtime sieht ausschließlich die benötigte Nix-Closure und ein Run-Verzeichnis mit privaten Unix-Sockets. Hermes-State liegt temporär im Sandbox-Tmpfs, der Adapter-Ledger im systemd-State-Verzeichnis. Bubblewrap schreibt die UID- und GID-Abbildung im äußeren Procfs. Ein komplett schreibgeschütztes Procfs verhindert diesen Schritt. Einzelne Procfs-Übermounts können außerdem den inneren Procfs-Mount verhindern. Host-Kernel-Tunables unterliegen den Dateirechten und Capability-Prüfungen des Kernels. Das Profil schützt Sysfs separat und sperrt Modulzugriffe, den Kernel-Log-Syscall und physische Geräte.

## Package bauen und ausrollen

~~~bash
nix build .#harness-node-adapter --no-link
~~~

Der Nix-Build gleicht den Hermes-Pin im Anwendungscode mit dem gepinnten Hermes-Flake-Input ab. Die Package-Metadaten dokumentieren Quellrevision, Package-Version, Hermes-Pin, Bridge-Pin und Ledger-Schema. Die Deployment-Flake übernimmt das Package als regulären Input. Der Remote Build und die Aktivierung laufen über deploy-rs. Frontend und Backend werden weiterhin mit `./build.sh` als GHCR-Images veröffentlicht.

## Harness-Freigabe

`COMPUTE_SECRET_HERMES` entspricht dem Proxy-Token des Adapters. `AGENT_GATEWAY_TOKEN` entspricht dessen separat geladenem Rückkanal-Token. `AGENT_DELEGATION_KEY` liegt ausschließlich in API und Worker. Das Relay verwendet den stabilen internen Callback-Ursprung und prüft die CA und den SNI-Hostnamen des Harness-Zertifikats. Die internen Firewall-Regeln und die bestehende Loopback-Verbindung zwischen Adapter und Relay bleiben Teil des [Node-Vertrags](../../docs/ai-node.md#2-tls-und-credentials-bereitstellen). Der Trust-Bundle-Pfad für die ausgehenden Compute-Endpunkte des Harness kommt aus `NODE_EXTRA_CA_CERTS`.

Für die Text-Abnahme nutzt `AGENT_RUNTIME` den zur Build-Metadatei passenden Bridge-Pin, `runtimeModel: "hermes-agent"`, denselben Alias wie die Node, einen registrierten M2-Compute-Node, einen bestätigten Modell-Digest und dessen gemessenen GPU-Speicherbedarf. Konfiguriere höchstens sechs Modellaufrufe, `thinking: false`, `toolCalls: 0` und `tools: []`. Der Harness bleibt für Modellwahl, GPU-Reservierung, Datenschutzfilter, Freigaben und Laufbudgets zuständig.

Die [Adapter-Dokumentation](../../apps/node-adapter/README.md) beschreibt den synthetischen Test. Für die tatsächliche Abnahme sind Preflight unter der Service-UID, TLS in beiden Richtungen, nftables-Negativtests, Textlauf über M2, SSE, Replay, Abbruch, Neustart und der Package-Rollback auf der Zielumgebung erforderlich.

## Native Speech Bridge

Die [Speech-Bridge-Betriebsanleitung](speech-bridge.md) beschreibt das separate Flake-Modul und Package für die vorhandenen lokalen Wyoming-Dienste, den HTTPS-Zugang und die Betreiberabnahme.
