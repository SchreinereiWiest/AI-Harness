# AI Harness

AI Harness verwaltet den Zugang zu lokalen und externen AI-Diensten. Die Weboberfläche verwaltet Compute-Nodes und zeigt deren Ollama-Modelle und GPU-Telemetrie. Express und PostgreSQL stellen die API, Anmeldung und Node-Registry bereit.

| Verzeichnis | Inhalt |
| --- | --- |
| `apps/frontend` | React-Routen, App-Shell, Theme und typisierter API-Client |
| `apps/backend` | Express-App, Prisma, Authentifizierung, Node-Registry und Adapter für Ollama und GPU-Telemetrie |
| `packages/shared` | DTOs und API-Verträge für Frontend und Backend |
| `infrastructure/kubernetes` | Vorlagen für Deployment, Service, Ingress und Migrationsjob |

## Lokal mit Docker Compose starten

Vorausgesetzt sind Docker mit Compose ab 2.24 und die vorhandene lokale Traefik-Instanz. Deren HTTP-Entrypoint heißt `web`. Das bestehende Docker-Netzwerk `traefik-proxy` wird als externes Netzwerk angebunden. `docker network inspect traefik-proxy` prüft, ob dieses Netzwerk bereitsteht.

1. `cp .env.example .env` ausführen und für `POSTGRES_PASSWORD` einen eigenen Hexwert mit `openssl rand -hex 32` erzeugen. Das URL-sichere Hexformat erlaubt Compose, die PostgreSQL-Verbindungs-URL aus demselben Passwort aufzubauen.
2. Falls nötig, `HARNESS_DEV_HOST` und `HARNESS_TRAEFIK_NETWORK` auf die lokale Umgebung einstellen. Der Host muss auf Traefik auflösen. Voreingestellt ist `ai-harness.localhost`. Bei einem HTTPS-Entrypoint `HARNESS_TRAEFIK_ENTRYPOINT`, `HARNESS_TRAEFIK_TLS=true` und die öffentliche `APP_ORIGIN` mit `https://` gemeinsam setzen. `APP_ORIGIN` enthält Schema, Host und gegebenenfalls Port.
3. `docker compose up --build` ausführen. Die PostgreSQL-Bereitschaft gibt den einmaligen Migrationsdienst frei. Anschließend startet das Backend. Der Browser öffnet standardmäßig `http://ai-harness.localhost`.

Traefik routet `/api` und `/api/…` einschließlich Präfix an Express auf Port 5100. Vite erhält alle übrigen Pfade und seine HMR-WebSocket-Verbindung auf Port 5175. Die beiden Anwendungen verwenden Bind-Mounts für Hot Reload. Änderungen an Paketabhängigkeiten erfordern einen Neuaufbau des Images. Für den regulären Compose-Betrieb genügt Docker. PostgreSQL bleibt im internen Compose-Netzwerk und speichert Daten im Volume `postgres-data`. `docker compose down` lässt das Datenvolume bestehen. Änderungen an `POSTGRES_PASSWORD` nach der Initialisierung erfordern zusätzlich eine Passwortänderung für die bestehende Datenbankrolle.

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

## Kubernetes

Die generischen [Anwendungs-](infrastructure/kubernetes/app.yaml) und [Migrationsvorlagen](infrastructure/kubernetes/migration-job.yaml) orientieren sich an der autorisierten CarpentersProduction-Referenz. Ein Pod enthält Frontend und Backend, ein ClusterIP-Service bietet zwei Ports und der bestehende Traefik-Ingress routet die Präfixe `/` und `/api` unter einer gemeinsamen TLS-Origin. Die Container verwenden getrennte UIDs, schreibgeschützte Root-Dateisysteme, Probes und Ressourcenangaben. Nginx liefert die statische SPA auf dem nicht privilegierten Port 8080 aus. Der Service stellt sie auf Port 80 bereit.

Die Images werden aus dem Repository-Root gebaut.

```bash
docker build --target production -f apps/frontend/Dockerfile -t ai-harness-frontend .
docker build --target production -f apps/backend/Dockerfile -t ai-harness-backend .
docker build --target migration -f apps/backend/Dockerfile -t ai-harness-migration .
```

1. Image-Referenzen derselben Version, Namespace, Ingress-Klasse, Host und TLS-Secret in der privaten Deployment-Konfiguration einsetzen. `APP_ORIGIN` entspricht dem TLS-Host. Zertifikatsausstellung, HTTPS-Weiterleitung und gegebenenfalls Registry-Zugang an die vorhandene Infrastruktur anbinden.
2. Eine eigene PostgreSQL-Datenbank und eigene Rollen für AI Harness bereitstellen. Das Backend referenziert ein Secret mit der Laufzeit-URL. Der Migrationsjob referenziert ein separates Secret mit direkter Verbindung und den nötigen DDL-Rechten. Für Host-CLI-Migrationen kann `DIRECT_DATABASE_URL` die Laufzeit-URL überschreiben.
3. Den vorbereiteten Migrationsjob pro Release einmal erstellen und seinen erfolgreichen Abschluss abwarten. Erst danach das Anwendungsmanifest ausrollen. Die Job-Vorlage verwendet `generateName` und wird mit `kubectl create -f` gestartet. Die Release-Steuerung serialisiert diese Schritte. Der Anwendungsprozess führt selbst keine Migration aus.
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

`tokenEnv` ist optional und verweist bei HTTPS auf eine serverseitige Variable für einen Bearer-Token. In Compose können die Werte in der ignorierten Datei `.env.compute-secrets` stehen. Kubernetes verwendet dafür das im Backend referenzierte Secret. Pro Ziel die nötige Variable mit Präfix `COMPUTE_SECRET_` hinterlegen. Der Backend-Prozess braucht für eine interne CA gegebenenfalls eine schreibgeschützt eingehängte PEM-Datei und `NODE_EXTRA_CA_CERTS` mit deren Containerpfad. TLS-Prüfung bleibt aktiv. Nach Änderungen an Allowlist, Zugangsdaten oder CA den Backend-Container neu erstellen.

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
