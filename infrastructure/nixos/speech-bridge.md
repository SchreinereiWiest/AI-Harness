# Speech Bridge auf NixOS betreiben

Die Speech Bridge aus [#14](https://github.com/SchreinereiWiest/AI-Harness/issues/14) verwendet die bereits betriebenen lokalen Wyoming-Instanzen. Der [Wire-Vertrag](../../apps/speech-bridge/README.md) definiert die vier Pfade und Grenzen für die spätere Harness-Anbindung aus [#6](https://github.com/SchreinereiWiest/AI-Harness/issues/6).

## Package und Modul

```bash
nix build .#harness-speech-bridge --no-link
nix flake check --no-build
```

Importiere `inputs.ai-harness.nixosModules.speech-bridge` wie die übrigen NixOS-Module aus dem gepinnten AI-Harness-Flake-Input. Verwende für Updates den regulären deploy-rs Remote Build. Bei der Entwicklung mit Git-Flakes enthält der normale `.`-Aufruf die von Git erfassten Dateien. Eine `path:`-Flake aus einem bereinigten Arbeitsverzeichnis eignet sich auch für lokale Prüfungen mit neuen Dateien.

```nix
{
  imports = [ inputs.ai-harness.nixosModules.speech-bridge ];
  networking.nftables.enable = true;
  networking.nftables.flushRuleset = false;

  services.harness-speech-bridge = {
    enable = true;
    uid = 971;           # Freie statische UID auf der Node auswählen.
    caddyUid = 239;      # Beispiel. Tatsächliche statische Dienst-UID einsetzen.
    operatorUids = [ 0 ];
    listener = { host = "127.0.0.1"; port = 18444; };
    stt = { host = "127.0.0.1"; port = 10300; unit = "wyoming-stt.service"; };
    tts = { host = "127.0.0.1"; port = 10200; unit = "wyoming-tts.service"; };
    language = "de";
    model = "small-int8";
    voice = "de_DE-thorsten-medium";
    credentials.proxyTokenFile = "/run/secrets/speech-proxy-token";
    preflight.denyTCP = [ "127.0.0.1:19090" "[::1]:19091" ]; # Tatsächliche Prüflistener bereitstellen.
  };
}
```

Setze `stt.version` und `tts.version` auf die vom geprüften Deployment gemeldeten Programmversionen, sobald sie erfasst sind. Die Bridge verlangt das installierte `small-int8`-Profil im Standardprogramm `faster-whisper` sowie die installierte konfigurierte Stimme im Standardprogramm `piper`. Die Wyoming-Dienste sollen ihre Modelle und Stimmen lokal bereitstellen. Die normale Startreihenfolge zieht die konfigurierten Provider und den nftables-Guard hinzu. Bei einem Provider-Ausfall bleibt `/health` erreichbar, während Capabilities und betroffene Operationen den Ausfall anzeigen.

Die Credential-Datei enthält einen dedizierten, zufälligen Bearer mit mindestens 32 ASCII-Zeichen im Bearer-Alphabet. Lege sie root-lesbar und außerhalb des Nix-Stores an. systemd lädt `speech-proxy-token` über `LoadCredential`. Die spätere Allowlist für API und Worker verwendet einen Service-Typ `speech` mit demselben Token unter dem logischen Namen `COMPUTE_SECRET_SPEECH`, einem festen HTTPS-Ziel, den vier Operationen und der verifizierten internen Caddy-CA. Browser verwenden den authentisierten Harness. Die Proxy-Konfiguration leitet den Service-Bearer weiter und die Bridge prüft den Wert.

## Lokale Prüfung unter den Dienstgrenzen

1. Prüfe, dass die beiden Provider und die Bridge an den gewählten Loopback-Adressen lauschen. Die dedizierte `inet harness_speech_bridge`-Tabelle lässt die Bridge-UID neue TCP-Verbindungen nur zu diesen beiden Loopback-Zielen aufbauen. HTTP-Eingang ist auf die Caddy- und eingetragenen Betreiber-UIDs begrenzt. Die systemd-Unit verwendet einen privaten flüchtigen `/tmp`-Mount und erhält Zugriff auf `/run/harness-speech-bridge` für leere Auftragsmarker. Devices und Schreibzugriff auf das Hostsystem sind gesperrt.
2. Führe `systemctl start harness-speech-bridge-preflight.service` für die Tempbereich- und negativen TCP-Prüfungen unter der Bridge-UID aus. Teste mit tatsächlich auf den konfigurierten IPv4- und IPv6-Ports lauschenden lokalen Prüfdiensten. Bestätige die Drops anhand der Zähler in `sudo nft list table inet harness_speech_bridge`. Prüfe, dass eine fremde lokale UID die Bridge nicht direkt erreicht und Caddy sowie der Betreiberzugang funktionieren. Prüfe LAN, VPN, Internet und die übrigen lokalen Dienstports mit kontrollierten Zielen und bestätige auch dort die Zähler. Ein unbelegter Port belegt keinen Firewall-Drop. Wiederhole die Prüfung nach Firewall-Reload und Reboot.
3. Führe den HTTP-Preflight aus einer erlaubten Betreiber-UID aus. Die Operationen laufen im bestehenden Dienst unter der Bridge-UID. Der Test prüft Liveness, Ablehnung fehlender und falscher Bearer, Discovery, Piper-WAV und einen finalen Faster-Whisper-Transcript mit einer kurzen synthetischen deutschen Phrase. Verwende als `--config` die vom Dienst aufgerufene JSON-Datei aus `systemctl cat harness-speech-bridge`, als `CREDENTIALS_DIRECTORY` ein geschütztes Verzeichnis mit der Datei `speech-proxy-token` und das installierte Package-Binary.

```bash
sudo env CREDENTIALS_DIRECTORY=/run/secrets \
  /path/to/bin/harness-speech-bridge --config /path/to/harness-speech-bridge.json --preflight
```

## Interner HTTPS-Einstieg nach lokaler Abnahme

Das Beispiel zeigt eine dedizierte Caddy-Listener-Konfiguration. Ersetze den reservierten Beispielnamen und die Testnetze durch den internen Namen und die **tatsächlich bei Caddy sichtbaren, dedizierten Egress-Quellen** der API- und Worker-Pods. `remote_ip` verwendet den direkten Peer. Erlaube denselben Zielport nur von diesen Quellen in der vorgelagerten Firewall und begrenze den Kubernetes-Egress auf diesen HTTPS-Dienst. Der TLS-Listener bleibt intern. Begrenze Upstream- und Downstream-Timeouts auch bei geänderten Bridge-Limits konsistent. Die Caddy-Konfiguration benötigt mindestens die hier gezeigten `request_body`- und `servers`-Direktiven.

```caddyfile
{
	auto_https disable_redirects
	servers :18445 {
		max_header_size 32KiB
		timeouts {
			read_header 5s
			read_body 30s
			write 40s
			idle 10s
		}
		protocols h1 h2
	}
}

(speech_backend) {
	reverse_proxy 127.0.0.1:18444 {
		transport http {
			dial_timeout 1s
			response_header_timeout 35s
		}
	}
}

https://speech.example.invalid:18445 {
	tls internal
	@foreign not remote_ip 192.0.2.10/32 2001:db8::10/128
	@health {
		method GET
		path /health
	}
	@capabilities {
		method GET
		path /capabilities
	}
	@stt {
		method POST
		path /stt
	}
	@tts {
		method POST
		path /tts
	}
	route {
		respond @foreign 403
		handle @health {
			import speech_backend
		}
		handle @capabilities {
			import speech_backend
		}
		handle @stt {
			request_body {
				max_size 8388608
			}
			import speech_backend
		}
		handle @tts {
			request_body {
				max_size 16384
			}
			import speech_backend
		}
		respond 404
	}
}
```

Der Proxy darf keine Request-Bodies, Authorization-Header oder Querystrings protokollieren. Halte den Access-Log für diesen Host deaktiviert und betreibe Caddy mit deaktiviertem Debug- und Trace-Logging. Authentisiere die Client-Verbindung zur internen CA mit Zertifikats- und Hostnamenprüfung. Nutze für Token-Rotation eine zur Bridge-Generation passende Credential-Datei und aktualisiere das Ziel-Secret für API und Worker. [Caddy Reverse Proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy), [Caddy Request Limits](https://caddyserver.com/docs/caddyfile/directives/request_body)

## Messung, Restart und Rollback

Die Bridge schreibt pro verarbeiteter Anfrage UTC-Zeitpunkt, Operation, Status, Fehlercode und monotone Millisekunden. STT protokolliert Audiodauer, `decodeMs` und `transcriptMs` ab dem gesendeten Wyoming-`audio-stop`. TTS protokolliert `firstAudioChunkMs` bis zum ersten validierten PCM-Chunk und `synthesisMs` bis `audio-stop`, jeweils ab dem Sendezeitpunkt für `synthesize`. `totalMs` beginnt nach den HTTP-Headern und endet vor dem Senden der Antwort. Host- und Pod-Zeit für Messungen über Dienstgrenzen synchronisieren. Inhalte und Credentials gehören weder in Bridge- noch Provider-Logs.

Ein Client-Disconnect wird an den Bridge-Handler weitergegeben, wenn die direkte TCP-Verbindung oder der Caddy-Upstream geschlossen wird. Timeout und Shutdown beenden den zugehörigen Wyoming-Socket und gegebenenfalls den FFmpeg-Prozess. Bei fehlendem Wyoming-Abschluss bleibt ein leerer Marker in `/run/harness-speech-bridge/`. Damit sperrt die Bridge den betroffenen Provider auch über Bridge-Neustarts und NixOS-Generationswechsel, weil Wyoming nach Socket-Close weiterrechnen kann. Zur Wiederfreigabe stoppe die Bridge, warte auf einen belegten Provider-Leerlauf oder starte den betroffenen Provider neu und entferne erst dann dessen leere `stt-*`- oder `tts-*`-Marker. Starte die Bridge und wiederhole den Preflight. Das andere Profil bleibt bis zur nötigen Wartung verfügbar.

Vor einem Update, Firewall-Reload oder Rollback den Caddy-Zugang zur Bridge für neue Anfragen schließen und laufende Anfragen auslaufen lassen. Bei einem erforderlichen Rollback die vorherige NixOS-Generation über den bestehenden deploy-rs-/NixOS-Prozess aktivieren, den lokalen Preflight wiederholen und erst danach Caddy freigeben. `profile_unavailable` weist auf einen abweichenden Dienst, ein nicht installiertes Profil oder einen abweichenden Pin hin. `provider_unavailable` und `provider_timeout` zuerst gegen systemd-Status, lokale Listener und Firewallzähler prüfen. `decoder_failed` gegen Package, FFmpeg und Unit-Sandbox prüfen. Bei `provider_quarantined` die beschriebene Wiederfreigabe durchführen.

## Ausstehende Betreiberabnahme

- Unter den tatsächlichen Service-UIDs IPv4/IPv6, Guard-Reload, Reboot, fremde UID, erlaubte Caddy-Quelle, falsche Quelle, falsche CA, richtigen und falschen Bearer sowie abgelehnte Pfade und Methoden prüfen. M1-Inventar, M2-Inferenz und M3-Hermes/Relay auf Regressionen prüfen.
- Versionspins der produktiv installierten Wyoming-Dienste erfassen. Der Betreiber-Smoke-Test aus #14 beobachtete 22.050-Hz-Mono-Piper-PCM, ungefähr 1,245 s bis zum ersten Chunk und ungefähr 3,296 s bis zum finalen Transkript eines 6-s-Segments. Pipers Meldung über Synthesize-Streaming gesondert gegen den installierten Pin prüfen. `speech-bridge-v1` liefert ausschließlich vollständige Phrasen aus.
- Mit nicht vertraulichen deutschen Testdaten und Mikrofonaufnahme kurze/lange Segmente, Fachbegriffe und Zahlen prüfen. Warme und kalte p50/p95-Stichproben, Fehlerquote, CPU/RAM und einen parallelen M2-Job erfassen. Stop, Neustart und Rollback mit aktiver Phrase samt Prozess-/Datei-Cleanup abnehmen. Browser- und Mobil-Codec-Freigaben folgen nach der separaten Ende-zu-Ende-Abnahme in #6.
