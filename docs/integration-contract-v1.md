# M5-Integrationsvertrag 1.0.0

Diese Spezifikation und das [Profilmanifest](../contracts/m5/v1/manifest.json) werden im Harness versioniert. Die [Testvektoren](../contracts/m5/v1/fixtures.json) enthalten kanonische Eingaben und Soll-Prüfwerte. Die Provider behalten ihre Wire-Version und ihren fachlichen Vertrag. Der Harness wählt den Adapter explizit anhand des Diensttyps. Ein neuer unbekannter Major-Vertrag, ein unbekannter Tool-Aufruf oder eine fehlende Capability sperrt den betreffenden Pfad. Additive Operationen werden erst nach ausdrücklicher Freigabe und Implementierung des Adapters angeboten.

## Zuständigkeiten und Grenzen

Der Harness verantwortet Registry, Ausführung, Scheduling, förmliche Run- und Toolfreigaben, Credential-Verwaltung und technische Audits. Die Anwendungen prüfen Lizenz, Mandant, Konto, Projekt, Rollen und die fachliche Operation nochmals am Ziel. Prompts beeinflussen die Antwort, während die Autorisierung im Gateway und im Zielservice ausgeführt wird. Ein Tool benötigt einen erlaubten lokalen Agenten, einen aktiven Connector, seinen eigenen Scope, einen Benutzer- und Ressourcen-Grant sowie die konkrete Run-Freigabe. Daten aus den hier beschriebenen Fach- und Compute-APIs laufen über den lokalen Providerpfad.

| Profil | Wire-Version | Routenzugriff | Quelle für vollständige Provider-Schemas |
| --- | --- | --- | --- |
| Carpenters | Zeichenfolge `"1"`, Policy 3 für Fachoperationen | CP privates HTTPS/mTLS | [Pairing OpenAPI](https://github.com/SchreinereiWiest/CarpentersProduction/blob/Master/docs/backend/pairing.openapi.json), [Fach-API](https://github.com/SchreinereiWiest/CarpentersProduction/blob/Master/docs/backend/integration-api.md) |
| Design Suite | Pairing-Zahl `1`, Fachversion `"1.0"`, Policy 1 | Design privates HTTPS/mTLS | [Fach-API OpenAPI](https://github.com/SchreinereiWiest/MoebelDesignSuite/blob/main/docs/integration-api.openapi.json) |
| Design Compute | Zahl `1`, `artifactGrants: 1` | Harness App Compute | [Suite-Clientvertrag](https://github.com/SchreinereiWiest/MoebelDesignSuite/blob/main/docs/harness-pairing.md) |
| TradingCockpit | Zeichenfolge `"1"`, Policy 1 | TC privates HTTPS/mTLS | [Service API](https://github.com/M47kus/TradingCockpit/blob/main/docs/SERVICE_API.md) |
| Generic/Home Assistant | Readiness bzw. Provider-REST | HTTPS mit manuell hinterlegtem Bearer, optional mTLS | `GET` auf freigegebenem Statuspfad bzw. HA `/api/` |
| Node | Zahl `1` | Privates Enrollment, danach mTLS | [Enrollment-Implementierung](../apps/backend/src/modules/enrollment/router.ts) |
| Agent | Signiertes Manifest 2 | Privates Agent Gateway | [Gateway](../apps/backend/src/modules/agents/gateway.ts), [Manifest](../apps/backend/src/modules/agents/config.ts) |

## Gemeinsame Kodierung und Transport

JSON wird als UTF-8 übertragen. SHA-256-Fingerprints sind durchgehend 64 Kleinbuchstaben/Hexziffern ohne Trennzeichen. Für Zertifikate werden die DER-Bytes des Leaf verwendet, für Schlüssel DER-SPKI. Ein Body-Hash erfasst die übertragenen Bytes. Bei GET ohne Body ist die gehashte Bytefolge leer. Kompakte JWS bestehen aus drei Base64url-Segmenten ohne Padding und EdDSA verwendet Ed25519.

Alle App-Listener verwenden private HTTPS-Ursprünge. TLS endet am Dienst. Der aufrufende Harness prüft die konfigurierte Server-CA und den Servernamen sowie die komplette DNS-Auflösung gegen die registrierte Zone. Er verbindet sich mit einer geprüften Adresse. Browser-Sitzungen, unbestätigte Actor-Header und Zertifikats-Header vom Proxy verleihen keine Rechte. Pro Verbindung verwendet der Client eine dedizierte Identität und ein an diese Generation gebundenes Credential. mTLS darf nur über TLS-Passthrough vermittelt werden.

Der Harness-Vault verschlüsselt Credential-Werte mit AES-GCM und bindet sie an Installation, Service, Mandant, Credential-Typ, ID, Revision, Ablauf und KEK-ID. Die Admin-API liefert Metadaten. Pairing-Proof, Delegation, TLS und signierte Agent-Manifeste haben getrennte Zwecke und nach Profil getrennte Schlüssel. Die Issuer-Tokens erlauben ausschließlich die vorgesehenen Rollen.

## Carpenters Production

`GET /api/pairing/v1/discovery` liefert `{version:"1",profile:"cp-online-enrollment-v1",target:"harness",instanceId,purpose:"carpenters-service-api",audience,tlsClientIssuer:"external",status:"available"}`. Die Harness-Dienst-ID entspricht der CP-Instanz-UUID. Clientleaf mit ClientAuth und genau einem URI-SAN `urn:cp-pairing:harness:{id}`. Die CP-Einladung enthält `cpp1.{tenant}.{pairing}.{secret}`, eine separate Challenge und die Audience. Der Harness vergleicht den Mandanten aus der Einladung mit dem gespeicherten Mandanten und die Audience mit Discovery.

Die folgenden Aktionen sind POST unter `/api/pairing/v1/pairings/{tenant}/{pairing}/{operation}`, jeweils JSON bis 4 KiB plus `X-CP-Pairing-Proof`.

| Aktion | Body | Ergebnis und Übergang |
| --- | --- | --- |
| `claim` | `{code,challenge,proofKey,delegationKey}`, zwei unterschiedliche Ed25519-SPKI-PEMs | 202 mit `{version,pairingId,status:"claimed",revision}`, Code atomar verbraucht |
| `status` | `{}` | 200 mit Version, Pairing-ID, Status und Revision, mit aktivem Token zusätzlich öffentlicher Credential-Receipt |
| `exchange` | `{}`, ohne Bearer | 201 nach CP-Adminfreigabe, Receipt `provisioned` mit `secret` |
| `reissue` | `{}`, ohne Bearer | 201, solange `provisioned`, ersetzt einen vor Bestätigung verlorenen Token |
| `verify` | `{}`, Bearer für das präsentierte Leaf | 200 mit Receipt und `verifiedAt`, CP-Admin aktiviert danach die Erstkopplung |
| `rotate` | `{revision,expiresInDays,overlapMinutes,fingerprint}`, aktueller Bearer | 201 mit Receipt `rotation-pending` und `verifyBy`, nach `verify` mit neuem Leaf bleibt die Vorgängergeneration höchstens 15 Minuten gültig |
| `recover` | `{revision}`, aktueller Bearer | 200 mit Receipt der aktuellen Generation, verwirft eine unbestätigte Rotation |
| `revoke` | `{}`, aktueller Bearer | 200 mit Version, Pairing-ID, Status `revoked` und Revision. Alle Generationen der eigenen Kopplung sind gesperrt. |

Receipt-Felder sind `version,policyVersion,pairingId,tenantId,instanceId,target,audience,serviceId,issuer,serviceGrantVersion,tokenId,tokenGrantVersion,expiresAt,status,revision,scopes,paths`. Nur Issuance liefert den `cp1.{tenant}.{tokenId}.{secret}`-Wert.

Der Proof-Header ist `{alg:"EdDSA",typ:"cp-pairing+jwt",kid}`. Die Claims sind `version,tenant,pairing,instance,aud,operation,bodyHash,fingerprint,iat,exp,jti`. CP akzeptiert höchstens 45 Sekunden und verbraucht die JTI atomar. `X-CP-Delegation` im Fachpfad bindet zusätzlich Issuer, Subject, Dienst- und Token-ID, Run, Step, Operation, die aktuellen beiden Grantversionen, Policyversion und Gültigkeit an dieselben übertragenen Bytes.

CP stellt die fachlichen Scopes aus. Im Harness werden sie beim Test über `GET /api/service/v1/capabilities` und bei der Toolzulassung verwendet. Kritische Schreibvorgänge bleiben an CP-Entwurf, Revision, exakten Argument-Fingerprint und eine getrennte menschliche Freigabe gebunden. Der Membership-Resolver für die Suite bleibt ein eigener Maschinenzugang mit `URI:urn:cp-pairing:design-suite:{id}`, eigener Audience und Scope `identity.membership.verify`. Er verwendet `POST /api/identity/v1/membership` mit `{tenantId,userId}`, mTLS, Bearer, frischer `X-CP-Request-Nonce` und `X-CP-Request-Time` in UTC-Sekunden. Erfolgreich sind ausschließlich übereinstimmende IDs, aktuelle Rolle und Policyversion 1.

## Design Suite als Fachdienst

Prefix `/api/service/v1/pairing`. Der erste TLS-Client ist der einmalig pro Installation freigegebene Harness-Bootstrap-Fingerprint. Die Suite stellt über einen dedizierten Client-Issuer ein sieben Tage gültiges Leaf mit ClientAuth und `URI:urn:mds:service:{remoteServiceId}` aus. Bei externer Ausstellung bleibt der Intermediate-Key in der PKI. Der durch Vertrauensgrenzen getrennte App-Compute-Client der Suite verwendet ein anderes Zertifikat.

- `GET /discovery` → `{version:1,audience,purpose:"design-service-api",status:"READY"}`.
- `POST /begin` mit `version,tenantId,peer,audience,purpose,codeHash,csr,scopes,projectIds,delegationKey` → `{version,exchangeId,pairingId,nonce,fingerprint,expiresAt}`. Der CSR ist Ed25519. Der Code entsteht auf dem Harness. Die Suite genehmigt den erkennbaren Peer, Fingerprint, die Projekte, Scopes und das CP-Subject.
- `POST /exchange` mit `version,exchangeId,code,proof,delegationProof` → zunächst `{version:1,status:"PENDING"}`, nach Freigabe `{version:1,status:"READY",pairingId,serviceId,tokenId,generation,scopes,token,certificate,expiresAt,serviceGrantVersion,tokenGrantVersion,policyVersion}`.
- Rotation verwendet dieselben Pfade mit dem aktuellen Leaf und Bearer. Der Harness speichert neue TLS- und Bearer-Werte in einer DB-Transaktion. Die Suite lässt die vorherige Generation für höchstens 15 Minuten zu.

`POST /revoke` mit `{}`, dem neuesten Bearer und dem dazugehörigen TLS-Leaf sperrt die eigene Kopplung. Der Dienst liefert `{version:1,status:"REVOKED"}`.

Die beiden Nachweise signieren das kompakte JSON-Array `["harness-pairing/v1",purpose,peer,audience,tenantId,pairingId,exchangeId,nonce,fingerprint,expiresAt,codeHash,sort(scopes),sort(projectIds),delegationKey]` als UTF-8. Die Signaturen sind Base64url-Inhalte ohne Padding. Fachaufrufe verwenden den Token und `X-MDS-Delegation`. Die Claims entsprechen dem in der Suite veröffentlichten Schema mit `typ:"mds-delegation+jwt"`, Policy 1 und frischer JTI.

| Fachoperation | Methode und Pfad unter `/api/service/v1` | Wesentliche Bindung |
| --- | --- | --- |
| Capability-Discovery | GET `/capabilities` | Gibt Methodennamen, Pfade, Scopes und Datenklasse für das geprüfte Subject aus |
| Verbindungstest | POST `/connection/verify`, `{}` | Technisches Subject mit bestätigter CP-Mitgliedschaft |
| Bildmetadaten | POST `/library/images`, `{projectId,after?,imageId?}` | Projekt, Bildrevision und CP-ACL |
| Bibliothekssuche | POST `/library/search`, `{projectId,query,after?}` | Titel, kuratierte Tags und Aliasnamen in zugelassenen Projekten |
| Tag-Entwurf | POST `/drafts/tags`, `{projectId,imageId,assetRevision,contentHash,tagIds}` | Freigabe für konkrete Argumente und fachliche Projektverwaltung |
| Importentwurf | POST `/drafts/import`, `{projectId,items:[{name,contentHash,byteSize,mimeType}]}` | Freigabe für konkrete Argumente, tatsächlicher Import im Suite-Workflow |

## Design Suite als Compute-Client

Prefix `/api/app-compute/v1`. Discovery liefert numerische Version `1`, feste Audience, `purpose:"design-library-compute"`, `artifactGrants:1` und die zwei unterstützten Scopes. Die Suite eröffnet das Pairing mit einem extern ausgestellten Bootstrap-Leaf `urn:harness:app-compute-bootstrap:{tenant}`. Antwortausgaben gelten nur für den vorherigen TLS-Peer und Schlüsselbesitz. Der Harness-Admin prüft den beobachteten Fingerprint, Projekt, Actor, Tenant und Modell-/Providerbindung im Security Center.

| Methode und Pfad | Eingabe und Antwort |
| --- | --- |
| GET `/pairing/discovery` | Bootstrap oder aktive Generation, oben beschriebenes Discovery-Objekt |
| POST `/pairing/begin` | Design-Begin-Felder mit `purpose:"design-library-compute"`, genau einem Projekt, `subject` als CP-Actor-UUID und `previousPairingId` bzw. `null`. Kein Delegationsschlüssel in diesem Request. Antwort wie Design-Challenge. |
| POST `/pairing/exchange` | `{version:1,exchangeId,code,proof}`. An die Transcript-Liste werden `subject,previousPairingId` angehängt. Antwort `PENDING` oder `READY` mit `pairingId,serviceId,generation,token,certificate,expiresAt,scopes`. |
| GET `/capabilities` | `{version:1,dataPolicy:"LOCAL_ONLY",available,pending}`, beim ersten autorisierten Abruf bestätigt der Dienst die neue Generation. |
| POST `/pairing/revoke` | `{version:1,pairingId}` mit gebundener Identität. `{version:1,status:"REVOKED"}`, sperrt Zugriff und schließt offene Freigaben. |

Das operative Leaf hat ClientAuth und genau `URI:urn:harness:app-compute:{serviceId}`. Die API gibt den Token nur für dieselbe noch unbestätigte Austauschgeneration nochmals aus, wenn Code, CSR-Proof und der ursprüngliche TLS-Peer erneut übereinstimmen. Bei Bestätigung wird die Zustellkopie im Vault entfernt. Die vorherige Generation bleibt bis zu 15 Minuten gültig. Rechnerische Aufträge verwenden dieselbe freigegebene Dienst-, Owner- und Modellidentität über eine Rotation.

| Methode und Pfad | Eingabe und Antwort |
| --- | --- |
| PUT `/artifact-grants/{id}` | `version,id,audience,clientId,tenant,subject,project,assetId,assetRevision,assetHash,purpose,sha256,mimeType,bytes,dataPolicy,expiresAt`. `id` ist die Run-ID, `bytes` die exakte Länge bis 4 MiB. `mimeType:"image/png"`, `dataPolicy:"LOCAL_ONLY"`. |
| GET `/artifact-grants/{id}` | `{version:1,id,bindingHash,expiresAt,jobId}`, mit `jobId:null` vor Submit. PUT liefert dasselbe Receipt ohne `jobId`. |
| PUT `/assets/{id}` | Normalisiertes PNG und `X-Content-Sha256` gemäß Grant. 201 mit `{id,revision:1,sha256,dataPolicy:"LOCAL_ONLY"}`. |
| POST `/jobs` | `{contract,purpose,tenant,project,subject,item,image}` für Vision oder `value:{modality:"image",image}` für Embeddings. `item` und `image.id` sind die Grant-ID, `image` enthält außerdem Revision 1 und SHA-256. 202 mit `{id,status}`, gleicher Submit liefert dieselbe ID. |
| GET `/jobs/{id}` | `{id,status,reason,result}`, nur für den gebundenen Client und gültigen Grant. |
| POST `/jobs/{id}/cancel` | `{}`, `{id,status}` über den M2-Zustandsautomaten. |
| POST `/artifact-grants/{id}/close` | `{version:1}`, `{version:1,id,cleaned:true}`. Schließt das Grant und löscht den Transferpuffer. |

Der Binding-Hash ist SHA-256 der kompakten JSON-Struktur in angegebener Feldreihenfolge bis einschließlich `dataPolicy`. `expiresAt` gehört zur Haltbarkeit und begrenzt den Transfer auf höchstens zwei Minuten. Offene Grants sind der authentifizierten Suite, der bestätigten CP-Person und genau einem Projekt zugeordnet. M2 prüft den Grant vor Modellaufruf und Ergebnisübernahme. Der Transfer liefert keine Bucket-Credentials und wird in PostgreSQL kurzlebig gepuffert. Abbruch, Schließung und Ablauf räumen den Puffer und Job-Inhalte auf. Run-ID und Job-ID unterstützen Recovery nach einer verlorenen Submit-Antwort.

## TradingCockpit

Prefix `/api/service/v1`. Das Harness-Leaf hat ClientAuth und `URI:urn:harness:instance:{serviceIdentityId}`. Der Dienst bindet die unveränderliche Kopplungsidentität an genau ein Cockpit-Konto, eine Audience und einen Harness-Mandanten.

1. `POST /pairing/challenge` mit `{version:"1",pairingId,code,instanceId,tenantId,profile:"trading",serviceRole:"trading-reader",scopes,publicKey:{kty:"OKP",crv:"Ed25519",x}}` liefert 201 und `{version,audience,pairingId,accountId,challenge,keyId,expiresAt}`.
2. `POST /pairing/exchange` mit `{version:"1",pairingId,proof}` liefert nach Cockpit-Freigabe die bewilligten Scopes, Konto-, Tenant-, Instanz- und Kopplungs-ID, Audience, `profile,version,grantVersion,credential,token`. `credential` enthält `id,version,certificateFingerprint,expiresAt,confirmBy`. Der Harness prüft die bekannte Konto-ID und den Leaf-Fingerprint.
3. `GET /connection-test` mit dem signierten Zweck `connection-test` und anschließend Cockpit-Aktivierung. `GET /capabilities` liefert tatsächliche GET-Operationen mit JSON-Schema und dem jeweiligen Scope.
4. `POST /credentials/rotate` mit `{certificateFingerprint}` und aktueller Generation. Die Antwort enthält `{version,credential,token}` mit Bestätigungsfrist. `POST /credentials/confirm` mit `{}` und der neuen Generation liefert 204. Bei verlorener Bestätigung prüft der Harness die neue Generation über `/connection-test`.

`POST /credentials/revoke` mit `{}`, `operation:"revoke_credential"` und `purpose:"credential-rotation"` sperrt die eigene Verbindung und liefert 204.

Gemeinsame Claims sind `iss,aud,sub,tenant,service,profile,policyVersion,jti,iat,nbf,exp`. Das Pairing-JWS verwendet `typ:"tc-pairing+jwt"` und `nonce`. Das Delegations-JWS verwendet `typ:"tc-delegation+jwt"`, den Header `X-Harness-Delegation` und zusätzlich `token,run,step,operation,purpose,serviceGrantVersion,tokenGrantVersion,method,target,bodyHash`. `target` enthält die exakte Query und `nbf=iat`, der Nachweis gilt höchstens 30 Sekunden. Fachoperationen liegen in den vier lesenden Scopes `watchlist.read`, `market.reference.read`, `portfolio.read` und `research.read`. Manuelle Referenzpreise werden mit Zeitpunkt, Alter und Status übertragen. Live-Kurse und Orderausführung gehören nicht zu diesem Vertragsprofil.

## Nodes, Runtimes und Fehler

Das Node-Enrollment unter `/enrollment/v1` verwendet POST für Challenge und Claim mit `version,code,csrFingerprint`, bei Claim zusätzlich `challenge,csr`. Es liefert ein Node-Leaf, eine signierte Sollkonfiguration und die Vertrauenskette. Der Managementdienst verwendet mTLS für `/heartbeat`, `/services/{id}/credential` und `/certificates`. Der Heartbeat berichtet Hardware, Provider und Modelle. Erst die bestätigte aktive Identität mit frischem Lease erhält Provider-Credentials. Erneuerung und Statefulset-/systemd-Neustarts nutzen die persistente Identität.

Der Agent-Callback liegt unter `/api/agent-gateway/v1/chat/completions`, Tool-Aufrufe unter `/api/agent-gateway/tools/{tool}`. Der Harness bindet die Gateway-Berechtigung an Run, Owner, Deadline, gepinntes Modell und Runtime-Generation. Das kurzlebige signierte Manifest bindet die angebotenen Schemata an Run und Delegation. Der Runtime-Pool wählt CPU-Slots unabhängig von GPU-Aufträgen. Jeder Modellaufruf wird als M2-Kindauftrag eingestellt. Im Auto-Routing bleiben Modellname und Digest sowie optional freigegebene Zonen und Node-IDs verbindlich.

Harness-Fehler sind `{error:{code,message,requestId}}`. CP Pairing liefert `{error:{code,requestId}}`, Design Suite `{error,requestId}` und TradingCockpit `{code}`. Typische Übergänge verwenden 400 für ungültige Form, 401/403 für abgewiesene Identität, 404 bei nicht zugänglicher Ressource, 409 für Replay oder Zustandskonflikt, 410 für abgelaufene Artefaktfreigabe, 429 für Limits und 503/504 für Abhängigkeit oder Deadline. Der Harness zeigt stabile Diagnosen ohne Rohantworten oder sensible Header. Recovery und Migrationsfolge stehen im [Deployment Book](deployment-book.md).
