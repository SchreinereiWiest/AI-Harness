# Betrieb des Hermes Node-Adapters

Das Flake-Modul `nixosModules.default` installiert einen separaten Dienst auf der Compute-Node. Seine Voreinstellungen lassen Adapter und Textfreigabe deaktiviert. Verwende die Build- und Pin-Prüfung aus der [Adapter-Dokumentation](../../apps/node-adapter/README.md).

## Node und Netzwerk

~~~nix
{
  services.harness-node-adapter = {
    # Einschalten für die isolierte Betreiberprüfung.
    enable = false;
    alias = "local-agent-fixture";
    gateway = {
      url = "https://gateway.example.test:443";
      ip = "192.0.2.10";
      caFile = "/run/harness-public-ca/ca.pem";
    };
    credentials = {
      proxyTokenFile = "/run/secrets/harness-hermes-proxy";
      gatewayTokenFile = "/run/secrets/harness-agent-callback";
    };
    textApproved = false;
    toolsApproved = false;
  };
}
~~~

Der Dienst benötigt unprivilegierte User-Namespaces für Bubblewrap und ein aktives systemd-cgroup-IP-Filtering. Prüfe beides auf dem vorgesehenen NixOS-Kernel und im laufenden Dienst. Ein eigener DynamicUser, schreibgeschütztes Root-Dateisystem, verwaltete Verzeichnisse mit Modus 0700 und systemd-Credentials trennen Adapter, Runtime und fremde Dienste. Der Adapter beschränkt Netzwerkzugriff auf Loopback und die gepinnte Gateway-IP. Die TLS-URL bindet Host und Port und verwendet die explizite öffentliche CA. Der Hermes-Prozess hat einen eigenen Loopback ohne Host-Reachability und kennt keine Host-Gateway-Credentials. Der temporäre native State liegt in seinem Tmpfs. Der Adapter persistiert nur Wiederanlauf-Metadaten.

`LoadCredential` liest die geheimen Originaldateien als Systemdienst. Lege sie etwa mit sops-nix oder einem vergleichbaren Runtime-Secret-Provider außerhalb des Nix-Stores an. Verwende für Proxy und Rückkanal zwei verschiedene zufällige 64-stellige Hexwerte. Nur das öffentliche CA-Zertifikat gehört auf die jeweilige Gegenseite. Der vorhandene produktive Hermes-Harness-Pfad muss auf den neuen Adapter zeigen. Entferne den parallelen Zugriff auf eine native Hermes-API aus diesem Pfad. Die übrigen Modell- und Testdienste bleiben getrennte Betreiberzugriffe.

Der private Caddy-Listener verwendet ein Zertifikat für seinen DNS-Namen und beschränkt Quellen, Methoden sowie Pfade. Das folgende Beispiel setzt eine direkte Proxy-Quelladresse und TLS-Dateien als Betreiberplatzhalter ein. Der Adapter validiert den eingehenden Bearer. Auf Pod- und Hostebene erlaubst du nur die tatsächlich ankommenden Egress-Quellen.

~~~caddyfile
https://runtime.example.test:8443 {
  tls /run/tls/runtime.pem /run/tls/runtime-key.pem

  `read {
    remote_ip 198.51.100.10
    method GET
    path_regexp ^/(health|ready|v1/(models|capabilities|toolsets|runs/[A-Za-z0-9_-]+(/events)?))$
  }
  handle `read {
    reverse_proxy 127.0.0.1:18442 {
      flush_interval -1
    }
  }

  `write {
    remote_ip 198.51.100.10
    method POST
    path_regexp ^/v1/runs(/[A-Za-z0-9_-]+/(stop|cancel))?$
  }
  handle `write {
    reverse_proxy 127.0.0.1:18442
  }

  respond 404
}
~~~

## Harness

Die vorhandenen Deployments für API und Worker laden dieselbe private ConfigMap und dieselben Harness-Secrets per `envFrom`. Das folgende Fragment ist eine Vorlage für vorhandene Werte. `AGENT_RUNTIME` bleibt bis zur isolierten Betreiberprüfung leer. Ersetze die Platzhalter und ergänze die M1/M2-Einträge im selben Array.

~~~yaml
data:
  COMPUTE_TARGETS: >-
    [{"service":"hermes","url":"https://runtime.example.test:8443","addresses":["192.0.2.11"],"tokenEnv":"COMPUTE_SECRET_HERMES"}]
  AGENT_RUNTIME: ""
  AGENT_GATEWAY_PROXY_IPS: "198.51.100.22"
  NODE_EXTRA_CA_CERTS: /run/harness-public-ca/ca.pem
~~~

`COMPUTE_SECRET_HERMES` entspricht dem auf der Node geladenen Proxy-Token. `AGENT_GATEWAY_TOKEN` entspricht dem getrennten Rückkanal-Token. `AGENT_DELEGATION_KEY` verbleibt bei API und Worker. Die interne Callback-Route `/api/agent-gateway/` braucht TLS und eine Quellenbeschränkung auf den Adapter. Der TLS-Proxy überschreibt `X-Forwarded-Proto`. Trage dafür nur die direkte Peer-Adresse ein, die die API tatsächlich sieht. Verwende für den Dispatcher genau die interne Gateway-Origin ohne Pfad und mit festem Port. Der HTTPS-Proxy darf nur die beiden registrierten Callback-Pfade an die Harness-API leiten.

Die Textkonfiguration hält `thinking=false` und `toolCalls=0` sowie `tools=[]` fest. Verwende im Harness den im Adapter-README genannten Pin und `runtimeModel: "hermes-agent"`. `alias` muss exakt übereinstimmen. Hinterlege die registrierte Node-ID, den vollständigen Modell-Digest, die explizite Modellrichtlinie `agent: true` und den gemessenen `memoryMiB`-Wert. Hermes braucht zwischen 64.000 und 65.536 Kontexttokens. Wähle im Harness und im Adapter denselben tatsächlich getesteten Wert. M2 braucht dafür frische Telemetrie der betreffenden GPU. Miss kalte und warme Spitzenbelegung beim vorgesehenen Kontext, die Baseline und zusätzliche Reserve. Die Größe des Modellfiles und eine einzelne PS-Messung reichen dafür nicht aus.

## Betreiber-Abnahme E3

1. Prüfe im später verwendeten API- und Worker-Pod CA, Hostname, Egress zur Node, Berechtigung und exakt erlaubte Methoden und Pfade. Teste falschen Bearer, falsche CA, fremde Quelle und Zugriff auf die native API separat. Prüfe im isolierten Hermes-Prozess die Negativfälle für Host-Loopback, Cloud, fremde Zustandsverzeichnisse und unregistrierte Werkzeuge. Die Callback-Origin muss ausschließlich über die erwartete TLS-Proxy-Kette erreichbar sein.
2. Aktiviere für die kontrollierte Testumgebung `textApproved` erst nach Prüfung der Isolationsgrenzen. Prüfe Readiness, signalisierte Pin-Version und leere effektive Toolliste. Konfiguriere danach die explizite Text-Policy in API und Worker und prüfe die Runtime unter **Integrationen**.
3. Starte im Assistant einen kurzen synthetischen Textauftrag als berechtigter Benutzer. Kontrolliere über `/aufgaben?run=…` den verknüpften M2-Kindauftrag und dessen Direktlink. Protokolliere kalten und warmen Lauf mit Digest, Kontext, VRAM-Spitze und Reserve, TTFT, Laufzeit, tatsächlich gemessenen Tokens sowie Status/SSE und finaler Ausgabe. Prüfe, dass die Reservierung nach bestätigtem Abschluss frei wird. Einzelmessungen ergeben keinen SLO.
4. Teste direkten Harness-Chat parallel zur Inferenz, einen zweiten Agent-Run (Busy), knappen VRAM, alte Telemetrie, geänderten Digest, Node-Drain, Netzunterbrechung sowie Abbruch und Neustart. Prüfe identischen Modellcallback, SSE-Reconnect und ausbleibende zweite GPU-Reservierung. Ein unbekannter Dispatch bleibt unterbrochen. Unsichere laufende M2-Claims werden nach M2-Regeln abgeglichen. Berücksichtige Open WebUI, ComfyUI und andere Fremdlast in der Messung.

## Betreiber-Abnahme E4 und Deaktivierung

Erst nach Text-Abnahme den Tool-Contract desselben Modell-Digests mit einem synthetischen Modellaufruf verifizieren. Für den kontrollierten Tool-Test `toolsApproved` aktivieren und im Node-Adapter sowie im Harness deckungsgleich `demo_status` und `demo_draft` zulassen. Das M2-Modell erhält `agentTools: true` nach seinem erfolgreichen Tool-Contract-Test. Prüfe Read, genehmigten und abgelehnten Draft separat. Teste Ablauf, Abbruch während der Freigabe, Neustart, unveränderte Wiederholung, veränderte Argumente, fremde IDs, fremde Benutzer und Admin-Sicht auf reine Betriebsmetadaten. Kontrolliere in Aufgaben die Kindjobs und den Freigabeverlauf. Das geprüfte effektive Toolset muss einschließlich aller Plugin-, MCP-, Memory- und Nebenpfade der Freigabe entsprechen.

Zum Deaktivieren neue Läufe im Harness sperren, laufende Aufträge kontrolliert abbrechen und M2-Reservierungen prüfen. Danach den Adapter und seinen privaten TLS-Listener deaktivieren oder die vorherige sichere Betreiberkonfiguration wiederherstellen. Der Adapter markiert unklare Läufe nach Neustart als unterbrochen und behält die Replay-Zuordnung begrenzt. Ein Rollback darf den verwalteten Harness-Pfad nicht auf die direkte native Hermes-API zurücksetzen.

## Datenschutzgrenze und Übergabe an M6

M3 behandelt Texte, Kunden-, Firmen- und Finanzdaten, Dateiinhalte und Tool-/RAG-Ergebnisse standardmäßig als `LOCAL_ONLY`. Das gilt entlang Agent-Run, Kindauftrag und späteren Artefakten. Hermes darf eine Absicht vorschlagen. Policy, Freigabe, Egress und Audit bleiben beim Harness. Unbekannte Herkunft bleibt für externe Übertragung gesperrt. Modellantworten und Prompts erteilen keine Exportfreigabe. Volllast und Ausfälle lösen keinen Cloud-Fallback aus.

M6 kann einen eigenen externen Design-Job mit typisiertem, lokal erzeugtem Minimal-Payload und Feld-Allowlist vorsehen. Rohdaten, Sessionverläufe, Tool-Ergebnisse, Identifikatoren und Bilder aus Kundendaten bleiben lokal. Vor Export braucht es geprüfte Provenienz und eine Freigabe der exakten Payload, des Providers, Modells und Budgets durch einen berechtigten Nutzer. Unabhängige Egress-Kontrolle und Audit sichern diese Entscheidung ab. Die Prüfung der Anbieterbedingungen und der Datenminimierung gehört zur Umsetzung von M6.

## OCI-Variante

`./build.sh` baut und veröffentlicht standardmäßig alle drei Images. Für den Adapter allein verwende `./build.sh --node-adapter-only`. Beide Veröffentlichungswege sind manuell. Der lokale Testpfad lautet:

~~~bash
bash -n build.sh
./build.sh --build-only --node-adapter-only
docker image inspect ghcr.io/schreinereiwiest/ai-harness/node-adapter:latest \
  --format '{{.Os}}/{{.Architecture}} {{.Config.User}} {{json .Config.Labels}}'
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges ghcr.io/schreinereiwiest/ai-harness/node-adapter:latest --help
~~~

Das Produktionsimage enthält die über `flake.lock` gepinnte Nix-Runtimeclosure. Der Builder übernimmt ausschließlich freigegebene Quellen. Der startende Container benötigt nur die lokale Image-Closure, die Runtime-Konfiguration und den zugelassenen HTTPS-Rückkanal. Das Adapter-Image ist ein einzelnes `linux/amd64`-Image. Buildx-Provenance ist für diesen GHCR-Push deaktiviert. OCI-Labels geben Quelle, Adapterversion, Hermes-Commit und den Quellstand an. Der Revisionswert markiert einen abweichenden Arbeitsbaum. Frontend und Backend behalten ihre bisherigen Build- und Push-Kommandos.

Nach dem manuellen Push liefert `docker buildx imagetools inspect ghcr.io/schreinereiwiest/ai-harness/node-adapter:latest` den Registry-Digest. Der Betreiber setzt diesen Digest in seiner privaten NixOS-Konfiguration:

~~~nix
{
  # Den vorhandenen Docker- und nftables-Betrieb der Node voraussetzen.
  virtualisation.oci-containers.backend = "docker";

  services.harness-node-adapter = {
    enable = false;
    alias = "local-agent-fixture";
    gateway = {
      url = "https://gateway.example.test:443";
      ip = "192.0.2.10";
      caFile = "/run/harness-public-ca/ca.pem";
    };
    credentials = {
      proxyTokenFile = "/run/secrets/harness-hermes-proxy";
      gatewayTokenFile = "/run/secrets/harness-agent-callback";
    };
    textApproved = false;
    toolsApproved = false;
  };

  services.harness-node-adapter-oci = {
    enable = false;
    image = "ghcr.io/schreinereiwiest/ai-harness/node-adapter@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    hostPort = 18442;
  };
}
~~~

Das Modul verwendet eine dedizierte Docker-Bridge und prüft vor dem Start deren IPv4-Belegung sowie die Anwesenheit der eigenen nftables-Tabelle. Wähle bei Konflikten ein unbenutztes privates Subnetz. Die frühen Filterketten erlauben vom Adapter genau TCP zur gepinnten Gateway-IP und zum konfigurierten Port, Rückverkehr für den Callback sowie Antworten an den Host-Proxy. Übriger weitergeleiteter Verkehr und Verbindungen zum Host werden verworfen. IPv6 ist auf der Bridge deaktiviert. Die Docker-DNS-Weiterleitung verwendet den Container-Loopback ohne externen Resolver. Der Adapter löst den Gateway-Host über seine geprüfte IP auf und prüft das TLS-Zertifikat gegen den Hostnamen. Prüfe die installierten Regeln auch bei Firewall-Neuladen und nach Docker-Neustart.

Der Caddy-Listener zeigt über Host-Loopback auf den publizierten Port. Im Container wird nur die feste private Bridge-Adresse gebunden. Die Zugangsdaten bindet Docker einzeln aus geschützten Runtime-Dateien ein. Provisioniere die Dateien für UID 10000 lesbar und vor anderen Konten geschützt. Konfiguration, CA und Zugangsdaten sind schreibgeschützt eingehängt. Der Ledger liegt unter `/var/lib/harness-adapter-oci` auf dem Host. Run-Verzeichnisse und `/tmp` sind begrenzte Tmpfs-Mounts. Der Container läuft als UID 10000 mit schreibgeschütztem Root-Dateisystem und ohne zusätzliche Capabilities. Der native Adapter und das OCI-Modul sind gegenseitig ausschließend.

### Startgrenze und Abnahme

Das OCI-Modul setzt Rootful Docker, Host-nftables und eine Runtime voraus, die Bubblewrap unter den geltenden seccomp-/LSM-Regeln in **unprivilegierten** verschachtelten Namespaces zulässt. Der Adapter beendet den Start bei fehlgeschlagenem Namespace- und Runtime-Preflight. Der eingebaute Healthcheck fragt den Dienst ab. `/ready` bleibt bis zur freigegebenen Textkonfiguration gesperrt. Auf dem lokalen Docker-Testhost mit Standard-seccomp verweigerte Bubblewrap das Anlegen des Namespaces. Das Image ließ sich bauen, die OCI-Run-Abnahme blieb an dieser Stelle blockiert. Die native NixOS-Variante bleibt der vorgesehene Betriebsweg, falls der OCI-Sandbox-Nachweis scheitert. Eine Freigabe erfordert einen erfolgreichen Test unter der tatsächlich eingesetzten Policy.

Für eine geeignete, eng geprüfte Runtime-Policy teste lokal zuerst mit einem synthetischen HTTPS-Harness. Prüfe Zertifikat, Credential- und Pfadfehler, Status, SSE, idempotenten Retry, Abbruch, Restart und den privaten Run-Socket. Prüfe aus dem äußeren Container und aus dem inneren Hermes-Netz gezielt Verbindungen zum Host, zum nativen Ollama-Port, zu anderen Containern, zu DNS und zu externen Zielen als Negativfälle. Prüfe außerdem, dass weder Host-Home noch fremde Dienstdateien eingehängt sind. Erst danach die Betreiberabnahmen aus #11 und #12 mit den tatsächlichen Pods und synthetischen Eingaben durchführen.

Für Rollback neue Runs im Harness sperren, laufende Aufträge und M2-Kindjobs abgleichen, dann zum vorherigen Digest wechseln oder den OCI-Dienst deaktivieren und den nativen Dienst separat starten. Der OCI-Ledger bleibt erhalten. Der Laufzeitwechsel bestätigt keine auf der vorherigen Runtime unterbrochenen Läufe.
