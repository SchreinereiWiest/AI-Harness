# AI Harness

AI Harness verwaltet den Zugang zu lokalen und externen AI-Diensten. Die Foundation umfasst die Weboberfläche, eine Express-API, PostgreSQL, Anmeldung und Betriebsprüfungen.

| Verzeichnis | Inhalt |
| --- | --- |
| `apps/frontend` | React-Routen, App-Shell, Theme und typisierter API-Client |
| `apps/backend` | Express-App, Start und Shutdown, HTTP-Middleware, Prisma und Authentifizierung |
| `packages/shared` | DTOs und API-Verträge für Frontend und Backend |
| `infrastructure/kubernetes` | Vorlagen für Deployment, Service, Ingress und Migrationsjob |

## Lokal mit Docker Compose starten

Vorausgesetzt sind Docker mit Compose und die vorhandene lokale Traefik-Instanz. Deren HTTP-Entrypoint heißt `web`. Das bestehende Docker-Netzwerk `traefik-proxy` wird als externes Netzwerk angebunden. `docker network inspect traefik-proxy` prüft, ob dieses Netzwerk bereitsteht.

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
| `GET /api/ready` | Öffentlich. Prüft PostgreSQL und das migrierte Auth-Schema. Meldet bei Ausfall HTTP 503. |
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
| `pnpm test` | API-Smoke-Tests. Mit `TEST_DATABASE_URL` für eine migrierte Testdatenbank laufen zusätzlich DB-, Rollen- und Sitzungstests. |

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

## Grenzen der Foundation

Der Browser ruft ausschließlich die Harness-API auf. Spätere Integrationen für Ollama, Hermes und Kunden-APIs gehören in serverseitige Adapter, getrennt von der fachlichen Orchestrierung. Zugangsdaten für diese Dienste bleiben serverseitig. Assistant, Aufgaben, Agents, Modelle, Compute und Integrationen sind als künftige Routen sichtbar. Ein späterer Voice-Bereich kann die gleiche App-Shell und Authentifizierung verwenden. Für einen späteren Worker ist ein eigener Prozess mit kontrolliertem Shutdown vorgesehen. Die Foundation startet ohne Inferenz-Engine, GPU oder Worker.
