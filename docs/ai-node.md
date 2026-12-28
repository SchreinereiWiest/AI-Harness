# NixOS AI-Node mit deploy-rs

Zur [Installationsreihenfolge](README.md) und zu [Kubernetes](kubernetes.md). Die Hostdefinition im Deployment-Repository heißt `KuenstlicheDummheit`. Das deploy-rs-Ziel heißt `Nixos-KuenstlicheDummheit`. Eigene Hostnamen in der Flake und in den Befehlen gemeinsam ersetzen.

## Aufbau und Dateien

| Datei relativ zu `deploy-rs-configs/vm-nixos` | Funktion |
| --- | --- |
| `flake.nix`, `flake.lock` | Hostdefinition, normaler Flake-Input `ai-harness`, Adapter-Package, NixOS-Modul und deploy-rs-Profil |
| `base/baremetal-config.nix`, `base/baremetal-disko.nix` | Grundsystem, Boot, Datenträger, SSH-Zugang, Substituter und Aufbewahrung von Generationen |
| `modules/kuenstlicheDummheit/kuenstlicheDummheit.nix` | Hardware- und Netzwerkparameter, NVIDIA, Ollama CUDA, ComfyUI, Open WebUI und Freigaben |
| `modules/kuenstlicheDummheit/ai-access.nix` | Caddy-Listener, Node-seitige Quellenregeln, M2-Bearer und Caddy-Umschaltung |
| `modules/kuenstlicheDummheit/node-adapter-native.nix` | Site-spezifische Adapter- und Relay-Einstellungen, Service-UIDs, nftables und Credentials |
| `modules/kuenstlicheDummheit/node-adapter-deploy.nix` | deploy-rs-Aktivierung mit Run-Lock, Schema-/Pin-Prüfung, Preflight und Healthcheck |
| `modules/kuenstlicheDummheit/hermes.nix`, `speech.nix` | Bestehender Hermes-Rückfall, lokaler Ollama-Modellalias und Wyoming mit Faster-Whisper/Piper |

Der Flake-Input liefert `packages.x86_64-linux.harness-node-adapter` und `nixosModules.default`. In diesem Repository definieren [Adapter-Modul](../infrastructure/nixos/node-adapter.nix) und [Package-Build](../infrastructure/nixos/node-adapter-package.nix) den gehärteten Dienst und seine Runtime-Closure. Versionsquelle für das Deployment ist `flake.lock`. Der Hermes-Runtime-Pin wird im Package-Build gegen den importierten Hermes-Stand geprüft.

Caddy nimmt Harness-Verbindungen an. Der Adapter und das Relay laufen unter verschiedenen unprivilegierten Service-Benutzern. nftables erlaubt der Adapter-UID TCP-Antworten an den lokalen Caddy und ausgehende TCP-Verbindungen zum lokalen Relay. Das Relay darf über HTTPS zum konfigurierten Traefik-Ziel. Der Adapter hat eigene State- und Runtime-Verzeichnisse, leere Capability-Sets, `NoNewPrivileges`, Schutz für Host-Dateisystem und Home-Verzeichnisse sowie CPU-, RAM- und Prozesslimits. Seine GPU bleibt dem Host-Dienst Ollama vorbehalten. Bubblewrap startet für jeden Hermes-Run eigene User-, PID-, Mount- und Netzwerk-Namespaces, einen separaten Procfs-Mount und temporären State. Die Runtime erhält die gepinnte Closure und den privaten Unix-Socket zum Adapter. [Adapter-Vertrag](../apps/node-adapter/README.md)

| Port | Listener und Zweck |
| --- | --- |
| 22/TCP | SSH im Managementnetz |
| 11435/TCP | Caddy im Compute-Netz, lesendes Ollama-Inventar. Ollama selbst lauscht auf `127.0.0.1:11434`. |
| 9836/TCP | Caddy im Compute-Netz, GPU-Telemetrie. Der NVIDIA-Exporter lauscht lokal auf 9835. |
| 8443/TCP | Caddy im Compute-Netz, TLS und Inferenz-Bearer für `/api/chat` und `/api/embed` |
| 8643/TCP | Caddy im Compute-Netz, TLS und Hermes-Bearer. Mit Cutover Weiterleitung zum nativen Adapter. |
| 8642/TCP | Lokaler bisheriger Hermes-Dienst als Rückfall |
| 18442/TCP | Nativer Adapter an `127.0.0.1`, per nftables für die Caddy-UID erreichbar |
| 18443/TCP | HTTPS-Relay an `127.0.0.1`, per nftables für die Adapter-UID erreichbar |
| 8080/TCP | Open WebUI über separat freigegebene Quellen. ComfyUI bleibt lokal. |
| 10200, 10300/TCP | Lokale Wyoming-Listener für Piper und Faster-Whisper |

## 1. NixOS-Basis starten

1. Eine x86_64-NixOS-Node mit kompatibler NVIDIA-GPU, genügend Platz für Nix-Closure und Modelle sowie Konsolenzugang bereitstellen. Hardware-Konfiguration, Datenträgerkennungen, Bootloader und Dateisysteme vor der Installation abgleichen. `base/baremetal-disko.nix` beschreibt das Layout der Referenzmaschine. Für eine vorhandene Installation deren Hardware- und Mount-Konfiguration übernehmen. Insbesondere das Modellvolume an `/var/lib/ollama` und die systemd-Mount-Abhängigkeit prüfen.
2. Management- und Compute-Interface, ihre Adressen, Präfixe, Gateway, DNS und VPN-Rückrouten im Hostmodul anpassen. In `ai-access.nix` die tatsächlich an der Node ankommenden Quelladressen der Cluster-Pods oder ihrer Egress-NATs einsetzen. SSH-Hostschlüssel prüfen und Managementzugang, Callback-DNS-Name und stabile interne LoadBalancer-Adresse oder VIP festlegen. Die Route vom Relay zu dieser Adresse muss über die vorgesehene Node-Quelladresse führen.
3. Die Host-Flake auf dem neuen System zuerst als NixOS-Basissystem installieren. Bei Neuinstallation vom Installationsmedium das eigene Disklayout einhängen und `nixos-install --flake .#KuenstlicheDummheit` verwenden. Bei einer vorhandenen Node kann der vorbereitete Basisstand über NixOS von der Konsole aktiviert werden. In diesem Basisstand `services.harness-node-adapter.enable = false`, `deployment.cutover = false` und `textApproved = false` setzen. Diese Bootstrap-Generation verwendet den normalen NixOS-Weg. Das spezielle deploy-rs-Profil erwartet den aktivierten Adapter und seinen Preflight. So kann Caddy seine Compute-CA bereitstellen, bevor der Cluster den Callback-Handler bereitstellt.
4. Nach dem Basisstart Zugriff per SSH, die Mounts, GPU und grundlegende Dienste überprüfen. Die öffentliche Root-CA des Compute-Caddy aus seiner laufenden Caddy-PKI exportieren. Den Storage-Pfad anhand der Caddy-Unit und ihres Datenverzeichnisses prüfen. Nutze die CA für `ai-harness-inference-ca` im Cluster. Den privaten Caddy-CA-Schlüssel auf der Node beziehungsweise in der geschützten PKI-Sicherung verwahren.

```bash
nvidia-smi
findmnt /var/lib/ollama
systemctl is-active nftables.service
systemctl is-active caddy.service
systemctl is-active ollama.service
curl -fsS http://127.0.0.1:11434/api/version
ip route get 192.0.2.20
```

In einer Umgebung mit produktivem Netzwerk zuerst die tatsächlichen Interfaces und SSH-Regeln prüfen. Das Basislayout enthält standortspezifische Netz- und Datenträgereinstellungen. Die NixOS-`stateVersion` folgt dem installierten System und wird bei einem Adapter-Update beibehalten.

## 2. TLS und Credentials bereitstellen

| Speicherort auf der Node | Inhalt oder Kopplung |
| --- | --- |
| `/etc/ai-harness/inference.env` | `AI_HARNESS_COMPUTE_SECRET_INFERENCE` für Caddy, passend zum Harness-Secret. |
| `/etc/ai-harness/node-adapter/proxy-token` | Roher Hex-Text von `AI_HARNESS_COMPUTE_SECRET_HERMES`. Adapter und Cutover-Caddy laden ihn per systemd-Credential. |
| `/etc/ai-harness/node-adapter/gateway-token` | Roher Hex-Text von `AI_HARNESS_AGENT_GATEWAY_TOKEN`. Der Adapter lädt ihn als getrenntes Credential. |
| `/etc/ai-harness/node-adapter/relay.crt`, `relay.key` | Zertifikat und privater Schlüssel des HTTPS-Relays, geladen per systemd-Credential. Das Zertifikat braucht den IP-SAN `127.0.0.1` und Server-Authentifizierung. |
| `/etc/ai-harness/node-adapter/relay-ca.pem` | Öffentliches CA-Bundle für die Prüfung des lokalen Relays durch den Adapter. |
| `/etc/ai-harness/hermes.env`, `/var/lib/hermes/api.env` | Nur für den bisherigen Dienst. Caddy nutzt dort `AI_HARNESS_COMPUTE_SECRET_HERMES`, der Dienst `API_SERVER_KEY`. Für einen über Harness erreichbaren Rückfall müssen beide mit dessen Bearer übereinstimmen. |
| Kubernetes `ai-harness-secrets` | Der separate Delegationsschlüssel verbleibt im Harness-Backend und Worker. |

Provisioniere private Dateien mit Eigentümer root und Modus 0400 oder 0600. Behalte bei der bestehenden Hermes-API-Datei den vom Dienst benötigten Eigentümer und Modus 0600 bei. Das öffentliche Relay-CA-Bundle muss für den Adapter lesbar und sein Verzeichnispfad durchsuchbar sein, etwa mit 0644 und 0755. Die beiden Adapter-Tokendateien enthalten jeweils ausschließlich den Hex-Text. `inference.env` und die beiden Legacy-Dateien enthalten je die passende `NAME=Wert`-Zuweisung. Der [Kubernetes-Teil](kubernetes.md#3-secrets-und-ca) beschreibt die dazugehörigen Cluster-Werte.

Bei einer vorhandenen PKI das Relay-Zertifikat mit dem genannten IP-SAN ausstellen lassen. Für einen CSR kann ein Schlüssel in einem geschützten Arbeitsverzeichnis erzeugt und der öffentliche Antrag an die zuständige CA gegeben werden.

```bash
umask 077
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
  -subj '/CN=ai-harness-relay' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout relay.key -out relay.csr
```

Auf der Node Zertifikat und Vertrauenskette verifizieren. Das Relay verwendet den internen Callback-DNS-Namen als SNI und überprüft das vom Harness-Backend über TLS-Passthrough gelieferte Zertifikat. Das Relay-Ziel ist der stabile interne LoadBalancer samt veröffentlichtem Port. Eine bestehende numerische nftables-Zielregel verwendet dessen stabile Adresse. Die Route behält diese Adresse bei Wechseln der Traefik-Pods oder der Nodes bei. Für einen privaten Issuer das Relay auf ein CA-Bundle konfigurieren, das dessen Root-CA enthält und für die Relay-UID lesbar ist.

```bash
sudo openssl verify -purpose sslserver -verify_ip 127.0.0.1 \
  -CAfile /etc/ai-harness/node-adapter/relay-ca.pem \
  /etc/ai-harness/node-adapter/relay.crt
openssl s_client -connect 192.0.2.20:9443 -servername agent-gateway.example.test \
  -verify_hostname agent-gateway.example.test -verify_return_error \
  -CAfile /path/to/gateway-ca.pem -brief </dev/null
```

Kubernetes vertraut der Compute-Caddy-CA für 8443 und 8643, der Adapter der Loopback-Relay-CA für 18443 und das Relay der CA des Backend-Callback-Zertifikats, hier auf dem veröffentlichten Port 9443. Bei CA-Rotation zuerst die neuen und bisherigen Vertrauensanker parallel verteilen, dann Zertifikate wechseln und die Verbindung aus den tatsächlich verwendeten Diensten prüfen.

## 3. Adapter per deploy-rs installieren

Voraussetzung ist der erreichbare Harness-Callback-Handler. In der Deployment-Flake `ai-harness` als normalen Input und das daraus gebaute Package beibehalten. Die Referenz prüft den Deployment-Vertrag des Inputs und verwendet das erzeugte Package direkt in `ExecStart`. `remoteBuild` baut die Zielarchitektur auf der AI-Node und nutzt die konfigurierten signierten Nix-Substituter. Für die Node entfällt ein separater OCI-Release-Workflow.

Im Hostmodul die erste Adapter-Generation auf `enable = true`, `deployment.cutover = false` und `textApproved = false` setzen. Host- und Gateway-Werte, die statischen UIDs für Adapter und Relay sowie freie lokale Ports 18442 und 18443 prüfen. Die bestehende Referenz verwendet die UIDs 970 und 971. Die gewählten UIDs dürfen nur den dafür vorgesehenen Konten gehören. nftables und die dedizierten Tabellen für Adapter und Relay sind Voraussetzungen für den Dienststart.

Auf dem Deploy-Rechner aus dem Verzeichnis `deploy-rs-configs/vm-nixos` ausführen:

```bash
nix flake check --no-build
nix eval --raw .#deploy.nodes.Nixos-KuenstlicheDummheit.profiles.system.path.drvPath
deploy --remote-build .#Nixos-KuenstlicheDummheit
```

Das deploy-rs-Profil nimmt vor dem Profilwechsel den exklusiven Lock auf `/var/lib/harness-adapter-release/runs.lock`. Laufende native Agent-Runs halten dagegen einen gemeinsamen Lock. Ist der Lock belegt, endet die Aktivierung vor dem Wechsel mit Status 75. Bei einer vorhandenen Adapter-Generation vergleicht der Wrapper außerdem das Ledger-Schema und bei aktiver Textfreigabe den Bridge-Pin. Nach dem NixOS-Switch führt er den dedizierten Preflight sowie den lokalen HTTP-Healthcheck unter der Caddy-UID aus. Ein Fehler schlägt bis zur deploy-rs-Aktivierung durch. `autoRollback` und `magicRollback` behandeln Aktivierungsfehler und fehlende Bestätigung. Plane auch für die unabhängigen Caddy-, Inferenz- und Legacy-Dienste ein Wartungsfenster. [deploy-rs](https://github.com/serokell/deploy-rs#readme)

## 4. Parallele Stage abnehmen

Als Administrator auf der Node prüfen:

```bash
sudo systemctl start harness-node-adapter-preflight.service
systemctl show harness-node-adapter-preflight.service -p Result -p ExecMainStatus
sudo journalctl -u harness-node-adapter-preflight.service -n 40 --no-pager
systemctl is-active harness-node-adapter.service
systemctl is-active harness-adapter-relay.service
sudo nft list chain inet harness_adapter_native output
sudo nft list chain inet harness_adapter_relay output
cat /etc/harness-node-adapter-release.json

sudo -u caddy curl -fsS http://127.0.0.1:18442/health
sudo -u caddy curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18442/ready
```

`/health` liefert 200. `/ready` liefert in dieser Stage 503 und nach der Textfreigabe 200. Der Preflight startet einen isolierten Probelauf und prüft Namespaces, Procfs, native Hermes-API, Toolset, Relay-TLS und verbotene TCP-Ziele unter derselben Service-Identität und Härtung wie der Adapter. Der anonyme Callback über das Relay muss vom Harness mit 403 und `AGENT_DELEGATION_DENIED` beantwortet werden. Damit entsteht kein M2-Auftrag. Prüfe zusätzlich, dass eine fremde lokale UID 18442 und 18443 nicht erreicht, und wiederhole die Proben nach einem geplanten Neustart oder nftables-Reload. Führe diesen Test mit Konsolenzugang und freien Run-Slots durch.

Kontrolliere aus dem Cluster den Zugriff auf Inventar, Telemetrie und authentifizierte Inferenz. Bei bestehendem Legacy-Zugang `/v1/models` am Port 8643 mit dem Harness-Bearer prüfen. Für ein funktionierendes Rollback muss der alte Zugang vorab die erwartete Authentifizierung akzeptieren. Auf einer frischen Node kann der Legacy-Dienst als Rückfall provisioniert werden. Die Stage des nativen Adapters selbst braucht nur den funktionierenden Harness-Callback.

## 5. Umschaltung und Textfreigabe

1. Im Harness das Modell und die Node registrieren. Die Host-Referenz legt den Modellalias `qwen3.5:4b-hermes` über `hermes-ollama-model.service` an. Wenn der Legacy-Dienst später entfällt, den Alias als eigenständige Ollama-Modellprovisionierung beibehalten. Digest aus dem tatsächlichen Inventar und den gemessenen VRAM-Bedarf in die M2-Freigabe übernehmen. Für begrenzte Ollama-Residency die installierte Version, `OLLAMA_MAX_LOADED_MODELS` und die Bindung der lesenden und aktiven Caddy-Pfade an denselben Ollama-Prozess prüfen. [Modellwechsel und Freigabe](../README.md#automatische-modellwechsel)
2. Das [Agent-Laufprofil](kubernetes.md#6-agent-laufprofil-und-abnahme) mit dem Bridge-Pin der aktiven Generation, derselben URL auf 8643 und demselben Alias ausrollen. Prüfen, dass API und Worker die gleiche Konfiguration und gültige TLS- und Secret-Referenzen geladen haben.
3. In einem Wartungsfenster `deployment.cutover = true` setzen und per deploy-rs aktivieren. Damit leitet Caddy auf 8643 zum Adapter. `textApproved = false` lässt die neue Verbindung in der Umschaltprobe geschlossen für Aufträge. In dieser Phase mit dem Harness-Bearer `/health`, `/v1/models` und `/v1/toolsets` sowie die Ablehnung ohne Bearer prüfen.
4. Für den kontrollierten Textlauf `textApproved = true` separat freigeben. Die Optionen für Werkzeuge bleiben bei `tools = [ ]`, `toolCalls = 0` und `toolsApproved = false`. Nun müssen `/ready` 200 und die Capability `harness_bridge` den erwarteten Pin und eine leere effektive Tool-Liste liefern. Unter **Integrationen** Hermes prüfen und aktivieren und den vereinbarten synthetischen Lauf ausführen.
5. Den Legacy-Dienst auf 8642 erst nach erfolgreicher End-to-End-Abnahme und geprüfter Rückfallentscheidung abbauen. Die bestehenden Infrastruktur- und VPN-Regeln sowie Dienste wie Open WebUI, ComfyUI und Speech separat verifizieren.

## 6. Instandhaltung und Rollback

### Package und System aktualisieren

1. Offene Agent- und Inferenzaufträge prüfen. Image-Versionen, Adapter-Metadaten und den letzten funktionierenden Deployment-Stand festhalten.
2. In `deploy-rs-configs/vm-nixos` den Input gezielt aktualisieren und den Lockfile-Diff prüfen.

```bash
nix flake update ai-harness
nix flake check --no-build
deploy --remote-build .#Nixos-KuenstlicheDummheit
```

Ändert sich der Bridge-Pin, die Textfreigabe für das Update zunächst schließen und die neue Stage deployen. Danach `AGENT_RUNTIME.pin` in API und Worker aktualisieren, erneut prüfen und Text freigeben. Bei einem inkompatiblen Ledger-Schema fordert der Wrapper einen gesonderten State-Migrationsplan. Verwende den im Package verifizierten Hermes-Pin zur Kompatibilitätsprüfung und `flake.lock` zur Auswahl der Adapter-Version. [Nix-Referenz zu Flake-Updates](https://nix.dev/manual/nix/latest/command-ref/new-cli/nix3-flake-update)

### Daten, Rotation und Rückweg

- Adapter-Dispatch-State liegt in `/var/lib/harness-node-adapter/dispatch.sqlite`, Run-Dateien unter `/run/harness-adapter`. Temporären Hermes-State nach einem Lauf oder Neustart neu erzeugen lassen. Der Ledger dient der Idempotenz und dem Wiederanlauf. Sichere ihn konsistent und geschützt, etwa mit SQLite-Backup oder nach Abschluss der Aufträge bei gestopptem Dienst. PostgreSQL, Ollama-Modellbestand und die Zustände der weiteren Node-Dienste separat sichern.
- Gateway- und Proxy-Credentials im Wartungsfenster gemeinsam mit Kubernetes rotieren. systemd lädt die neuen Dateiinhalte beim Start der betroffenen Dienste. Prüfe Caddy und die Dienste nach dem Neustart. Den Delegationsschlüssel erst nach Ende der aktiven Runs in Backend und Worker gemeinsam wechseln.
- Bei einem fehlgeschlagenen Deploy zuerst den automatischen Rückweg sowie die tatsächlich aktive Generation prüfen. Für einen geplanten Rollback die vorherige kompatible Konfiguration samt Lockfile wieder über deploy-rs aktivieren. Ledger-Schema, Bridge-Pin, Harness-Image, Laufprofil und externe Credentials vorab abgleichen. NixOS-Generationen enthalten den Nix-Code, der persistente State und die Credential-Dateien folgen einem separaten Wiederherstellungsplan.
- Für einen gestörten SSH-Zugang steht die zuletzt funktionierende Generation an der Konsole oder im Bootmenü zur Verfügung. Einen manuellen Konsolen-Rollback nur im Wartungsfenster ausführen. Er umgeht die deploy-rs-spezifische Run-Sperre und deren Preflight. Aktive und vorherige Generation in der Aufbewahrungsfrist halten und vor Nix Garbage Collection kontrollieren.

```bash
sudo nix-env --profile /nix/var/nix/profiles/system --list-generations
readlink -f /run/current-system
sudo journalctl -u harness-node-adapter.service -u harness-adapter-relay.service -b
sudo journalctl -u caddy.service -u nftables.service -b
```

| Symptom | Erste Prüfung |
| --- | --- |
| Preflight scheitert an Bubblewrap oder Procfs | User-Namespace-Unterstützung des Kernels, Mount- und PID-Namespaces sowie die vorhandene gezielte systemd-Konfiguration prüfen. `bwrap` benötigt die UID-/GID-Abbildung und einen eigenen Procfs-Mount. |
| Dienst fehlt nach Firewall-Änderung | Aktive inet-Tabellen, Service-UIDs, nftables-Abhängigkeiten und Status der Firewall-Prüfunit kontrollieren. Danach den Preflight ausführen. |
| Callback erreicht den Harness-Handler nicht | Route zur internen VIP, Quellregel, Backend-CA und SNI, TLSRoute-Status und Backend-Readiness prüfen. |
| 8643 liefert 403 | Quell-IP aus dem Kubernetes-Netz, Caddy-Gate und den zum aktiven Upstream passenden Bearer abgleichen. Im Legacy-Pfad prüft zusätzlich der alte Hermes-Dienst sein `API_SERVER_KEY`. |
| Deploy verweigert Profilwechsel | Laufende Runs, Lock-Belegung, Ledger-Schema und Bridge-Pin prüfen. Den Run regulär beenden oder im geplanten Wartungsfenster abbrechen und dann erneut deployen. |
