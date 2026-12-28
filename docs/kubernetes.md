# AI Harness auf Kubernetes

Zur [Installationsreihenfolge](README.md) und zur [NixOS AI-Node](ai-node.md).

## 1. Voraussetzungen und Manifeste

Benötigt werden ein Kubernetes-Cluster, `kubectl`, Kustomize, eine erreichbare PostgreSQL-Instanz, eine Image-Registry und ein HTTPS-Gateway. Die Referenz verwendet Flux, Traefik mit Gateway API, cert-manager und Sealed Secrets. External Secrets ist der optionale Weg für private Registry-Credentials. Vor dem Ausrollen müssen die verwendeten CRDs und Controller im Zielcluster bereitstehen.

| Manifest im Standort-Overlay | Aufgabe |
| --- | --- |
| `ai-harness.yaml` | Deployment `ai-harness` mit Init-Container `migrate`, Frontend und Backend sowie ClusterIP-Service |
| `worker.yaml` | Deployment `ai-harness-worker` für Inferenz, Agent-Orchestrierung und Jobs |
| `configmap.yaml` | ConfigMap `ai-harness-config` mit gemeinsamer Konfiguration für Backend und Worker |
| `gateway.yaml` | TLS-Zertifikat, HTTPRoute und Quellenregel für das Agent Gateway |
| `secrets.yaml` | Verschlüsselte Harness-Secrets und Compute-CA |
| `image-pull-secret.yaml` | Optionales ExternalSecret für Registry-Zugang |
| `kustomization.yaml` | Namespace und Ressourcenliste des Overlays |

Im privaten Kubernetes-Checkout liegt die Referenz unter `clusters/yggdrasil/wiest/ai-harness/`. Übernimm die Deployments und die Ressourcenstruktur in das Overlay des Zielstandorts. Setze dort Namespace, Images, Host, Gateway-`parentRefs`, TLS-Issuer und Secret-Referenzen. Erstelle die Zugangsdaten und CA-Referenzen im Zielcluster neu.

Als Ausgangspunkt ohne das private Overlay dienen [Anwendung und Service](../infrastructure/kubernetes/app.yaml), [Worker](../infrastructure/kubernetes/worker.yaml) und der optionale [Migrationsjob](../infrastructure/kubernetes/migration-job.yaml). Setze die Image-Platzhalter und die DB-Secret-Namen. Ersetze bei Verwendung von Gateway API das Ingress-Dokument in `app.yaml` durch die unten beschriebene Gateway-Route. Binde `ai-harness-config` per `envFrom.configMapRef` bei Backend und Worker ein. Entferne den festen `APP_ORIGIN`-Platzhalter aus `env` des Backends, damit der Wert aus der ConfigMap greift. Ergänze die Secret- und CA-Referenzen aus Abschnitt 3.

## 2. Images und PostgreSQL

Beim Standard-Build aus dem AI-Harness-Checkout baut `./build.sh` mit Docker Buildx ausschließlich Frontend und Backend. Mit `--build-only` bleiben die Images lokal. Ein Aufruf ohne Flag veröffentlicht beide als `:latest` in der im Skript hinterlegten GHCR-Registry. Bei eigener Registry die gebauten Images im Ziel-Repository taggen und veröffentlichen. Für das Overlay die tatsächlich veröffentlichten, unveränderlichen Release-Tags oder Digests einsetzen. Verwende dieselbe Backend-Referenz für `migrate`, `backend`, `worker` und einen eventuellen separaten Migrationsjob.

Eine eigene PostgreSQL-Datenbank mit einer Migrationsrolle für DDL und einer Laufzeitrolle für API und Worker anlegen. Ein Beispiel für eine leere Datenbank in `psql` mit administrativen Rechten:

```sql
CREATE ROLE harness_migrate LOGIN;
CREATE ROLE harness_runtime LOGIN;
\password harness_migrate
\password harness_runtime
CREATE DATABASE ai_harness OWNER harness_migrate;
\connect ai_harness
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO harness_migrate;
GRANT CONNECT ON DATABASE ai_harness TO harness_runtime;
GRANT USAGE ON SCHEMA public TO harness_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE harness_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO harness_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE harness_migrate IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO harness_runtime;
```

Bei einer übernommenen Datenbank die Rechte auch für bereits vorhandene Anwendungstabellen und Sequenzen vergeben. Prüfe den Datenbankserver, die Portfreigaben, TLS und die Objekteigentümer. Die Migrationsverbindung muss die Datenbank direkt mit der DDL-Rolle erreichen. `node scripts/migrate.mjs` im Init-Container wendet die vorhandenen Prisma-Migrationen an. Für größere Updates kann die gleiche Version vor dem Rollout über den separaten Job migriert werden. Erst nach erfolgreichem Backup und kompatibler Migration mit dem Image-Wechsel fortfahren.

## 3. Secrets und CA

Im Referenz-Overlay liefert `ai-harness-secrets` folgende Werte. Die letzte Spalte entspricht der Variable, die das jeweilige Deployment setzt.

| Secret-Schlüssel | Inhalt und Verwendung | Variable |
| --- | --- | --- |
| `AI_HARNESS_DATABASE_URL` | PostgreSQL-URI der Laufzeitrolle für Backend und Worker | `DATABASE_URL` |
| `AI_HARNESS_MIGRATION_DATABASE_URL` | Direkte PostgreSQL-URI der Migrationsrolle für `migrate` | `DATABASE_URL` |
| `AI_HARNESS_COMPUTE_SECRET_INFERENCE` | Bearer für Caddy auf 8443, gleicher Wert wie in `/etc/ai-harness/inference.env` | `COMPUTE_SECRET_INFERENCE` |
| `AI_HARNESS_COMPUTE_SECRET_HERMES` | Bearer für 8643, gleicher Wert wie in der Node-Datei `proxy-token` | `COMPUTE_SECRET_HERMES` |
| `AI_HARNESS_AGENT_GATEWAY_TOKEN` | Eigenständiger Callback-Bearer, gleicher Wert wie in der Node-Datei `gateway-token` | `AGENT_GATEWAY_TOKEN` |
| `AI_HARNESS_AGENT_DELEGATION_KEY` | Eigenständiger Signaturschlüssel, nur für Backend und Worker | `AGENT_DELEGATION_KEY` |
| `AI_HARNESS_BOOTSTRAP_ADMIN_EMAIL`, `AI_HARNESS_BOOTSTRAP_ADMIN_PASSWORD` | Optional für den einmaligen automatischen Bootstrap im Backend | `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` |
| `AI_HARNESS_COMPUTE_SECRET_OLLAMA`, `AI_HARNESS_COMPUTE_SECRET_GPU` | Optional für tokenpflichtige Inventar- oder Telemetrie-Proxys | `COMPUTE_SECRET_OLLAMA`, `COMPUTE_SECRET_GPU` |

Die drei M3-Werte für Hermes, Gateway und Delegation bestehen jeweils aus 64 kleingeschriebenen Hex-Zeichen, sind paarweise verschieden und werden ohne Zeilenumbruch provisioniert. Die Node liest die Zeichen direkt. Bei Kubernetes `Secret.data` wird dieser Text einmal Base64-kodiert. Bei `stringData` oder `kubectl create secret --from-file` übernimmt Kubernetes beziehungsweise der Client die Kodierung. `kubeseal --raw` erhält den Rohtext und liefert den verschlüsselten Wert für `spec.encryptedData`. Im Modus `strict` an Namespace und Secret-Name binden. Für einen neuen Cluster dessen öffentliches Controller-Zertifikat zum Versiegeln verwenden. [Bitnami Sealed Secrets](https://github.com/bitnami/sealed-secrets#usage)

Beispiel für eine Neuinstallation. Lege die genannten Dateien vorher in einem geschützten Verzeichnis außerhalb des Checkouts ab. Die Shell-Pipeline verarbeitet die Rohdaten nur im Speicher. Die Ausgabe ist das verschlüsselte Manifest. Setze `controller_cert` auf das verifizierte öffentliche Controller-Zertifikat des Zielclusters.

```bash
set -o pipefail
umask 077
namespace=ai-harness
secret_dir=/secure/ai-harness
controller_cert=/secure/sealed-secrets-controller.pem
sealed_dir=$(mktemp -d)

kubectl -n "$namespace" create secret generic ai-harness-secrets \
  --from-file=AI_HARNESS_DATABASE_URL="$secret_dir/database-url" \
  --from-file=AI_HARNESS_MIGRATION_DATABASE_URL="$secret_dir/migration-database-url" \
  --from-file=AI_HARNESS_COMPUTE_SECRET_INFERENCE="$secret_dir/inference-token" \
  --from-file=AI_HARNESS_COMPUTE_SECRET_HERMES="$secret_dir/proxy-token" \
  --from-file=AI_HARNESS_AGENT_GATEWAY_TOKEN="$secret_dir/gateway-token" \
  --from-file=AI_HARNESS_AGENT_DELEGATION_KEY="$secret_dir/delegation-key" \
  --dry-run=client -o json \
  | kubeseal --cert "$controller_cert" --format yaml > "$sealed_dir/harness.yaml"

kubectl -n "$namespace" create secret generic ai-harness-inference-ca \
  --from-file=root.crt="$secret_dir/compute-caddy-root.crt" \
  --dry-run=client -o json \
  | kubeseal --cert "$controller_cert" --format yaml > "$sealed_dir/compute-ca.yaml"
```

Binde beide versiegelten Ressourcen in das Overlay ein. `ai-harness-inference-ca` enthält die öffentliche Compute-Caddy-CA, die die Zertifikate auf 8443 und 8643 verifiziert. In Backend und Worker `root.crt` unter `/run/ai-harness/ca/root.crt` schreibgeschützt mounten und `NODE_EXTRA_CA_CERTS` auf diesen Pfad setzen. Die TLS-URL muss zum Zertifikat passen. Für Registry-Images mit Leseschutz in beiden Deployments `imagePullSecrets` auf ein im gleichen Namespace vorhandenes Secret vom Typ `kubernetes.io/dockerconfigjson` setzen. Die Referenz synchronisiert dafür `image-pull-secret-src` per External Secrets. Bei öffentlichen Images entfällt die Referenz.

## 4. ConfigMap, Gateway und Netz

Das folgende Beispiel gehört als `configmap.yaml` in die `resources` der Kustomization. Für den Basisstart genügt diese Konfiguration. API und Worker beziehen sie über `envFrom`.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: ai-harness-config
data:
  APP_ORIGIN: "https://harness.example.test"
  BOOTSTRAP_ADMIN: "false"
  COMPUTE_TARGETS: |
    [
      {"service":"ollama","url":"http://192.0.2.30:11435","addresses":["192.0.2.30"]},
      {"service":"telemetry","url":"http://192.0.2.30:9836/metrics","addresses":["192.0.2.30"]},
      {"service":"inference","url":"https://192.0.2.30:8443","addresses":["192.0.2.30"],"tokenEnv":"COMPUTE_SECRET_INFERENCE"},
      {"service":"hermes","url":"https://192.0.2.30:8643","addresses":["192.0.2.30"],"tokenEnv":"COMPUTE_SECRET_HERMES"}
    ]
```

`APP_ORIGIN` enthält die öffentliche Browser-Origin mit Schema und gegebenenfalls Port. Bei einem DNS-Namen als Compute-Ziel müssen alle aufgelösten Adressen in `addresses` stehen. Der Harness verwendet die geprüfte Zieladresse und prüft das Zertifikat für den Host der URL. `COMPUTE_DENIED_NETWORKS` kann zusätzlich die Verwaltungs- und Datennetze sperren.

| Regel am HTTPS-Gateway | Ziel und Schutz |
| --- | --- |
| `/api/agent-gateway/` | Service-Port 5100. Eigene Traefik-Quellenregel für die tatsächlich ankommende Relay-Quelladresse der AI-Node. Schreibweise und Routing-Priorität so wählen, dass Varianten dieser Route ebenfalls die Quellenregel treffen. |
| `/api` und Unterpfade | Service-Port 5100. API-Pfade und Stream unverändert weiterleiten. |
| `/` | Service-Port 80 zum Frontend auf Container-Port 8080. |

Den Gateway-Listener und das TLS-Zertifikat mit dem Host aus `APP_ORIGIN` verbinden. Der Callback muss über `X-Forwarded-Proto: https` vom vertrauenswürdigen Proxy erkennbar sein. NetworkPolicies erlauben Traefik die vorgesehenen App-Ports, Backend und Worker den PostgreSQL-Port, gegebenenfalls Cluster-DNS und die vier Compute-Zielports. Die App-Pods brauchen kein GPU-Gerät. Auf der AI-Node zählt für die Caddy-Allowlist die dort beobachtete Egress-Quelladresse des Kubernetes-Verkehrs. [Kubernetes NetworkPolicies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

Dieses Beispiel für `gateway.yaml` verwendet einen bereits vorhandenen HTTPS-Listener `harness-https` auf dem Gateway `apps` im Namespace `traefik`. Dessen `allowedRoutes` muss den Harness-Namespace erlauben und das Zertifikat für den konfigurierten Host bereitstellen. Setze `sourceRange` auf die tatsächliche Relay-Quelladresse.

```yaml
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: ai-harness-agent-gateway-source
spec:
  ipAllowList:
    sourceRange:
      - 192.0.2.30/32
---
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: ai-harness
spec:
  parentRefs:
    - name: apps
      namespace: traefik
      sectionName: harness-https
  hostnames:
    - harness.example.test
  rules:
    - matches:
        - path:
            type: RegularExpression
            value: '(?i)^/api/agent-gateway(/|$)'
      filters:
        - type: ExtensionRef
          extensionRef:
            group: traefik.io
            kind: Middleware
            name: ai-harness-agent-gateway-source
      backendRefs:
        - name: ai-harness
          port: 5100
    - matches:
        - path: {type: PathPrefix, value: /api}
      backendRefs:
        - name: ai-harness
          port: 5100
    - matches:
        - path: {type: PathPrefix, value: /}
      backendRefs:
        - name: ai-harness
          port: 80
```

In der Referenz enthält `kustomization.yaml` die folgenden Ressourcen. Passe die Dateinamen an, wenn du beide versiegelten Dateien getrennt einbindest oder die mitgelieferte `app.yaml` verwendest.

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: ai-harness
resources:
  - ai-harness.yaml
  - worker.yaml
  - configmap.yaml
  - gateway.yaml
  - secrets.yaml
```

## 5. Ausrollen und Grundfunktion prüfen

Setze `overlay` auf das vorbereitete Standortverzeichnis. Lege den Namespace und die vom Overlay benötigten Plattformressourcen an. Die lokale und serverseitige Prüfung verwenden dieselben Manifeste. Führe für den Rollout den vorgesehenen Flux-Reconcile aus. Wo kein GitOps-Controller diese Objekte verwaltet, kannst du sie mit `kubectl apply -k "$overlay"` anwenden.

```bash
namespace=ai-harness
overlay=/path/to/your/private/harness-overlay
kustomize build "$overlay" >/dev/null
kubectl apply --dry-run=server -k "$overlay" >/dev/null
kubectl -n "$namespace" rollout status deployment/ai-harness --timeout=5m
kubectl -n "$namespace" rollout status deployment/ai-harness-worker --timeout=5m
kubectl -n "$namespace" logs deployment/ai-harness -c migrate
kubectl -n "$namespace" get httproute ai-harness -o yaml
curl -fsS https://harness.example.test/api/health
curl -fsS https://harness.example.test/api/ready
```

Der Init-Container soll erfolgreich beendet sein. Backend, Frontend und Worker sollen bereit sein. Die Gateway-Route soll angenommen sein und ihre Referenzen auflösen. `/api/ready` bestätigt Datenbank und Schema. Für die Erstanmeldung lässt sich ein Konto im produktiven Backend-Image anlegen. `BOOTSTRAP_ADMIN` bleibt dabei auf `"false"`.

```bash
read -rs -p 'Passwort für das Administratorkonto: ' harness_admin_password
printf '\n'
printf '%s\n' "$harness_admin_password" |
  kubectl -n "$namespace" exec -i deployment/ai-harness -c backend -- \
    node dist/src/modules/auth/create-user.js admin@example.test ADMIN
unset harness_admin_password
```

Unter **Integrationen** die Compute-Node mit freigegebener Ollama- und Telemetrie-URL registrieren und **Verbindung prüfen** ausführen. Inferenz mit der erlaubten URL auf 8443 einrichten. Inventar und GPU-Metriken sollen frisch sein. Einen synthetischen M2-Auftrag ausführen und seine Reservierung, SSE und Ergebnisrückgabe prüfen.

## 6. Agent-Laufprofil und Abnahme

1. Das installierte Ollama-Modell im Inventar auswählen. In der M2-Richtlinie der Compute-Node `agent: true`, `kinds: ["CHAT"]`, den exakten Digest, den vorgesehenen Kontext und den gemessenen `memoryMiB`-Bedarf setzen. Die Node muss aktiviert und ihr Inferenzmodus außerhalb des Drain-Zustands sein. UUID erst nach der Registrierung im Ziel-Harness übernehmen. Für das Beispiel muss das Modell 65.536 Kontexttokens unterstützen und in den verfügbaren VRAM passen.
2. Den `bridgePin` aus `/etc/harness-node-adapter-release.json` der installierten Node-Generation übernehmen. Die folgenden Felder unter `data` der ConfigMap ergänzen. Beispiel-UUID, Digest, Pin und Proxy-IP-Adressen ersetzen. `alias`, Kontext, Ausgabe, Laufzeit und Budgets mit der Node-Konfiguration abstimmen.

```yaml
  AGENT_GATEWAY_PROXY_IPS: "192.0.2.41,192.0.2.42"
  AGENT_RUNTIME: |
    {
      "url": "https://192.0.2.30:8643",
      "pin": "replace-with-deployed-bridge-pin",
      "runtimeModel": "hermes-agent",
      "alias": "agent-model",
      "model": {
        "nodeId": "00000000-0000-4000-8000-000000000001",
        "name": "qwen3.5:4b-hermes",
        "digest": "replace-with-ollama-inventory-digest"
      },
      "context": 65536,
      "output": 256,
      "timeoutMs": 180000,
      "callbackMs": 150000,
      "modelCalls": 6,
      "toolCalls": 0,
      "tools": [],
      "thinking": false
    }
```

`AGENT_GATEWAY_PROXY_IPS` ist die kommagetrennte Liste der direkten TCP-Peers des Backends. Die Backend-Anwendung vergleicht sie mit `req.socket.remoteAddress`. Bei Traefik im Pod-Netz liefern die bereiten Pods die zu überprüfenden Kandidaten. Ermittle bei SNAT die tatsächlich am Backend beobachteten Adressen. LoadBalancer-VIP und Relay-Quelladresse haben eigene Aufgaben. Bei einem Traefik-Rollout oder Skalierung die Liste neu prüfen.

```bash
kubectl -n traefik get pods -l app.kubernetes.io/name=traefik -o wide
```

3. API und Worker mit der neuen ConfigMap starten. Der Name `ai-harness-config` ist stabil. Bei einer reinen Änderung der ConfigMap oder Secret-Umgebungsvariablen beide Deployments kontrolliert neu ausrollen. In Flux kann ein gewünschter Neustart als Änderung der Pod-Template-Annotation im Overlay geführt werden. Ohne GitOps-Controller lässt sich `kubectl -n "$namespace" rollout restart deployment/ai-harness deployment/ai-harness-worker` verwenden. [Kubernetes ConfigMaps](https://kubernetes.io/docs/concepts/configuration/configmap/)
4. Nach [Umschaltung und Textfreigabe](ai-node.md#5-umschaltung-und-textfreigabe) Hermes unter **Integrationen** prüfen und aktivieren. Dann unter **Assistant → Agent** einen kurzen synthetischen Textauftrag starten. In **Aufgaben** den Agent-Run und den verknüpften M2-Kindauftrag bis zum Ergebnis verfolgen. GPU-Reservierung, SSE-Fortschritt, Wiederverbindung, wiederholte Einreichung mit identischem Idempotenzschlüssel und Abbruch getrennt prüfen. Für Textbetrieb sollen maximal sechs Modellaufrufe und keine Tool-Aufrufe erfasst sein.

## 7. Updates, Diagnose und Rollback

Für M2.2 die folgende Reihenfolge verwenden.

1. Neue Einreichungen für die betroffenen Nodes pausieren und laufende Inferenz- und Agent-Aufträge abschließen lassen. Bestehende gehaltene Claims über die Betreiber-Reconciliation prüfen. PostgreSQL sichern und alte Worker stoppen, bevor die neue Residency-Policy freigegeben wird.
2. Den neuen Node-Adapter über die vorhandene Nix-Flake und deploy-rs bereitstellen. Seine Laufzeitgrenze in Sekunden muss mindestens dem Harness-`timeoutMs` entsprechen. Für den bestehenden Inferenz-Proxy die Headerfrist mit `INFERENCE_HEADER_MS` abstimmen. Die Ollama- und GPU-Endpunkte müssen aktuelle Messungen liefern. [Node-Aktivierung](ai-node.md) · [Ollama-Bindung](../README.md#automatische-modellwechsel)
3. Migration, API und Worker mit dem vorhandenen GHCR-/Flux-Verfahren bereitstellen. Im privaten Overlay `ollamaResidency` nur für die geprüfte Inferenz-/Inventar-Kombination ergänzen und API und Worker mit derselben Konfiguration starten. Die Policy in **Integrationen** erst dann aktivieren, wenn alle Worker dieselbe Version verwenden. Nach Verbindungsprüfung den Drain aufheben und die [A→B→A-Abnahme](../README.md#abnahme-mit-testdaten) ausführen.
4. Für den Rückweg die Node in Drain setzen, laufende Aufträge und gehaltene Claims prüfen und die Policy auf `UNMANAGED` zurückstellen. Dann den vorherigen kompatiblen Image- und Overlay-Stand sowie bei Bedarf die vorige NixOS-Generation aktivieren. Die additiven Datenbankfelder und die Migration im Schema belassen. Vor erneuter Freigabe den Agent-Bridge-Pin und Modellbestand prüfen.

- Vor einem Release laufende Agent- und Inferenzaufträge abarbeiten lassen. PostgreSQL sichern und die Migrationskompatibilität prüfen. Mit dem neuen Backend-Image zuerst die Migration und API, anschließend den Worker prüfen. Fest referenzierte ältere Images und das zugehörige Overlay für den Rückweg aufbewahren.
- Bei einem fehlgeschlagenen GitOps-Release den vorigen kompatiblen Stand von Images, ConfigMap und Secrets im verwalteten Overlay aktivieren. Ein Kubernetes-Rollback setzt weder Prisma-Migrationen noch PostgreSQL-Daten zurück. Bei inkompatiblem Schema die Wiederherstellung aus dem geprüften Backup einplanen. Den kompatiblen Node-Bridge-Pin mit berücksichtigen.
- DB-Sicherung, Runtime- und Migrationsrollen, versiegelte Dateien und die zum Entsiegeln erforderliche Controllersicherung getrennt verwalten. Nach einem Clusterwechsel neue Secrets versiegeln oder den Controller über dessen vorgesehenen Wiederherstellungsweg restaurieren.

| Symptom | Erste Prüfung |
| --- | --- |
| `CreateContainerConfigError` oder `ImagePullBackOff` | Namespace, Namen und Schlüssel der Secrets, CA-Volume, `imagePullSecrets`, Registry-Zugriff und Pod-Events prüfen. |
| `migrate` schlägt fehl oder API bleibt unbereit | Init-Log, Serververbindung, Migrationsrolle, Schema und Rechte der Laufzeitrolle prüfen. |
| `Invalid or missing configuration: COMPUTE_TARGETS …` | JSON-Array, exakte Ziel-URLs und `tokenEnv` prüfen. Textformat der decodierten Secret-Werte prüfen, ohne Werte auszugeben. |
| `ORIGIN_FORBIDDEN` | `APP_ORIGIN`, die öffentliche HTTPS-Origin und die Traefik-Zuordnung für die Callback-Route prüfen. |
| `AGENT_DELEGATION_DENIED` bei einem echten Callback | Direkten Traefik-Peer, Forwarded-Proto, Gateway-Token, Deployment-Stand von API und Worker, aktive Run-Delegation und Budget prüfen. Ohne Credentials ist dieser Fehler beim Preflight vorgesehen. |
| `bridge_unverified` oder Hermes wird nicht angeboten | 8643, CA, Bearer, `/ready`, Bridge-Pin, Textfreigabe und erneute Verbindungsprüfung unter **Integrationen** prüfen. |
| M2 wartet auf Ressourcen | Digest, installierten Modellbestand, frische GPU-Metriken, VRAM-Richtlinie, Drain und konkurrierende Ollama- oder ComfyUI-Last prüfen. |
| `RESIDENCY_UNSUPPORTED` | `/api/version`, die dafür geprüfte Version in `ollamaResidency` und die Zuordnung zum lesenden Inventar-Endpunkt vergleichen. |
| `MODEL_RELEASE_UNCONFIRMED` | Prüfen, ob ein weiterer Client den Runner verwendet oder dessen Frist erneuert. Inventar und GPU-Messungen vergleichen. |

## 8. Assistant-Arbeitsplatz und Speech Bridge

Die Workspace-Migration folgt auf M2.2 und die Chat-/Aufgaben-Migrationen. Nach dem Datenbank-Backup zuerst die Migration mit dem vorhandenen Migrationsjob anwenden, dann Backend, Worker und Frontend als denselben Release-Stand prüfen. Die sechs lokalen Profilvorlagen werden durch die Migration angelegt. Bestehende Modellprofile behalten ihr bisheriges maximales Ausgabelimit von 2.048 Tokens, bis ihre Policy explizit geändert wird. Freigegebene höhere Grenzen gehören zunächst in eine Testkonfiguration mit passendem Kontextfenster, gemessenem VRAM-Bedarf und abgestimmter Header- und Gesamtlaufzeit. Für Hermes zusätzlich `output` und optional `totalOutput` sowie die maximale Ausgabe des Node-Adapters abstimmen. Der Backend-Handshake begrenzt ältere Adapter weiterhin auf 2.048 Tokens.

Die Sprachfunktion nutzt den vorhandenen HTTPS-Listener vor der nativen Bridge. Das folgende Beispiel ergänzt die gemeinsame Konfiguration. Die Liste der bestehenden Compute-Ziele wird beibehalten und um den Speech-Eintrag erweitert.

```yaml
data:
  SPEECH_URL: https://speech.example.invalid:18445
  COMPUTE_TARGETS: |
    [
      {"service":"speech","url":"https://speech.example.invalid:18445","addresses":["192.0.2.10"],"tokenEnv":"COMPUTE_SECRET_SPEECH"}
    ]
```

`COMPUTE_SECRET_SPEECH` bezeichnet einen dedizierten Bridge-Bearer im vorhandenen Compute-Secret. Stelle die interne CA über das bestehende CA-Volume und `NODE_EXTRA_CA_CERTS` bereit. Nutze HTTPS mit den vier festen Pfaden und beschränke Proxy und Firewall auf die tatsächlichen Harness-Quellen. Prüfe das Admin-Dashboard **Integrationen** vor der Mikrofonabnahme. [Speech-Bridge-Proxy, CA und Limits](../infrastructure/nixos/speech-bridge.md)

Zum Rollback die betroffenen Nodes in Drain setzen, laufende Aufträge und Freigaben auslaufen lassen und die Sprechfunktion über die Konfiguration abschalten. Die vorherigen kompatiblen Images und den dazugehörigen Node-Adapter wieder aktivieren. Additive Workspace-Tabellen und Daten beim einfachen Image-Rollback erhalten. Für die Produktivabnahme mit synthetischen Testdaten eine lokale Sprachfrage vom Mikrofon über STT und den regulären Kindauftrag bis zur hörbaren Antwort verfolgen. GPU-Claims, Wartezeit, TTFT und Audiozeit separat erfassen. Browser-Installation und Gerätewechsel auf tatsächlich eingesetzten Geräten prüfen.
