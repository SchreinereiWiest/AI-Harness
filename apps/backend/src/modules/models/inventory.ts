import type { ModelDeployment, NodeModels, NodeReference, ServiceCheck } from '@ai-harness/shared'
import type { CatalogEntry, RunningEntry } from '../../adapters/compute/ollama.js'

function matchingModel(catalog: CatalogEntry, running: RunningEntry) {
  return catalog.name === running.name &&
    (catalog.digest === null || running.digest === null || catalog.digest === running.digest)
}

export function modelInventory(
  node: NodeReference,
  catalog: ServiceCheck,
  running: ServiceCheck,
  installed: CatalogEntry[],
  loaded: RunningEntry[],
): NodeModels {
  const models: ModelDeployment[] = []
  const active = new Set(loaded)
  const byName = new Map<string, RunningEntry[]>()
  for (const model of loaded) {
    const group = byName.get(model.name)
    if (group) group.push(model)
    else byName.set(model.name, [model])
  }
  const runningKnown = running.state === 'reachable' && !running.stale
  const installedKnown = catalog.state === 'reachable' && !catalog.stale

  for (const model of installed) {
    const matches = byName.get(model.name) ?? []
    const match = matches.find((entry) => active.has(entry) && entry.digest === model.digest) ??
      matches.find((entry) => active.has(entry) && matchingModel(model, entry))
    if (match) active.delete(match)
    models.push({
      ...model,
      digest: model.digest ?? match?.digest ?? null,
      family: model.family ?? match?.family ?? null,
      quantization: model.quantization ?? match?.quantization ?? null,
      capabilities: model.capabilities ?? match?.capabilities ?? null,
      installed: installedKnown ? true : null,
      loadState: runningKnown ? match ? 'loaded' : 'unloaded' : 'unknown',
      vramBytes: runningKnown ? match?.vramBytes ?? null : null,
      contextLength: runningKnown ? match?.contextLength ?? null : null,
      expiresAt: runningKnown ? match?.expiresAt ?? null : null,
      residentDigest: runningKnown ? match?.digest ?? null : null,
    })
  }
  for (const model of active) {
    models.push({
      ...model,
      installed: installedKnown ? false : null,
      diskBytes: null,
      loadState: runningKnown ? 'loaded' : 'unknown',
      residentDigest: runningKnown ? model.digest : null,
      vramBytes: runningKnown ? model.vramBytes : null,
      contextLength: runningKnown ? model.contextLength : null,
    })
  }
  return { node, catalog, running, models: models.sort((a, b) => a.name.localeCompare(b.name)) }
}
