import { createHash, randomBytes } from 'node:crypto'
import type { Database } from '../../db/client.js'

// Diese Felder dürfen über die API zurückgegeben werden. Der Passwort-Hash dient nur dem Login.
const publicUser = { id: true, email: true, role: true } as const

// Im Cookie steht das zufällige Token. Die Datenbank verwendet seinen Hash für die Suche.
function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function createAuthRepository(db: Database) {
  return {
    findAccount(email: string) {
      return db.user.findUnique({
        where: { email },
        select: { ...publicUser, passwordHash: true },
      })
    },
    async createSession(userId: string, ttlMs: number, previousToken?: string) {
      const token = randomBytes(32).toString('base64url')
      const now = new Date()
      // Das Ersetzen der bisherigen Cookie-Sitzung und das Anlegen der neuen Sitzung sind atomar.
      await db.$transaction([
        db.session.deleteMany({
          where: {
            OR: [
              { userId, expiresAt: { lte: now } },
              ...(previousToken ? [{ tokenHash: digest(previousToken) }] : []),
            ],
          },
        }),
        db.session.create({
          data: { tokenHash: digest(token), userId, expiresAt: new Date(now.getTime() + ttlMs) },
        }),
      ])
      return token
    },
    async findSessionUser(token: string) {
      // Die Abfrage prüft die Ablaufzeit und lädt die aktuelle Rolle für die Autorisierung.
      const session = await db.session.findUnique({
        where: { tokenHash: digest(token), expiresAt: { gt: new Date() } },
        select: { user: { select: publicUser } },
      })
      return session?.user
    },
    async deleteSession(token: string) {
      await db.session.deleteMany({ where: { tokenHash: digest(token) } })
    },
  }
}
