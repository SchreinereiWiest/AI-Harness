import { fileURLToPath } from 'node:url'
import { config as dotenv } from 'dotenv'
import { z } from 'zod'

export function loadEnv() {
  // Quellcode und Build lesen dieselbe .env im Workspace. Prozessvariablen haben Vorrang.
  const path = import.meta.url.endsWith('/dist/src/config.js') ? '../../../../.env' : '../../../.env'
  dotenv({ path: fileURLToPath(new URL(path, import.meta.url)), quiet: true })
}

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/ })
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5100),
  DATABASE_URL: postgresUrl,
  // Für den Origin-Vergleich zählt die öffentliche Adresse mit Schema und gegebenenfalls Port.
  APP_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:5175')
    .refine((value) => value === URL.parse(value)?.origin),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(12),
}).refine((config) => config.NODE_ENV !== 'production' || config.APP_ORIGIN.startsWith('https://'), {
  path: ['APP_ORIGIN'],
})

export function readDatabaseUrl() {
  const result = postgresUrl.safeParse(process.env.DATABASE_URL)
  if (!result.success) throw new Error('Invalid configuration: DATABASE_URL')
  return result.data
}

export function readConfig() {
  loadEnv()
  const result = configSchema.safeParse(process.env)
  if (!result.success) {
    // Variablennamen reichen zur Diagnose und halten Zugangsdaten aus der Fehlermeldung heraus.
    const keys = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))]
    throw new Error(`Invalid or missing configuration: ${keys.join(', ')}`)
  }
  return result.data
}

export type Config = ReturnType<typeof readConfig>
