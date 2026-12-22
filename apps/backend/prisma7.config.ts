import { defineConfig } from 'prisma/config'
import { loadEnv } from './src/config.js'

loadEnv()

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Migrationen können eine eigene direkte Verbindung mit Rechten für Schemaänderungen verwenden.
  datasource: { url: process.env.DIRECT_DATABASE_URL ?? process.env.DATABASE_URL },
})
