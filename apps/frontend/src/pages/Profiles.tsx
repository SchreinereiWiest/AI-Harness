import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { AssistantProfile } from '@ai-harness/shared'
import { api } from '../api'
import { usePolling } from '../hooks/usePolling'
import { ErrorState, LoadingState } from '../components/States'

const modes = { DIRECT: 'Schnell', ANALYSIS: 'Analyse', CREATIVE: 'Kreativ', AGENT: 'Agent' } as const
const classes = ['PUBLIC', 'INTERNAL', 'PERSONAL', 'CONFIDENTIAL', 'RESTRICTED'] as const
const codes = (value: FormDataEntryValue | null) => String(value ?? '').split(/[\s,]+/).filter(Boolean)
const limits = [
  ['contextTokens', 'Kontext (Tokens)', 1024, 65536], ['runtimeMs', 'Laufzeit (ms)', 30000, 900000],
  ['modelCalls', 'Modellaufrufe', 1, 12], ['toolCalls', 'Werkzeugaufrufe', 0, 8],
] as const
const blank: AssistantProfile = { id: '', version: 0, name: '', description: '', enabled: true, modes: ['DIRECT'], models: [], systemPrompt: '' }

export function Profiles() {
  const list = usePolling(api.profiles, 20000)
  const inventory = usePolling(api.inferenceOptions, 20000)
  const [draft, setDraft] = useState<AssistantProfile>()
  const [versions, setVersions] = useState<Awaited<ReturnType<typeof api.profileRevisions>>>([])
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const [preview, setPreview] = useState('')
  const [test, setTest] = useState('')
  const [testJob, setTestJob] = useState<string>()
  const testRequest = useRef<{ input: string; key: string }>(null)
  async function edit(profile: AssistantProfile) {
    setDraft(profile)
    setError(undefined)
    setPreview('')
    setTestJob(undefined)
    setVersions([])
    if (profile.version) {
      try { setVersions(await api.profileRevisions(profile.id)) } catch (cause) { setError(cause) }
    }
  }
  async function save(profile: AssistantProfile) {
    setBusy(true)
    setError(undefined)
    try { await edit(await api.saveProfile(profile)); list.refresh() } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return <div className="profiles-page">
    <div className="page-heading heading-with-action"><h1>Assistant-Profile</h1>
      <button className="button primary" onClick={() => void edit(blank)}>Profil anlegen</button></div>
    {list.error && <ErrorState error={list.error.cause} retry={list.refresh} />}
    {!list.data && !list.error && <LoadingState />}
    <div className="profile-grid">
      <section className="panel settings-panel"><h2>Profile</h2>{list.data?.map((row) => <button key={row.id}
        className="button profile-row" aria-pressed={draft?.id === row.id} onClick={() => void edit(row)}>
        <strong>{row.name}</strong><small>{row.enabled ? 'Aktiv' : 'Deaktiviert'} · Version {row.version}</small></button>)}</section>
      {draft && <section className="panel settings-panel"><h2>{draft.version ? draft.name : 'Neues Profil'}</h2>
        {error !== undefined && <ErrorState error={error} />}
        <form className="node-form" onSubmit={(event) => {
          event.preventDefault()
          const fields = new FormData(event.currentTarget)
          const integrations = codes(fields.get('integrationIds'))
          const tools = codes(fields.get('tools'))
          const dataClasses = classes.filter(value => fields.has(value))
          const policy = { ...draft.policy, integrationIds: integrations.length ? integrations : undefined,
            tools: tools.length ? tools : undefined, dataClasses: dataClasses.length ? dataClasses : undefined,
            allowDrafts: fields.has('denyDrafts') ? false : undefined, allowWrites: fields.has('denyWrites') ? false : undefined }
          void save({ ...draft, policy })
        }}>
          <div className="inference-controls">
            <label>Kennung<input required pattern="[a-z][a-z0-9-]{0,47}" value={draft.id} readOnly={Boolean(draft.version)}
              onChange={(e) => setDraft({ ...draft, id: e.currentTarget.value })} /></label>
            <label>Name<input required maxLength={100} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })} /></label>
          </div>
          <label>Beschreibung<input maxLength={512} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.currentTarget.value })} /></label>
          <label>System-Prompt<textarea rows={5} maxLength={4096} value={draft.systemPrompt ?? ''}
            onChange={(e) => setDraft({ ...draft, systemPrompt: e.currentTarget.value })} /></label>
          <label className="checkbox-field"><input type="checkbox" checked={draft.enabled}
            onChange={(e) => setDraft({ ...draft, enabled: e.currentTarget.checked })} /> Profil aktivieren</label>
          <fieldset><legend>Freigegebene Modi</legend>{Object.entries(modes).map(([key, label]) => {
            const mode = key as keyof typeof modes
            return <label className="checkbox-field" key={key}><input type="checkbox" checked={draft.modes.includes(mode)}
              onChange={(e) => setDraft({ ...draft, modes: e.currentTarget.checked ? [...draft.modes, mode] :
                draft.modes.filter((value) => value !== mode) })} />{label}</label>
          })}</fieldset>
          <fieldset><legend>Lokale Modellreferenzen</legend>
            <p className="muted">Ohne Auswahl gilt der freigegebene lokale Modellbestand.</p>
            {inventory.data?.filter((item) => item.policy?.kinds.includes('CHAT')).map(({ model, nodeName }) => {
              const key = JSON.stringify(model)
              return <label className="checkbox-field" key={key}><input type="checkbox"
                checked={draft.models.some((value) => JSON.stringify(value) === key)}
                onChange={(e) => setDraft({ ...draft, models: e.currentTarget.checked ? [...draft.models, model] :
                  draft.models.filter((value) => JSON.stringify(value) !== key) })} />{model.name} · {nodeName}</label>
            })}
          </fieldset>
          <div className="inference-controls">
            <label>Ausgabe-Standard (Tokens)<input type="number" min={1} max={16384} value={draft.defaultOutput ?? ''}
              onChange={(e) => setDraft({ ...draft, defaultOutput: Number(e.currentTarget.value) || undefined })} /></label>
            <label>Maximale Ausgabe (Tokens)<input type="number" min={1} max={16384} value={draft.maxOutput ?? ''}
              onChange={(e) => setDraft({ ...draft, maxOutput: Number(e.currentTarget.value) || undefined })} /></label>
          </div>
          <fieldset key={draft.id + ':' + draft.version}><legend>Agent-Freigaben und Budgets</legend>
            <label>Erlaubte Integrations-IDs<textarea name="integrationIds" rows={2}
              defaultValue={draft.policy?.integrationIds?.join(', ') ?? ''} /></label>
            <label>Erlaubte Werkzeug-IDs<textarea name="tools" rows={2} defaultValue={draft.policy?.tools?.join(', ') ?? ''} /></label>
            <label className="checkbox-field"><input type="checkbox" name="denyDrafts" defaultChecked={draft.policy?.allowDrafts === false} /> Entwürfe sperren</label>
            <label className="checkbox-field"><input type="checkbox" name="denyWrites" defaultChecked={draft.policy?.allowWrites === false} /> Schreiboperationen sperren</label>
            <p>Zulässige Datenklassen</p>
            {classes.map(value => <label key={value} className="checkbox-field"><input type="checkbox"
              name={value} defaultChecked={draft.policy?.dataClasses?.includes(value) ?? false} /> {value}</label>)}
            <div className="inference-controls">
              {limits.map(([key, label, min, max]) => <label key={key}>{label}<input type="number" min={min} max={max}
                value={draft.policy?.[key] ?? ''} onChange={(event) => {
                  const value = event.currentTarget.value
                  setDraft({ ...draft, policy: { ...draft.policy, [key]: value === '' ? undefined : Number(value) } })
                }} /></label>)}
            </div>
          </fieldset>
          <button type="submit" className="button primary" disabled={busy || !draft.modes.length}>Profil speichern</button>
        </form>
        <details><summary>Vorschau mit Testeingabe</summary>
          <label>Synthetischer Prompt<input value={test} onChange={(e) => setTest(e.currentTarget.value)} maxLength={500} /></label>
          <button className="button secondary" onClick={() => setPreview([draft.systemPrompt, test].filter(Boolean).join('\n\n'))}>Vorschau</button>
          {preview && <pre>{preview}</pre>}
          {draft.version > 0 && <button className="button secondary" disabled={!test.trim() || busy} onClick={() => {
            const input = JSON.stringify([draft.id, draft.version, test.trim()])
            if (testRequest.current?.input !== input) testRequest.current = { input, key: crypto.randomUUID() }
            setBusy(true)
            void api.testProfile(draft.id, test.trim(), testRequest.current.key).then((job) => {
              setTestJob(job.id); testRequest.current = null
            }, setError).finally(() => setBusy(false))
          }}>Gespeichertes Profil testen</button>}
          {testJob && <Link className="text-link" to={'/admin/playground?job=' + testJob}>Testauftrag öffnen</Link>}
        </details>
        {versions.length > 0 && <details><summary>Versionshistorie</summary>{versions.map((row) => <details key={row.version}>
          <summary>Version {row.version}</summary><pre>{row.settings.systemPrompt || 'Standardinstruktion'}</pre>
          <button className="button secondary" onClick={() => setDraft({ ...draft, ...row.settings })}>Als neue Version übernehmen</button>
        </details>)}</details>}
      </section>}
    </div>
  </div>
}
