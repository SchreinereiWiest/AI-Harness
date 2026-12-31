export type ApplicationType = 'CP' | 'DESIGN' | 'HOME' | 'TRADING' | 'GENERIC'
export type ApplicationMode = 'MOCK' | 'TEST' | 'LIVE'
export interface ApplicationIntegrationInput {
  version: number
  type: ApplicationType
  name: string
  targetRef: string
  mode: ApplicationMode
  scopes: string[]
  enabled: boolean
  drain: boolean
}

export interface ApplicationIntegration extends ApplicationIntegrationInput {
  id: string
  status: string
  checkedAt: string | null
}

export interface ApplicationIntegrations {
  entries: ApplicationIntegration[]
  targets: { id: string; type: ApplicationType; allowLive: boolean }[]
  catalog: { type: ApplicationType; scopes: string[]; contract: string;
    operations: { id: string; scope: string; effect: string; dataClass: string }[] }[]
}
