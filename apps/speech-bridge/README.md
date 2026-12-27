# Native Speech Bridge

Die Speech Bridge läuft auf der AI-Node und verarbeitet einzelne deutsche Sprachsegmente mit Faster-Whisper und Piper über Wyoming. Sie bietet einen HTTP-Vertrag für spätere Harness-Worker. Für NixOS, Caddy und Betreiberabnahme siehe das [Deployment-Book](../../infrastructure/nixos/speech-bridge.md).

`src/harness_speech_bridge/` enthält HTTP-Server, Konfiguration, Wyoming-Framing, PCM-Konvertierung und die beiden Provider-Operationen. `tests/mock_wyoming.py` stellt synthetische TCP-Provider bereit. Die Tests erzeugen WAV-Fixtures im Speicher. Die Wire-Typen liegen in [`@ai-harness/shared`](../../packages/shared/src/speech.ts).

## HTTP-Vertrag `speech-bridge-v1`

Alle vier Pfade sind exakt. Querystrings und GET-Bodies werden abgelehnt. `/capabilities`, `/stt` und `/tts` erfordern genau einen `Authorization: Bearer …`-Header mit dem dedizierten Dienst-Token. `/health` ist hinter der lokalen UID-Grenze ohne Bearer aufrufbar. Die Bridge antwortet mit `Cache-Control: no-store`; Fehler enthalten nur `{"error":{"code":"…"}}`. Die Vertrags-ID identifiziert die Wire-Version und `version` den Build der Bridge.

| Methode und Pfad | Eingabe | Ausgabe |
| --- | --- | --- |
| `GET /health` | Leer | `200` mit `{"status":"ok","service":"harness-speech-bridge","contract":"speech-bridge-v1"}`. Liveness unabhängig von Wyoming. |
| `GET /capabilities` | Leer | `200` mit JSON und Gesamtstatus `ready`, `degraded` oder `unavailable`. `degraded` bedeutet, dass genau ein Provider bereit ist. |
| `POST /stt` | Binärer Body mit `Content-Type: audio/wav` | `200 application/json` mit `text`, `final: true`, `audio`, `timings` und gegebenenfalls `language: "de"`. |
| `POST /tts` | UTF-8-JSON mit `Content-Type: application/json`, `text` und optional `voice` | `200 audio/wav` mit einer vollständig validierten PCM-Phrase und passend berechnetem RIFF-Header. |

Die MIME-Typen haben keine Parameter. HTTP-Body-Kompression wird abgelehnt. `Content-Length` und Chunked-Uploads unterliegen denselben Byte-Grenzen. STT nimmt kanonisches RIFF/WAVE mit genau einem 16-Byte-`fmt `-Chunk (PCM, 16 Bit signed little-endian) und anschließend genau einem `data`-Chunk an. Die Headerlängen, Blockausrichtung und Byterate müssen mit dem Body übereinstimmen. Mono und Stereo sind bei 8.000, 11.025, 12.000, 16.000, 22.050, 24.000, 32.000, 44.100 oder 48.000 Hz zulässig. Akzeptiertes PCM wird per Pipe auf s16le / 16 kHz / mono normalisiert. Zusätzliche WAV-Chunks, komprimierte WAV-Codecs und MediaRecorder-Container werden abgelehnt. Digitale Stille heißt, dass nach der Normalisierung alle Samples null sind.

`language` erscheint nur bei einer einschlägigen Sprachangabe im finalen Wyoming-Event. Deutsch bleibt die serverseitige Sprachauswahl. Regionales Deutsch in Wyoming wird zu `de` normalisiert. Die Audio-Metadaten enthalten die Dauer des Eingangs und das normalisierte Provider-Format. Beispiel mit synthetischen Werten:

```json
{
  "text": "Guten Morgen.",
  "final": true,
  "language": "de",
  "audio": {"durationMs": 1500, "sampleRateHz": 16000, "channels": 1, "encoding": "pcm_s16le"},
  "timings": {"decodeMs": 23.45, "transcriptMs": 512.34, "totalMs": 537.89}
}
```

Die TTS-Eingabe erlaubt beispielsweise `{"text":"Guten Morgen.","voice":"de_DE-thorsten-medium"}`. Bei ausgelassener `voice` verwendet die Bridge dieselbe konfigurierte Stimme. Andere Felder, doppelte JSON-Schlüssel, leere Texte, Steuerzeichen außer Tabulator und Zeilenumbrüchen sowie fremde Stimmen werden abgelehnt. TTS bewahrt die tatsächliche Sample-Rate und Kanalzahl des Providers innerhalb der in `output` ausgewiesenen Formate.

Synthetische Capabilities-Antwort mit Standardlimits:

```json
{
  "contract": "speech-bridge-v1",
  "version": "0.1.0",
  "status": "ready",
  "stt": {
    "status": "ready", "program": "faster-whisper", "programVersion": "1.2.3", "profileVersion": null,
    "providerAdvertisesStreaming": false, "language": "de", "model": "small-int8", "streaming": false,
    "input": {"contentType": "audio/wav", "encoding": "pcm_s16le", "sampleRatesHz": [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000], "channels": [1, 2]}
  },
  "tts": {
    "status": "ready", "program": "piper", "programVersion": "4.5.6", "profileVersion": null,
    "providerAdvertisesStreaming": true, "language": "de", "voice": "de_DE-thorsten-medium", "streaming": false,
    "output": {"contentType": "audio/wav", "encoding": "pcm_s16le", "sampleRatesHz": [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000], "channels": [1, 2]}
  },
  "limits": {
    "stt_upload_bytes": 8388608, "stt_audio_seconds": 30, "tts_text_chars": 1000, "tts_audio_seconds": 30,
    "stt_concurrency": 1, "tts_concurrency": 1, "request_timeout_seconds": 30,
    "connect_timeout_ms": 1000, "discovery_timeout_ms": 2000, "discovery_cache_seconds": 15, "tts_json_bytes": 16384
  }
}
```

Die Dienstinformationen kommen aus einem begrenzten Wyoming-`describe`/`info`-Austausch. Versionen und das optionale Streaming-Flag sind `null`, wenn der Provider sie auslässt. Bei `status: "unavailable"` stehen `reason` und `language: null` anstelle der Provider-Metadaten. STT liefert dann `model: null`, TTS liefert `voice: null`. `streaming` beschreibt ausschließlich den HTTP-Vertrag. Wyoming liefert bei STT ein finales `transcript` und bei TTS `audio-start`, PCM-Chunks und `audio-stop`. [Wyoming Event- und Discovery-Definitionen](https://github.com/OHF-Voice/wyoming/tree/main/wyoming)

### Fehler und Grenzen

| Status | Codes |
| --- | --- |
| `400` | `invalid_http`, `invalid_body`, `query_not_allowed`, `unsupported_header`, `unexpected_body`, `invalid_tts_input`, `voice_not_allowed` |
| `401` | `unauthorized` |
| `404`, `405` | `unknown_operation`, `method_not_allowed` |
| `413` | `body_too_large`, `text_too_long`, `audio_too_long` |
| `415` | `invalid_wav`, `unsupported_media_type`, `unsupported_content_encoding` |
| `422` | `silence`, `empty_transcript` |
| `429` | `capacity_exceeded`, mit `Retry-After: 1` |
| `500` | `internal_error` |
| `502` | `decoder_failed`, `provider_protocol`, `provider_incomplete`, `provider_rejected` |
| `503` | `provider_unavailable`, `profile_unavailable`, `provider_quarantined` |
| `504` | `provider_timeout` bei Discovery oder `request_timeout` für eine abgelaufene Operation |

Die HTTP-Bridge begrenzt offene Verbindungen auf 32, Header auf 32 Felder und die Requestzeile sowie einzelne Headerfelder auf je 2 KiB. Header müssen innerhalb von fünf Sekunden eintreffen. Der Request-Timeout läuft ab Bearbeitungsbeginn und umfasst Upload, Decoder, gegebenenfalls Discovery und Wyoming-Verarbeitung. Die Bridge nimmt je Provider standardmäßig eine Audiooperation gleichzeitig an. Für Capabilities sind bis zu acht gleichzeitige Anfragen möglich, mit höchstens einer laufenden Discovery je Provider. Die Wyoming-Grenzen betragen 2 KiB Header sowie je 128 KiB JSON-Daten und Payload pro Event. Die Bridge verwendet bei den meisten Antworttypen kleinere Grenzen. STT bekommt 100-ms-Chunks. TTS drainiert bei Überschreiten der Audiodauer bis zum Abschluss innerhalb des Request-Budgets, insgesamt höchstens 8 MiB PCM und 8.192 Events. Teilantworten werden nie ausgeliefert.

### Synthetische Tests

Python ab 3.12, die in `pyproject.toml` gepinnte aiohttp-Version und lokales FFmpeg genügen. Die Tests brauchen Loopback-Sockets und verwenden kurzlebige Ports. Bei einer Pflege außerhalb des Nix-Builds installiere das Python-Package in einer virtuellen Umgebung.

```bash
cd apps/speech-bridge
python -m venv .venv
.venv/bin/python -m pip install .
.venv/bin/python -m unittest discover -s tests -v
```

`SPEECH_TEST_FFMPEG` kann auf ein vorhandenes FFmpeg-Binary zeigen. Das Nix-Package führt dieselben Tests beim Build aus und deklariert FFmpeg für den Betrieb.
