# Dienste, Zertifikate und Zugänge

Das Security Center unter **Administration → Sicherheit** verwaltet Dienstidentitäten, Zugänge, App-Freigaben, Node-Registrierung und Audit. PostgreSQL ist die gemeinsame Quelle für API und Worker. Ein registrierter Dienst benötigt einen Test und eine ausdrückliche Freigabe. Die Netz- und TLS-Policy des Betreibers begrenzt die erreichbaren Ziele. Die bestehenden App-ACLs, Approval-Grenzen, GPU-Claims und der private Agent-Gateway auf Port 9443 gelten weiter.

## Einmaliger Bootstrap

| Ablage | Inhalt |
| --- | --- |
| Runtime und Migration | DB-Zugang mit getrennten Rechten. PostgreSQL und optionalen Artefaktspeicher über die bestehenden Deployment-Vorlagen bereitstellen. |
| Geschützter Control-Plane-Mount | Vault-Schlüsselring mit aktiver KEK-ID und bisherigen Schlüsseln während eines Wechsels. Bei Enrollment kommt ein Ed25519-Schlüssel für gewünschte Node-Konfigurationen hinzu. Für den Agent-Pool werden eine getrennte HMAC-Delegation und ein Ed25519-Schlüssel für Run-Manifeste benötigt. |
| Betreibermount | Installations-ID und Recovery-Generation, Netzpolicy, öffentliche interne CAs, private TLS-DNS-Namen und die Issuer-Policy. |
| Issuer | Vault PKI mit eingegrenztem Signierzugang. Die CA-Privatschlüssel bleiben beim Issuer. Ein Vault-Agent oder der Betreiber erneuert das eingeschränkte Token am Dateipfad. |
| Private Listener | cert-manager erzeugt die TLS-Secrets für Enrollment und Agent-Gateway. App-Compute kann ein eigenes verwaltetes TLS-Secret verwenden. Der öffentliche Ingress verwendet seine eigene Zertifikatskette. |
| Node | Vorinstallierter öffentlicher Trustanker des Enrollment-Servers und öffentliche Schlüssel für Node-Konfiguration bzw. Agent-Manifeste. Die Node generiert ihre EC-Schlüssel lokal und bezieht eigene Proxy- und Gateway-Tokens über mTLS. |
| Fachanwendung | Zugangsdaten ohne Pairing-Contract werden einmalig im Security Center gespeichert. Home Assistant verwendet weiterhin den von der Instanz ausgegebenen Token. |

Die Installationdatei enthält `id` und `fence`, jeweils unabhängige UUIDs. Der Schlüsselring enthält `current` und `keys`, ein JSON-Objekt aus Schlüssel-ID und 32 zufälligen Bytes in Hex. Generiere die Werte über den Betreiber-Secretstore und sichere den Schlüsselring getrennt von PostgreSQL. `SECURITY_INSTALLATION_FILE`, `SECURITY_KEYRING_FILE` und `SECURITY_ZONES_FILE` werden von API und Worker gemeinsam gelesen. Dateien atomar ersetzen und gemountete Inhalte mit Betreiberrechten schützen. Mit vorliegenden Migrationen und noch gestoppten Workloads initialisieren.

```sh
pnpm --filter @ai-harness/backend security:operator initialize
```

Im gebauten Image lautet der Aufruf `node dist/src/modules/security/operator.js initialize`. Ein vorhandener Installationsdatensatz wird nur bei identischer Installations-ID und Recovery-Generation akzeptiert.

Die Dateinamen und Mounts stehen in [infrastructure/kubernetes-security](../infrastructure/kubernetes-security). Das Overlay ergänzt die generische Kubernetes-Basis. Vor dem Ausrollen alle Platzhalter, Namespaces, Label-Selektoren, DNS-Resolver und Adressbereiche anpassen. PostgreSQL, Artefaktspeicher, Vault und der interne Gateway bleiben vom Betreiber bereitgestellte Abhängigkeiten. Der Enrollment-TLSRoute verwendet einen vorbereiteten privaten TLS-Passthrough-Listener. App-Compute bleibt ein eigener privater mTLS-Listener. API und Worker benötigen weder einen Kubernetes-ServiceAccount-Token noch CSR-, Cluster-Admin- oder Secret-Leserechte. [Kubernetes-Deployment](kubernetes.md)

Beispiel für `zones.json` mit einem synthetischen Testnetz. Die Egress-Policy muss dieselben operativen Grenzen abbilden. Bei Cluster-Diensten gelten zusätzlich feste Namespace- und Pod-Labels. Für Enrollment bzw. Agent-Callback muss die private Gateway-Instanz den Zugriff bereits am Eingangsnetz eingrenzen.

```json
{
  "zones": [
    {
      "id": "test-compute",
      "kinds": ["NODE", "COMPUTE_OLLAMA", "COMPUTE_TELEMETRY", "COMPUTE_INFERENCE", "COMPUTE_HERMES", "COMPUTE_SPEECH"],
      "dnsSuffix": "compute.example.invalid",
      "networks": ["10.214.24.0/28"],
      "ports": [8443]
    }
  ],
  "denied": ["10.214.24.1/32"]
}
```

Die Regelung prüft die ganze IPv4-Antwort für verwaltete Ziele, pinnt die Verbindung auf eine geprüfte Adresse und prüft TLS gegen den ursprünglichen Namen. Compute vergleicht zusätzlich den Fingerprint mit dem für die Node ausgestellten Leaf. Ports für Datenbank und Control Plane, Loopback und Metadata-Ziele bleiben gesperrt. Ergänze die Management-, Speicher- und K8s-Netze der Zielumgebung in `denied` und der NetworkPolicy. Ein neues Netz bleibt eine Betreiberänderung.

## Issuer und Vertrauenskette

`issuer.json` enthält `origin` mit der vorab verifizierten HTTPS-Adresse, `mount`, `identityDomain`, `ttlHours` und `roles` für `NODE_CLIENT`, `GATEWAY_CLIENT`, `NODE_SERVER` und `RELAY_SERVER`. Verwende vier getrennte Vault-PKI-Rollen und [die eingeschränkte Signierpolicy](../infrastructure/kubernetes-security/issuer-policy.hcl). Begrenze jede Rolle auf den vorgesehenen DNS-Namensraum oder für Relay auf den vorgesehenen Loopback-Namen und den IP-SAN 127.0.0.1. Setze `use_csr_common_name=false` und `use_csr_sans=false`, entferne sonstige SANs und erlaube genau einen EKU-Zweck. Client- und Gateway-Client-Rollen verwenden nur Client-Auth. Node- und Relay-Serverrollen verwenden nur Server-Auth. Setze ein enges `max_ttl` und begrenze Vault-Token und Issuer-Netz. Harness prüft CSR-Signatur, Kurve, öffentlichen Schlüssel, exakten SAN und EKU, Laufzeit und Kette zusätzlich. [Vault PKI API](https://developer.hashicorp.com/vault/api-docs/secret/pki)

Die CAs für Clientidentitäten und für TLS-Server werden unabhängig in die beteiligten Truststores verteilt. Eine Root-Rotation beginnt mit der geprüften Überlappung beider Trust-Bundles. Danach wechseln Issuer, Client- und Serverzertifikate. Die alte CA wird nach Ablauf der Überlappung entfernt. Bei kompromittiertem Root Listener abtrennen, die betroffenen Identitäten widerrufen und nach Wiederherstellung der Trustkette neu registrieren. Die kontrollierten Mounts bleiben außerhalb von PostgreSQL, Nix-Store und Anwendungslogs.

## Neue Node und nativer Betrieb

1. Verwende `nixosModules.node-enrollment` aus der Harness-Flake. Installiere für die Node die vorgesehenen lokalen Provider, GPU-Treiber und bei Hermes das vorhandene Bubblewrap-Modul. Die Firmware, Grenzen für RAM und GPUs, Netzwerkbasis, Service-UIDs und Firewallregeln bleiben Teil des Hostprofils. deploy-rs kann dieselben Module mit `--remote-build` verwenden.
2. Registriere eine Dienstidentität vom Typ `NODE` mit erlaubter Zone und festem DNS-Namen. Eine bekannte Node kann an ihre vorhandene Compute-UUID gebunden werden. Erzeuge für sie einen Einmalcode.
3. Starte lokal als Systembenutzer `harness-node` den Init-Befehl. Gib den Einmalcode erst an der interaktiven Abfrage ein. Der Node-Dienst prüft vorher die HTTPS-Kette und den Hostnamen. Die Node legt Schlüssel und Generationen in `/var/lib/harness-node` ab.

```sh
harness-node --origin https://enrollment.example.invalid --ca /etc/harness/enrollment-ca.pem \
  --desired-key /etc/harness/control-plane-public.pem --exchange EXCHANGE_UUID init
harness-node status
```

4. Prüfe Heartbeat, Node-ID und gemeldete Hardware im Security Center. Führe die Verbindungsprüfung durch und bestätige die Node. Registriere die gewünschten Compute-Dienste mit demselben Node-Namen und den lokal erlaubten Pfaden. Die Tokens werden serverseitig erzeugt und von der zugehörigen Node über den mTLS-Dienst abgerufen.
5. Die optionale verwaltete Caddy-Instanz bedient ausschließlich die lokal freigegebenen Provider-Pfade. Ihre Konfiguration hat einen lokalen Unix-Socket, ist leasegebunden und lädt Zertifikate und Tokens gemeinsam. Stabile lokale Provider-Credentials werden für die vorgesehenen systemd-Units erzeugt. Caddy übersetzt getrennte externe Tokens zu den lokalen Zugangsdaten. Für Hermes verwendet der Loopback-Relay eine eigene Identität und ein mTLS-Clientzertifikat zum privaten Gateway.
6. Prüfe die Dienste auf ihren realen lokalen Health-/Capability-Endpunkten. Aktiviere sie nach erfolgreichem Test. **In Compute übernehmen** erhält die Compute-UUID und legt neue Einträge deaktiviert an. Richte anschließend die geprüften Modell-, Digest-, Kontext-, Slot- und VRAM-Policies in Compute und Modelle ein. Starte erst nach Preflight einen synthetischen Auftrag.
7. Aktiviere optional den Agent-Pool auf API und Worker mit `AGENT_RUNTIME_POOL=1`. Das bestehende `AGENT_RUNTIME`-Profil definiert weiterhin gepinnten Runtime-Contract, Modelljob, Datenschutz und Budgets. `AGENT_MANIFEST_KEY_FILE` signiert ein Kurzzeitmanifest für genau den Run und seine Delegation. Der Adapter prüft das Manifest mit `manifestKeyFile`, der Gateway autorisiert jeden Call erneut. Der lokale Capability-Katalog darf mehr als acht Werkzeuge enthalten. Pro Run werden höchstens acht bekannte, profil- und nutzergebundene Werkzeuge angeboten. Der Pool reserviert einen CPU-Runtime-Slot pro Adapter und übergibt die Modellarbeit an die vorhandene GPU-Queue. Aktive Runs bleiben an ihre ursprünglich ausgewählte Runtime gebunden.

Zwei unabhängige Testhosts können dasselbe Nix-Modul nutzen. [Synthetische NixOS-Hostprofile](../infrastructure/nixos/examples/enrolled-hosts.nix) Setze Host A mit Hermes und Speech auf und Host B mit Ollama und GPU-Telemetrie. Beide Hosts erhalten eigene Node-UUIDs, TLS-Leafs und lokale Firewallbereiche. Für A → B wird im Agent-Profil ein freigegebenes Modell von B eingetragen. Auf A dürfen Agent- und Relay-Prozesse laut Nix-Firewall nur ihre festgelegten lokalen und privaten Gateway-Pfade erreichen.

## Anwendungen und Bestandsmigration

- **App-Ziele mit Alt-Konfiguration**. Zonen passend zum aktuellen Endpunkt vorbereiten. Im Security Center den Import erst prüfen und dann bereitstellen. Die Prüfung gibt Zählwerte aus. Der Import erhält bestehende Ziel-, Benutzer- und Integrations-IDs, Scopes und CP-Grantversionen. Eine feste Legacy-IP bleibt an die geprüfte Adresse gebunden. Schreib- und Live-Freigaben behalten die bisherigen Fachgrenzen.
- **Online-Registry aktivieren**. Prüfe und aktiviere die bereitgestellten Dienstidentitäten, gleiche offene App-Aufrufe und Freigaben ab, und bestätige die Umstellung bei leerer Agent-Queue für App-Werkzeuge. Der DB-Schalter gilt gemeinsam für API und Worker. Danach die bestehenden Integrationen erneut testen. Erst nach fachlicher Abnahme die alten Datei- und Secret-Referenzen entfernen und Zugangsdaten am Ziel widerrufen oder ersetzen.
- **App-Compute**. Das Altformat von `APP_COMPUTE_CLIENTS_FILE` kann getrennt übernommen werden. Neue Clients binden Bearer, Clientzertifikat-Fingerprint, Mandant, Person, Projekt, Operation und genehmigte Assets. Für die manuelle Aufnahme wird `tokenSha256` im Client-JSON durch ein separates Write-only-Tokenfeld ersetzt. Nach Test und Freigabe die Registry verbindlich aktivieren. Vor Entfernen der Datei den privaten Listener mit `SECURITY_APP_COMPUTE_LISTENER=1` und seiner CA konfigurieren.
- **Bestehende Compute-/Hermes-Identität**. Sichere DB, GPU-/Node-Konfigurationsdaten und den lokalen Hermes-Ledger. Halte den alten Pfad während des Einrichtens verfügbar. Drain und Abgleich umfassen GPU-Claims, ausstehende Aktionen, eventuelle Artefakte und unbekannte Agent-Dispatches. Koppel die existierende Compute-UUID und genehmige den neuen TLS-Pfad, Lease und alle Provider einzeln. Übernimm die Node in Compute und prüfe besonders den bestehenden Modell-Digest, Speichergrenzen, Context und Residency. Für Legacy-Ollama-Residency-Pins, Render-Workflows und Multimodal-Modelldigests gelten die bestehenden lokalen Betreiberverträge. Stelle beide Prozessrollen konsistent um. Nach dem Wechsel kann `SECURITY_COMPUTE_LEGACY_DISABLED=1` die dateibasierten Altziele global sperren. Altes Gateway-Bearer/Relay-/CA-Material erst nach Abnahme vollständig widerrufen.
- **Pairing**. Carpenters verwendet bei aktiviertem Feature das CP-Online-Profil des [versionierten Integrationsvertrags](integration-contract-v1.md). Das Ziel muss Einladung, Lizenz, Zielinstanz, Personen- und Mandantenbindung ausdrücklich bestätigen und den Zieltoken selbst ausgeben. Der Harness sendet nur den öffentlichen Delegationsschlüssel an die Gegenstelle. Design Suite und TradingCockpit verwenden ihre jeweiligen Partnerprofile. Der frühere [numerische Harness-Pairingvertrag](pairing-v1.openapi.yaml) bleibt als Legacy-Variante verfügbar. Home Assistant wird manuell angebunden. Ein bestandener synthetischer Test ersetzt keine Partnerfreigabe.

## Erneuerung, Rotation und Wiederherstellung

Optional kann Harness für einen mTLS-fähigen App-Dienst einen eigenen Client-Leaf beziehen. Dazu `SECURITY_APP_CERTIFICATES_ENABLED=1` und die eingeschränkte Issuer-Rolle `APP_CLIENT` konfigurieren, der App die zugelassene private CA verteilen und den mTLS-Modus für die Dienstidentität wählen. Das erste Zertifikat wird im Security Center beantragt. Der private Schlüssel bleibt verschlüsselt im Harness-Vault. Der Lifecycle prüft den bestehenden Fachvertrag über das neue Zertifikat vor dem Wechsel.

Die Node erneuert ihre Leafs vor Ablauf mit jeweils neuem lokalem Schlüssel. Beim Management-Client bestätigt ein erfolgreicher mTLS-Heartbeat die Generation. Der alte Leaf hat eine kurze Überlappung. Wenn Test, CA oder Lease ausfallen, sperrt der Scheduler das Ziel. Bei einer erneuten Registrierung werden alte Zertifikate widerrufen, Node-Epoch und dienstgebundene Zugangsdaten gewechselt und Provider wieder auf Prüfung gesetzt.

Für einen KEK-Wechsel beide Schlüssel im Ring mounten, den neuen als `current` markieren und den folgenden Befehl ausführen. Er verschlüsselt in transaktionalen Blöcken unter dem neuen Schlüssel. Vor Entfernen eines Schlüssels prüfen, welche Backups ihn noch benötigen.

```sh
pnpm --filter @ai-harness/backend security:operator rewrap
```

| Sicherung | Wiederherstellung |
| --- | --- |
| PostgreSQL inklusive Vault-Envelope, Grants, Audit, IDs, Jobs, Claims, Sessions und Agent-Receipts | Konsistente Sicherung vor der Umschaltung. In einer isolierten Datenbank mit den zugehörigen Images probeweise wiederherstellen. |
| KEK-Keyring und Signaturschlüssel | Separat und zugriffsgeschützt versionieren. Ohne passenden KEK bleibt das betroffene Credential gesperrt. |
| Private Issuer-Daten, Trust-Bundles, Enrollment- und Gateway-DNS | Unabhängig von der Harness-Datenbank wiederherstellen und die Ketten neu verifizieren. |
| Artefaktvolume, lokale Node-Ledger und Agent-Laufzeitstatus | Mit DB-Snapshot abgleichen. Nur lokale Wiederherstellung von Node-Schlüsseln. Bei Neuinstallation erneut registrieren. Unbekannte Aufträge beim ursprünglichen Provider abgleichen. |

Für den Umzug mit einem nachweislich aktuellen Stand API und Worker anhalten, den jüngsten gemeinsamen Sicherungspunkt bestätigen und erst nach externem Abgleich der Widerrufe starten. Einen älteren oder unklaren Snapshot immer isoliert halten. Erzeuge im unabhängigen Betreibermount eine neue Fence-UUID für dieselbe Installation. Bei dieser Abweichung bleiben verwaltete Quellen gesperrt. Nutze anschließend mit gestoppten Workloads und gesperrtem Legacy-Egress den expliziten Operatorbefehl. Er sperrt restaurierte Zugänge und Grants, widerruft Sessions und hält unbekannte GPU-Claims zur Prüfung fest.

```sh
pnpm --filter @ai-harness/backend security:operator reconcile-restore
```

Danach Nodes einzeln neu registrieren, Host- und Providerzustand prüfen, Claims im Compute-Abgleich freigeben, App-Credentials neu ausgeben lassen und die Dienste schrittweise aktivieren. Keine Queue aus einem Backup ungeprüft erneut ausführen. Der Fence muss vor dem ersten Start der restaurierten Datenbank gesetzt werden. Die Datei ist Teil des unabhängigen Betreiber-Recovery-Prozesses.

## Lokale und betriebliche Abnahme

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
kustomize build infrastructure/kubernetes-security
python3 -m unittest discover -s apps/node-enrollment -v
```

Für DB- und TLS-Integrationstests `TEST_DATABASE_URL` auf eine migrierte, isolierte Testdatenbank setzen. Der Node-Test kann mit `TEST_CADDY` zusätzlich die generierte Proxy-Konfiguration gegen die installierte Caddy-Version validieren.

Vor produktiver Freigabe zwei echte, getrennte Nodes gegen ein frisches Testcluster abnehmen. Dazu zählen kubernetesinterne DNS- und Pod-Wechsel, nftables und Bubblewrap unter den tatsächlichen Service-UIDs, unabhängige automatische Zertifikatserneuerungen, agentgebundene Callbacks, A → B mit getrennten Claims, Speech/Render/Vision/Embedding, Drain bei Netzverlust und Restore mit nachweisbarer Widerrufshistorie. CP-, DS- und TC-Partnerabnahmen bleiben getrennte Gates. [Abnahme-Issue #52](https://github.com/SchreinereiWiest/AI-Harness/issues/52)

Die optionale App-Compute-Komponente ist im Security-Overlay enthalten. Entferne den Eintrag `../kubernetes/app-compute` aus dessen Betreiberkopie, wenn der private App-Compute-Listener in der Umgebung nicht benötigt wird. Die CA des Listeners autorisiert zusammen mit dem registrierten Fingerprint und dem App-Compute-Grant. Ein Zertifikat der Domain allein reicht für Datei- und Auftragszugriffe nicht aus.
