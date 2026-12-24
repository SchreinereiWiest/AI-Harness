import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../../generated/prisma/client.js'

// Der PostgreSQL-Adapter verwaltet den Verbindungspool, den Prisma beim Shutdown schließt.
export function createDatabase(databaseUrl: string) {
  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2500,
    statement_timeout: 5000,
    idleTimeoutMillis: 30_000,
  })
  return new PrismaClient({ adapter })
}

export type Database = ReturnType<typeof createDatabase>

export async function checkDatabase(db: Database, inference = false) {
  try {
    // Eine erfolgreiche Abfrage bestätigt die Verbindung und das lokale Harness-Schema.
    // Leere Tabellen sind bei einer frischen Installation gültig.
    await db.$queryRaw`
      SELECT EXISTS (SELECT 1 FROM "User"), EXISTS (SELECT 1 FROM "Session"), EXISTS (SELECT 1 FROM "ComputeNode")
    `
    if (inference) await db.$queryRaw`SELECT EXISTS (SELECT 1 FROM "InferenceJob")`
    return true
  } catch {
    return false
  }
}
