import assert from "node:assert/strict"
import test from "node:test"
import { hashPassword, verifyPassword } from "../../lib/auth"
import type { DatabaseClient } from "../../lib/db"
import { configuredStarterPassword, verifyAccountPassword } from "../../lib/starter-accounts"

const PRIVATE_PASSWORD = "a-private-test-password"

function recordingClient() {
  const calls: { text: string; values: unknown[] }[] = []
  const client: DatabaseClient = {
    async query(text, values = []) {
      calls.push({ text, values })
      return { rows: [], rowCount: 0 }
    },
  }
  return { calls, client }
}

test("published starter passwords are refused even when the stored hash matches", async () => {
  for (const [id, password] of [["user_admin", "Admin123456!"], ["user_learner", "Learn123456!"]]) {
    const { calls, client } = recordingClient()
    const account = { id, passwordHash: await hashPassword(password) }
    assert.equal(await verifyAccountPassword(client, account, password, {}), false)
    assert.equal(await verifyAccountPassword(client, account, password, { LEARN_ADMIN_PASSWORD: password, LEARN_LEARNER_PASSWORD: password }), false)
    assert.equal(calls.length, 0)
  }
})

test("the configured admin password replaces the old hash and ends old sessions", async () => {
  const { calls, client } = recordingClient()
  const env = { LEARN_ADMIN_PASSWORD: PRIVATE_PASSWORD }
  const account = { id: "user_admin", passwordHash: await hashPassword("Admin123456!") }

  assert.equal(await verifyAccountPassword(client, account, "wrong-password", env), false)
  assert.equal(calls.length, 0)

  assert.equal(await verifyAccountPassword(client, account, PRIVATE_PASSWORD, env), true)
  assert.equal(calls.length, 2)
  assert.match(calls[0].text, /^UPDATE users SET password_hash/)
  assert.equal(calls[0].values[1], "user_admin")
  assert.match(calls[1].text, /^DELETE FROM user_sessions WHERE user_id/)
  assert.deepEqual(calls[1].values, ["user_admin"])

  const rotated = { id: "user_admin", passwordHash: String(calls[0].values[0]) }
  assert.equal(await verifyPassword(PRIVATE_PASSWORD, rotated.passwordHash), true)
  assert.equal(await verifyAccountPassword(client, rotated, PRIVATE_PASSWORD, env), true)
  assert.equal(calls.length, 2)
})

test("ordinary accounts keep their own password", async () => {
  const { calls, client } = recordingClient()
  const account = { id: "user_someone", passwordHash: await hashPassword("their-own-password") }
  const env = { LEARN_ADMIN_PASSWORD: PRIVATE_PASSWORD }
  assert.equal(await verifyAccountPassword(client, account, "their-own-password", env), true)
  assert.equal(await verifyAccountPassword(client, account, PRIVATE_PASSWORD, env), false)
  assert.equal(calls.length, 0)
})

test("starter passwords must be private and long enough", () => {
  assert.equal(configuredStarterPassword("user_admin", {}), null)
  assert.equal(configuredStarterPassword("user_admin", { LEARN_ADMIN_PASSWORD: "short" }), null)
  assert.equal(configuredStarterPassword("user_admin", { LEARN_ADMIN_PASSWORD: "Admin123456!" }), null)
  assert.equal(configuredStarterPassword("user_admin", { LEARN_ADMIN_PASSWORD: PRIVATE_PASSWORD }), PRIVATE_PASSWORD)
  assert.equal(configuredStarterPassword("user_learner", { LEARN_ADMIN_PASSWORD: PRIVATE_PASSWORD }), null)
})
