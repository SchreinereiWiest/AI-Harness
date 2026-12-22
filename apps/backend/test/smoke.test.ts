import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/app.js'
import type { Config } from '../src/config.js'
import { createDatabase } from '../src/db/client.js'
import { hashPassword } from '../src/modules/auth/password.js'

const origin = 'https://harness.example.test'

async function start(t: TestContext, databaseUrl: string) {
  const config: Config = {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 5100,
    DATABASE_URL: databaseUrl,
    APP_ORIGIN: origin,
    SESSION_TTL_HOURS: 1,
  }
  const database = createDatabase(databaseUrl)
  const server = createApp(config, database).listen(0, config.HOST)
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await database.$disconnect()
  })
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    database,
    api: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}/api${path}`, init),
  }
}

test('health remains live if the database is down and errors include a request ID', async (t) => {
  const { api } = await start(t, 'postgresql://test:test@127.0.0.1:1/test')
  const health = await api('/health')
  assert.equal(health.status, 200)
  assert.equal((await health.json()).status, 'ok')

  const readiness = await api('/ready')
  assert.equal(readiness.status, 503)
  assert.deepEqual(await readiness.json(), { status: 'unavailable', checks: { database: 'down' } })

  const unauthenticated = await api('/admin/access')
  assert.equal(unauthenticated.status, 401)
  const { error } = await unauthenticated.json()
  assert.equal(error.code, 'SESSION_REQUIRED')
  assert.equal(error.requestId, unauthenticated.headers.get('X-Request-Id'))
  assert.match(error.requestId, /^[0-9a-f-]{36}$/)
})

const testDatabase = process.env.TEST_DATABASE_URL

test('migrated PostgreSQL supports readiness, roles, session expiry and revocation', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to a migrated test database.',
}, async (t) => {
  assert.ok(testDatabase)
  const { api, database } = await start(t, testDatabase)
  const adminEmail = `admin-${randomUUID()}@example.test`
  const userEmail = `user-${randomUUID()}@example.test`
  const password = `test-${randomUUID()}`
  const passwordHash = await hashPassword(password)
  const accounts = [{ email: adminEmail, role: 'ADMIN' as const }, { email: userEmail, role: 'USER' as const }]

  try {
    await database.user.createMany({ data: accounts.map((account) => ({ ...account, passwordHash })) })

    const readiness = await api('/ready')
    assert.equal(readiness.status, 200)
    assert.deepEqual(await readiness.json(), { status: 'ready', checks: { database: 'up' } })

    function login(email: string, requestOrigin = origin, secret = password) {
      return api('/auth/login', {
        method: 'POST',
        headers: { Origin: requestOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: secret }),
      })
    }

    assert.equal((await login(adminEmail, 'https://other.example.test')).status, 403)
    assert.equal((await login(adminEmail, origin, `wrong-${password}`)).status, 401)

    const loginAdmin = await login(adminEmail)
    assert.equal(loginAdmin.status, 200)
    const cookieHeader = loginAdmin.headers.get('Set-Cookie') ?? ''
    assert.match(cookieHeader, /^__Host-harness-session=/)
    assert.match(cookieHeader, /; HttpOnly/)
    assert.match(cookieHeader, /; Secure/)
    assert.match(cookieHeader, /; SameSite=Lax/)
    const adminCookie = cookieHeader.split(';')[0]
    const admin = await loginAdmin.json()
    assert.equal(admin.user.role, 'ADMIN')
    assert.deepEqual(Object.keys(admin.user).sort(), ['email', 'id', 'role'])

    const loginUser = await login(userEmail)
    assert.equal(loginUser.status, 200)
    const user = await loginUser.json()
    const userCookie = (loginUser.headers.get('Set-Cookie') ?? '').split(';')[0]
    assert.equal((await api('/auth/session', { headers: { Cookie: userCookie } })).status, 200)
    assert.equal((await api('/admin/access', { headers: { Cookie: userCookie } })).status, 403)
    assert.equal((await api('/admin/access', { headers: { Cookie: adminCookie } })).status, 200)

    await database.session.updateMany({ where: { userId: user.user.id }, data: { expiresAt: new Date(0) } })
    assert.equal((await api('/auth/session', { headers: { Cookie: userCookie } })).status, 401)

    const logout = await api('/auth/logout', {
      method: 'POST',
      headers: { Origin: origin, Cookie: adminCookie },
    })
    assert.equal(logout.status, 204)
    assert.equal((await api('/auth/session', { headers: { Cookie: adminCookie } })).status, 401)
  } finally {
    await database.user.deleteMany({ where: { email: { in: [adminEmail, userEmail] } } })
  }
})
