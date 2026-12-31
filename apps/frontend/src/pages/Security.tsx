import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import type { SecuritySnapshot, SecurityState, ServiceIdentityView } from '@ai-harness/shared'
import { api } from '../api'
import { EmptyState, ErrorState, LoadingState } from '../components/States'
import { usePolling } from '../hooks/usePolling'

type Operation = (data: FormData) => Promise<unknown>
type Exchange = { id: string; code: string; expiresAt: string }
const stateLabel: Record<SecurityState, string> = {
  PENDING: 'Ausstehend', ACTIVE: 'Freigegeben', DRAINING: 'Wartung', DISABLED: 'Deaktiviert', REVOKED: 'Widerrufen',
}
const tests: Record<string, string> = {
  VERIFIED: 'Bestätigt', STALE: 'Heartbeat fehlt', CONTRACT_PENDING: 'Partnervertrag ausstehend',
  CP_PREPARED: 'Einladung vorbereitet', CP_CLAIMED: 'Carpenters-Freigabe ausstehend',
  CP_PROVISIONED: 'Credential hinterlegt', CP_VERIFIED: 'Carpenters-Aktivierung ausstehend', CP_ACTIVE: 'Kopplung aktiv',
  DESIGN_PREPARED: 'Design-Kopplung vorbereitet', DESIGN_PAIRED: 'Design Suite gekoppelt',
  TRADING_PREPARED: 'Trading-Zertifikat bereit', TRADING_CLAIMED: 'Trading-Freigabe ausstehend', TRADING_PAIRED: 'TradingCockpit gekoppelt',
  UNAVAILABLE: 'Dienst nicht erreichbar oder Vertrag ungültig', UNAUTHORIZED: 'Zugang abgelehnt',
}

function stamp(value: string | null) {
  return value ? new Date(value).toLocaleString('de-DE') : '—'
}
function value(data: FormData, key: string) { return String(data.get(key) ?? '').trim() }
function list(data: FormData, key: string) { return value(data, key).split(/[\s,]+/).filter(Boolean) }
function password(data: FormData) { return String(data.get('password') ?? '') }

function ConfirmForm({ children, busy, onSubmit, button }: {
  children?: ReactNode; busy: boolean; onSubmit: Operation; button: string;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const privateFields = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-private]')
    void onSubmit(values)
    for (const field of privateFields) field.value = ''
  }
  return <form className="node-form" onSubmit={submit} autoComplete="off">
    <fieldset disabled={busy} className="security-fields">
      {children}
      <label>Mein Passwort<input name="password" type="password" required maxLength={1024} autoComplete="current-password" data-private /></label>
      <div className="action-row"><button className="button primary">{button}</button></div>
    </fieldset>
  </form>
}

function CreateService({ snapshot, busy, run }: {
  snapshot: SecuritySnapshot; busy: boolean; run: (operation: Operation) => Operation;
}) {
  const [zone, setZone] = useState('')
  const [kind, setKind] = useState('NODE')
  const zoneEntry = snapshot.zones.find(entry => entry.id === zone) ?? snapshot.zones[0]
  const selectedKind = zoneEntry?.kinds.includes(kind) ? kind : zoneEntry?.kinds[0] ?? ''
  const type = selectedKind.startsWith('APP_') ? selectedKind.slice(4) : undefined
  return <details className="panel node-panel">
    <summary>Dienst registrieren</summary>
    {zoneEntry ? <ConfirmForm busy={busy} button="Als ausstehend speichern" onSubmit={run(async data => {
      const account = type === 'CP' && value(data, 'issuer') ? {
        issuer: value(data, 'issuer'), audience: value(data, 'audience'), tenant: value(data, 'tenant'),
        service: value(data, 'cpService'), token: value(data, 'cpToken'), serviceGrantVersion: Number(data.get('serviceGrantVersion')),
        tokenGrantVersion: Number(data.get('tokenGrantVersion')),
      } : undefined
      await api.createService({
        ref: value(data, 'ref'), name: value(data, 'name'), tenant: value(data, 'tenant') || 'installation',
        endpoint: value(data, 'endpoint'), nodeId: value(data, 'nodeId') || undefined, zone: zoneEntry.id,
        kind: selectedKind, password: password(data),
        app: type ? { type, allowLive: data.has('allowLive'), allowForecast: type === 'HOME' && data.has('allowForecast'),
          allowDeviceActions: type === 'HOME' && data.has('allowDeviceActions'), clientTls: data.has('clientTls'), healthPath: value(data, 'healthPath') || undefined, cp: account } : undefined,
      })
    })}>
      <div className="security-grid">
        <label>Zone<select value={zoneEntry.id} onChange={event => setZone(event.currentTarget.value)}>
          {snapshot.zones.map(entry => <option key={entry.id}>{entry.id}</option>)}
        </select></label>
        <label>Diensttyp<select value={selectedKind} onChange={event => setKind(event.currentTarget.value)}>
          {zoneEntry.kinds.map(entry => <option key={entry}>{entry}</option>)}
        </select></label>
        <label>Interne Kennung<input name="ref" required pattern="[a-z][a-z0-9\-]{0,47}" /></label>
        <label>Name<input name="name" required maxLength={100} /></label>
        <label>Mandant<input name="tenant" placeholder="installation" required={type === 'CP' || type === 'DESIGN' || type === 'TRADING'} /></label>
        {!type && <label>{selectedKind === 'NODE' ? 'Vorhandene Compute-UUID (optional)' : 'Registrierte Node-UUID'}
          <input name="nodeId" required={selectedKind !== 'NODE'} list="security-nodes" /></label>}
        <label>HTTPS-Endpunkt<input name="endpoint" type="url" required placeholder={'https://dienst.' + zoneEntry.dnsSuffix} /></label>
      </div>
      <datalist id="security-nodes">{snapshot.services.filter(entry => entry.kind === 'NODE').map(entry =>
        <option key={entry.id} value={entry.nodeId ?? ''}>{entry.name}</option>)}</datalist>
      {type && <label className="checkbox-field"><input name="clientTls" type="checkbox" /> Eigenes Client-Zertifikat verwenden</label>}
      {type && <label className="checkbox-field"><input name="allowLive" type="checkbox" /> Livebetrieb beantragen</label>}
      {type === 'GENERIC' && <label>Statuspfad<input name="healthPath" placeholder="/health" /></label>}
      {type === 'HOME' && <>
        <label className="checkbox-field"><input name="allowForecast" type="checkbox" /> Vorhersagen lesen</label>
        <label className="checkbox-field"><input name="allowDeviceActions" type="checkbox" /> Geräteaktionen für Prüfmodus zulassen</label>
      </>}
      {type === 'CP' && <details>
        <summary>Vorhandene CP-Vertragsdaten übernehmen</summary>
        <div className="security-grid">
          <label>Issuer<input name="issuer" /></label><label>Audience<input name="audience" /></label>
          <label>Dienst-ID<input name="cpService" /></label><label>Token-ID<input name="cpToken" /></label>
          <label>Dienstversion<input name="serviceGrantVersion" type="number" min={1} /></label>
          <label>Tokenversion<input name="tokenGrantVersion" type="number" min={1} /></label>
        </div>
      </details>}
    </ConfirmForm> : <p>Der Betreiber muss zuerst eine Netzwerkzone und die erlaubten Diensttypen konfigurieren.</p>}
  </details>
}

function Credentials({ service, busy, timestamp, run }: {
  service: ServiceIdentityView; busy: boolean; timestamp: string; run: (operation: Operation) => Operation;
}) {
  const kinds = service.kind === 'APP_CP' ? ['APP_BEARER', 'DELEGATION_KEY', 'CA_TRUST']
    : ['APP_DESIGN', 'APP_TRADING'].includes(service.kind) ? ['CA_TRUST']
    : service.kind.startsWith('APP_') ? ['APP_BEARER', 'CA_TRUST']
    : service.kind === 'COMPUTE_HERMES' ? ['COMPUTE_BEARER', 'GATEWAY_BEARER'] : ['COMPUTE_BEARER']
  const [kind, setKind] = useState(kinds[0]!)
  return <details>
    <summary>Zugänge</summary>
    {service.credentials.length > 0 && <ul className="security-list">
      {service.credentials.map(entry => <li key={entry.id}>{entry.kind} · Revision {entry.revision}
        {entry.createdAt && ` · Erstellt ${stamp(entry.createdAt)}`}{entry.lastUsedAt && ` · Verwendet ${stamp(entry.lastUsedAt)}`}
        {entry.revokedAt ? ' · Widerrufen' : entry.expiresAt ? ' · Gültig bis ' + stamp(entry.expiresAt) : ''}
        {!entry.revokedAt && entry.expiresAt && Date.parse(entry.expiresAt) - Date.parse(timestamp) < 86400000 &&
          <strong>{Date.parse(entry.expiresAt) <= Date.parse(timestamp) ? ' · Abgelaufen' : ' · Läuft in weniger als 24 Stunden ab'}</strong>}
        {!entry.revokedAt && service.state !== 'REVOKED' && <details><summary>Widerrufen</summary>
          <ConfirmForm busy={busy} button="Zugang widerrufen" onSubmit={run(data => api.changeService(service.id,
            'credentials/' + entry.id + '/revoke', { revision: entry.revision, confirm: data.has('confirm'), password: password(data) }))}>
            <label className="checkbox-field"><input type="checkbox" name="confirm" required /> Widerruf bestätigen</label>
          </ConfirmForm></details>}</li>)}
    </ul>}
    {service.state !== 'REVOKED' && <ConfirmForm busy={busy} button="Zugang speichern" onSubmit={run(data => {
      const expiry = value(data, 'expires')
      return api.changeService(service.id, 'credentials', {
        serviceRevision: service.revision, kind, value: value(data, 'secret'),
        revision: service.credentials.find(entry => entry.kind === kind)?.revision ?? 0,
        expiresAt: expiry ? new Date(expiry).toISOString() : undefined, password: password(data),
      }, 'PUT')
    })}>
      <div className="security-grid">
        <label>Typ<select value={kind} onChange={event => setKind(event.currentTarget.value)}>
          {kinds.map(entry => <option key={entry}>{entry}</option>)}
        </select></label>
        <label>Ablaufdatum<input type="datetime-local" name="expires" /></label>
      </div>
      <label>{kind.endsWith('BEARER') ? 'Token' : 'PEM'}
        {kind.endsWith('BEARER')
          ? <input type="password" name="secret" required maxLength={2048} autoComplete="new-password" data-private />
          : <textarea name="secret" rows={4} required maxLength={24000} spellCheck={false} autoComplete="off" data-private />}
      </label>
    </ConfirmForm>}
  </details>
}

function Service({ service, busy, issuer, appIssuer, timestamp, run, onExchange }: {
  service: ServiceIdentityView; busy: boolean; issuer: boolean; appIssuer?: boolean; timestamp: string; run: (operation: Operation) => Operation;
  onExchange: (exchange: Exchange) => void;
}) {
  const [action, setAction] = useState('test')
  const [remoteRevoke, setRemoteRevoke] = useState<boolean>()
  const [tradingStatus, setTradingStatus] = useState('')
  const tradingLeaf = service.certificates.some(entry => entry.role === 'TRADING_APP_CLIENT' && entry.state === 'CURRENT')
  const tradingToken = service.credentials.some(entry => entry.kind === 'APP_BEARER' && !entry.revokedAt)
  const pairTrading = run(async data => {
    const code = value(data, 'code')
    const result = await api.changeService<{ state: string }>(service.id, 'trading-pair', {
      revision: service.revision, password: password(data),
      invitation: code ? { code, audience: value(data, 'audience'), pairingId: value(data, 'pairing'),
        accountId: value(data, 'account'), scopes: data.getAll('tradingScopes').map(String) } : undefined,
    })
    setTradingStatus({
      verified: 'Aktiviere die bestätigte Kopplung in TradingCockpit und prüfe danach die Harness-Verbindung.',
      claimed: 'Vergleiche Zertifikat und Scopes in TradingCockpit und bestätige die Kopplung dort.',
      'awaiting-approval': 'TradingCockpit hat den Austausch noch abgelehnt. Prüfe Freigabe und Ablauf der Einladung.',
      'invitation-required': 'Gib eine gültige TradingCockpit-Einladung ein.',
    }[result.state] ?? '')
  })
  const [designStatus, setDesignStatus] = useState<{ state: string; pairingId?: string; fingerprint?: string }>()
  const [pairingStatus, setPairingStatus] = useState('')
  const designRequested = service.credentials.some(entry => entry.kind === 'DESIGN_PAIRING' && !entry.revokedAt && (!entry.expiresAt || entry.expiresAt > timestamp))
  const designPaired = service.certificates.some(entry => entry.role === 'DESIGN_APP_CLIENT' && ['CURRENT', 'STAGED'].includes(entry.state))
  const pairDesign = run(async data => {
    const audience = value(data, 'audience')
    let status = await api.changeService<{ state: string; pairingId?: string; fingerprint?: string }>(service.id, 'design-pair', {
      revision: service.revision, password: password(data),
      invitation: audience ? { audience, verificationSubject: value(data, 'subject'),
        projectIds: list(data, 'projects'), scopes: ['integration.capabilities', 'integration.connection.verify',
          ...data.getAll('designScopes').map(String)] } : undefined,
    })
    if (status.state === 'prepared') status = await api.changeService(service.id, 'design-pair', {
      revision: service.revision, password: password(data),
    })
    setDesignStatus(status)
  })
  const pairPrepared = service.credentials.some(entry => entry.kind === 'CP_PAIRING_PROOF' && !entry.revokedAt)
  const pair = run(async data => {
    const code = value(data, 'code')
    const result = await api.changeService<{ state: string }>(service.id, 'pair', {
      revision: service.revision, version: '1', password: password(data),
      invitation: code ? { code, challenge: value(data, 'challenge'), audience: value(data, 'audience') } : undefined,
    })
    setPairingStatus({
      claimed: 'Vergleiche den Fingerprint und bestätige die Kopplung in Carpenters.',
      verified: 'Aktiviere die bestätigte Kopplung in Carpenters.',
      paired: 'Carpenters hat die Kopplung aktiviert. Prüfe jetzt die Verbindung und gib den Dienst frei.',
      'invitation-required': 'Gib Code, Challenge und Audience der Carpenters-Einladung ein.',
    }[result.state] ?? '')
  })
  const node = service.kind === 'NODE'
  const stale = node && service.observedAt && Date.parse(timestamp) - Date.parse(service.observedAt) > 150000
  return <details className="panel node-panel security-service">
    <summary><strong>{service.name}</strong> <span>{service.kind} · {stateLabel[service.state]}{stale ? ' · Offline' : ''}</span></summary>
    <dl className="fact-grid">
      <div><dt>Endpunkt</dt><dd>{service.endpoint}</dd></div><div><dt>Zone</dt><dd>{service.zone}</dd></div>
      <div><dt>Revision</dt><dd>{service.revision}</dd></div><div><dt>Bestätigte Revision</dt><dd>{service.testedRevision ?? '—'}</dd></div>
      <div><dt>Prüfung</dt><dd>{service.testStatus ? tests[service.testStatus] ?? service.testStatus : 'Ausstehend'}</dd></div>
      <div><dt>Letzte Prüfung</dt><dd>{stamp(service.testedAt)}</dd></div>
      {remoteRevoke === false && <div><dt>Partnerwiderruf</dt><dd>In der Partneranwendung prüfen und bestätigen.</dd></div>}
      {remoteRevoke === true && <div><dt>Partnerwiderruf</dt><dd>Bestätigt</dd></div>}
      {service.nodeId && <div><dt>Node-ID</dt><dd>{service.nodeId}</dd></div>}
      {node && <><div><dt>Letzter Heartbeat</dt><dd>{stamp(service.observedAt)}</dd></div>
        <div><dt>Identitätsgeneration</dt><dd>{service.epoch}</dd></div></>}
    </dl>
    {service.inventory && <details>
      <summary>Gemeldete Hardware</summary>
      <p>{service.inventory.cpu} CPUs · {service.inventory.ramMiB} MiB RAM</p>
      <ul className="security-list">{service.inventory.gpus.map(gpu => <li key={gpu.id}>{gpu.model ?? gpu.id} · {gpu.memoryMiB} MiB VRAM{gpu.availableMiB !== undefined && ` · ${gpu.availableMiB} MiB frei`}</li>)}</ul>
      <ul className="security-list">{service.inventory.providers.map(provider => <li key={provider.id}>
        {provider.id} · {provider.ready ? 'Bereit' : 'Nicht bereit'} · {provider.bridgePin ?? provider.version}</li>)}</ul>
      {Boolean(service.inventory.models?.length) && <details><summary>Gemeldete Modelle</summary>
        <ul className="security-list">{service.inventory.models?.map(model => <li key={model.name + model.digest}>
          {model.name} · <small>{model.digest}</small></li>)}</ul>
      </details>}
    </details>}
    {service.certificates.length > 0 && <details>
      <summary>Zertifikate und Trust</summary>
      <ul className="security-list">
        {service.certificates.map(certificate => <li key={certificate.fingerprint}>
          {certificate.role} · {certificate.state} · {certificate.name} · gültig bis {stamp(certificate.expiresAt)}
          <div className="security-fingerprint">{certificate.fingerprint}</div>
          <small>{certificate.issuer} · {certificate.serial}</small>
          {certificate.state !== 'REVOKED' && service.state !== 'REVOKED' && <details><summary>Zertifikat widerrufen</summary>
            <ConfirmForm busy={busy} button="Zertifikat widerrufen" onSubmit={run(data => api.changeService(service.id,
              'certificates/' + certificate.fingerprint + '/revoke', {
                revision: service.revision, confirm: data.has('confirm'), password: password(data),
              }))}>
              <label className="checkbox-field"><input type="checkbox" name="confirm" required /> Widerruf bestätigen</label>
            </ConfirmForm>
          </details>}
        </li>)}
      </ul>
    </details>}
    {!node && service.kind !== 'APP_COMPUTE_CLIENT' && <Credentials key={service.id} service={service} busy={busy} timestamp={timestamp} run={run} />}
    {service.kind === 'APP_CP' && service.state === 'PENDING' && <details>
      <summary>Carpenters koppeln</summary>
      <p>Harness-Instanz für die Carpenters-Einladung <code>{service.id}</code></p>
      {pairingStatus && <p role="status">{pairingStatus}</p>}
      <ConfirmForm busy={busy} button="Einladung einlösen" onSubmit={pair}>
        <div className="security-grid">
          <label>Audience<input name="audience" required maxLength={250} /></label>
          <label>Challenge<input name="challenge" required minLength={32} maxLength={32} /></label>
          <label>Einmalcode<input name="code" type="password" required maxLength={150} autoComplete="new-password" data-private /></label>
        </div>
      </ConfirmForm>
      {pairPrepared && <ConfirmForm busy={busy} button="Kopplung fortsetzen" onSubmit={pair} />}
    </details>}
    {service.kind === 'APP_DESIGN' && service.state === 'PENDING' && !designPaired && <details>
      <summary>Design Suite koppeln</summary>
      <p>Harness-Peer <code>{service.id}</code></p>
      {designStatus?.pairingId && <p role="status">Kopplung <code>{designStatus.pairingId}</code> in der Design Suite prüfen und freigeben.</p>}
      {designStatus?.fingerprint && <p className="security-fingerprint">{designStatus.fingerprint}</p>}
      {designStatus?.state === 'paired' && <p role="status">Kopplung abgeschlossen. Prüfe jetzt die Verbindung und gib den Dienst frei.</p>}
      {!designRequested && <ConfirmForm busy={busy} button="Kopplung anfordern" onSubmit={pairDesign}>
        <div className="security-grid">
          <label>Audience<input name="audience" required maxLength={160} /></label>
          <label>Bestätigtes Subject für Verbindungstests<input name="subject" required maxLength={160} /></label>
          <label>Freigegebene Projekt-IDs<input name="projects" required /></label>
        </div>
        <label className="checkbox-field"><input type="checkbox" name="designScopes" value="library.read.metadata" defaultChecked /> Bildmetadaten lesen</label>
        <label className="checkbox-field"><input type="checkbox" name="designScopes" value="library.search" defaultChecked /> Bibliothek durchsuchen</label>
        <label className="checkbox-field"><input type="checkbox" name="designScopes" value="tags.draft" /> Tag-Entwürfe anlegen</label>
        <label className="checkbox-field"><input type="checkbox" name="designScopes" value="import.draft" /> Importentwürfe anlegen</label>
      </ConfirmForm>}
      {designRequested && <ConfirmForm busy={busy} button="Kopplung fortsetzen" onSubmit={pairDesign} />}
    </details>}
    {service.kind === 'APP_TRADING' && service.state === 'PENDING' && <details>
      <summary>TradingCockpit koppeln</summary>
      <p>Harness-Instanz <code>{service.id}</code></p>
      {tradingStatus && <p role="status">{tradingStatus}</p>}
      {!tradingToken && <ConfirmForm busy={busy} button="Einladung einlösen" onSubmit={pairTrading}>
        <div className="security-grid">
          <label>Audience<input name="audience" required /></label>
          <label>Kopplungs-ID<input name="pairing" required /></label>
          <label>Konto-ID<input name="account" required /></label>
          <label>Einmalcode<input name="code" type="password" required minLength={43} maxLength={43} autoComplete="new-password" data-private /></label>
        </div>
        <label className="checkbox-field"><input type="checkbox" name="tradingScopes" value="watchlist.read" defaultChecked /> Watchlists lesen</label>
        <label className="checkbox-field"><input type="checkbox" name="tradingScopes" value="market.reference.read" /> Instrumente und Referenzkurse lesen</label>
        <label className="checkbox-field"><input type="checkbox" name="tradingScopes" value="portfolio.read" /> Depots lesen</label>
        <label className="checkbox-field"><input type="checkbox" name="tradingScopes" value="research.read" /> Research und Strategien lesen</label>
      </ConfirmForm>}
      {tradingLeaf && <ConfirmForm busy={busy} button="Kopplung fortsetzen" onSubmit={pairTrading} />}
    </details>}
    {service.appComputePairing && <details>
      <summary>Design-Compute-Freigabe</summary>
      <dl className="fact-grid">
        <div><dt>Suite</dt><dd>{service.appComputePairing.peer}</dd></div>
        <div><dt>Mandant</dt><dd>{service.appComputePairing.tenant}</dd></div>
        <div><dt>Projekt</dt><dd>{service.appComputePairing.project}</dd></div>
        <div><dt>Actor</dt><dd>{service.appComputePairing.subject}</dd></div>
        <div><dt>Scopes</dt><dd>{service.appComputePairing.scopes.join(', ')}</dd></div>
      </dl>
      {service.state === 'PENDING' && <ConfirmForm busy={busy} button="Compute freigeben" onSubmit={run(data =>
        api.changeService(service.id, 'approve-app-compute', {
          revision: service.revision, confirm: data.has('confirm'), password: password(data),
          fingerprint: value(data, 'bootstrap'), ownerId: value(data, 'owner'),
          model: value(data, 'node') ? { nodeId: value(data, 'node'), name: value(data, 'model'), digest: value(data, 'digest') } : undefined,
          embedding: value(data, 'embedding') ? { modelDigest: value(data, 'embedding'), space: value(data, 'space'),
            preprocessing: value(data, 'preprocessing') } : undefined,
        }))}>
        <p>Bootstrap-Fingerprint der Suite prüfen und bestätigen.</p>
        <div className="security-fingerprint">{service.appComputePairing.bootstrap}</div>
        <label>Bestätigter Fingerprint<input name="bootstrap" required minLength={64} maxLength={64} /></label>
        <label>Harness-Benutzer-ID für M2-Aufträge<input name="owner" required /></label>
        {service.appComputePairing.scopes.includes('design-library-tagging') && <div className="security-grid">
          <label>Compute-Node-ID<input name="node" required /></label>
          <label>Vision-Modellname<input name="model" required /></label>
          <label>Vision-Modell-Digest<input name="digest" required /></label>
        </div>}
        {service.appComputePairing.scopes.includes('design-library-embedding') && <div className="security-grid">
          <label>Embedding-Modell-Digest<input name="embedding" required /></label>
          <label>Embedding-Raum<input name="space" required /></label>
          <label>Vorverarbeitung<input name="preprocessing" required /></label>
        </div>}
        <label className="checkbox-field"><input name="confirm" type="checkbox" required /> Mandant, Projekt und Actor bestätigen</label>
      </ConfirmForm>}
    </details>}
    {service.state !== 'REVOKED' && <ConfirmForm busy={busy} button="Aktion bestätigen" onSubmit={run(async data => {
      const input = { revision: service.revision, confirm: data.has('confirm'), password: password(data) }
      if (['ACTIVE', 'DRAINING', 'DISABLED', 'REVOKED'].includes(action)) {
        const updated = await api.changeService<{ providerRevoked?: boolean }>(service.id, 'state', { ...input, state: action })
        setRemoteRevoke(updated.providerRevoked)
      } else if (action === 'enroll' || action === 'replace') {
        onExchange(await api.changeService<Exchange>(service.id, 'enroll', { ...input, replace: action === 'replace' }))
      } else await api.changeService(service.id, action, input)
    })}>
      <label>Aktion<select value={action} onChange={event => setAction(event.currentTarget.value)}>
        <option value="test">Verbindung prüfen</option>
        {appIssuer && (service.kind === 'APP_CP' || service.kind === 'APP_HOME' || designPaired || tradingLeaf && tradingToken) &&
          <option value="app-certificate">{pairPrepared || designPaired || tradingLeaf ? 'Zertifikat und Token erneuern' : 'Client-Zertifikat ausstellen'}</option>}
        {['PENDING', 'DISABLED'].includes(service.state) && (pairPrepared || tradingLeaf || designRequested || designPaired) &&
          <option value="reset-pairing">Kopplung nach Widerruf in der Partneranwendung zurücksetzen</option>}
        <option value="ACTIVE">Dienst freigeben</option><option value="DRAINING">In Wartung nehmen</option>
        <option value="DISABLED">Deaktivieren</option><option value="REVOKED">Dienst endgültig widerrufen</option>
        {issuer && node && service.state === 'PENDING' && <option value="enroll">Einmalcode erzeugen</option>}
        {issuer && node && (service.state === 'DRAINING' || service.state === 'DISABLED') &&
          <option value="replace">Erneut registrieren</option>}
        {node && service.state === 'ACTIVE' && <option value="attach-compute">In Compute übernehmen</option>}
      </select></label>
      <label className="checkbox-field"><input type="checkbox" name="confirm" required /> Ausgewählte Aktion bestätigen</label>
    </ConfirmForm>}
  </details>
}

function Grants({ snapshot, busy, run }: { snapshot: SecuritySnapshot; busy: boolean; run: (operation: Operation) => Operation }) {
  return <details className="panel node-panel">
    <summary>Benutzer- und Ressourcenfreigaben</summary>
    {snapshot.grants.length > 0 && <ul className="security-list">{snapshot.grants.map(row =>
      <li key={row.integrationId + '/' + row.ownerId}>
        {row.integrationId} · {row.ownerId} · Revision {row.revision}{row.revokedAt ? ' · Widerrufen' : ''}
        {!row.revokedAt && <details><summary>Freigabe widerrufen</summary>
          <ConfirmForm busy={busy} button="Freigabe widerrufen" onSubmit={run(data => api.changeSecurity(
            'grants/' + row.integrationId + '/' + row.ownerId + '/revoke', {
              revision: row.revision, confirm: data.has('confirm'), password: password(data),
            }))}>
            <label className="checkbox-field"><input type="checkbox" name="confirm" required /> Widerruf bestätigen</label>
          </ConfirmForm>
        </details>}
      </li>)}</ul>}
    <ConfirmForm busy={busy} button="Freigabe speichern" onSubmit={run(data => {
      const integrationId = value(data, 'integrationId'), ownerId = value(data, 'ownerId')
      const row = snapshot.grants.find(entry => entry.integrationId === integrationId && entry.ownerId === ownerId)
      return api.changeSecurity('grants', { password: password(data), revision: row?.revision ?? 0,
        grant: { integrationId, ownerId, tenant: value(data, 'tenant'), subject: value(data, 'subject'),
          externalActorId: value(data, 'externalActorId') || undefined, scopes: list(data, 'scopes'),
          resources: list(data, 'resources'), mock: data.has('mock') },
      }, 'PUT')
    })}>
      <div className="security-grid">
        <label>Integrations-ID<input name="integrationId" required /></label><label>Benutzer-ID<input name="ownerId" required /></label>
        <label>Mandant<input name="tenant" required /></label><label>Externe Benutzerkennung<input name="subject" required /></label>
        <label>Externe Actor-ID (optional)<input name="externalActorId" /></label>
        <label>Scopes<input name="scopes" required /></label><label>Ressourcen-IDs<input name="resources" /></label>
      </div>
      <label className="checkbox-field"><input name="mock" type="checkbox" /> Synthetische Integration</label>
    </ConfirmForm>
  </details>
}

export function Security() {
  const { data, error, loading, refresh } = usePolling(api.security, 8000)
  const [actionError, setActionError] = useState<{ cause: unknown }>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [exchange, setExchange] = useState<Exchange>()
  useEffect(() => {
    if (!exchange) return
    const expiry = setTimeout(() => setExchange(undefined), Math.max(0, Date.parse(exchange.expiresAt) - Date.now()))
    return () => clearTimeout(expiry)
  }, [exchange])
  const [auditPage, setAuditPage] = useState<Pick<SecuritySnapshot, 'audit' | 'nextAudit'>>()
  const run = (operation: Operation): Operation => async values => {
    setActionError(undefined)
    setNotice('')
    setBusy(true)
    try {
      await operation(values)
      setNotice(current => current || 'Aktion ausgeführt.')
      refresh()
    } catch (cause) {
      setActionError({ cause })
      refresh()
    } finally { setBusy(false) }
  }
  const audit = auditPage ?? data
  return <>
    <div className="page-heading heading-with-action">
      <h1>Sicherheit</h1>
      <button className="button secondary" onClick={refresh}>Aktualisieren</button>
    </div>
    {error && <ErrorState error={error.cause} retry={refresh} />}
    {actionError && <ErrorState error={actionError.cause} />}
    {notice && <p role="status">{notice}</p>}
    {exchange && <section className="panel node-panel">
      <h2>Node-Einmalcode</h2>
      <p>Gültig bis {stamp(exchange.expiresAt)}. Verwende den Code an der Passwortabfrage von <code>harness-node</code>.</p>
      <p>Exchange-ID <code>{exchange.id}</code></p>
      <p className="security-fingerprint"><code>{exchange.code}</code></p>
      <button type="button" className="button secondary" onClick={() => setExchange(undefined)}>Code ausblenden</button>
    </section>}
    {loading && !data && <LoadingState />}
    {data && <>
      <section className="panel node-panel">
        <h2>Übersicht</h2>
        <dl className="fact-grid">
          <div><dt>Vault</dt><dd>{data.available ? 'Verfügbar' : 'Bootstrap erforderlich'}</dd></div>
          <div><dt>Zertifikatsausstellung</dt><dd>{data.issuer ? 'Konfiguriert' : 'Bootstrap erforderlich'}</dd></div>
          <div><dt>App-Konfiguration</dt><dd>{data.source === 'MANAGED' ? 'Online-Registry' : 'Deployment-Datei'}</dd></div>
          <div><dt>App-Compute-Freigaben</dt><dd>{data.computeSource === 'MANAGED' ? 'Online-Registry' : 'Deployment-Datei'}</dd></div>
        </dl>
        <div className="action-row">
          <Link to="/admin/integrationen">Integrationen</Link><Link to="/admin/compute">Compute</Link><Link to="/admin/agents">Agents</Link>
        </div>
      </section>
      {data.available && <CreateService snapshot={data} busy={busy} run={run} />}
      <section className="security-section">
        <h2>Dienstidentitäten</h2>
        {!data.services.length && <EmptyState title="Keine Dienstidentitäten registriert">Registrierte Dienste erscheinen hier.</EmptyState>}
        {data.services.map(service => <Service key={service.id} service={service} busy={busy || !data.available}
          issuer={data.issuer} appIssuer={data.appIssuer} timestamp={data.timestamp} run={run} onExchange={setExchange} />)}
      </section>
      <Grants snapshot={data} busy={busy || !data.available} run={run} />
      {data.source === 'LEGACY' && data.available && <details className="panel node-panel">
        <summary>App-Konfiguration migrieren</summary>
        <ConfirmForm busy={busy} button="Migration ausführen" onSubmit={run(async values => {
          const method = value(values, 'migration')
          if (method === 'activate') {
            await api.changeSecurity('activate-applications', { revision: data.revision, confirm: true, password: password(values) })
            return
          }
          const result = await api.changeSecurity<{ targets: number; grants: number }>('import-applications', {
            stage: method === 'stage', password: password(values),
          })
          setNotice(result.targets + ' Ziele und ' + result.grants + ' Freigaben ' +
            (method === 'stage' ? 'zur Prüfung übernommen.' : 'in der Alt-Konfiguration geprüft.'))
        })}>
          <label>Schritt<select name="migration">
            <option value="dry">Import prüfen</option><option value="stage">Import vorbereiten</option>
            <option value="activate">Online-Registry verbindlich aktivieren</option>
          </select></label>
          <label className="checkbox-field"><input type="checkbox" required /> Gewählten Schritt bestätigen</label>
        </ConfirmForm>
      </details>}
      {data.available && <details className="panel node-panel">
        <summary>Privaten App-Compute-Client konfigurieren</summary>
        <ConfirmForm busy={busy} button="Als ausstehend speichern" onSubmit={run(async values => {
          const client: unknown = JSON.parse(value(values, 'client'))
          if (typeof client !== 'object' || client === null || Array.isArray(client)) throw new Error()
          await api.changeSecurity('app-compute-clients', {
            revision: Number(values.get('revision')), client: { ...client, bearer: value(values, 'secret') }, password: password(values),
          }, 'PUT')
        })}>
          <label>Client-Konfiguration mit öffentlichen Metadaten (JSON)<textarea name="client" rows={6} required spellCheck={false} /></label>
          <label>Aktuelle Registry-Revision (0 für neuen Client)<input type="number" name="revision" min="0" defaultValue="0" required /></label>
          <label>Client-Token<input name="secret" type="password" minLength={43} maxLength={43} required data-private autoComplete="new-password" /></label>
        </ConfirmForm>
        {data.computeSource === 'LEGACY' && <ConfirmForm busy={busy} button="Migrationsschritt ausführen" onSubmit={run(async values => {
          const method = value(values, 'migration')
          if (method === 'activate') {
            await api.changeSecurity('activate-compute-clients', { revision: data.revision, confirm: true, password: password(values) })
            return
          }
          const result = await api.changeSecurity<{ clients: number }>('import-compute-clients', {
            stage: method === 'stage', password: password(values),
          })
          setNotice(result.clients + ' Clients ' + (method === 'stage' ? 'zur Prüfung übernommen.' : 'geprüft.'))
        })}>
          <label>Schritt<select name="migration">
            <option value="dry">Import prüfen</option><option value="stage">Import vorbereiten</option>
            <option value="activate">Online-Registry für App-Compute aktivieren</option>
          </select></label>
          <label className="checkbox-field"><input type="checkbox" required /> Gewählten Schritt bestätigen</label>
        </ConfirmForm>}
      </details>}
      <details className="panel node-panel">
        <summary>Audit</summary>
        <ul className="security-list">{audit?.audit.map(event => <li key={event.id}>
          {stamp(event.createdAt)} · {event.event}{event.serviceId ? ' · ' + (data.services.find(entry => entry.id === event.serviceId)?.name ?? event.serviceId) : ''}
          {event.revision ? ' · Revision ' + event.revision : ''}</li>)}</ul>
        <div className="action-row">
          {auditPage && <button className="button secondary" onClick={() => setAuditPage(undefined)}>Neueste Ereignisse</button>}
          {audit?.nextAudit && <button className="button secondary" onClick={() => {
            void api.security(undefined, audit.nextAudit!).then(setAuditPage).catch(cause => setActionError({ cause }))
          }}>Ältere Ereignisse</button>}
        </div>
      </details>
    </>}
  </>
}
