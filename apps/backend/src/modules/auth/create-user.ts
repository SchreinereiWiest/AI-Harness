import { stdin } from 'node:process'
import { loadEnv, readDatabaseUrl } from '../../config.js'
import { createDatabase } from '../../db/client.js'
import { Prisma } from '../../../generated/prisma/client.js'
import { hashPassword } from './password.js'
import { emailSchema, passwordSchema, roleSchema } from './validation.js'

// E-Mail und Rolle kommen aus der Kommandozeile. Das Passwort wird separat über stdin übergeben.
async function createUser() {
  const [email, role = 'ADMIN'] = process.argv.slice(2)
  const parsedEmail = emailSchema.safeParse(email)
  const parsedRole = roleSchema.safeParse(role)
  if (!parsedEmail.success || !parsedRole.success || stdin.isTTY) {
    throw new Error('Provide an email, role (ADMIN or USER), and a password on stdin.')
  }

  let input = ''
  stdin.setEncoding('utf8')
  for await (const chunk of stdin) {
    input += chunk
    if (input.length > 130) throw new Error('Password must contain 15 to 128 characters.')
  }
  // Nur den Zeilenumbruch der Eingabe entfernen. Leerzeichen können zum Passwort gehören.
  const password = passwordSchema.safeParse(input.replace(/\r?\n$/, ''))
  if (!password.success) throw new Error('Password must contain 15 to 128 characters.')

  loadEnv()
  const db = createDatabase(readDatabaseUrl())
  try {
    await db.user.create({
      data: { email: parsedEmail.data, role: parsedRole.data, passwordHash: await hashPassword(password.data) },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new Error('That account already exists.')
    }
    throw new Error('Account creation failed. Check database connectivity and migrations.')
  } finally {
    await db.$disconnect()
  }
  console.info('Account created.')
}

createUser().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Account creation failed.')
  process.exitCode = 1
})
