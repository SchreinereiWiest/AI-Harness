import type { TaskType } from './workspace.js'

export type ArtifactImage = {
  kind: 'IMAGE'; id: string; mime: 'image/png'; sha256: string; byteLength: number
  width: number; height: number; dataPolicy: 'LOCAL_ONLY'
  provenance?: { id: string; templateHash: string; seed: number; width: number; height: number;
    sourceRevision: string; checkpointSha256: string }
}

export type ArtifactInputRef = { id: string; revision: 1; sha256: string }

export type ArtifactContent = ArtifactImage | { kind: 'MARKDOWN' | 'DRAFT' | 'CODE'; text: string } |
  { kind: 'TABLE'; columns: string[]; rows: string[][] } | { kind: 'LIST'; items: string[] }

export interface Artifact {
  id: string
  title: string
  turnId: string
  conversationId: string
  task: { id: string; type: TaskType }
  createdAt: string
  version: number
  versions: number[]
  content: ArtifactContent
  original: boolean
}

export type NoticeKind = 'COMPLETED' | 'FAILED' | 'APPROVAL'
export interface Notice {
  id: string
  kind: NoticeKind
  task: { id: string; type: TaskType }
  conversationId: string | null
  at: string
  read: boolean
}
export interface WorkspacePreferences {
  profileId?: string
  outputTokens?: number
  voice?: string
  autoPlayback?: boolean
  completed: boolean
  failed: boolean
  approval: boolean
  muted: boolean
}
