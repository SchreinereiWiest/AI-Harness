# AI Harness Deployment-Handbuch

Das Setup besteht aus einem Kubernetes-Deployment für AI Harness und einer dedizierten NixOS-Node für GPU- und Hermes-Läufe. Dieses Handbuch führt durch die Einrichtung in einer zweiten Umgebung und den anschließenden Betrieb.

| Kapitel | Inhalt |
| --- | --- |
| [Kubernetes](kubernetes.md) | Images, PostgreSQL, Kustomize, Secrets, Traefik, Modelle, Agent-Freigabe und Rollback |
| [NixOS AI-Node](ai-node.md) | Hardware, NixOS-Flake, Netzwerk, Credentials, native Adapter-Installation, Abnahme und Instandhaltung |
| [Arbeitsplatz](workspaces.md) | Rollen, Altlinks, Chat-Migration, Live-Streams und Aufgaben-Center |

## Verantwortlichkeiten

| Ort | Komponenten |
| --- | --- |
| Kubernetes | Frontend, Backend, Worker und der Zugang zu PostgreSQL. Harness kontrolliert Modellwahl, GPU-Reservierung, Datenschutzfilter, Werkzeugfreigaben und Audit. |
| NixOS AI-Node | nftables, Caddy, nativer Adapter, isoliertes Hermes pro Run, HTTPS-Relay, Ollama CUDA und GPU-Telemetrie. Open WebUI, ComfyUI und Wyoming-Speech sind eigenständige Dienste. |

Der Browser spricht mit Harness über eine gemeinsame HTTPS-Origin. Der Worker sendet einen Agent-Run über Caddy an den Adapter. Hermes fordert Modelle über einen privaten Unix-Socket an. Der Adapter leitet den Aufruf über das Relay an Harness zurück. Der Harness-Worker führt den daraus entstandenen M2-Kindauftrag über den Inferenzproxy aus.

## Installationsreihenfolge

1. Die Zielwerte unten erfassen. Hardware, Netzwerk und Flake nach [NixOS-Basisstart](ai-node.md#1-nixos-basis-starten) vorbereiten. Caddy starten und seine Compute-CA für die Cluster-Pods bereitstellen. Auf einer frischen Node den Adapter dabei zunächst deaktiviert lassen.
2. PostgreSQL, Registry, Secrets und Gateway nach [Kubernetes](kubernetes.md) einrichten. API und Worker mit Inventar, Telemetrie und Inferenz starten. Das Agent-Laufprofil kommt nach der Modellregistrierung hinzu.
3. Im Harness eine Compute-Node registrieren und das Modell samt Digest, Kontext und VRAM-Bedarf für Agenten freigeben. Das kompatible Agent-Laufprofil vorbereiten und den [internen S2S-Callback](kubernetes.md#s2s-callback-über-tls-passthrough) samt `AGENT_RUNTIME` aktivieren. Den Bridge-Pin aus den Metadaten des Node-Builds übernehmen.
4. Die Adapter-Credentials auf der Node provisionieren. Den Adapter mit `cutover = false` und `textApproved = false` per deploy-rs installieren und seinen Preflight prüfen.
5. In einem Wartungsfenster Port 8643 auf den Adapter umschalten. Text erst für die kontrollierte Abnahme freigeben. Die Verbindung im Harness prüfen und einen synthetischen Run bis zum M2-Ergebnis verfolgen.

## Werte pro Umgebung

| Wert | Beispiel oder Herkunft |
| --- | --- |
| Namespace und öffentliche HTTPS-Origin | `ai-harness`, `https://harness.example.test` |
| Compute-Adresse für den Cluster | `192.0.2.30`, über die Server-Schnittstelle der GPU-Node |
| Management-Adresse und Zugang | `ai-node-mgmt.example.test`, SSH über das Managementnetz |
| Interner Callback-Ursprung für das Relay | `agent-gateway.example.test:9443`, DNS für die stabile interne LoadBalancer-Adresse oder VIP und SNI des Backend-Zertifikats |
| Quelladresse des Relays am internen LoadBalancer | Auf dem Weg von der GPU-Node zum Gateway ermitteln und dort einschränken |
| Kubernetes-Egress für die Caddy-Allowlist | Auf der GPU-Node beobachtete Quelladressen von API und Worker |
| PostgreSQL und Registry | Datenbank, zwei DB-Rollen und passende Frontend-/Backend-Images |
| Runtime und Modell | Bridge-Pin der installierten Node-Generation, UUID der neu registrierten Compute-Node, Modellname, Digest und gemessener VRAM |

Die Beispieladressen und `.test`-Namen sind Platzhalter. Für ACME einen gültigen Standort-DNS-Namen verwenden. Credentials, CA-Dateien, private Schlüssel und unverschlüsselte Secret-Manifeste in der Secret-Verwaltung oder geschützten Verzeichnissen außerhalb der Checkouts ablegen.

- [M5-Anwendungsintegration und Abnahmestand](m5-applications.md)

- [Security Center, private PKI und dynamische Dienste](security-control-plane.md)

- [M5-Integrationsvertrag](integration-contract-v1.md)
- [Deployment Book](deployment-book.md)
- [M5-Abschlussbericht](m5-abschlussbericht.md)
