# M5-Abschlussbericht

Stand 31. Dezember 2026. Die Änderungen liegen in den sechs lokalen Checkouts. Die produktive Freigabe und die Abnahme mit realen Rechenknoten stehen aus. Der [M5-Integrationsvertrag](integration-contract-v1.md) beschreibt die Schnittstellen. Das [Deployment Book](deployment-book.md) enthält Einrichtung, Migration, Diagnose und Rollback.

## Review und Ausgangsstand

Die veröffentlichten Stände `c711c78`, `ccd032f`, `2f4130a` und `5812e6a` waren die Referenz für Harness, CarpentersProduction, Design Suite und TradingCockpit. Für Kubernetes wurde zusätzlich der Stand `8baaadd` gerendert. Die Änderung an der NixOS-Flake wurde gegen die Zieldatei aus `67211af` abgeglichen. Die lokalen Yggdrasil-Checkouts liegen hinter diesen Ständen. Vor Release gehören die Änderungen auf den dann aktuellen Zielbranch.

- Harness hatte bereits Vault, Dienst- und Node-Identitäten, Enrollment, den nativen Hermes-Adapter mit Relay, M2-Reservierungen sowie Legacy-Connectoren. Der generische numerische App-Exchange und die CP-Pairing-Routen unterschieden sich bei Pfad, Version, Proof, Zertifikatsbindung und administrativen Übergängen. Der bisherige Runtime-Pfad band das Modell an einen einzelnen Node.
- CarpentersProduction hatte bereits den privaten Listener, administrative Freigaben, mandantenbezogene Scopes, Delegation, den CP-Mitgliedschaftsresolver, Entwürfe und Legacy-Tokens. Der Harness verwendet jetzt den vorhandenen CP-Vertrag. Der neue authentisierte Widerruf gilt für die eigene Kopplung.
- Die Design Suite hatte bereits Lizenz- und Projektprüfung, CP-Mitgliedschaft, Incoming-Pairing, Bibliotheks- und Entwurfsoperationen sowie die Clientlogik für Compute. Die Harness-Gegenstelle für Compute-Pairing und dynamische Asset-Grants fehlte. Die Suite kann für das eingehende Pairing einen getrennten externen Signing-Pfad verwenden. Die Suche prüft die Projekt-ACL am Ziel.
- TradingCockpit hatte bereits einen privaten Service, Pairing, Rotation und auf Konten begrenzte Leseoperationen. Harness ergänzt den produktiven Connector und bindet Run, Scope und Konto an die delegierte Anfrage. Manuelle Kursreferenzen behalten ihre Herkunft und ihr Alter.
- Yggdrasil hatte bestehende Deployments für API und Worker, den Agent-Gateway und den NixOS-Host KuenstlicheDummheit. Die vorbereitete Infrastruktur ergänzt getrennte Listener und eine optionale PKI. In der abrufbaren Cluster-Übersicht war kein Vault- oder OpenBao-Workload als PKI-Dienst vorhanden.

## Schnittstellen und Architekturentscheidungen

| Richtung | Umsetzung |
| --- | --- |
| Harness → CarpentersProduction | App-spezifische Discovery, Claim, Exchange, Wiederaufnahme, Verifikation, Rotation und Widerruf. TLS-Leaf, Body, Tenant, Instanz und Operation sind an den Pairing-Proof gebunden. Die Fachdelegation hat einen eigenen Schlüssel. Lesen und Entwurfsfreigaben verwenden die vorhandenen CP-Fachrouten. |
| Harness → Design Suite | mTLS-Bootstrap, CSR, Proof-of-Possession und administrative Freigabe. Der Connector verwendet delegierte Bibliothekssuche, Metadaten, Tag-Vorschläge und Asset-Importentwürfe mit Projektprüfung. Fachliche Übernahme und Suchindex gehören der Suite. |
| Design Suite → Harness | Privates mTLS-Pairing mit bestätigtem Fingerprint, Actor, Tenant, Projekt und Scopes. Artefaktfreigaben binden Revision, Hash, Job, Zweck, Format, Bytebudget und Ablauf. Lokale Requests für Vision und Bild-Embeddings verwenden M2. Die Suite kann Status abfragen, Jobs abbrechen und die Freigabe schließen. |
| Harness → TradingCockpit | mTLS-Pairing, zustandsgebundene Rotation und Widerruf. Gescopte Watchlists, Instrumente, Portfolio und Research. Die Antwort macht sichtbar, wenn manuell erfasste Referenzkurse veraltet sind oder fehlen. |
| Harness → Home Assistant und generische Dienste | Manuelles Credential im Vault, Zielzone und Verbindungsprüfung. Home Assistant behält Entitäts- und Aktionsgrenzen, generische Dienste bekommen einen konfigurierten Statuspfad. |
| Nodes und Hermes | Dauerhafte individuelle Identität je Node, registrierte Provider und eigener Runtime-Pool. Modell-Digest, Zone, Kontext, VRAM, Slots und Residency begrenzen die dynamische Auswahl. M2 kontrolliert die GPU-Reservierung. Der native Adapter validiert signierte Tool-Manifeste. Der Harness-Gateway und die Fachanwendung prüfen den konkreten Aufruf. |

Die Anwendung prüft Benutzer, Mandant, Rolle und Ressource bei jeder Fachanfrage. Das Harness-Profil begrenzt Integration, Daten, Toolumfang und Budgets pro gepinnter Revision. Neue Profile und Scope-Grants werden administrativ freigegeben. Artefakte des privaten Compute-Pfads sind ausschließlich über ihre zugeordnete Dienst- und Jobbindung abrufbar. Die gespeicherten Credential-Generationen werden getrennt von den Fachberechtigungen verwaltet. Der direkte Suite-zu-CP-Mitgliedschaftsresolver hat eine eigene Audience und übernimmt eine neue Credential-Dateigruppe nach einem operativen Wechsel.

## Ausgeführte Prüfungen

| Bereich | Ergebnis |
| --- | --- |
| AI-Harness | 38 Backend-Tests mit frisch migriertem PostgreSQL, darunter der private App-Compute-Listener mit temporärer PKI, Pairing, Rotation, fremde Assets, Ablauf und Sperrung, sowie M2-Claims, Auswahl, SSE, Abruf und Abbruch. Lint, Typecheck und Build zusätzlich ausgeführt. Der Compute-Vertrag bestand einen zweiten Lauf mit dem tatsächlichen Suite-Transport und der Suite-Proof-Funktion. Beim Upgrade vom vorherigen Schema blieb das synthetische Bestands-Credential erhalten. |
| CarpentersProduction | 3 Tests mit PostgreSQL und temporärer PKI. Der Produktivcode des Harness-Adapters erzeugt Proofs am privaten CP-Listener. Pairing, Aktivierung, Scope- und Zertifikatsbindung, Rotation, Recovery und Widerruf geprüft. |
| MoebelDesignSuite | 5 Tests mit PostgreSQL. Die Harness-Adapterfunktionen für Design sprechen mit dem privaten Suite-Listener. Geprüft sind externe Test-Signatur, Library-Datenzugriff, Wechsel und Widerruf. Für die ausgehenden Suite-Compute-Tests wurde eine getrennte Harness-Fixture verwendet. Sie prüft unter anderem die Wiederaufnahme nach verlorener Submit-Antwort. |
| TradingCockpit | 6 Tests mit PostgreSQL, einschließlich des privaten TLS-Listeners mit Harness-signierten Proofs. Gescopte Lesezugriffe, Replay, Refresh, Neustart und Widerruf geprüft. |
| Native Komponenten | 12 Node-Adapter-Tests, einschließlich zweier gepinnter Hermes-Tests unter Bubblewrap mit TLS-Fixtures, sowie 2 Node-Enrollment-Tests einschließlich Caddy-Konfigurationsvalidierung. |
| Infrastruktur | NixOS-Flake geparst und Harness-Modul-Exporte evaluiert. Die Kubernetes-Komponenten mit Kustomize und die optionale OpenBao-Konfiguration mit Helm gerendert. Ein isolierter OpenBao-2.7.4-Container hat die Signing-Rollen mit temporären CAs geprüft und fremde Relay-IP-SANs, falsche URI-SANs und Zugriff auf den jeweils anderen Issuer abgelehnt. |

## Ausstehende Abnahme und offene Risiken

- Der Suite-Transport und ihre Proof-Funktion liefen gegen den echten Harness-Compute-Listener. Eine durchgehende Ausführung mit beiden vollständigen Anwendungen, einem GPU-Worker und dem Neubau des Suite-Suchindex steht aus. Gleiches gilt für die fachliche Übernahme der Importentwürfe durch den Betreiber.
- Auf zwei unabhängigen NixOS-Nodes mit unterschiedlichen GPUs stehen Enrollment, GPU-Wechsel unter Last, Ausfall, Restart-Recovery und Freigabe von Reservierungen im gemeinsamen Betrieb aus. Ein synthetischer nativer Test bestätigt den Adapterpfad. Die Modellqualität der produktiven Hermes-, Vision-, Embedding-, Speech- und ComfyUI-Pins erfordert Hardwareabnahme.
- Die vollständige Pairing-, TLS- und Delegations-Negativmatrix aus dem Auftrag wurde in den ausgeführten Tests nur teilweise abgedeckt. Alle Partner mit abgelaufenem Zertifikat, falschem Aussteller und SAN, fremder Servicegeneration, deaktiviertem Profil und Unterbrechung an jedem Rotationsübergang sind für die Abnahme separat zu prüfen. Die erweiterte CP-Fachmatrix für Aufgaben, Projekte und approvierte Mutationen sowie der produktive Home-Assistant-Zugriff stehen ebenfalls aus.
- OpenBao/Raft-Initialisierung, Signing-Rollen mit dem vorgesehenen Betriebs-Issuer, automatische Erneuerung der Server-Leafs, Flux-Rollout, Traefik- und Pod-Neustarts, nftables-Reload, NixOS-Neustart und NixOS-Generationenrollback wurden in der Betreiberumgebung nicht ausgeführt. StorageClass, DNS-SANs, CNI-Quelladressen und getrennte App-Netzfreigaben sind vor Aktivierung zu verifizieren.
- Die direkte Suite-CP-Mitgliedschaft kann das CP-Rotationsprotokoll nutzen. Provisionierung, atomarer Dateisatz und Bestätigung verbleiben beim Betreiber oder einem autorisierten Pairing-Client. Der Remote-Widerruf einer App bleibt bei Nichterreichbarkeit ein eigener Arbeitsschritt. Alte Zugänge sind bis zur getesteten Umschaltung Teil des Rollback-Plans.

## Migration und Betrieb

| Harness-Migration | Zweck |
| --- | --- |
| `20261231000000_cp_pairing` | Eigener Credential-Typ für CP-Pairing-Proofs |
| `20261231010000_trading_profile` | Vorbereitetes, deaktiviertes Trading-Profil |
| `20261231020000_app_compute_artifacts` | Persistente Grants und an Jobs gebundene Artefakte |
| `20261231030000_app_compute_pairing` | App-Compute-Identitäten und Credential-Generationen |
| `20261231040000_credential_metadata` | Erstellungs- und Nutzungsmetadaten für Vault-Credentials |
| `20261231050000_development_profile` | Vorbereitetes, deaktiviertes Entwicklungsprofil |

Die Partner-Änderungen verwenden die vorhandenen Datenmodelle. Bei der Freigabe werden ihre bereits eingecheckten Migrationen nach dem normalen Release-Verfahren angewandt. Harness API und Worker verwenden dieselbe Installations-ID, Restore-Fence, Zonen und denselben extern gesicherten KEK-Keyring. Initial nötig sind Datenbank- und Registry-Zugang, die Signing-Identitäten für Harness und Suite, Issuer-Trust, Server-Leafs und Schlüssel der privaten Listener, das Design-Fach-Clientleaf mit Schlüssel, das vertrauenswürdige Suite-Bootstrap-Leaf und die Node-/Manifest-Signierschlüssel gemäß aktivierten Funktionen. Der Vault übernimmt die danach erzeugten TLS-Schlüssel, Bearer und Proof-Schlüssel. App Compute speichert nach der befristeten Zustellung nur Tokenprüfwerte.

Bei der Migration werden statische `APP_SECRET_*`-Zugänge, Client- und Grant-Dateien wie `APP_INTEGRATIONS_FILE` und `APP_COMPUTE_CLIENTS_FILE` sowie laufzeitgebundene Node-Credentials erst nach Freigabe der jeweiligen online verwalteten Identität außer Betrieb genommen. Manueller Home-Assistant- und generischer Tokenwechsel erfolgt über den Vault. Der CP-Mitgliedschaftsresolver der Suite behält einen getrennten Credential-Dateipfad.

1. Datenbank, KEK, Restore-Fence, Issuer und die aktuellen Konfigurationen sichern. Im Staging die PKI mit getrennten Signing-Rollen, Server-Trust und Test-CSRs einrichten.
2. API und Worker der Partner mit den vorgesehenen Migrationen veröffentlichen. Die Harness-Migrationen und die gemeinsame Image-Version für API und Worker bereitstellen. Die optionale Flux-Kopplung erst nach Anlage der benötigten Secrets und DNS-Namen auflösen.
3. Die drei Fachkopplungen und den Suite-Compute-Dienst zunächst mit Test-Tenants genehmigen. Scopes, Actor, Projekte und Grants mit synthetischen Testdaten prüfen. Automatische Rotation, Widerruf und Neustart separat testen.
4. KuenstlicheDummheit über die bestehende Compute-UUID `2bd4d896-5a31-459c-bc26-71cb791c4b0b` übernehmen. Enrollment und neue Provider parallel testen. Worker-Claims abarbeiten, dann im Betreiberfenster schichtweise umschalten.
5. Beim Rollback neue Dispatches pausieren, die betroffenen Flux-Komponenten oder Listener deaktivieren und auf das bekannte kompatible Image beziehungsweise die frühere NixOS-Generation zurückgehen. Additive Migrationen im Schema lassen. Bei Snapshot-Restore eine neue Fence setzen und externe Widerrufe abgleichen. [Deployment Book](deployment-book.md)

## GitHub-Zuordnung

| Repository | Bezug und bereits umgesetzter Umfang |
| --- | --- |
| [AI-Harness](https://github.com/SchreinereiWiest/AI-Harness/issues) | #7 bleibt Abnahmeklammer. #25–#30 Registry, Delegation, Profile und CP. #31–#33 Artefakt-, Compute- und Design-Vertrag. #34 und #36 verweisen auf die vorhandenen ComfyUI- und HA-Pfade mit offener Zielabnahme. #35 Trading-Connector. #37 lokale Integrationstests. #38–#42 Vault, PKI, Pairing und Toolkatalog. #43–#47 Enrollment, native Dienste, Runtime-Pool und Lifecycle. #48–#52 Migration, Security Center, Infrastruktur und Betriebsabnahme. |
| [CarpentersProduction](https://github.com/SchreinereiWiest/CarpentersProduction/issues) | #254–#260 führender API-Vertrag und bestehende Zugriffskontrolle. #261–#264 vorhandene Mutations-, Aufgaben-, Kunden-, Projekt- und Kalenderpfade. #265–#268 bleiben Fachbereiche mit eigener Abnahme. #269 gemeinsame Abnahme. #270 Interoperabilität, Rotation und Widerruf. #271 direkte Suite-Mitgliedschaft einschließlich separatem Rotationspfad. |
| [MoebelDesignSuite](https://github.com/SchreinereiWiest/MoebelDesignSuite/issues) | #6 Gesamtrahmen. #7–#12 Service-Vertrag, Security und Fachgrenzen. #13–#18 bestehende Bibliotheks- und Indexarbeiten mit offener gemeinsamer Abnahme. #19 eingehendes Pairing und eigener Ausstellerpfad. #20 ausgehendes Compute-Pairing und Artifact-Grants. |
| [TradingCockpit](https://github.com/M47kus/TradingCockpit/issues) | #1 Produkt-Roadmap. #22 lesender Service und Kennzeichnung manueller Preise. #23 Online-Pairing, Credential-Wechsel und Widerruf. |

## Geänderte Dateien je Repository

### AI-Harness

- `.env.example`
- `apps/backend/prisma/migrations/20261231000000_cp_pairing/migration.sql`
- `apps/backend/prisma/migrations/20261231010000_trading_profile/migration.sql`
- `apps/backend/prisma/migrations/20261231020000_app_compute_artifacts/migration.sql`
- `apps/backend/prisma/migrations/20261231030000_app_compute_pairing/migration.sql`
- `apps/backend/prisma/migrations/20261231040000_credential_metadata/migration.sql`
- `apps/backend/prisma/migrations/20261231050000_development_profile/migration.sql`
- `apps/backend/prisma/schema.prisma`
- `apps/backend/src/adapters/compute/inference.ts`
- `apps/backend/src/modules/agents/config.ts`
- `apps/backend/src/modules/agents/gateway.ts`
- `apps/backend/src/modules/agents/store.ts`
- `apps/backend/src/modules/agents/tool-catalog.ts`
- `apps/backend/src/modules/agents/worker.ts`
- `apps/backend/src/modules/assistant/notices.ts`
- `apps/backend/src/modules/assistant/profiles.ts`
- `apps/backend/src/modules/conversations/store.ts`
- `apps/backend/src/modules/enrollment/router.ts`
- `apps/backend/src/modules/inference/multimodal.ts`
- `apps/backend/src/modules/inference/router.ts`
- `apps/backend/src/modules/inference/routing.ts`
- `apps/backend/src/modules/inference/store.ts`
- `apps/backend/src/modules/inference/validation.ts`
- `apps/backend/src/modules/inference/worker-main.ts`
- `apps/backend/src/modules/inference/worker.ts`
- `apps/backend/src/modules/integrations/catalog.ts`
- `apps/backend/src/modules/integrations/compute-artifacts.ts`
- `apps/backend/src/modules/integrations/compute-pairing.ts`
- `apps/backend/src/modules/integrations/compute-service.ts`
- `apps/backend/src/modules/integrations/connectors.ts`
- `apps/backend/src/modules/integrations/deployment.ts`
- `apps/backend/src/modules/integrations/policy.ts`
- `apps/backend/src/modules/integrations/registry.ts`
- `apps/backend/src/modules/integrations/router.ts`
- `apps/backend/src/modules/integrations/trading.ts`
- `apps/backend/src/modules/integrations/transport.ts`
- `apps/backend/src/modules/security/bootstrap.ts`
- `apps/backend/src/modules/security/credentials.ts`
- `apps/backend/src/modules/security/identities.ts`
- `apps/backend/src/modules/security/lifecycle.ts`
- `apps/backend/src/modules/security/pairing/carpenters.ts`
- `apps/backend/src/modules/security/pairing/cp-protocol.ts`
- `apps/backend/src/modules/security/pairing/design-protocol.ts`
- `apps/backend/src/modules/security/pairing/design.ts`
- `apps/backend/src/modules/security/pairing/exchange.ts`
- `apps/backend/src/modules/security/pairing/identity.ts`
- `apps/backend/src/modules/security/pairing/revoke.ts`
- `apps/backend/src/modules/security/pairing/trading-protocol.ts`
- `apps/backend/src/modules/security/pairing/trading.ts`
- `apps/backend/src/modules/security/pairing/transport.ts`
- `apps/backend/src/modules/security/pki.ts`
- `apps/backend/src/modules/security/router.ts`
- `apps/backend/src/modules/security/zones.ts`
- `apps/backend/src/modules/tasks/router.ts`
- `apps/backend/test/agents.test.ts`
- `apps/backend/test/fixtures/gateway-tls.ts`
- `apps/backend/test/provider-contracts.test.ts`
- `apps/backend/test/workspaces.test.ts`
- `apps/frontend/src/components/Applications.tsx`
- `apps/frontend/src/pages/Profiles.tsx`
- `apps/frontend/src/pages/Security.tsx`
- `apps/node-adapter/src/harness_node_adapter/adapter.py`
- `apps/node-adapter/src/harness_node_adapter/gateway.py`
- `apps/node-adapter/src/harness_node_adapter/security.py`
- `apps/node-enrollment/harness_node.py`
- `contracts/m5/v1/fixtures.json`
- `contracts/m5/v1/manifest.json`
- `docs/README.md`
- `docs/deployment-book.md`
- `docs/integration-contract-v1.md`
- `docs/m5-abschlussbericht.md`
- `docs/m5-applications.md`
- `docs/security-control-plane.md`
- `infrastructure/kubernetes-security/configure-issuer-roles.sh`
- `infrastructure/kubernetes-security/design-issuer-policy.hcl`
- `infrastructure/kubernetes-security/issuer-policy.hcl`
- `infrastructure/kubernetes-security/test-issuer-roles.sh`
- `infrastructure/nixos/node-adapter.nix`
- `packages/shared/src/index.ts`
- `packages/shared/src/inference.ts`
- `packages/shared/src/integrations.ts`
- `packages/shared/src/security.ts`
- `packages/shared/src/workspace.ts`

### CarpentersProduction

- `Backend/src/modules/integration-api/pairing/admin.router.js`
- `Backend/src/modules/integration-api/pairing/service.router.js`
- `Backend/src/modules/integration-api/pairing/store.js`
- `Backend/test/pairing.test.js`
- `docs/backend/pairing.md`
- `docs/backend/pairing.openapi.json`

### MoebelDesignSuite

- `.env.example`
- `backend/src/config/env.ts`
- `backend/src/integrations/compute-jobs.ts`
- `backend/src/integrations/contracts.ts`
- `backend/src/integrations/pairing-contract.ts`
- `backend/src/integrations/pairing-pki.ts`
- `backend/src/integrations/pairing.ts`
- `backend/src/integrations/policy.ts`
- `backend/src/integrations/service.ts`
- `backend/test/integration-http.test.ts`
- `docs/harness-pairing.md`
- `docs/integration-api.md`
- `docs/integration-api.openapi.json`

### TradingCockpit

- `backend/src/service/lifecycle.ts`
- `backend/src/service/router.ts`
- `backend/tests/service.test.mjs`
- `docs/SERVICE_API.md`

### Yggdrasil Kubernetes

- `clusters/yggdrasil/wiest/ai-harness/m5-private/README.md`
- `clusters/yggdrasil/wiest/ai-harness/m5-private/api.yaml`
- `clusters/yggdrasil/wiest/ai-harness/m5-private/kustomization.yaml`
- `clusters/yggdrasil/wiest/ai-harness/m5-private/policies.yaml`
- `clusters/yggdrasil/wiest/ai-harness/m5-private/services.yaml`
- `clusters/yggdrasil/wiest/ai-harness/m5-private/worker.yaml`
- `clusters/yggdrasil/wiest/ai-harness/pki-foundation/kustomization.yaml`
- `clusters/yggdrasil/wiest/ai-harness/pki-foundation/openbao.yaml`
- `clusters/yggdrasil/wiest/gateway/harness-enrollment/kustomization.yaml`
- `clusters/yggdrasil/wiest/gateway/harness-enrollment/listener.yaml`
- `clusters/yggdrasil/wiest/gateway/harness-enrollment/route.yaml`

### Yggdrasil deploy-rs-configs

- `vm-nixos/flake.nix`
- `vm-nixos/modules/kuenstlicheDummheit/README-harness-enrollment.md`
