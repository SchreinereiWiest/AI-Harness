# AI-Harness Deployment Book

## 1. Gesamtarchitektur

Kubernetes betreibt Harness-API, Worker, PostgreSQL, Frontend, die privaten Listener und die internen Traefik-Routen. Die Anwendungen behalten ihre Daten und fachlichen Freigaben. NixOS stellt lokale Rechenprovider und isolierte Agent-Runtimes bereit. Der Harness entscheidet über Agentenzuweisung und M2 reserviert GPU-Ressourcen. Die Wire-Profile stehen im [M5-Vertrag](integration-contract-v1.md).

## 2. Voraussetzungen

Benötigt werden eine PostgreSQL-Datenbank mit separatem Migrationszugang, konfigurierte private DNS-Zonen und eine PKI mit klar getrennten Zertifikatsprofilen. Für GPU-Arbeit werden die vorgesehenen NixOS-Module sowie tatsächliche Modell- und Telemetrieprovider benötigt. Vor der Eröffnung eines Netzzugangs die Service-SANs, DNS-Auflösung und NetworkPolicies am vorgesehenen DNS-Namen prüfen.

## 3. Erstinstallation

1. Neue Release-Images im vorgesehenen Staging deployen und alle additiven DB-Migrationen über `pnpm db:deploy` oder den Deployment-Migrationsjob einspielen.
2. Installations-ID, Restore-Fence, Netzpolicy und Keyring bereitstellen. Mit `node dist/src/modules/security/operator.js initialize` den Installationsdatensatz anlegen.
3. API und Worker mit denselben Dateien starten. Im Security Center Verfügbarkeit, vorhandenen Source-Modus und administrative Anmeldung prüfen.
4. Eine neue Installation kann die App- und Compute-Registry nach Prüfung im Security Center aktivieren. Bei Bestandsbetrieb die Import- und Umschaltfolge in Abschnitt 21 befolgen.

## 4. PostgreSQL und Vault

Der Betreiber hält den KEK-Schlüsselring samt alter Versionen außerhalb von PostgreSQL. `installation.json` enthält `id` und `fence`, `keyring.json` enthält `current` und die Zuordnung `keys`. API und Worker benötigen einen gemeinsamen, geschützten Mount. Der Vault speichert TLS- und Delegationsschlüssel sowie empfangene Bearer verschlüsselt. Bei eingehendem App Compute werden Token-Prüfwerte gespeichert. Während der befristeten Zustellung liegt zusätzlich ein verschlüsselter Zustellwert vor. Das Security Center zeigt Versions-, Gültigkeits- und Nutzungsmetadaten.

## 5. PKI und Vertrauensgrenzen

| Zweck | Zulässige Identität |
| --- | --- |
| Node Management | ClientAuth, `<compute-id>.<identityDomain>` |
| Node-Provider | ServerAuth und registrierter Node-DNS-SAN |
| Hermes Callback-Relay | Eigener Gateway-Client-SAN; separater Relay-Server für 127.0.0.1 |
| CP Client | ClientAuth und `urn:cp-pairing:harness:<Dienst-ID>` |
| Trading Client | ClientAuth und `urn:harness:instance:<Dienst-ID>` |
| Design-Fachclient | Dedizierter Design-Issuer, ClientAuth und `urn:mds:service:<Remote-Dienst-ID>` |
| Design-Compute-Client | Harness-Issuer, ClientAuth und `urn:harness:app-compute:<Harness-Dienst-ID>` |
| Enrollment-, Agent- und App-Compute-Server | ServerAuth und interner Listener-DNS, jeweils über den passenden Betriebs-Issuer |

Die [OpenBao-Grundlage](https://github.com/Y0ngg4n/kubernetes/tree/main/clusters/yggdrasil/wiest/ai-harness/pki-foundation) benötigt eine unabhängige Server-TLS-CA. Initialisiere und entsiegle OpenBao im genehmigten Betreiberverfahren. Nutze getrennte Intermediate-Mounts `harness-intermediate` und `design-client-intermediate` mit intern erzeugten Schlüsseln und einem vertrauenswürdigen Root. Die Root-Signatur wird außerhalb der Anwendung ausgeführt. Vor der Integration die Kette und Rollen mit Test-CSRs verifizieren. [OpenBao Raft](https://openbao.org/docs/platform/k8s/helm/examples/ha-with-raft/) · [PKI-API](https://openbao.org/api-docs/secret/pki/)

Mit `bash infrastructure/kubernetes-security/configure-issuer-roles.sh` lassen sich die Rollen nach Anlage der Intermediates konfigurieren. Der Harness-API-Prozess erhält nur [seine Signing-Policy](../infrastructure/kubernetes-security/issuer-policy.hcl), die Design Suite nur [ihren separaten Pfad](../infrastructure/kubernetes-security/design-issuer-policy.hcl). Die Betreiberidentität für Verwaltungsbefehle wird getrennt gehalten. Verwende einen extern erneuerten Token am konfigurierten Dateipfad. Für `NODE_SERVER` müssen die erlaubten Node-DNS-Namen zum verwendeten PKI-Namensraum passen.

Mit `bash infrastructure/kubernetes-security/test-issuer-roles.sh` lassen sich die Rollen gegen einen temporären OpenBao-Container mit Test-CAs prüfen. Der Test benötigt Docker, OpenSSL, `jq` und `rg`. Die Relay-Rolle verwendet die CIDR-Beschränkung der getesteten OpenBao-Version. [OpenBao-PKI-Rollen](https://openbao.org/api-docs/secret/pki/)

## 6. Kubernetes und private Routen

| Port | Rolle |
| --- | --- |
| 5443 am Harness-Backend | Agent Gateway, bestehender Traefik-TLS-Passthrough auf 9443 |
| 5444 am Harness-Backend | App Compute, ClusterIP und mTLS aus der Design Suite |
| 5445 am Harness-Backend | Node-Enrollment, über privaten Gateway-Passthrough bzw. Management-Netz |

Flux erhält die bestehenden Produktivpfade. Die Yggdrasil-Komponenten `m5-private` und `gateway/harness-enrollment` nach Bereitstellung von TLS, Secrets, Images und DB freigeben. Der optionale Enrollment-SNI verwendet den stabilen privaten Traefik-Endpunkt. Services und Policies wählen Pods anhand von Namespaces und Labels.

Einmalig benötigt werden Datenbank- und Registry-Zugang, Keyring, Installation/Fence, Zones, Issuer-Policy und Signing-Token, Server-Trustbundles und ggf. Signierschlüssel für Node-Konfigurationen und Manifeste. Die Design-Fachseite benötigt außerdem ein gebootstrapptes Harness-Clientleaf mit Private Key und die Gegenstelle dessen freigegebenen Fingerprint. App-Compute benötigt das vertrauenswürdige Suite-Bootstrap-Leaf. Die privaten TLS-Serverblätter werden vom vorgesehenen Issuer bereitgestellt. Per App oder Node ausgestellte operative Tokens, Schlüssel und Zertifikate verwaltet anschließend der jeweilige Lifecycle.

## 7. Neue Compute-Node installieren

Die Host-Flake importiert die generischen Harness-NixOS-Module. Installiere nur die vorgesehenen Provider und GPU-Treiber. Hinterlege die Enrollment-Server-CA und den öffentlichen Sollkonfigurationsschlüssel im geschützten Hostpfad. Konfiguriere einen individuellen DNS-Namen, erreichbare Control-Plane-Netze und die tatsächlich benötigten Provider. Die Beispiele enthalten ein Runtime- und ein Compute-Profil. [NixOS-Beispiele](../infrastructure/nixos/examples/enrolled-hosts.nix)

## 8. Neue Compute-Node registrieren

Im Security Center eine `NODE`-Identität für DNS-Zone und Name speichern, anschließend einen kurzlebigen Einmalcode erzeugen. Der Client fragt ihn interaktiv ab. Der Managementdienst verwendet denselben persistenten State wie der Enrollment-Aufruf.

```sh
sudo -u harness-node harness-node --origin https://enrollment.example.invalid:9443 \
  --ca /etc/harness/enrollment-ca.pem \
  --desired-key /etc/harness/control-plane-public.pem --exchange EXCHANGE_UUID init
sudo -u harness-node harness-node status
```

Heartbeat und Hardware im Panel prüfen, Node und Provider testen und gezielt freigeben. Danach in Compute übernehmen und Modell- sowie Ressourcenfreigaben einrichten. Ein gewöhnlicher Neustart verwendet die vorhandenen lokalen Schlüssel und Leases.

## 9. Native Hermes-Runtime bereitstellen

Hermes läuft als isolierter nativer Prozess unter dem systemd-Node-Adapter. Bubblewrap, Unix-Socket, separater Relay, nftables und Deployment-Run-Lock gehören zur Abnahme. Für den Pool `AGENT_RUNTIME_POOL=1` und Manifest-Schlüssel auf API und Worker setzen. Der Adapter erhält den öffentlichen Schlüssel. Die freigegebenen lokalen Tools können als feste Obergrenze oder mit `signedApplicationTools` aus dem signierten Katalog bekannter Tools zugelassen werden. Der Gateway prüft jeden fachlichen Tool-Aufruf erneut.

## 10. Native Speech Bridge

Die bestehende Speech Bridge über das NixOS-Modul und den registrierten `COMPUTE_SPEECH`-Provider einrichten. Prüfe STT und TTS über Wyoming sowie API- und Proxy-Zugangsgrenzen. Update und Rotation über die vorgesehenen systemd- und Credentialpfade ausführen.

## 11. Carpenters verbinden

`APP_CP` mit Mandanten-UUID, privater HTTPS-Adresse und mTLS im Panel anlegen. Server-CA als `CA_TRUST` speichern. In CP die angezeigte Harness-Dienst-ID als Instanz, delegierten Modus und die gewünschten Fachscopes wählen. Einladungscode, Challenge und Audience im Harness einlösen. In CP den tatsächlich beobachteten Leaf-Fingerprint bestätigen, im Harness fortsetzen und nach Verifikation in CP aktivieren. Den Fachtest abschließen, den Dienst freigeben und erst dann Benutzer- und Ressourcen-Grants vergeben. [CP-Pairing](https://github.com/SchreinereiWiest/CarpentersProduction/blob/Master/docs/backend/pairing.md)

## 12. Design Suite verbinden

Für den Fachweg `APP_DESIGN`, Server-CA, Tenant, mTLS, Projekt-IDs und technisches Prüf-Subject setzen. In der Suite den Harness-Peer prüfen und ein CP-Mitglied für das Subject bestätigen. Für Neuanbindungen einen dedizierten Dienstaccount verwenden. Das Pairing fortsetzen, den Fachtest durchführen und die geplanten Operationen je Run freigeben.

Für den Compute-Weg die Suite an `https://<app-compute-dns>:5444` mit fester Audience, Server-CA und Suite-Bootstrap-Leaf binden. Die Suite prüft weiterhin CP-Mitgliedschaft, Lizenz und Projekt-ACL. Im Harness den Antrags-Fingerprint vergleichen, Job-Owner und lokale Provider auswählen und das Pairing genehmigen. Nach Bestätigung über `/capabilities` stehen die gebundenen Artefakt- und Jobpfade bereit.

Der direkte CP-Membership-Resolver verwendet die eigene Audience und nur `identity.membership.verify`. Er bleibt von beiden Harness-Kopplungen unabhängig. Der CP-Server unterstützt für diese Verbindung denselben geplanten Credential-Wechsel. Die Suite liest derzeit die geschützten TLS-/Bearer-Dateien je Anfrage. Der Betreiber oder ein dafür autorisierter Pairing-Client übernimmt den gemeinsamen atomaren Dateisatz und bestätigt die Rotation in CP. [Suite-Pairing](https://github.com/SchreinereiWiest/MoebelDesignSuite/blob/main/docs/harness-pairing.md)

## 13. TradingCockpit verbinden

`APP_TRADING` mit mTLS, Tenant und privater CA anlegen. Einladung, Kopplungs-ID, Konto-ID und Audience aus dem Cockpit übernehmen. Nach Challenge die erlaubten Scopes im Cockpit genehmigen. Im Harness abschließen, den Dienst nach dem Verbindungstest im Cockpit aktivieren und im Harness testen und freigeben. Den Konto-Grant des Users auf die freigegebene externe Konto-ID setzen. Das Profil `trading` erst nach dieser Prüfung aktivieren. Referenzkurse bleiben als manuell erfasst, veraltet oder nicht verfügbar gekennzeichnet. [TradingCockpit-Vertrag](https://github.com/M47kus/TradingCockpit/blob/main/docs/SERVICE_API.md)

## 14. Generischen Dienst oder Home Assistant einrichten

Einen `APP_GENERIC`-/`APP_HOME`-Dienst in einer freigegebenen Zone speichern, manuellen Bearer im Panel eingeben und den Verbindungstest ausführen. Generische Dienste verwenden einen fest konfigurierten Statuspfad plus JSON-Status. Home Assistant verwendet den eigenen REST-Vertrag, Entity-Allowlist und die expliziten Daten- und Aktionsgrenzen. Beim manuellen Tokenwechsel den neuen Wert im Ziel ausstellen, neu im Vault hinterlegen und vor Freigabe prüfen. Bei Providern ohne Rotation bleibt die Ausgabe ein Betreiberprozess.

## 15. Agent-Profile und Tools

Unter **Administration → Profile** verfügbare Profile, Systemprompts und Modellreferenzen versionieren. Firma, Design, Trading und Home verwenden fachlich passende Integrationstypen. Automatische Auswahl verwendet nur effektiv angebotene Profile. Ein von mehreren Profilen passendes Anliegen erfordert eine Auswahl. Der Operator setzt Modell-, Laufzeit- und Toolbudget im Agent-Runtime-Profil. Nutzer- und Ressourcen-Grants werden für jede Integration separat erteilt.

## 16. Modell- und GPU-Routing

In Compute die Inventare und freigegebenen Modell-Digests mit tatsächlicher Telemetrie abgleichen. Je Node Kontext, VRAM-Schätzung, Reserve, Slots, Toolfähigkeit und Residency konfigurieren. `modelRouting:"AUTO"` wählt geeignete Nodes mit gleicher Modellidentität. `modelRouting:"MANUAL"` bindet eine feste Node. `modelZones` oder explizit gewählte Profilmodelle begrenzen verfügbare Nodes. M2 verwaltet GPU-Reservierungen, BOUNDED_TTL, Modellwechsel, Abbruch, Wait und Ressourcenfreigabe. Hermes greift auf Modelle über den Relay und den Gateway zu.

## 17. Updates

Vor Änderungen an Runtime und Trust getrennte Änderungsfenster wählen. Die reguläre Nix-Flake-Lock-Verwaltung bleibt maßgeblich. Den getesteten Harness-Release in API und Worker gemeinsam übernehmen. Für die Node das bestehende Remote-Build-Verfahren und den Run-Lock verwenden.

```sh
nix flake update ai-harness
deploy --remote-build .#Nixos-KuenstlicheDummheit
```

Die Befehle gehören in ein freigegebenes Betreiberfenster.

## 18. Credential-Rotation

CP und Trading speichern das neue Paar vor Remote-Bestätigung im Vault. Bei Recovery werden der aktuelle und der gestufte Zustand mit dem Provider abgeglichen. Design verwendet den CSR-Exchange mit der aktuellen Generation. App Compute aktiviert den Ersatz beim ersten verifizierten Capability-Abruf. Die Node erneuert ihre lokalen Leafs mit persistentem Management-State. Die Integrations- und Aussteller-Audits auf Abschluss, Laufzeit und korrekte Übergangsfristen prüfen. Die KEK-Rotation verwendet mehrere Schlüsselversionen und den Harness-Operator `rewrap`.

Ein im Harness bestätigter Widerruf sperrt den Dienst lokal und versucht bei aktiven CP-, Design- und Trading-Kopplungen zusätzlich den authentisierten Widerruf der Kopplung am Ziel. Steht im Audit `APP_PROVIDER_REVOCATION_UNCONFIRMED`, muss der Betreiber den Dienst in der Zielanwendung prüfen und dort bei Bedarf widerrufen.

## 19. Backup und Restore

PostgreSQL, KEK-Versionen, Authentisierungs- und Signierschlüssel, Issuer-Daten, Artefakte und Node-Ledger separat und konsistent sichern. Eine VM oder Node-Kopie erhält eine andere Identität. Vor Wiederaufnahme eines älteren Snapshots eine externe neue Fence für dieselbe Installation setzen und mit abgeschalteten Listenern `security:operator reconcile-restore` ausführen. Remote-Widerrufe in den Anwendungen und aktuelle GPU-/Runtime-Leases separat abgleichen.

## 20. Fehlerdiagnose

Erst Revision, Reason-Code, Audit und Request-ID verwenden. Danach DNS- und Policyzone, TLS-Hostname, Leaf- und Issuer-Fingerprint, Ablauf, Scope, Tenant und Freigabe vergleichen. Bei Pending zuerst die Partnerfreigabe prüfen. Bei verlorener Rotation nur den Provider-spezifischen Recovery-Pfad aus dem Vertragsdokument verwenden. Bei abgewiesenem GPU-Modell Inventar, exakten Digest, Telemetrie und laufende Reservierungen kontrollieren.

## 21. Migration von KuenstlicheDummheit

Die vorhandene Compute-UUID lautet `2bd4d896-5a31-459c-bc26-71cb791c4b0b`, Host `10.12.153.30`, RTX 3070 Ti mit 8 GiB. Inventar 11435, Telemetrie 9836, Inferenz 8443, Hermes 8643, Speech 18445 und Traefik-Callback 9443 in den Paralleltest einbeziehen. Den Digest und 65.536 Kontexttokens für `qwen3.5:4b-hermes` mit dem vorhandenen Ressourcenprofil verifizieren.

Die bestehende Compute-ID bei der Security-Registrierung auswählen. Managementidentität, TLS und neue Provider parallel bereitstellen. Vor Umschaltung neue Dispatches aussetzen und alte Claims abarbeiten. Schichtweise in Compute übernehmen, M1–M4 auf der vorhandenen ID testen und danach beim genehmigten Termin überflüssige Referenzen auslaufen lassen.

## 22. Rollback

Listener oder Integrationen pausieren. Die frühere freigegebene NixOS-Generation zurückschalten und die vorherigen Provider-Endpunkte wieder prüfen. Kubernetes-Basis ohne neue Komponenten und mit dem bekannten kompatiblen Image rendern. Additive DB-Spalten bei einem Anwendungsrollback belassen. Alte widerrufene Credentials nicht aus einem Snapshot reaktivieren. Beide Seiten der Kopplung prüfen, bevor neuer Traffic zugelassen wird.

## 23. Sicherheitsabnahme

Akzeptanz umfasst echte TLS-Listener, PostgreSQL, Scope-/Mandantentests und Abbruch-/Rotations-Recovery. Im vorgesehenen Cluster zusätzlich Flux-Rollout, Traefik-Pod-Neustart, Kubernetes-Pod-Neustart, nftables-Reload, NixOS-Neustart, Generationenrollback, Speech und native Hermes-Runs mit tatsächlichen GPUs prüfen. Die lokal ausgeführten und noch offenen Prüfungen stehen im [Abschlussbericht](m5-abschlussbericht.md).

Der Harness-Compute-Contract-Test kann den Produktions-Transport der Suite laden. `MDS_CHECKOUT` verweist auf den lokalen Suite-Checkout mit installierten Backend-Abhängigkeiten. `TEST_DATABASE_URL` verweist auf die migrierte synthetische Harness-Datenbank. Für diesen Test muss Loopback-Port 5444 frei sein. Aus dem Harness-Root läuft der Test mit `pnpm --filter @ai-harness/backend exec tsx --test test/provider-contracts.test.ts`.
