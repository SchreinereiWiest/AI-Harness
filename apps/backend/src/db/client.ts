import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../../generated/prisma/client.js'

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

export async function checkDatabase(db: Database) {
  try {
    await db.$queryRaw`SELECT EXISTS (SELECT 1 FROM "User"), EXISTS (SELECT 1 FROM "Session")`
    return true
  } catch {
    return false
  }
}
