# AI Harness

AI Harness verwaltet den Zugang zu lokalen und externen AI-Diensten. Die Weboberfläche verwaltet Compute-Nodes und zeigt deren Ollama-Modelle und GPU-Telemetrie. Express und PostgreSQL stellen die API, Anmeldung und Node-Registry bereit.

| Verzeichnis | Inhalt |
| --- | --- |
| `apps/frontend` | React-Routen, App-Shell, Theme und typisierter API-Client |
| `apps/backend` | Express-App, Prisma, Authentifizierung, Node-Registry und Adapter für Ollama und GPU-Telemetrie |
| `packages/shared` | DTOs und API-Verträge für Frontend und Backend |
| `infrastructure/kubernetes` | Vorlagen für Deployment mit Init-Container, Service, Ingress und optionalen Migrationsjob |

Das [Deployment-Handbuch](docs/README.md) beschreibt die Installation von Harness auf Kubernetes und der nativen NixOS AI-Node mit deploy-rs.

## Lokal mit Docker Compose starten

Vorausgesetzt sind Docker mit Compose ab 2.24 und die vorhandene lokale Traefik-Instanz. Deren HTTP-Entrypoint heißt `web`. Das bestehende Docker-Netzwerk `traefik-proxy` wird als externes Netzwerk angebunden. `docker network inspect traefik-proxy` prüft, ob dieses Netzwerk bereitsteht.

1. `.env.example` als Vorlage für die von Git ignorierte `.env` verwenden. Eine vorhandene `.env` weiterverwenden. Die Datei mit Modus 0600 schützen. Compose verwendet ein URL-sicheres PostgreSQL-Passwort, um daraus die Verbindungs-URL aufzubauen.
2. Falls nötig, `HARNESS_DEV_HOST` und `HARNESS_TRAEFIK_NETWORK` auf die lokale Umgebung einstellen. Der Host muss auf Traefik auflösen. Voreingestellt ist `ai-harness.localhost`. Bei einem HTTPS-Entrypoint `HARNESS_TRAEFIK_ENTRYPOINT`, `HARNESS_TRAEFIK_TLS=true` und die öffentliche `APP_ORIGIN` mit `https://` gemeinsam setzen. `APP_ORIGIN` enthält Schema, Host und gegebenenfalls Port.
3. `docker compose up --build` ausführen. Die PostgreSQL-Bereitschaft gibt den einmaligen Migrationsdienst frei. Anschließend startet das Backend. Der Browser öffnet standardmäßig `http://ai-harness.localhost`.

Traefik routet `/api` und `/api/…` einschließlich Präfix an Express auf Port 5100. Vite erhält alle übrigen Pfade und seine HMR-WebSocket-Verbindung auf Port 5175. Die beiden Anwendungen verwenden Bind-Mounts für Hot Reload. Änderungen an Paketabhängigkeiten erfordern einen Neuaufbau des Images. Für den regulären Compose-Betrieb genügt Docker. Der Standardstart umfasst Oberfläche, API, Modellinventar und Telemetrie. Der HTTPS-Inferenzworker ist nur im Compose-Profil `inference` aktiv. PostgreSQL bleibt im internen Compose-Netzwerk und speichert Daten im Volume `postgres-data`. `docker compose down` lässt das Datenvolume bestehen. Änderungen an `POSTGRES_PASSWORD` nach der Initialisierung erfordern zusätzlich eine Passwortänderung für die bestehende Datenbankrolle.

Für lokale Agent-Tests mit `AGENT_RUNTIME` ein Zertifikat für den Callback-Host und den passenden Schlüssel als `tls.crt` und `tls.key` in einem privaten Verzeichnis außerhalb des Checkouts ablegen. Das Zertifikat enthält den Hostnamen als SAN und die mitgelieferten Zwischenzertifikate. `HARNESS_AGENT_GATEWAY_TLS_DIR` auf dieses Verzeichnis setzen und den Zugriff für den Backend-Container erlauben. Mit `docker compose -f compose.yaml -f compose.agent-gateway.yaml --profile inference up --build` starten. Das Overlay veröffentlicht den Callback-Listener lokal auf Loopback. Den Test-Client mit dem Callback-Hostnamen und dem CA-Bundle verbinden, etwa per `curl --resolve callback.example.test:5443:127.0.0.1 --cacert /path/to/ca.pem -X POST https://callback.example.test:5443/api/agent-gateway/v1/chat/completions`. Ohne Bearer erwartet der Preflight 403 und `AGENT_DELEGATION_DENIED`.

## Anmeldung und Rollen

Für die automatische Einrichtung des ersten Administratorkontos in der lokalen `.env` den Schalter `BOOTSTRAP_ADMIN=true` setzen und `BOOTSTRAP_ADMIN_EMAIL` sowie `BOOTSTRAP_ADMIN_PASSWORD` ausfüllen. Verwende ein eigenes Passwort mit 15 bis 128 Zeichen. Das Backend legt das Konto nach der Migration beim Start an, solange es noch kein Administratorkonto gibt. Bestehende Konten behalten ihre Rolle und ihr Passwort. Sobald die Anmeldung klappt, den Schalter auf `false` zurücksetzen, das Passwort aus der `.env` entfernen und die Änderung mit `docker compose up -d backend` übernehmen.

Alternativ lässt sich ein Passwort in Bash verdeckt einlesen und über stdin an den Betreiberbefehl übergeben.

```bash
read -rs -p 'Passwort für das Administratorkonto: ' HARNESS_BOOTSTRAP_PASSWORD
printf '\n'
printf '%s\n' "$HARNESS_BOOTSTRAP_PASSWORD" |
  docker compose exec -T backend pnpm create-user admin@example.test ADMIN
unset HARNESS_BOOTSTRAP_PASSWORD
```

Für zusätzliche Konten steht der Betreiberbefehl mit den Rollen `ADMIN` und `USER` zur Verfügung. Passwörter werden mit scrypt und individuellem Salt gespeichert. Beim Login erhält der Browser ein HttpOnly-Cookie mit `SameSite=Lax`. HTTPS aktiviert zusätzlich `Secure` und den `__Host-`-Präfix. PostgreSQL speichert den Hash der zufälligen Sitzungs-ID. Abmeldung widerruft diese Sitzung serverseitig. Sitzungen laufen standardmäßig nach 12 Stunden ab. Mehrere Geräte können eigene Sitzungen für dasselbe Konto halten. Schreibende API-Aufrufe erfordern den passenden Origin-Header.

Der Anmelde-Endpunkt begrenzt Fehlversuche je direkter Verbindungspartner-IP. Hinter Traefik teilen sich Anfragen über denselben Proxy ein Limit von 30 Versuchen je fünf Minuten pro Backend-Prozess. Weitergeleitete IP-Header werden für dieses Limit ignoriert. Für feinere Limits kann der Betreiber die Beschränkung am vorhandenen Ingress konfigurieren.

| Methode und Pfad | Zugriff |
| --- | --- |
| `GET /api/health` | Öffentlich. Meldet, dass Express antwortet. |
| `GET /api/ready` | Öffentlich. Prüft PostgreSQL und das migrierte Harness-Schema. Meldet bei Ausfall HTTP 503. |
| `POST /api/auth/login` | Origin-Prüfung und E-Mail/Passwort |
| `GET /api/auth/session` | Gültige Sitzung |
| `POST /api/auth/logout` | Origin-Prüfung und Widerruf des vorhandenen Cookies |
| `GET /api/admin/access` | Gültige Sitzung mit Rolle `ADMIN` |

Jede API-Antwort enthält `X-Request-Id`. Fehlerantworten liefern `error.code`, `error.message` und `error.requestId`. Der Anwendungslogger erfasst Ereignisname, Anfrage-ID, HTTP-Methode, Status und Dauer.

## Arbeitsplatz und Administration

Der [Arbeitsplatz](docs/workspaces.md) bündelt persönliche Chats und Aufgaben. Die Administration öffnet Systemübersicht, Compute, Modelle, Agents, Integrationen und globale Aufträge in einem eigenen Arbeitsbereich. Die Dokumentation beschreibt die Rollen, Deep Links und Migration der bisherigen Chatdaten.

## Entwicklung, Migrationen und Tests

Für Entwicklung direkt auf dem Host sind Node.js 24 und pnpm 12.9.0 vorgesehen. `pnpm install --frozen-lockfile` verwendet das gemeinsame Lockfile. Eine erreichbare Entwicklungsdatenbank wird über `DATABASE_URL` konfiguriert. Hostmodus und Compose verwenden getrennte Startwege. Im Hostmodus startet `pnpm dev` die Dienste auf `127.0.0.1:5175` und `127.0.0.1:5100`. Der Vite-Proxy verwendet `DEV_API_TARGET` für ein abweichendes API-Ziel. `APP_ORIGIN` muss der im Browser verwendeten Frontend-Adresse entsprechen.

| Befehl | Zweck |
| --- | --- |
| `pnpm db:generate` | Prisma-Client generieren |
| `pnpm db:migrate --name beschreibung` | Eine Migration auf einer Entwicklungsdatenbank erstellen und anwenden. Prisma kann dafür eine Shadow-Datenbank benötigen. |
| `pnpm db:deploy` | Vorhandene Migrationen anwenden, ohne Schemaänderungen zu generieren |
| `pnpm lint` / `pnpm typecheck` | Linting und Typprüfung |
| `pnpm build` | Backend kompilieren und statisches Frontend bauen |
| `pnpm test` | API-Smoke- und Adaptertests mit lokalen Mock-Diensten. Mit `TEST_DATABASE_URL` für eine migrierte Testdatenbank laufen zusätzlich DB-, Rollen-, Sitzungs- und Registry-Tests. |

Der DB-Smoke-Test kann die Datenbank im Entwicklungs-Stack verwenden.

```bash
docker compose exec -T backend sh -c 'TEST_DATABASE_URL="$DATABASE_URL" pnpm test'
```

In Compose kann ein einmaliger Entwicklercontainer eine Migration im eingebundenen Prisma-Ordner erstellen.

```bash
docker compose run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp \
  backend ./node_modules/.bin/prisma migrate dev --name beschreibung
```

Auf Systemen ohne passende native Prisma-Engine, etwa NixOS, stellt der Debian-basierte Backend-Container die unterstützte Umgebung für Generierung, Migrationen und Tests bereit. Optional kann die Host-CLI über `PRISMA_SCHEMA_ENGINE_BINARY` eine kompatible lokale Engine erhalten.

## Images auf GitHub veröffentlichen

`./build.sh` baut die Produktionstargets von Frontend und Backend mit Docker Buildx. Nach beiden erfolgreichen Builds veröffentlicht das Skript die lokal geladenen Images in der GitHub Container Registry.

Melde dich für die Veröffentlichung mit einem GitHub-Konto an, das Pakete in der Organisation veröffentlichen darf. Für die Anmeldung über Docker benötigt dein klassischer persönlicher Zugriffstoken den Scope `write:packages`. Gib den Token bei der Passwortabfrage ein. [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

```bash
docker login ghcr.io
./build.sh
```

- `ghcr.io/schreinereiwiest/ai-harness/frontend:latest`
- `ghcr.io/schreinereiwiest/ai-harness/backend:latest`

Mit `./build.sh --build-only` bleiben die Images lokal. Der native Node-Adapter kommt als Nix-Package aus dieser Flake und wird zusammen mit der NixOS-Systemgeneration ausgerollt. [NixOS-Betrieb und Package-Tests](infrastructure/nixos/README.md)

## Kubernetes

Im [Anwendungsdeployment](infrastructure/kubernetes/app.yaml) verwendet der Init-Container `migrate` dasselbe Backend-Produktionsimage wie die API. Er führt mit `node scripts/migrate.mjs` die ausstehenden Prisma-Migrationen aus. Erst danach starten Frontend und Backend. Ein ClusterIP-Service bietet zwei Ports und der bestehende Traefik-Ingress routet die Präfixe `/` und `/api` unter einer gemeinsamen TLS-Origin. Nginx liefert die statische SPA auf dem nicht privilegierten Port 8080 aus. Der Service stellt sie auf Port 80 bereit.

Die Images werden aus dem Repository-Root gebaut.

```bash
docker build --target production -f apps/frontend/Dockerfile -t ai-harness-frontend .
docker build --target production -f apps/backend/Dockerfile -t ai-harness-backend .
```

1. Image-Referenzen derselben Version, Namespace, Ingress-Klasse, Host und TLS-Secret in der privaten Deployment-Konfiguration einsetzen. Für `migrate`, `backend` und `worker` dieselbe Backend-Image-Referenz verwenden. `APP_ORIGIN` entspricht dem TLS-Host. Zertifikatsausstellung, HTTPS-Weiterleitung und gegebenenfalls Registry-Zugang an die vorhandene Infrastruktur anbinden.
2. Eine eigene PostgreSQL-Datenbank und eigene Rollen für AI Harness bereitstellen. API und Worker erhalten ein Secret mit der Laufzeit-URL. Der Init-Container erhält ein separates Secret mit direkter Verbindung und den nötigen DDL-Rechten. Für Host-CLI-Migrationen kann `DIRECT_DATABASE_URL` die Laufzeit-URL überschreiben.
3. Das Anwendungsdeployment ausrollen und die erfolgreiche Initialisierung abwarten. Danach den Worker ausrollen. Falls die Release-Steuerung die Datenbank bereits vor dem Anwendungs-Rollout migrieren soll, kann sie die [Job-Vorlage](infrastructure/kubernetes/migration-job.yaml) mit demselben Backend-Image und `kubectl create -f` starten. Ein erneuter Migrationslauf überspringt bereits angewandte Migrationen.
4. Zum Bootstrap `node dist/src/modules/auth/create-user.js admin@example.test ADMIN` im Backend-Container ausführen und das Passwort wie im Compose-Beispiel über stdin zuführen. Die Laufzeitrolle benötigt hierfür Schreibzugriff auf die Benutzertabelle.

## Compute-Nodes und Modelle

Die Node-Registry in PostgreSQL bewahrt Anzeigename, Status und URLs. Unter **Integrationen** registriert ein Administrator die Ollama-Basis-URL und optional einen separaten NVIDIA-Exporter. Nach der Freigabe lässt sich auch eine momentan unerreichbare Node speichern. **Verbindung prüfen** reiht einen lesenden Test im Backend ein. Die Ergebnisse erscheinen mit Zeitstempeln. Benutzer können **Compute** und **Modelle** lesen. Nur Administratoren sehen die konfigurierten URLs.

| Harness-API | Zugriff |
| --- | --- |
| `GET /api/compute/nodes`, `GET /api/compute/nodes/:id/gpus` | Gültige Sitzung. Normalisierter Status und GPU-Daten. |
| `GET /api/models` | Gültige Sitzung. Bestands- und Ladezustand pro Node. |
| `GET /api/compute/nodes/configuration` | Administrator. Gespeicherte Node-Konfiguration. |
| `POST /api/compute/nodes`, `PUT /api/compute/nodes/:id` | Administrator und Origin-Prüfung. Anlegen oder Bearbeiten einschließlich Aktivierung. |
| `POST /api/compute/nodes/:id/check` | Administrator und Origin-Prüfung. HTTP 202 nach Einreihen der Prüfung. |

### Ziel-Freigabe

`COMPUTE_TARGETS` ist ein JSON-Array in der lokalen `.env` oder in der privaten Backend-ConfigMap. Die Voreinstellung `[]` sperrt ausgehende Compute-Abfragen. Jeder Eintrag genehmigt einen Dienst, eine genaue Basis-URL mit Port und gegebenenfalls Proxy-Präfix sowie die zulässigen Ziel-IP-Adressen. DNS-Namen müssen im Backend-Container oder Pod auflösbar sein. Jede aufgelöste Adresse muss ausdrücklich freigegeben sein. Die Verbindung verwendet die geprüfte IP und prüft bei HTTPS das Zertifikat für den ursprünglichen Host. `COMPUTE_DENIED_NETWORKS` nimmt eine kommagetrennte Liste zusätzlicher CIDRs auf, etwa für Management-, Service- und Datenbanknetze. Loopback, Link-Local und bekannte Metadatendienste sind fest gesperrt.

Beispiel für direkten Zugriff im ausdrücklich für HTTP freigegebenen isolierten Netz mit Platzhalteradressen.

```dotenv
COMPUTE_TARGETS='[{"service":"ollama","url":"http://192.0.2.10:11434","addresses":["192.0.2.10"]},{"service":"telemetry","url":"http://192.0.2.10:9835","addresses":["192.0.2.10"]}]'
```

Beispiel für einen internen HTTPS-Proxy. Der Exporter akzeptiert in der Eingabemaske auch die volle URL mit abschließendem `/metrics`.

```dotenv
COMPUTE_TARGETS='[{"service":"ollama","url":"https://compute.example.test/ollama","addresses":["192.0.2.10"],"tokenEnv":"COMPUTE_SECRET_OLLAMA"},{"service":"telemetry","url":"https://compute.example.test/gpu","addresses":["192.0.2.10"],"tokenEnv":"COMPUTE_SECRET_GPU"}]'
```

`tokenEnv` ist optional und verweist bei HTTPS auf eine serverseitige Variable für einen Bearer-Token. In Compose können die Werte in `~/.config/ai-harness/compute-secrets.env` stehen. `COMPUTE_SECRETS_FILE` kann auf eine andere geschützte Datei außerhalb des Checkouts zeigen. Kubernetes verwendet dafür das im Backend referenzierte Secret. Pro Ziel die nötige Variable mit Präfix `COMPUTE_SECRET_` hinterlegen. Der Backend-Prozess braucht für eine interne CA gegebenenfalls eine schreibgeschützt eingehängte PEM-Datei und `NODE_EXTRA_CA_CERTS` mit deren Containerpfad. TLS-Prüfung bleibt aktiv. Nach Änderungen an Allowlist, Zugangsdaten oder CA den Backend-Container neu erstellen.

### NixOS-Node und Backend-Egress

1. Einen internen HTTPS-Proxy bevorzugen, der Ollama und den Exporter an die freigegebenen Präfixe bindet. Am Proxy reichen die GET-Pfade `/api/version`, `/api/tags`, `/api/ps` und `/metrics` unter den jeweils freigegebenen Präfixen. Beim direkten Zugriff auf einem isolierten Interface unter NixOS `services.ollama.host` gezielt auf die Node-Adresse setzen. Ollama lauscht ab Werk auf Loopback. Die Firewall soll nur die benötigten Ports für die tatsächliche Backend-Egress-Quelladresse erlauben. Bei NAT kann diese von der Container- oder Pod-IP abweichen. [Ollama-Netzwerkkonfiguration](https://docs.ollama.com/faq#how-can-i-expose-ollama-on-my-network) · [NixOS-Ollama-Optionen](https://github.com/NixOS/nixpkgs/blob/master/nixos/modules/services/misc/ollama.nix)
2. Den NVIDIA GPU Exporter auf der Node bereitstellen. Das NixOS-Modul `services.prometheus.exporters.nvidia-gpu` kann auf dem internen Interface oder auf Loopback für den Proxy lauschen. Die Firewall-Freigabe soll den gleichen Backend-Quellbereich verwenden. Die vom installierten Exporter und Treiber unterstützte Sammlung liefert NVIDIA-Messwerte unter `/metrics`. [NVIDIA GPU Exporter](https://github.com/utkuozdemir/nvidia_gpu_exporter)
3. In Compose den Egress des Backend-Containers, in Kubernetes den des Anwendungspods für die freigegebenen Ziel-IP-Adressen und TCP-Ports erlauben. Bei DNS-Zielen braucht das Backend zusätzlich Zugang zum vorgesehenen DNS-Resolver. Anschließend die URLs in **Integrationen** hinterlegen und **Verbindung prüfen** auslösen. Die Anzeigen für Ollama und GPU-Exporter zeigen die Erreichbarkeit und melden etwa Zeitüberschreitungen oder fehlende Autorisierung. Der Test läuft aus dem Backend-Netz. [Kubernetes Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

### Messwerte und Funktionstest

Das Backend liest Ollamas Version, Modellbestand und geladene Modelle. Die Datenträgergröße stammt aus dem Bestand, die gemeldete VRAM-Belegung und Kontextlänge aus den laufenden Modellen. Die Identität eines Modells enthält die Node. GPU-Messwerte stammen aus dem Exporter und werden über Node-ID und GPU-UUID zugeordnet. Ein erfolgreiches Ollama-Ergebnis sagt etwas über dessen HTTP-API aus. Der GPU-Status verwendet dagegen die tatsächlichen Sensoren, den Erfassungsstatus des Exporters sowie vorhandene Recovery- und XID-Werte. Fehlende Sensoren erscheinen als `N/A`. Widersprüchliche Messwerte werden zusätzlich gekennzeichnet. Veraltete oder verlorene GPU-Messungen behalten ihren letzten bekannten Zeitstempel. [Ollama-Modellbestand](https://docs.ollama.com/api/tags) · [Geladene Modelle](https://docs.ollama.com/api/ps) · [GPU-Exporter-Metriken](https://github.com/utkuozdemir/nvidia_gpu_exporter/blob/main/docs/METRICS.md)

Der gemeinsame Cache pro Backend-Prozess aktualisiert GPU-Daten standardmäßig alle 5 Sekunden und Ollama-Daten alle 20 Sekunden. `COMPUTE_GPU_POLL_MS`, `COMPUTE_MODEL_POLL_MS`, `COMPUTE_TIMEOUT_MS` und `COMPUTE_CONCURRENCY` steuern Intervalle, Anfragefrist und Parallelität. Fehlgeschlagene Prüfungen werden mit längerem Intervall wiederholt. Die Oberfläche liest den Cache und hält die Browser-Abfragen bei ausgeblendeter Ansicht an. PostgreSQL speichert die Registry. Readiness und Health bleiben von den Compute-Nodes unabhängig.

Die lokalen Tests verwenden Mock-Ollama und einen Mock-Exporter. Bei der M1-Live-Abnahme wurden Ollama-Version, Modellinventar, Ladezustand, GPU-UUID und Sensoren auf einer freigegebenen Compute-Node geprüft. Dieselben Daten lassen sich bei weiteren Nodes nach einem lesenden Verbindungstest in **Compute** und **Modelle** kontrollieren.

## Grenzen von M1

Der Browser ruft ausschließlich die Harness-API auf. Die Modelle werden auf der Compute-Node verwaltet. Assistant, Aufgaben und Agents bleiben als künftige Routen sichtbar. Modell-Routing, Inferenz, Voice und Workflows sind spätere Schritte.

## M2 – Inferenz und Aufträge

Der **Assistant** bietet Chat mit begrenztem Verlauf und Text-Embeddings. Aufträge bleiben nach einem Seitenwechsel in **Aufgaben** sichtbar. Die API nimmt sie mit HTTP 202 und einem UUID-Header `Idempotency-Key` an. Derselbe Schlüssel für dieselbe Eingabe liefert denselben Auftrag. Ein bewusster Retry verwendet einen neuen Schlüssel und vermerkt den vorherigen Auftrag. Der SSE-Stream über `GET /api/inference/jobs/:id/events` liefert begrenzte Text-Snapshots mit fortlaufender Revision. Beim Neuverbinden ersetzt der Snapshot den vorhandenen Text.

| Route | Verwendung |
| --- | --- |
| `GET /api/inference/options` | Modellreferenzen, erlaubte Aufgabentypen und Parameter |
| `POST /api/inference/jobs` | Chat oder Embedding einreihen |
| `GET /api/inference/jobs`, `GET /api/inference/jobs/:id` | Auftragsmetadaten und Status |
| `GET /api/inference/jobs/:id/result`, `GET /api/inference/jobs/:id/events` | Ergebnis oder SSE-Stream für den Eigentümer |
| `POST /api/inference/jobs/:id/cancel`, `POST /api/inference/jobs/:id/retry` | Abbruch oder bewusstes erneutes Einreihen |
| `DELETE /api/inference/jobs/:id/result` | Eingabe und Ausgabe eines eigenen abgeschlossenen Auftrags löschen |

Administratoren sehen Betriebsmetadaten und können Aufträge abbrechen. Privater Inhalt und Wiederholung stehen dem Eigentümer zur Verfügung. Nutzdaten laufen nach `INFERENCE_RETENTION_HOURS` ab. Metadaten und Routingentscheidungen bleiben nachvollziehbar. Eingereihte Aufträge haben eine maximale Wartezeit von standardmäßig drei Minuten. Bei voller Queue antwortet die API mit HTTP 429. Pro Benutzer sind acht aktive oder wartende Aufträge und insgesamt 200 möglich. Interaktive Chats erhalten bei der Auswahl einen begrenzten Zeitvorsprung vor Embeddings.

### Freigabe und Ressourcen

Die zusätzlichen Inferenzdaten werden in **Integrationen** je Node gepflegt. Die folgende Beispielrichtlinie enthält den geschätzten Bedarf in MiB für den maximal freigegebenen Kontext.

```json
[
  {
    "name": "local-model:latest",
    "kinds": ["CHAT"],
    "maxContext": 4096,
    "memoryMiB": 5500,
    "residentMiB": 1500
  }
]
```

`memoryMiB` ist der geschätzte VRAM-Bedarf einschließlich Modellgewichten und Laufzeitspeicher bei `maxContext`. `residentMiB` kann bei bereits geladenem Modell den zusätzlichen Bedarf für Kontext und Laufzeit angeben. Ohne diese Angabe rechnet der Worker mit der Gesamtschätzung. Bestätigte Modellfähigkeiten werden über `kinds` und gegebenenfalls `thinking` freigegeben. Ein optionaler `digest` bindet die Richtlinie an eine bestimmte Modellversion. Der Worker plant auf Node-Ebene und zieht aktive Reservierungen plus Sicherheitsreserve vom gemeldeten freien VRAM der am besten geeigneten einzelnen GPU ab. Für einen ausdrücklich genehmigten manuellen Test ohne Schätzung kann eine Modellrichtlinie `exclusiveTest` verwenden. Der Modus setzt frische, weitgehend freie GPUs und eine leere Node voraus und blockiert parallele Aufträge.

Manuelles Routing bleibt bei der ausgewählten Node. Automatisches Routing berücksichtigt Deployments mit gleichem Modellnamen und bestätigtem Digest. Fehlt der Digest, bleibt der Auftrag auf der Referenz-Node. Frische Telemetrie, passende Policy und Kapazität gehen der Präferenz für ein geladenes Modell voraus. Der Betreiber richtet den zugelassenen Ollama-Dienst GPU-gebunden ein. Ollama verwaltet selbst die Ausführung und Speicherverteilung. Der Harness disponiert ausschließlich über überprüfte GPU-Kapazität.

### Inferenz-Proxy und Betrieb

M1 behält seine eigenen Ziele. Inferenz erhält in der lokalen `.env` oder der privaten ConfigMap eine separate HTTPS-Freigabe vom Typ `inference` mit einem Bearer-Token aus einer serverseitigen Variable. Das Beispiel ergänzt einen Eintrag in `COMPUTE_TARGETS`.

```json
{"service":"inference","url":"https://compute.example.test:8443","addresses":["192.0.2.10"],"tokenEnv":"COMPUTE_SECRET_INFERENCE"}
```

Das Secret ist für API und Worker verfügbar. Für Compose eignet sich `~/.config/ai-harness/compute-secrets.env`. Eine interne CA wird als schreibgeschützte PEM-Datei an beide Rollen gemountet. `NODE_EXTRA_CA_CERTS` verweist auf den Containerpfad. Die Ziel-IP bleibt fest an den Allowlist-Eintrag gebunden und der TLS-Hostname muss zum Zertifikat passen.

Ollama kann auf der Node auf Loopback lauschen. Ein separater, intern erreichbarer Caddy-Listener mit Betreiberzertifikat schützt die aktiven Pfade. `HARNESS_INFERENCE_TOKEN` steht als eigener zufälliger Hex-Token im privaten Caddy-Dienst-Environment. Der Betreiber beschränkt die Firewall auf den bekannten Harness-Egress. Das Beispiel verwendet Platzhalter.

```caddyfile
https://compute.example.test:8443 {
  tls /run/credentials/inference-cert.pem /run/credentials/inference-key.pem

  @inference {
    method POST
    path /api/chat /api/embed
    header Authorization "Bearer {$HARNESS_INFERENCE_TOKEN}"
  }

  handle @inference {
    reverse_proxy 127.0.0.1:11434 {
      header_up -Authorization
      flush_interval 100ms
      transport http {
        dial_timeout 4s
        response_header_timeout 65s
        read_timeout 3m
      }
    }
  }

  respond 403
}
```

Für den Egress- und Zertifikatstest im Worker eignet sich `openssl s_client -connect compute.example.test:8443 -servername compute.example.test -CAfile /run/ca/compute.pem -verify_return_error -brief </dev/null`.

Verbindung, Antwortbeginn, Leseinaktivität und Inferenz-Gesamtlaufzeit haben getrennte Fristen. `INFERENCE_CONNECT_MS` begrenzt DNS, TCP und TLS auf standardmäßig 4 Sekunden. `INFERENCE_HEADER_MS` lässt standardmäßig 60 Sekunden für den Antwortbeginn einschließlich Modellladen zu. Für Embeddings kann diese Phase bereits die gesamte Berechnung umfassen. `INFERENCE_IDLE_MS` begrenzt Pausen nach Antwortbeginn auf 30 Sekunden und `INFERENCE_TOTAL_MS` den gesamten Provider-Aufruf auf drei Minuten. Queue und Modellwechsel fallen unter `INFERENCE_QUEUE_MS` mit standardmäßig drei Minuten. Caddy- und Traefik-Fristen müssen zu den Budgets passen. Der API-Stream sendet Keepalives und liefert bei Wiederverbindung einen Snapshot mit der aktuellen Historie. [Caddy Reverse Proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) · [Ollama Chat](https://docs.ollama.com/api/chat) · [Ollama Embeddings](https://docs.ollama.com/api/embed)

Kubernetes verwendet dasselbe Backend-Produktionsimage im [Worker-Deployment](infrastructure/kubernetes/worker.yaml). Die Worker-Rolle lässt sich auch als `node dist/src/modules/inference/worker-main.js` ausführen. API und Worker betreiben je einen begrenzten M1-Monitor. Der Worker verwendet seinen eigenen frischen Cache für die Admission. PostgreSQL koordiniert Claims, Leases und Reservierungen zwischen allen Workern.

Ein Abbruch oder Lease-Verlust nach möglichem Dispatch kann Provider-Last hinterlassen. Die betreffende Node bleibt dann blockiert. Ein Administrator setzt sie auf Wartung, bestätigt am Provider das Ende der Ausführung und gibt die Reservierung in Integrationen nach einem Telemetriecheck frei. Benachbarte Jobs werden nicht automatisch neu ausgelöst. Die API bleibt bei fehlendem Worker und unerreichbaren Nodes verfügbar.

### Automatische Modellwechsel

Für den Standardmodus `UNMANAGED` gilt die normale Provider-Residency. `BOUNDED_TTL` setzt bei jedem Harness-Chat und Embedding, einschließlich Hermes-Modellaufrufen, ein serverseitiges `keep_alive` von 3 bis 30 Sekunden. Ollama startet die Frist, sobald die letzte Verwendung des Runners endet. Die bestehenden POST-Pfade und ihre Authentifizierung reichen dafür aus. Bei Ollama 0.40.3 übergeben beide Handler diese Frist an den Scheduler. Die Laufzeit zählt aktive Runner-Referenzen und entlädt nach dem Leerlauf. Andere Clients können den Runner während ihrer Verwendung weiter benötigen und seine Ablauffrist beeinflussen. [Ollama-Handler v0.40.3](https://github.com/ollama/ollama/blob/v0.40.3/server/routes.go) · [Ollama-Scheduler v0.40.3](https://github.com/ollama/ollama/blob/v0.40.3/server/sched.go)

Der Betreiber ergänzt den bestehenden `inference`-Eintrag in `COMPUTE_TARGETS` auf API und Worker. `inventoryUrl` verweist auf den separat freigegebenen M1-Eintrag desselben Ollama-Prozesses. `version` muss der vorab geprüften Antwort von `/api/version` entsprechen. Für einen Ollama-Prozess gibt es genau eine Node-Registrierung. Verwende uncached `/api/ps`- und GPU-Endpunkte mit synchronisierten Uhren. Der Worker liest diese Daten für verwaltete Nodes in kurzen Abständen und wartet bei veralteten Messungen.

```json
{
  "service": "inference",
  "url": "https://compute.example.test:8443",
  "addresses": ["192.0.2.10"],
  "tokenEnv": "COMPUTE_SECRET_INFERENCE",
  "ollamaResidency": {
    "inventoryUrl": "https://compute.example.test/ollama",
    "version": "0.40.3"
  }
}
```

In **Integrationen** aktiviert der Administrator die begrenzte Ollama-Verweildauer. Im Node-API-Objekt entspricht das `inference.residency: {"mode":"BOUNDED_TTL","keepAliveSeconds":10,"modelSlots":1}`. `modelSlots` entspricht `OLLAMA_MAX_LOADED_MODELS`. Die Inferenz-Slots zählen parallele Harness-Aufträge. Verwaltete Nodes lassen parallele Aufträge für dasselbe bereits passend geladene Modell zu, sofern die freigegebenen Slots und Reserven ausreichen. Modellrichtlinien sollten den bestätigten Digest, den gemessenen Kaltbedarf und bei Bedarf den gemessenen zusätzlichen Warmbedarf enthalten.

Der Scheduler bevorzugt ein bereits passendes Modell unter regulär verfügbaren Routen. Wenn kein erlaubtes Deployment direkt passt, kann ein wartender Job den Wechsel auf genau einer Node vormerken. Die bestehende PostgreSQL-Koordination verhindert dort, dass nachrückende Jobs die Residency verlängern. Andere Nodes bleiben disponierbar. Der Worker reserviert erst nach neuen kompatiblen Inventar- und GPU-Daten nach der Vormerkung und dem letzten beendeten Job. Sobald `/api/ps` die Entladung meldet, muss zudem eine danach erhobene GPU-Messung vorliegen. Die gemessene Kapazität muss den Kalt- oder Warmbedarf einschließlich Reserve und bestehender Claims tragen. Eine überfällige Freigabe beendet die Vormerkung nach Ablauf der konfigurierten Residency plus acht Sekunden ohne aktiven Harness-Claim. Jobs können innerhalb der Queue-Frist auf reguläre Kapazität oder eine zulässige Alternative warten. Eine fremde Last oder ein Runner mit langer Verweildauer kann die Node weiter belegen.

Der Aufgabenverlauf zeigt den Wechselwunsch, das Warten auf Freigabe oder Messwerte, beobachtete Entladung, Routing und den Start des Ladepfads. `usage.loadMs` und `usage.ttftMs` stammen aus der Provider-Antwort bzw. der gemessenen ersten sichtbaren Ausgabe. `QUEUE_TIMEOUT` beendet einen rein wartenden Job ohne Node-Zuweisung. Bei einem bereits möglicherweise gesendeten, abgebrochenen oder uneindeutigen Provider-Aufruf gilt weiterhin der Betriebsabgleich für gehaltene Reservierungen.

### Abnahme mit Testdaten

`pnpm test` deckt Mock-Provider und Protokollregeln ab. Mit `TEST_DATABASE_URL` für eine separate migrierte PostgreSQL-Instanz laufen zusätzlich Claims, Modellwechsel, Reservierungen, Ownership, SSE, Abbruch und Retention. Für die Betreiberabnahme in einer freigegebenen Single-GPU-Umgebung einen direkten Chat mit A, unmittelbar danach Hermes mit B und erneut A ausführen. Anschließend A wiederholen, solange es warm ist. Wartezeit, Ladezeit, TTFT, `/api/ps`, VRAM und Claims anhand der technischen Auftragsdaten abgleichen. Auch den Abbruch eines wartenden Auftrags, ein Embedding und gegebenenfalls parallele CPU-Speech-Ausführung mit synthetischen Testdaten prüfen. [Installations- und Rollback-Reihenfolge](docs/kubernetes.md)

## M3 – Agent Orchestration

Der [Hermes Node-Adapter](apps/node-adapter/README.md) und das [NixOS-Modul mit Betreiber-Runbook](infrastructure/nixos/README.md) gehören zu diesem Repository. Der gepinnte Dienst bleibt bis zur Betreiberfreigabe gesperrt.

In **Assistant → Agent** startet ein angemeldetes Konto Aufträge und setzt eigene Sitzungen fort. **Aufgaben** verlinkt Läufe über `?run=<id>` und M2-Kindaufträge über `?job=<id>`. Die Agent-Orchestrierung läuft im bestehenden Worker mit maximal zwei gleichzeitigen Run-Leases. Jeder Modellaufruf steht als regulärer M2-Kindauftrag unter demselben Eigentümer in der PostgreSQL-Queue. Nur M2 reserviert GPU-Speicher. Unklare Dispatches werden abgeglichen, soweit eine Runtime-ID vorliegt. Ohne bestätigte Zuordnung endet der Lauf als unterbrochen und seine Sitzung bleibt für Wiederholungen gesperrt.

### Betreiberkonfiguration

Den Runtime-Pin als konkrete Hermes-Version oder Commit des freigegebenen Builds samt dazu passendem Adapter dokumentieren. Auf NixOS einen eigenen unprivilegierten Dienst mit dediziertem State und eingeschränktem Dateizugriff betreiben. Der Hermes-API-Port lauscht auf Loopback. Am internen HTTPS-Proxy Bearer-Authentifizierung und die Egress-Quellen der Harness-Pods erlauben. Die öffentliche Oberfläche bleibt eine getrennte Origin. Ausgehenden Verkehr des Runtime-Dienstes auf das autorisierte Harness-Gateway beschränken. Shell-, Datei-, Browser-, Netzwerk-, Hosted-, Standard-MCP- und Plugin-Tools sowie autonome Zeitpläne deaktivieren. Ausschließlich die synthetischen registrierten Werkzeuge am verifizierten Adapter laden. Effektive Tools inklusive MCP und Neben-Clients vor der Freigabe prüfen. Health und Dienstzustand über den lokalen Service-Manager und den Harness-Verbindungstest kontrollieren. Die Produktivannahme setzt erfolgreiche Negativtests für Zertifikat, Credential, Pfade, Modelle und Egress voraus.

API und Worker erhalten dieselbe `COMPUTE_TARGETS`-Freigabe, dieselbe interne CA über `NODE_EXTRA_CA_CERTS`, falls nötig, und die folgende Betreiberkonfiguration. Der Eintrag kommt zusätzlich zu den bestehenden M1-/M2-Zielen in die Allowlist.

~~~json
{"service":"hermes","url":"https://runtime.example.test:8443","addresses":["192.0.2.10"],"tokenEnv":"COMPUTE_SECRET_HERMES"}
~~~

`AGENT_RUNTIME` ist ein JSON-Objekt. Die folgenden Werte sind synthetische Platzhalter. `runtimeModel` identifiziert die Hermes-Discovery. `alias` bezeichnet das Modell aus Sicht des Hermes-Providers. `model` verweist auf den registrierten M2-Node und dessen bestätigten Modell-Digest. Dessen Richtlinie benötigt `agent: true`, `kinds: ["CHAT"]`, den Digest und einen gemessenen `memoryMiB`-Wert. `agentTools: true` setzt einen erfolgreichen Tool-Contract-Test dieses Modells voraus. Das direkt bedienbare M2-Chatlimit bleibt bei 32.768. Service-Kontext, tatsächliche Eingabebytes und das Ausgabelimit werden separat begrenzt.

`timeoutMs` beginnt beim Einreihen des Agent-Runs und umfasst Dispatch, alle Modellaufrufe und Tools. `callbackMs` begrenzt einen Modellaufruf einschließlich seines M2-Wartens und gilt auch bei Callback-Reconnects. Der Standard ist 150 Sekunden, begrenzt auf das Gesamtbudget minus fünf Sekunden. Für einen konkreten Aufruf reserviert M2 mindestens fünf Sekunden seines verbleibenden Callback-Budgets für mögliche Ausführung. Das Callback endet spätestens drei Sekunden vor der Parent-Deadline. Ein bekannter M2-Queue-Timeout endet beim Parent als `AGENT_MODEL_QUEUE_TIMEOUT`; ein abgelaufenes Ausführungsbudget wird separat ausgewiesen. Nach einem Parent-Abbruch widerruft der Harness den Zugriff auf weitere Callbacks und beendet offene Kindaufträge im selben DB-Schritt. Eine möglicherweise laufende Inferenz behält ihren Claim bis zur sicheren Reconciliation.

~~~json
{
  "url": "https://runtime.example.test:8443",
  "pin": "operator-approved-runtime-pin",
  "runtimeModel": "hermes-agent",
  "alias": "agent-model",
  "model": {"nodeId":"00000000-0000-4000-8000-000000000001","name":"local-model:fixture","digest":"fixture-digest"},
  "context": 65536,
  "output": 256,
  "timeoutMs": 180000,
  "callbackMs": 150000,
  "modelCalls": 6,
  "toolCalls": 2,
  "tools": ["demo_status","demo_draft"],
  "thinking": false
}
~~~

`COMPUTE_SECRET_HERMES` ist der Bearer für den ausgehenden Proxy. `AGENT_GATEWAY_TOKEN` ist ein eigener zufälliger 64-stelliger Hexwert für eingehende Modell- und Tool-Aufrufe. `AGENT_DELEGATION_KEY` ist ein anderer zufälliger 64-stelliger Hexwert und verbleibt ausschließlich in API und Worker. Die Zugangsdaten kommen aus dem privaten Secret.

Bei gesetztem `AGENT_RUNTIME` bedient der Backend-Prozess Callbacks über einen eigenen TLS-Listener auf Port `5443`. Der öffentliche API-Listener antwortet auf die Callback-Pfade mit 404. Das Relay verbindet sich mit einer stabilen internen LoadBalancer-Adresse und prüft das Backend-Zertifikat mit Hostname und CA. Traefik reicht die verschlüsselte Verbindung durch. Bei einem Wechsel seiner Pod- oder Node-IP erfordert der Callback keine Änderung der Harness- oder Relay-Konfiguration. Der [Kubernetes-Vertrag](docs/kubernetes.md#s2s-callback-über-tls-passthrough) dokumentiert TLS-Volume, automatische Zertifikatsrotation und die Betreiberabnahme.

### Vertrag für den isolierten Node-Adapter

Der getestete native Hermes-Vertrag umfasst `GET /v1/models`, `GET /v1/capabilities`, `GET /v1/toolsets`, `POST /v1/runs`, `GET /v1/runs/{id}`, `GET /v1/runs/{id}/events` sowie die eng freigegebenen POST-Pfade `stop` und `cancel`. Beim POST bleiben `{"input":"…"}` und der stabile `Idempotency-Key` erhalten. Der Harness speichert Run-ID und Dispatch-Zustand und fragt nach einem SSE-Reconnect zuerst Status ab. `output` ist das definitive Ergebnis. Der Adapter ignoriert Reasoning-Felder und unterscheidet leere Runtime-Attribution von den gemessenen M2-Kindjobs.

Der deployte Hermes-Pin muss pro Run einen isolierten Provider-Client oder eine belegbar gebundene Bridge erlauben. Statische Custom-Provider-Header belegen diese Zuordnung allein nicht. Der schmale Node-Adapter übernimmt beim Submit `Idempotency-Key` als Harness-Run-ID und `X-Harness-Delegation` als kurzlebigen Wert. Er bindet beide an diese Ausführung, entfernt sie vor dem nativen API-Aufruf, speichert sie weder in Prompt noch Logs und leitet sie ausschließlich an das konfigurierte Gateway weiter. Der Adapter muss bei jeder Modellanfrage einen stabilen, aufrufbezogenen `Idempotency-Key` verwenden. Bei mehrdeutiger Zuordnung lehnt er den Aufruf ab. Für einen erfolgreich verifizierten Pin meldet er in den Capabilities zusätzlich:

~~~json
{"harness_bridge":{"contract":"run-bound-v1","pin":"operator-approved-runtime-pin","model_gateway_only":true,"effective_tools":["demo_status","demo_draft"],"autonomous_jobs":false,"run_timeout_seconds":180}}
~~~

Dieses Feld setzt eine tatsächlich geprüfte Betriebsgrenze voraus. Der Harness startet ohne diese Zusicherung keine Runs. Der Node-Adapter darf sie insbesondere erst melden, wenn direkter Ollama-Zugriff, Cloud-Fallbacks und weitere Tool-/Modellpfade unterbunden sind. Ein dauerhaft gemeinsam genutztes Header-Set genügt dafür nicht. Direkte Open-WebUI-Last bleibt außerhalb der Harness-Scheduler-Kontrolle.

Die Bridge ruft `POST /api/agent-gateway/v1/chat/completions` mit ihrem Bearer, `X-Harness-Run`, `X-Harness-Delegation` und `Idempotency-Key` auf. Die Fassade unterstützt Text-Chats, Streaming, Usage und registrierte Funktionsaufrufe mit Tool-Ergebnissen. Die Bridge übergibt ausschließlich unterstützte Felder. Für die synthetischen Werkzeuge ruft der registrierte Tool-Adapter `POST /api/agent-gateway/tools/{name}` mit demselben Run-Kontext auf. Der Schlüssel ist dabei die zurückgelieferte Tool-Call-ID. Als Argument ist ausschließlich `{"reference":"demo-a"}` oder `{"reference":"demo-b"}` erlaubt. `demo_draft` antwortet bis zur Entscheidung mit 202. Der Adapter wiederholt ausschließlich denselben Aufruf mit unveränderten Argumenten. Genehmigung oder Ablehnung erfolgt durch den Eigentümer am Run im Harness. Das Werkzeug liefert synthetische Daten, die als nicht vertrauenswürdige Tool-Ausgaben verarbeitet werden.

### Abnahme

`pnpm test` mit `TEST_DATABASE_URL` für eine isolierte, migrierte PostgreSQL-Instanz prüft den Hermes-Contract, Idempotenz über verschiedene TCP-Peers, Wiederverbindung, M2-Claims, Eigentümerschaft und synthetische Freigaben. Die lokalen TLS-Tests verwenden OpenSSL für kurzlebige Testzertifikate und prüfen die Routen, Vertrauenskette und Rotation bei geöffnetem SSE-Stream. Reale Hermes-Läufe und Proxy-Wechsel gehören zur [Betreiberabnahme](docs/kubernetes.md#m3-fix-ausrollen-und-abnehmen).

## Assistant-Arbeitsplatz

Der Assistant löst **Automatisch**, **Schnell**, **Agent**, **Analyse** und für freigegebene Textprofile **Kreativ** serverseitig auf. Die Auftragsdetails zeigen Profilversion, Modell und Ausgabelimit. Eine Modellwahl bindet den Turn an eine freigegebene Referenz. Automatik bevorzugt bei mehrstufigen Aufgaben einen verfügbaren lokalen Agent ohne Tools und bei Analysefragen ein geeignetes Modell mit größerem Budget. Werkzeuge und Genehmigungen bleiben an den vorhandenen Hermes-Vertrag gebunden. Die sechs Profilvorlagen sind im Admin-Bereich editierbar. Prompt-Revisionen gelten ab dem nächsten Turn. Bei direkter Inferenz gehen Rollen- und Stilvorgaben als M2-Systemnachricht ein. Für Hermes-Profile mit eigenem Prompt setzt der Betreiber `profilePrompts: true` in `AGENT_RUNTIME`. Der Handshake verlangt dann die Fähigkeit `profile_instructions`. Der Worker lädt die unveränderliche Profilversion und reicht die Instruktion über das native `instructions`-Feld ein. Tool- und Datenfreigaben folgen weiterhin der Laufzeit-Policy.

Die Modellrichtlinie unterstützt `defaultOutput`, `maxOutput` und `timeoutMs`. Freigaben werden beim Einreihen und bei der Scheduler-Admission geprüft. **Nur neue Nachricht verwenden** bietet bei Kontextdruck einen expliziten Modus mit erhaltenem Chatverlauf. **Fortsetzen** startet nach einem modellseitigen Längenlimit einen neuen Turn mit einem begrenzten Abschnitt der letzten Antwort.

**Ergebnisse** öffnen im Desktopchat rechts und mobil als Drawer. Die ursprüngliche Antwort wird aus dem bestehenden Auftragsdatensatz gelesen. Variationen als Markdown, Entwurf, Code, Liste oder Tabelle werden als eigene Ergebnisse gespeichert. Tabellen erwarten Tabulatoren zwischen Spalten und lassen sich als CSV exportieren. Entwurfsänderungen erzeugen eine neue Version. Der Link **Im neuen Chat verwenden** bindet die gewählte Version als lokale Referenz ein. Vorschau, Download und IDs laufen über das eigene Konto. Datei-, Bild- und App-Uploads gehören zu M5. Freigabekarten im Chat und in **Aufgaben** verwenden dieselbe serverseitige Run-/Argumentbindung.

Sind STT oder TTS freigegeben, öffnet **Sprachdialog** denselben Chat. **Diktieren** setzt das finale Transkript in die Texteingabe. Im fokussierten Sprachdialog bleibt das Transkript vor dem Senden bearbeitbar. Mikrofonaufnahme benötigt einen Klick und eine sichere Browser-Verbindung. Lokales Web Audio erzeugt kanonisches Mono-WAV mit 16 kHz und 16 Bit. Das Aufnahmelimit beträgt höchstens 30 Sekunden. Die Bridge verarbeitet fertige Audiodateien im Arbeitsspeicher. PostgreSQL enthält Verweise und gemessene Zeiten. **Vorlesen** nutzt kurze vollständige Sätze der sichtbaren Antwort und gibt WAV-Phrasen in Reihenfolge wieder. Audio-Stopp, Lautstärke und Auftragsabbruch sind getrennt. VAD, Barge-in, Daueraufnahme und Home Assistant bleiben spätere Arbeitspakete.

**Mitteilungen** zeigen eigene abgeschlossene, fehlgeschlagene und freigabepflichtige Hauptaufträge. Die Ereignisse verwenden stabile Schlüssel und die Lesemarkierung synchronisiert sich mit dem Konto. Der Verlauf umfasst bis zu 100 Einträge aus 30 Tagen. Unter **Einstellungen** lassen sich Profil, Ausgabe, Stimme, automatische Wiedergabe im offenen Sprachdialog und Mitteilungskategorien wählen. Installation läuft über den Browser oder auf iOS über das Teilen-Menü. Die App arbeitet online. Private Antworten, Transkripte und Audiodaten landen in keinem Offline-Cache. Benachrichtigungen bei geschlossener App setzen einen späteren Web-Push-Vertrag voraus.

| Aktion | Tastatur |
| --- | --- |
| Neuer Chat im Assistant | Alt + Umschalt + N |
| Chatverlauf durchsuchen | Alt + Umschalt + F |
| Aufgaben öffnen | Alt + Umschalt + T |
| Sprachansicht öffnen | Alt + Umschalt + V |

Die lokale Abnahme umfasst Firefox im Desktop- und schmalen Viewport mit simuliertem Mikrofon, HTTPS-Speech-Mock, Test-PostgreSQL und einem regulären M2-Auftrag. Der gepinnte native Hermes-Adapter wurde separat mit synthetischen Modell- und Werkzeugantworten getestet. Die Installation auf Android und iOS sowie die Prüfung mit realen Ollama-, Whisper- und Piper-Diensten erfolgen im Betreiberfenster.

[Konfiguration und Betreiberabnahme](docs/kubernetes.md#8-assistant-arbeitsplatz-und-speech-bridge) · [Browser-Installation](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable)
