import { useState } from 'react'
import type { ApplicationIntegration, ApplicationIntegrationInput, ApplicationIntegrations, ApplicationType } from '@ai-harness/shared'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { ErrorState, LoadingState } from './States'

const names: Record<ApplicationType, string> = { CP: 'Carpenters Production', DESIGN: 'Möbel Design Suite', HOME: 'Home Assistant', TRADING: 'TradingCockpit', GENERIC: 'Generischer HTTPS-Dienst' }
const states: Record<string, string> = {
  DISABLED: 'Deaktiviert', UNCHECKED: 'Prüfung ausstehend', UNCONFIGURED: 'Nicht konfiguriert', OFFLINE: 'Offline',
  UNAUTHORIZED: 'Zugriff verweigert', CONTRACT_MISMATCH: 'Vertrag stimmt nicht überein', MOCK_READY: 'Testdaten verfügbar',
  TEST_READY: 'Diensttest bestanden', LIVE_READY: 'Live-Verbindung geprüft',
}

function blank(type: ApplicationType): ApplicationIntegrationInput {
  return { type, name: names[type], targetRef: 'synthetic', mode: 'MOCK', scopes: [],
    version: 0, enabled: false, drain: false }
}

function EditApplication({ data, initial, busy, onCancel, onSave }: {
  data: ApplicationIntegrations; initial: ApplicationIntegrationInput; busy: boolean;
  onCancel: () => void; onSave: (value: ApplicationIntegrationInput) => void;
}) {
  const [form, set] = useState(initial)
  const catalog = data.catalog.find(item => item.type === form.type)
  const targets = data.targets.filter(item => item.type === form.type)
  return <form className="panel node-panel" onSubmit={(event) => { event.preventDefault(); onSave(form) }}>
    <h3>{form.version ? 'Anwendung bearbeiten' : 'Anwendung hinzufügen'}</h3>
    <div className="form-grid">
      <label>Anwendung
        <select value={form.type} disabled={form.version > 0} onChange={(event) => set(blank(event.currentTarget.value as ApplicationType))}>
          {data.catalog.map(item => <option key={item.type} value={item.type}>{names[item.type]}</option>)}
        </select>
      </label>
      <label>Name <input required maxLength={100} value={form.name} onChange={(event) => set({ ...form, name: event.currentTarget.value })} /></label>
      <label>Betriebsmodus
        <select value={form.mode} onChange={(event) => {
          const mode = event.currentTarget.value as ApplicationIntegrationInput['mode']
          const target = targets.find(item => mode === 'TEST' || item.allowLive)
          set({ ...form, mode, scopes: [], targetRef: mode === 'MOCK' ? 'synthetic' : target?.id ?? '' })
        }}>
          <option value="MOCK">Synthetische Daten</option>
          <option value="TEST" disabled={!targets.length}>Diensttest</option>
          <option value="LIVE" disabled={!targets.some(item => item.allowLive)}>Live</option>
        </select>
      </label>
      {form.mode !== 'MOCK' && <label>Freigegebenes Ziel
        <select required value={form.targetRef} onChange={event => set({ ...form, targetRef: event.currentTarget.value })}>
          {targets.filter(item => form.mode !== 'LIVE' || item.allowLive).map(item => <option key={item.id}>{item.id}</option>)}
        </select>
      </label>}
    </div>
    <fieldset>
      <legend>Scopes · {catalog?.contract}</legend>
      {catalog?.operations.map(operation => <label className="check-label" key={operation.id}>
        <input type="checkbox" checked={form.scopes.includes(operation.scope)} onChange={(event) => set({ ...form,
          scopes: event.currentTarget.checked ? [...form.scopes, operation.scope] : form.scopes.filter(item => item !== operation.scope) })} />
        {operation.scope} <small>{operation.effect} · {operation.dataClass}</small>
      </label>)}
    </fieldset>
    <label className="check-label"><input type="checkbox" checked={form.enabled}
      onChange={event => set({ ...form, enabled: event.currentTarget.checked })} /> Aktiv</label>
    <div className="action-row">
      <button className="button primary" disabled={busy || !form.scopes.length || !form.targetRef}>Speichern</button>
      <button className="button secondary" type="button" disabled={busy} onClick={onCancel}>Abbrechen</button>
    </div>
  </form>
}

export function Applications() {
  const { data, error, refresh } = usePolling(api.applicationIntegrations, 10000)
  const [editing, setEditing] = useState<ApplicationIntegration | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ cause: unknown }>()
  const act = async (operation: () => Promise<unknown>, close = false) => {
    setBusy(true)
    setFailure(undefined)
    try {
      await operation()
      if (close) setEditing(null)
      refresh()
    } catch (cause) {
      setFailure({ cause })
    } finally { setBusy(false) }
  }
  function save(id: string, { version, type, name, targetRef, mode, scopes, enabled, drain }: ApplicationIntegrationInput, close = false) {
    return act(() => api.saveApplication(id, { version, type, name, targetRef, mode, scopes, enabled, drain }), close)
  }

  return <section aria-labelledby="applications-title">
    <div className="section-title">
      <h2 id="applications-title">Anwendungen</h2>
      <button className="button secondary" disabled={busy || !data} onClick={() => setEditing('new')}>Anwendung hinzufügen</button>
    </div>
    {error && <ErrorState error={error.cause} retry={refresh} />}
    {failure && <ErrorState error={failure.cause} />}
    {!data && !error && <LoadingState />}
    {editing && data && <EditApplication key={editing === 'new' ? editing : editing.id}
      data={data} initial={editing === 'new' ? blank('CP') : editing} busy={busy} onCancel={() => setEditing(null)}
      onSave={input => void save(editing === 'new' ? crypto.randomUUID() : editing.id, input, true)} />}
    <div className="node-list">
      {data?.catalog.flatMap(({ type, contract }) => {
        const entries = data.entries.filter(entry => entry.type === type)
        if (!entries.length) return [<section className="panel node-panel" key={type}>
          <div className="section-title"><h3>{names[type]}</h3><span>Nicht konfiguriert</span></div>
        </section>]
        return entries.map(entry => <section className="panel node-panel" key={entry.id}>
          <div className="section-title"><h3>{entry.name}</h3>
            <span>{entry.drain ? 'Leert laufende Aufrufe' : states[entry.status] ?? 'Prüfung ausstehend'}</span>
          </div>
          <dl className="fact-grid">
            <div><dt>Anwendung</dt><dd>{names[type]}</dd></div>
            <div><dt>Vertrag</dt><dd>{contract}</dd></div>
            <div><dt>Scopes</dt><dd>{entry.scopes.join(', ')}</dd></div>
            <div><dt>Letzter Test</dt><dd>{entry.checkedAt ? new Date(entry.checkedAt).toLocaleString('de-DE') : '—'}</dd></div>
          </dl>
          <div className="action-row">
            <button className="button secondary" disabled={busy} onClick={() => setEditing(entry)}>Bearbeiten</button>
            <button className="button secondary" disabled={busy || !entry.enabled || entry.drain}
              onClick={() => void act(() => api.testApplication(entry.id))}>Verbindung prüfen</button>
            <button className="button secondary" disabled={busy || !entry.enabled}
              onClick={() => void save(entry.id, { ...entry, drain: !entry.drain })}>{entry.drain ? 'Fortsetzen' : 'Anhalten'}</button>
          </div>
        </section>)
      })}
    </div>
  </section>
}

export function ApplicationFeatures() {
  const { data } = usePolling(api.applicationFeatures, 10000)
  return data?.length ? <div className="node-list">
    {data.map(item => <section className="panel node-panel" key={item.type}>
      <h2>{names[item.type as ApplicationType]}</h2><ul>{item.tools.map(tool => <li key={tool}>{tool}</li>)}</ul>
    </section>)}
  </div> : null
}
