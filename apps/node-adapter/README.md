# Hermes Node-Adapter

Der Adapter gehört zum AI-Harness und läuft auf der Compute-Node. Kubernetes betreibt weiterhin nur Harness-API und Worker. Der Adapter nutzt die nativen Hermes-Run-Operationen und schickt Modellaufrufe ausschließlich an die bestehende M2-Queue des Harness.

## Hermes-Pin und Ausführungspfade

Der feste Quellstand ist der für v1.1.0 freigegebene Commit `064c0c9df2d1df27a813b5978bcd11fd757dcb2d`. Die Python-Metadaten an diesem Commit nennen noch `1.0.6`. Die Versionsprüfung verwendet deshalb Commit und Adapterversion. Der Capabilities-Pin lautet `064c0c9df2d1df27a813b5978bcd11fd757dcb2d+harness-node-adapter.0.1.0`. Die Flake bezieht die Python-Virtualenv samt `uv.lock` aus diesem Quellstand. Sie verwendet den Interpreter der Virtualenv direkt.

Der native Run-Task erstellt den Agent über `_create_agent` und führt ihn im API-Executor aus. Mit `run.admission` kann Hermes stattdessen den Session-Authority-Weg wählen. Statische Provider-Header und ein Hook in der Agent-Factory decken diese Grenze nur unvollständig ab. Der Adapter startet den nativen `APIServerAdapter` ohne `GatewayRunner` und ohne Session-Authority, Plugins, Zeitpläne oder weitere Plattformen. Der gepinnte Stand bietet die dafür verwendeten Einstiegspunkte direkt. Der Native-Run verwendet seinen Executor unverändert. Die registrierten Werkzeuge übernehmen ihre Call-ID über `approval.context.current_tool_call_id()`. Updateprüfung und Import der nativen API gehören zur Neubewertung bei einem neuen Pin. Das [Upstream-Modul für Runs](https://github.com/NousResearch/hermes-agent/blob/064c0c9df2d1df27a813b5978bcd11fd757dcb2d/gateway/platforms/api_server_runs.py) und der [API-Server](https://github.com/NousResearch/hermes-agent/blob/064c0c9df2d1df27a813b5978bcd11fd757dcb2d/gateway/platforms/api_server.py) sind die maßgeblichen Referenzen.

Je Harness-Run startet Bubblewrap einen einzelnen Hermes-Prozess mit separater PID-, User-, Mount- und Netzwerk-Namespace. Sein Loopback enthält nur die native API und die lokale Weiterleitung zum pro Run gebundenen Unix-Socket. Die sichtbaren Store-Pfade stammen ausschließlich aus der Python-Laufzeitclosure. Hermes schreibt State und temporäre Dateien in private Tmpfs-Verzeichnisse. Eine Preflight-Prüfung prüft die isolierte Netz-Namespace, native API-Authentifizierung, Run-Fähigkeit und die effektive Toolliste der tatsächlich verwendeten Agent-Factory. Jeder neue Run prüft seine Factory erneut. Der native Prozess erhält den Alias, Budgets, die lokale API-Verbindung und einen separaten flüchtigen Token für diese API. Ausgehende Harness-Zugangsdaten und Delegation bleiben im Adapter-Prozess. Auxiliary-Clients, Threads und Fallbacks unterliegen derselben Netzgrenze und der Modell- und Pfadprüfung am privaten Socket. Die Runtime erhält keine Route zu Host-Loopback, Ollama oder externen Providern.

## API und Recovery

| Methode | Pfad |
| --- | --- |
| GET | `/health` und `/ready` |
| GET | `/v1/models`, `/v1/capabilities` und `/v1/toolsets` |
| POST | `/v1/runs` |
| GET | `/v1/runs/{id}` und `/v1/runs/{id}/events` |
| POST | `/v1/runs/{id}/stop` und `/v1/runs/{id}/cancel` |

Der Run-POST erwartet exakt `{"input":"…"}`, die Harness-Run-UUID im `Idempotency-Key`, den eingehenden Bearer und `X-Harness-Delegation`. Der Adapter bindet die Delegation vor Annahme. Der native Submit erhält ausschließlich die Eingabe, die Run-UUID als Idempotenzschlüssel und sein internes API-Credential. Der Harness bleibt die Autorität für Eigentümer und Ablauf der Delegation. Der Adapter begrenzt zusätzlich die Laufzeit. Ein zweiter gleichzeitig belegter Run erhält 429. Eine Wiederholung erhält bei übereinstimmendem Schlüssel, Hash der Eingabe und Hash der Delegation die vorhandene Runtime-ID mit 202 und `Idempotency-Replayed: true`. Unklarer Dispatch oder veränderter Request liefern 409. Ein nativer, bestätigter 429 lässt denselben Auftrag später erneut zu.

Der persistente SQLite-Ledger enthält für 24 Stunden native ID, Harness-ID, Hashes und Ablaufzeit. Die begrenzten SSE-Deltas und Statusinhalte leben im Adapter-Speicher. SSE verwendet native IDs, Sequenz und Run-ID. Status bleibt die Quelle für das definitive `output`. Nach Neustart liefern bekannte Runs ohne Ergebnis im Speicher `interrupted`. Ein unbekannter Submit wird nie erneut ausgelöst. Stop sperrt neue Callbacks sofort. Die Bestätigung kommt aus dem nativen Status. Ein abgelaufenes oder unterbrochenes Approval kann keine nachträgliche Ausführung auslösen.

Modell-POSTs gehen an `/api/agent-gateway/v1/chat/completions`. Stabile model-call-Schlüssel werden aus dem kanonischen Payload im isolierten Run abgeleitet. Aus diesem Pin zugelassene Chat-Felder und Toolrollen werden explizit geprüft. Wiederholung desselben logischen Calls führt zum selben M2-Auftrag. Semantisch gleichlautende erneute Calls gelten im selben Run als Replay. Die M2-Policy bindet Alias, Node und Digest und verwaltet GPU-VRAM und Reservierungen. Beim Kontext verlangt Hermes mindestens 64.000 Tokens. Token-, Byte- und Output-Budgets sind zusätzlich im Gateway und im Harness begrenzt. Streaming leitet sichtbaren Text, erlaubte Tool-Calls und Usage weiter. Reasoning-Felder werden verworfen.

`demo_status` und `demo_draft` akzeptieren ausschließlich die beiden lokalen Demo-Referenzen. Der Adapter prüft, ob Call-ID, Name und Argumente im vorherigen Modellresultat desselben Runs angeboten wurden. Draft-202 wird mit demselben Schlüssel und unveränderten Argumenten bis Ablauf, Abbruch oder Entscheidung des Harness gepollt. Ergebnisse sind als nicht vertrauenswürdige Daten markiert. Eigentümerschaft, Freigabe und Audit liegen im Harness.

## Lokale Tests

Die Nix-Flake an der Repo-Wurzel liefert das Paket. Im Git-Checkout verwendet `nix build .#…` die von Git erfassten Quellen. Für lokale Tests mit unversionierten neuen Dateien verwende eine temporäre Quellkopie mit überprüfter Dateiliste, damit private `.env`-Dateien außerhalb des Nix-Stores bleiben.

~~~bash
nix build .#harness-node-adapter --no-link
PYTHONPATH=apps/node-adapter/src python3.14 -m unittest discover -s apps/node-adapter/tests -v
~~~

Python benötigt `aiohttp` aus der gepinnten Virtualenv. Für den nativen Test werden zusätzlich `HARNESS_TEST_PYTHON` (deren Interpreter), `HARNESS_TEST_CLOSURE` (Datei `store-paths` der Nix-Closure) und `HARNESS_TEST_BWRAP` gesetzt. Sie sind als `python`, `closure` und `bubblewrap` am Paket verfügbar. Der Test startet lokales Mock-HTTPS und native Run-Verarbeitung in einer kurzlebigen Namespace. `HARNESS_TEST_TEXT_ONLY=1` prüft die reine Textkonfiguration. Ohne diese Variable wird zusätzlich der native Tool-Dispatch mit synthetischen Ergebnissen geprüft. Keine echten Provider oder produktiven Dienste sind an den Tests beteiligt.

Die [NixOS-Konfiguration, TLS-Pfade und Live-Checkliste](../../infrastructure/nixos/README.md) richten sich an den Betreiber.

### Assistant-Profilinstruktionen

Die Capability `profile_instructions: true` bestätigt das optionale `instructions`-Feld von `POST /v1/runs`. Der Adapter nimmt es über dieselbe authentisierte und idempotente Dispatch-Route entgegen. Der native gepinnte Run übergibt die Instruktion als ephemeren System-Prompt an die geprüfte Agent-Factory. Im Provider-Callback bleibt sie eine Systemnachricht. Der Node-Adapter-Test über TLS prüft diese Rollentrennung anhand einer synthetischen Instruktion. Der Ledger verwendet weiterhin nur den Dispatch-Fingerprint. Alle Werkzeug-, Sandbox- und Netzfreigaben gelten für diesen Run.

`max_output_tokens` meldet die tatsächlich konfigurierte pro-Aufruf-Grenze. Betreiber können bis zu 8.192 Tokens konfigurieren. Der Harness begrenzt zusätzlich Modellpolicy, Kontext und Agent-Gesamtbudget.
