# M5-Anwendungsintegration

Für Online-Pairing, die aktuellen App- und Compute-Listener und den Abnahmestand siehe den [M5-Vertrag](integration-contract-v1.md), das [Deployment Book](deployment-book.md) und den [Abschlussbericht](m5-abschlussbericht.md). Die statische Konfiguration auf dieser Seite beschreibt den Übergangspfad.

Die Harness-Anwendungsregistry verwaltet getrennte Carpenters-, Design-Suite- und Home-Assistant-Zugänge. Compute, Speech und Hermes behalten ihre vorhandenen Konfigurationswege. Die Profilauflösung verwendet denselben Pfad für Text und bestätigte Voice-Transkripte. Automatische Anwendungswahl ist ein Routingvorschlag. Die Registry, die wirksame Zuordnung und der gebundene Run entscheiden über Toolzugriff.

## Abnahmestand

| Issue | Funktionsumfang dieses Stands | Offene Abnahme |
| --- | --- | --- |
| #25 | Versionierte Registry, Admin-UI für Scopes, Modus, Test, Pause und Status. Deploymentgebundene HTTPS-Dienstziele, feste Operationen, DNS-Bindung, Antwort- und Zeitgrenzen. | Reale Netz- und Dienstkonfiguration mit Zertifikatsprüfung und Failover am Ziel abnehmen. |
| #26 | Deployment-gebundene Benutzer-/Mandantenzuordnung, lokale Klassifikation, CP-Delegation für exakte Request-Bytes, restriktive Projektionen und Versionsbindung pro Lauf. Lokaler Rechteentzug sperrt Toolaufrufe und gespeicherte Run-Ausgaben. | Widerruf, Rotation und CP-ACL in der Betreiberumgebung abnehmen. Die Design Suite braucht ihren verifizierten CP-Identitätsresolver. |
| #27 | Registriertes, pro Lauf geprüftes Toolmanifest, bestehende Modell- und Approval-Kette, persistierte Invocation vor Dispatch, Replay und fachliche Zustände. | Der gepinnte Hermes wurde unter Bubblewrap mit TLS-Fixtures geprüft. Die Eignung des konkreten Modellpins für Fachtools steht aus. |
| #28 | Profile Allgemein, Firma, Design, Home und Trading. Profilvorschlag per lokaler deterministischer Zuordnung, sichtbare Auswahl und Rückfrage bei mehreren Bereichen. Fachprofile setzen tatsächlich verfügbare Operationen voraus. | Fachprofile in der Betreiberumgebung mit Voice und lokaler Modellwahl abnehmen. |
| #29 | Aus dem CP-Vertrag 1.2.0 abgeleitete Adapter für Tagesbriefing, eigene und freigegebene Teamaufgaben, Kalender, Projektliste und -status sowie begrenzte Kundenbasis-Suche. Private Termine und Kontaktdaten werden herausgefiltert. | Erweiterte Fachbereiche und die CP-Test-/Live-Abnahme stehen aus. |
| #30 | CP-Entwürfe für Kunde, Projekt, internen Arbeitsschritt und Aufmaß sowie kontrollierte Übernahme für explizit registrierte Testziele. Eine Mutation erfordert den exakten CP-Fingerprint, einen anderen CP-Approver und eine explizite Harness-Freigabe. | Durchgängige Abnahme des Gesprächsablaufs im CP-Testsystem. Unklare CP-Ausführung am Ziel prüfen. Live-Modus für Mutationen bleibt gesperrt. |
| #31 | Autorisierte PNG-Vorschau und Download als ResultArtifact mit Revision, Hash, MIME, Pixel- und Bytebudget, Metadatenreduktion und privatem Datenträger. Bildzugriff wird vor Compute geprüft. Privates mTLS-Staging bindet Uploads an freigegebene Bildrevisionen. | App-zu-App-Originaltransfer und externe Staging-Provider warten auf die Fachverträge. |
| #32 | Versionierte Vision- und Bild-/Text-Embedding-Aufträge über dieselben M2-Claims mit Digest und Artefaktrevision. Privater mTLS-Listener für explizit registrierte Dienstaufträge, Idempotenz und Abbruch. | Lokale Modellqualität und GPU-Speicherbedarf mit den geplanten Checkpoints messen. |
| #33 | Synthetische Bibliothekssuche, Tags, Referenzmetadaten, Briefing und Importreview mit Projekt- und Artefaktfreigabe. | Live-Bibliothek, Tags, Index und fachlicher Commit warten auf die Design-Suite-Verträge. |
| #34 | Gepinnter Text-zu-Bild-Workflow, gemeinsame exklusive M2-Reservierung, private PNG-Ablage, dauerhafte Provider-ID aus der Job-ID und Reconciliation bei unklarem Dispatch. | Synthetischer GPU-Lauf mit dem Betreiber, gemessener Speicherbedarf und Prozessabgrenzung zur bestehenden ComfyUI-Nutzung. |
| #35 | Separater Auftrag. | Der Harness-Connector bleibt offen. |
| #36 | Begrenzter Home-Assistant-Adapter für Entitäten, Messwerte, Datenalter und freigegebene stündliche Vorhersagen. Lichtaktionen mit Recheck und Statusabgleich in explizit registrierten Testzielen. | Echter lesender Diensttest und gesonderte Abnahme reversibler Geräteaktionen. |
| #37 | Regressionen, Vertragsfixtures und diese Einführung in Rollout, Recovery und Diagnose. | Die Freigabe der Betreiber-Testumgebungen und gemessene End-to-End-Abnahme stehen aus. |

## Registry und Actor-Zuordnung

`APP_INTEGRATIONS_FILE` verweist auf eine private Datei mit zwei Arrays: `targets` und `grants`. Die UI schreibt freigegebene Zielreferenz, Typ, Scopes, Modus und Revision in PostgreSQL. Die Datei enthält ausschließlich Betreiberzuordnungen und Secret-Referenzen. Der API-/Gateway-Prozess liest sie pro Berechtigungsprüfung neu, damit Änderungen laufenden Agent-Aufrufen keine neuen Rechte geben. Secrets bleiben in den Umgebungswerten `APP_SECRET_*`. Bei einem Secretwechsel die betroffenen Prozesse mit den neuen Werten starten und den Verbindungstest erneut durchführen.

| Eintrag | Felder |
| --- | --- |
| `targets[]` | `id`, `type`, `url`, `network`, `tokenEnv`, optional `webOrigin`, `caEnv`, `timeoutMs`, `requestsPerMinute`, `allowLive` |
| Feste Adresse | `network: "FIXED_ADDRESS"` mit den exakten privaten IPv4-Adressen im Feld `addresses`; DNS und TLS-Name müssen übereinstimmen. |
| Kubernetes-Dienst | `network: "SERVICE_DNS"` und stabiler DNS-Name `<service>.<namespace>.svc` oder zugehöriger `cluster.local`-Name. Serviceport und Podlabels legen den Netzwerkpfad fest. |
| CP-Ziel | Zusätzlich `cp` mit `issuer`, `audience`, `tenant`, `service`, `token`, `keyEnv`, `serviceGrantVersion` und `tokenGrantVersion` |
| `grants[]` | `integrationId`, `ownerId`, externes `subject` und `tenant`, `scopes`, konkrete `resources`, optional `externalActorId` für CP-Mutationsprüfung und `mock` für synthetische Tests |
| Synthetische Integration | Zielreferenz `synthetic`, Modus `MOCK`, separater Grant mit `mock: true`, anschließend „Verbindung prüfen“. |

Pro Anwendung, Account und Scope darf die Zuordnung genau ein geprüftes Ziel ergeben. Gescopte Leseoperationen liefern nur deklarierte Felder. Für eine konkrete Ressource gehört deren ID oder Home-Assistant-Entität zusätzlich in `resources`. Carpenters prüft selbst Rolle, Lizenz, aktuelle Mitgliedschaft, fachliche ACL und Delegation. Für CP-Mutationen im Modus `TEST` benötigen den jeweiligen fachlichen Scope sowie Prepare, Status und Execute. Kundenentwürfe erfordern außerdem den Basis-Kundensuchscope zur Dublettenprüfung. Der konfigurierte `externalActorId` ist die in CP verifizierte Benutzer-ID der delegierten Person. Der CP-Approver des Entwurfs muss davon abweichen.

Ein Home-Assistant-Testziel muss für Lichtaktionen separat `allowDeviceActions` setzen. Der Grant benötigt `entity.read`, `light.write` und die exakte `light.*`-Entität. Die Freigabe bindet vorherigen Zustand, Beobachtungszeit und gewünschten Zustand. Die Rückmeldung verwendet den erneut abgefragten Gerätestatus.

Ein HA-Wetterzugang braucht `allowForecast`, `forecast.read` und die exakte `weather.*`-Entität. Die Projektion übernimmt höchstens 24 Stunden, die Quelltemperatur samt Einheit und verifizierte Zeitstempel. [Home Assistant Weather](https://www.home-assistant.io/integrations/weather/).

Der App-Dienstpfad läuft vom Harness-Gateway zum registrierten Dienst. Für Kubernetes den Zugriff anhand von Namespace und Podlabels auf die freigegebenen Ports begrenzen. DNS und Zertifikatsnamen müssen den Dienst eindeutig identifizieren. Die vorhandene Runtime-NetworkPolicy lässt Hermes weiterhin ausschließlich über seinen privaten TLS-Callback kommunizieren. Gibt es bereits eine Egress-Isolation für das Harness-Pod, ergänzt deren Betreiber die zielgenauen App-Regeln und den vorgesehenen DNS-Zugang. Das separate NetworkPolicy-Beispiel unter `infrastructure/kubernetes/examples` ist eine Vorlage für den Anwendungseingang. [Kubernetes NetworkPolicies](https://kubernetes.io/docs/concepts/services-networking/network-policies/).

## Compute und Artefakte

`APP_ARTIFACT_ROOT` muss in API und Worker denselben privaten Datenträger bezeichnen. Das Verzeichnis gehört der Laufzeit-UID und erlaubt keinen Zugriff für Gruppe oder andere Konten. Der Worker entfernt abgelaufene Dateien, temporäre Uploadreste und verwaiste Dateien. PostgreSQL enthält Referenzen und Provenienz. Dateien bleiben standardmäßig 48 Stunden verfügbar. Das Browser-Frontend verwendet ausschließlich die eigene authentifizierte API.

Vision setzt in der ausgewählten Modellpolicy `"kinds": ["VISION"]` oder eine zulässige Kombination, `"vision": "ollama-vision-v1"`, einen bestätigten Digest, den lokalen Inferenz-Endpunkt und einen geprüften Speicherwert voraus. Die Pipeline verwendet das native Ollama-Bildformat und das strukturierte Antwortschema. Eine Vision-Fähigkeit im Modellnamen oder in der Inventarliste reicht für die Freigabe nicht aus. [Ollama Vision](https://docs.ollama.com/capabilities/vision), [Ollama Structured Outputs](https://docs.ollama.com/capabilities/structured-outputs).

Der optionale private Compute-Listener wird über `APP_COMPUTE_CLIENTS_FILE` aktiviert. Er benutzt `APP_COMPUTE_HOST`, `APP_COMPUTE_PORT` (5444), `APP_COMPUTE_CERT_FILE`, `APP_COMPUTE_KEY_FILE` und `APP_COMPUTE_CA_FILE`. Mount der Clientregistry auch im Worker, damit er vor Ausführung und Ergebnisübergabe erneut prüft. Pro Client sind `id`, `version`, `enabled`, `tokenSha256`, `certificateSha256`, `ownerId`, `subject`, `tenant`, `project`, `images` (exakte Bild-IDs und Hashes), `contextTokens` und `outputTokens` erforderlich. Für Vision kommt `model` hinzu. Optional erlaubt `uploads` einzelne bereits freigegebene PNG-Quellrevisionen. Ein Eintrag bindet `id`, `turnId`, `sourceHash`, den Hash des normalisierten PNG `imageHash` und die exakte Bytezahl `bytes`. Die daraus zurückgegebene Artefaktrevision kann vom selben Dienst eingereicht werden.

Der Tokenwert ist 32 Zufallsbytes in Base64url; die Registry enthält den SHA-256-Digest seiner Zeichenfolge und den Digest des DER-Clientzertifikats. Den Listener ausschließlich über einen privaten Service veröffentlichen.

| Pfad unter `/api/app-compute/v1` | Eingabe oder Ergebnis |
| --- | --- |
| GET `/capabilities` | Bereitstehende Vertragsversionen und ausstehende Fähigkeiten |
| PUT `/assets/{id}` | Autorisierter PNG-Upload mit `X-Content-Sha256` und vorhandener Zielreferenz, antwortet mit normalisiertem Bildhash |
| POST `/jobs` | `contract: "ollama-vision-v1"`, `purpose: "design-library-tagging"`, `tenant`, `project`, `subject`, `item` und `image: {id, revision: 1, sha256}`; Antwort 202 mit stabiler Job-ID |
| GET `/jobs/{id}` | Nur eigener Status und gegebenenfalls strukturierter Vorschlag |
| POST `/jobs/{id}/cancel` | Abbruch über die vorhandene M2-Jobverwaltung |

Die Design Suite behält Taxonomie, Review, semantischen Index und Importentscheidung. Die oben beschriebenen URLs sind Harness-eigene Routen. Auf der Suite-Seite ist deren Anbindung eine offene Abhängigkeit. [Design-Suite-Abnahme #18](https://github.com/SchreinereiWiest/MoebelDesignSuite/issues/18).

## ComfyUI

Der Wire-Vertrag orientiert sich am ComfyUI-Quellstand `81ede5430d11d1b4020e8bf0d84fbf990896696e` aus der vorhandenen Flake. `COMFY_WORKFLOW_FILE` bindet `nodeId`, `url`, `verifiedExclusiveInstance`, `timeoutMs` und `template` aneinander. Der Workflow ist `comfy-text-to-image-v1`; `template` enthält `version`, `sourceRevision`, geprüfte `providerVersion`, `checkpoint`, `checkpointSha256` und gemessenes `estimatedMiB`. Die URL braucht eine getrennte `service: "comfy"`-Freigabe unter den vorhandenen Compute-Zielen und ein separates Proxy-Credential. [ComfyUI-Serverrouten](https://docs.comfy.org/development/comfyui-server/comms_routes), [Gepinnter Serververtrag](https://github.com/Comfy-Org/ComfyUI/blob/81ede5430d11d1b4020e8bf0d84fbf990896696e/server.py).

Der native Dienst läuft im privaten Netz. Am Proxy ausschließlich Systemstatus, Submit, History eines konkreten Auftrags und die kontrollierte PNG-Ausgabe erlauben. Einen exklusiv vom Harness kontrollierten Provider verwenden, bevor `verifiedExclusiveInstance` gesetzt wird. Falls dieselbe ComfyUI-Instanz über Open WebUI oder andere direkte Clients genutzt wird, bleibt Render deaktiviert. Operator und GPU-Telemetrie bestimmen den Speicherwert. Ein fehlender Auftrag in History ist bis zum Abgleich ein unbekannter Zustand. Der Worker verwendet weder globale Queue-Änderungen noch globales Interrupt. Nach einem Timeout erst Provider-Job und GPU prüfen, Node leeren und anschließend die vorhandene Reconcile-Funktion verwenden.

## Gestufte Freigabe und Rückfall

1. Datenbank und private Artefaktablage getrennt sichern. Die neuen Prisma-Migrationen auf einer Kopie mit synthetischen Konten anwenden. Backend-, Frontend- und Worker-Stand gemeinsam aktualisieren.
2. Registry mit deaktivierten Integrationen beginnen. Zwei Rollen und zwei Projekte mit synthetischen Zugängen testen. Native Node-Adapter-Version 0.2.0 und `AGENT_RUNTIME.pin` gemäß der Paketdatei `release.json` aufeinander abstimmen. App-Tool-Namen ausdrücklich in beiden Allowlisten konfigurieren und die Agents-Verbindungsprüfung erneut ausführen. Die bestehenden Caddy-, nftables- und TLS-Passthrough-Pfade der Hermes-Callbacks bleiben der einzige Netzwerkweg der isolierten Runtime.
3. Zuerst CP-Lesezugang und Home-Assistant-Lesezugang gegen getrennte Testidentitäten prüfen. Eine CP-Mutation benötigt eine getrennte Freigabe der Testumgebung. Design-Suite-Bibliotheksoperationen bis zum bestätigten Fachvertrag im synthetischen Modus lassen. [Carpenters-Abnahme #269](https://github.com/SchreinereiWiest/CarpentersProduction/issues/269), [Home Assistant REST API](https://contributors.home-assistant.io/core/internals/rest-api/).
4. PNG-Upload, Digest, Rechteentzug und auftragsbezogene Bereinigung unter gemeinsam gemountetem Speicher prüfen. Separat Vision und Render mit gemessener GPU-Last prüfen, bevor Modelldigest, Workflow und Ressourcenwerte freigegeben werden.
5. Bei Rückfall Anwendungszugänge anhalten und deaktivieren, ausstehende Aufrufe prüfen, den privaten Dienstlistener über die Betreiberkonfiguration abschalten und die geprüften M2–M4-Profile verwenden. Bei älterem Backend zuerst prüfen, dass keine neuen Vision-, Embedding- oder Render-Jobs eingereiht, laufend oder im Abgleich sind. Vor Restore Dateien und Datenbankreferenzen zusammen abgleichen. Nach Restore widerrufene Client- und Actor-Zuordnungen nicht reaktivieren und bei Bedarf Credentials rotieren.

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` sowie die vorhandene Python-Adapter-Suite verwenden. DB-Tests brauchen eine eigenständige migrierte `TEST_DATABASE_URL`. Der native Hermes-Test braucht den gepinnten Interpreter und Bubblewrap. Windows-Compute und Cloud-Fallback sind für diese Aufträge nicht vorgesehen.

## Gemeinsamer Bild-/Text-Vektorraum

`MULTIMODAL_PROVIDER_FILE` benennt einen ausschließlich lokalen, separat freigegebenen Compute-Provider. Die Datei enthält `nodeId`, `url`, `model`, `verifiedLocalModel`, `estimatedMiB`, `timeoutMs` und `contract` mit `version: 1`, `modelDigest`, `space`, `preprocessing` und `dimensions`. Der Operator gibt das HTTPS-Ziel als `service: "multimodal"` in der Compute-Egress-Policy frei und prüft das installierte Modell und den Speicherbedarf. Im Standardbetrieb fehlt diese Datei und die Fähigkeit bleibt aus.

Der Bridge-Vertrag `POST /v1/embeddings` verwendet dieselbe Vertragsversion für beide Modalitäten. Pro Aufruf werden genau eine normalisierte PNG-Eingabe oder ein kurzer Text übertragen. Der Provider gibt Version, Modelldigest, Space, Preprocessing, Modalität, Dimension und genau einen normalisierten endlichen Vektor zurück. Die Antworten laufen über die gemeinsame, exklusive M2-Reservierung. Der private Submitter braucht für diese Fähigkeit zusätzlich `embedding` mit dem registrierten `modelDigest`, `space` und `preprocessing`. Das Job-JSON verwendet `contract: "local-multimodal-embedding-v1"`, `purpose: "design-library-embedding"` und `value` mit `modality` und `image` oder `text`. Vertragsfixtures und ein synthetischer lokal geladener OpenCLIP-Checkpoint prüfen beide Modalitäten. Die reale Modellbereitstellung und Qualitätsmessung bleiben ein eigenes Aktivierungsgate.

Die optionale Flake-Ausgabe `harness-multimodal-bridge` und das NixOS-Modul `multimodal-bridge` stellen den lokalen OpenCLIP-Provider bereit. Die native Einstellungsdatei enthält `model`, `modelDigest`, `space`, `preprocessing`, `dimensions`, `architecture`, `checkpoint`, `device` und `port`. Der Checkpoint ist eine vorhandene lokale Safetensors-Datei. Der SHA-256-Digest wird vor dem Laden geprüft. Die Bridge unterstützt ausgewählte OpenCLIP-ViT-Architekturen und bindet sich an Loopback. Bereitstellung, Secret-Datei, privater HTTPS-Proxy und tatsächliche GPU-Messungen bleiben bei der Betreiberfreigabe. Der Proxy leitet ausschließlich `POST /v1/embeddings` mit dem separaten Bearer-Credential weiter. [OpenCLIP](https://github.com/mlfoundations/open_clip).

## Lokale Prüfungen

Alle 31 Harness-Tests liefen mit isolierter PostgreSQL-Datenbank. Sie umfassen getrennte Benutzer, mTLS-Zertifikats- und Projektbindung, Rechteentzug, Job-Idempotenz, CP-Freigaben, Home-Assistant-Zustandsabgleich und die gemeinsame Compute-Reservierung. Typecheck, Lint und der Build liefen durch. Die 11 Hermes-Adaptertests nutzten den gepinnten Interpreter und Bubblewrap. Die vier OpenCLIP-Tests umfassen Bild- und Textvektoren eines synthetischen lokalen Checkpoints. Die Nix-Paketauswertung lief als Offline-Dry-Run. Die sechs Trading-Cockpit-Backendtests bestätigten den separaten lesenden Dienstvertrag mit isolierten Konten.

Der Chrome-Smoke-Test bestätigte Konfiguration, Verbindungstest und Pause einer synthetischen Integration sowie die authentifizierte PNG-Vorschau und den Download-Link. Die Kernansicht wurde auch bei mobiler Breite geprüft.
