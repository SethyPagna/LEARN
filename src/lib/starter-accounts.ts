import { hashPassword, timingSafeEqualText, verifyPassword } from "./auth"
import type { DatabaseClient } from "./db"

type RuntimeEnv = Record<string, string | undefined>

export const starterAccounts = [
  { id: "user_admin", username: "admin", email: "admin@learn.local", name: "LEARN Admin", role: "admin" },
  { id: "user_learner", username: "learner", email: "learner@learn.local", name: "Demo Learner", role: "learner" },
] as const

export const MIN_STARTER_PASSWORD_LENGTH = 12

const STARTER_PASSWORD_KEYS = new Map([
  ["user_admin", "LEARN_ADMIN_PASSWORD"],
  ["user_learner", "LEARN_LEARNER_PASSWORD"],
])

// Earlier versions published these in the README and on the login page.
const PUBLISHED_PASSWORDS = new Set(["Admin123456!", "Learn123456!"])

export function configuredStarterPassword(userId: string, env: RuntimeEnv = process.env) {
  const key = STARTER_PASSWORD_KEYS.get(userId)
  const password = key ? env[key] : undefined
  if (!password || password.length < MIN_STARTER_PASSWORD_LENGTH || PUBLISHED_PASSWORDS.has(password)) return null
  return password
}

export async function verifyAccountPassword(
  client: DatabaseClient,
  account: { id: string; passwordHash: string },
  password: string,
  env: RuntimeEnv = process.env,
) {
  if (!STARTER_PASSWORD_KEYS.has(account.id)) return verifyPassword(password, account.passwordHash)
  if (PUBLISHED_PASSWORDS.has(password)) return false

  const configured = configuredStarterPassword(account.id, env)
  if (!configured) return verifyPassword(password, account.passwordHash)
  if (!timingSafeEqualText(password, configured)) return false

  if (!(await verifyPassword(password, account.passwordHash))) {
    await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [await hashPassword(password), account.id])
    await client.query("DELETE FROM user_sessions WHERE user_id = $1", [account.id])
  }
  return true
}
