import assert from "node:assert/strict"
import test from "node:test"
import { hashPassword } from "../../lib/auth"
import { createSqliteFixture } from "./sqlite-store"

const PRIVATE_PASSWORD = "a-private-test-password"

test("an existing admin account moves from the published password to the private one", async () => {
  const saved = process.env.LEARN_ADMIN_PASSWORD
  delete process.env.LEARN_ADMIN_PASSWORD
  const { database, close } = await createSqliteFixture()
  try {
    const { authenticateUser } = await import("../../lib/data")
    database.prepare("INSERT INTO users (id, username, email, name, password_hash, role) VALUES ('user_admin', 'admin', 'admin@learn.local', 'LEARN Admin', ?, 'admin')")
      .run(await hashPassword("Admin123456!"))
    database.prepare("INSERT INTO user_sessions (id, user_id, token_hash, expires_at) VALUES ('old', 'user_admin', 'old', '2999-01-01')").run()

    assert.equal(await authenticateUser("admin", "Admin123456!"), null)

    process.env.LEARN_ADMIN_PASSWORD = PRIVATE_PASSWORD
    assert.equal(await authenticateUser("admin", "Admin123456!"), null)
    assert.equal(database.prepare("SELECT count(*) AS total FROM user_sessions").get()?.total, 1)

    assert.equal((await authenticateUser("admin", PRIVATE_PASSWORD))?.role, "admin")
    assert.equal(database.prepare("SELECT count(*) AS total FROM user_sessions").get()?.total, 0)

    delete process.env.LEARN_ADMIN_PASSWORD
    assert.equal((await authenticateUser("admin", PRIVATE_PASSWORD))?.id, "user_admin")
  } finally {
    if (saved === undefined) delete process.env.LEARN_ADMIN_PASSWORD
    else process.env.LEARN_ADMIN_PASSWORD = saved
    close()
  }
})
