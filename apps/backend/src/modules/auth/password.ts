import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const options = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
// Auch für eine unbekannte E-Mail läuft scrypt. Das gleicht die Dauer der Passwortprüfung an.
const dummyHash = `scrypt:${randomBytes(16).toString('hex')}:${randomBytes(32).toString('hex')}`

function deriveKey(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, options, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16)
  const key = await deriveKey(password, salt)
  // Das Format speichert neben dem Hash auch das individuelle Salt für die spätere Prüfung.
  return `scrypt:${salt.toString('hex')}:${key.toString('hex')}`
}

export async function verifyPassword(password: string, stored: string | undefined) {
  const [, salt, hash] = (stored ?? dummyHash).split(':')
  const expected = Buffer.from(hash, 'hex')
  const actual = await deriveKey(password, Buffer.from(salt, 'hex'))
  return timingSafeEqual(actual, expected) && stored !== undefined
}
