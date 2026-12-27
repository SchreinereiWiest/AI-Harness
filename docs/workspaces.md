# Arbeitsplatz, Assistant und Aufgaben-Center

AI Harness hat zwei Arbeitsbereiche in derselben Webanwendung. `USER` landet im persönlichen Assistant. `ADMIN` kann zwischen dem persönlichen Arbeitsplatz und der Administration wechseln. Das zuletzt verwendete Layout wird pro Konto im jeweiligen Browser gespeichert. Ein Konto-Wechsel hat einen eigenen Präferenzschlüssel. Die Anmeldung und alle Inhalte bleiben serverseitig gebunden.

## Routen und Rollen

| Oberfläche | Pfade | Zugriff |
| --- | --- | --- |
| Arbeitsplatz | `/assistant`, `/aufgaben`, `/einstellungen` | `USER` und `ADMIN` mit eigenen Chats, Aufgaben und persönlichen Anzeigeeinstellungen. |
| Administration | `/admin`, `/admin/aufgaben`, `/admin/compute`, `/admin/modelle`, `/admin/agents`, `/admin/integrationen`, `/admin/einstellungen`, `/admin/playground` | `ADMIN`. Die Betriebsansicht liefert globale Metadaten ohne Prompt, Antwort oder Tool-Payload. |
| Bestehende Links | `/compute`, `/modelle`, `/agents`, `/integrationen`, `/assistant?node=…&model=…` | Die bisherigen Verwaltungspfade leiten mit Query und Fragment weiter. Der Modell-Link öffnet den Playground nur für `ADMIN`. |
| Aufgaben- und Chatlinks | `/aufgaben?job=…`, `/aufgaben?run=…`, `/assistant?job=…`, `/assistant?chat=…` | Persönliche Links lösen nur eigene Daten auf. Die globale Ansicht nutzt `/admin/aufgaben`. |

Die API schützt `/compute/**`, `/models`, `/inference/options`, `/inference/overview` und die bestehende Konfigurationsschreibseite mit `ADMIN`. Persönliche Jobdetails lassen Node-Adresse, Node-ID, Digest und technische Scheduler-Entscheidung aus. Bestehende Ergebnis- und Ereignisrouten bleiben für Eigentümer verfügbar. Die neue Aufgaben-API prüft `scope=global` in jeder Route serverseitig. Persönliche Sicht und globale Betriebsübersicht unterscheiden sich auch bei einem angemeldeten Administrator.

## Assistant und Migration

Die Migration `20261228000000_workspaces` ergänzt `Conversation` und `ConversationTurn`. Eine Unterhaltung besitzt eine stabile UUID, einen Titel, einen festen Startmodus und einen expliziten Archivstatus. Ein Turn ordnet genau einen gespeicherten Inferenzjob oder Agent-Run zu. Die bestehende Aufbewahrung der M2-/M3-Payloads gilt weiter. Der Assistant liest Prompt und Antwort aus der zugeordneten Ausführung. Der Suchtext wird nur gegen Titel geprüft.

Für alte, noch aufbewahrte direkte Chatjobs entsteht je ein separater importierter Chat. Die frühere Browser-Historie enthielt keine verlässliche gemeinsame Conversation-ID. Bestehende Agent-Sitzungen übernehmen ihre noch aufbewahrten Läufe in zeitlicher Reihenfolge. Alte Aufgaben-IDs bleiben bestehen. Die Migration übernimmt ausschließlich aufbewahrte Inhalte. Archivieren belässt Inhalte in ihrer regulären Aufbewahrung. Vor der Chatlöschung müssen die zugehörigen Aufträge beendet sein. Das Löschen entfernt die verknüpften Nutzdaten einschließlich Agent-Kindaufträgen und erhält technische Auftragsmetadaten.

**Schnell** nutzt das bestehende direkte M2-Chatverfahren mit einem serverseitig freigegebenen Modell und dem vorhandenen Scheduler. **Agent** erscheint bei verfügbarer Hermes-Definition und verwendet einen regulären M3-Run. Der bestehende Agent-Kontext aus bis zu zwei vorherigen erfolgreichen Austauschen und das bestehende direkte Ausgabebudget bleiben maßgeblich. Eine bearbeitete Nachricht beginnt einen verknüpften neuen Chat mit eigenem Kontext. „Neue Antwort“ startet eine weitere Variante der letzten erfolgreichen Nachricht. „Erneut versuchen“ gehört zu einem fehlgeschlagenen oder abgebrochenen Turn. Jede Variante erhält eine eigene Ausführungs-ID.

| Operation | Vertrag |
| --- | --- |
| `GET /api/conversations` | Eigene Chats, Titel-Suche `q`, `archived=true` und opaker `cursor`. Höchstens 25 Einträge pro Seite. |
| `GET /api/conversations/capabilities` | Fachliche Verfügbarkeit der zwei erlaubten Modi ohne Infrastrukturkonfiguration. |
| `POST /api/conversations` | Client-UUID, Modus und optional `forkedFromId` aus demselben Konto. |
| `GET`, `PATCH`, `DELETE /api/conversations/:id` | Snapshot, Titel/Archivstatus bzw. Erasure. |
| `GET /api/conversations/:id/turns` | Bis zu zwölf Turns in zeitlicher Reihenfolge. `before` lädt ältere Turns nach. |
| `POST /api/conversations/:id/turns` | Text oder `retry`/`regenerate` und `turnId`. `Idempotency-Key` ist eine UUID und gehört zu Konto, Chat und Payload. |
| `POST /api/conversations/:id/turns/:turn/cancel` | Abbruch über die vorhandenen M2-/M3-Zustandsautomaten. |
| `GET /api/conversations/:id/events` | Autorisierte SSE-Snapshots des neuesten Turns mit stabiler Event-ID. Der Browser ersetzt die Turn-Daten nach Revision und synchronisiert sich nach Verbindungsverlust per Snapshot. |

Die Transaktion sperrt den Chat für die Dauer der Aufnahme und erzeugt Turn und Job/Run atomar. Je Chat kann eine Ausführung aktiv sein. Die vorhandenen Account- und globalen Queue-Grenzen gelten weiterhin für mehrere Chats. Das Schließen einer Ansicht beendet nur das Lesen der Ereignisse. Markdown wird als React-Elemente gerendert. Die Darstellung überspringt Raw HTML. Bildverweise erscheinen als Beschreibung ohne automatische Medienanfrage.

## Aufgaben und Live-Updates

`GET /api/tasks?scope=own|global` liefert einheitliche Root-Aufträge. Direktjobs und Agent-Runs bleiben die Datenquelle. Modelljobs eines Agenten stehen nur bei seinem Run, Werkzeugschritte werden aus `AgentStep` gelesen. Die API begrenzt Listen auf 25 Root-Aufträge pro Seite. Status, Quelle, Typ, Datum, Modell, Priorität und Suchtext verwenden serverseitige Filter. Node-Filter sind an `scope=global` gebunden. `sort=action|recent|priority` und ein Keyset-Cursor bestimmen die Seitenreihenfolge.

`GET /api/tasks/counts` zählt Root-Aufträge im gewählten Scope. `GET /api/tasks/details` lädt insgesamt bis zu fünf separat autorisierte Details als Batch. Die geöffneten Details gehören zum URL-Zustand und können gleichzeitig angezeigt werden. `/api/tasks/events` liefert Live-Snapshots der aktiven Ergebnisliste. Listen haben einen periodischen Snapshot als Fallback. Der Mehrfachinspektor lädt seine geöffneten Details gesammelt. Bestehende Cancel-, Retry-, Erasure- und Agent-Freigabeaktionen bleiben an ihre ursprünglichen serverseitigen Verträge gebunden.

| Anzeige | M2/M3-Status |
| --- | --- |
| Wartend | `QUEUED`, `WAITING_RESOURCES` |
| Aktiv | `RUNNING`, `WAITING_FOR_TOOL`, `CANCEL_REQUESTED` |
| Freigaben | `WAITING_FOR_APPROVAL` |
| Fertig | `SUCCEEDED` |
| Fehler | `FAILED`, `INTERRUPTED` |
| Abgebrochen | `CANCELLED` |

Wartezeit läuft von der Einreihung bis zum Start. Ressourcenwartezeit summiert die dokumentierten Intervalle im Zustand `WAITING_RESOURCES`. Fehlt der Anfang der begrenzten Ereignishistorie, bleibt diese Teilmessung `N/A`. Laufzeit beginnt mit dem gespeicherten Start. TTFT, Provider-Zeit, Ladezeit, Tokenzahlen und Tokenrate kommen von vorhandenen M2-Messwerten. Fehlende Werte erscheinen als `N/A`. Die Admin-Sicht zeigt Reservierung und Auswahlgrund als Auftragsdaten. Tatsächliche GPU-Auslastung ist in Compute separat sichtbar. Zeitwerte eines Runs werden aus seinen Zeitstempeln berechnet und nicht mit parallelen Kindlaufzeiten addiert.

## Lokal prüfen und ausrollen

Führe `pnpm lint`, `pnpm typecheck`, `pnpm build` und `pnpm test` mit einer isolierten, migrierten Testdatenbank aus. DB-Testdateien laufen nacheinander, weil synthetische Worker dieselbe globale Warteschlange verwenden. Die Migration ändert weder die NixOS-Node noch deren Speech-Dienst. Wende vorhandene Migrationen vor einem Betreiber-Rollout mit dem regulären Datenbank-Job an. Die Live-Abnahme mit realen Geräten, Nutzerrollen und nativer Agent-Runtime erfolgt im Betreiberfenster. Profile und flexible Budgets, Ergebnisartefakte, Voice und PWA folgen in UI-4 bis UI-7.
