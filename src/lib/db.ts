import { getD1Database, type D1DatabaseLike } from "./cloudflare"

export type QueryResultRow = Record<string, unknown>
export interface DatabaseStatement {
  sql: string
  params?: unknown[]
}
export interface DatabaseResult<T = QueryResultRow> {
  rows: T[]
  rowCount: number
}
export type CloudflareRuntimeMode = "cloudflare-binding" | "cloudflare-api" | "vercel" | "docker" | "local"

export interface DatabaseClient {
  query<T = QueryResultRow>(text: string, values?: unknown[]): Promise<{
    rows: T[]
    rowCount: number
  }>
}

interface RuntimeEnv {
  [key: string]: string | undefined
}

interface D1ApiConfig {
  accountId: string
  apiToken?: string
  apiEmail?: string
  globalApiKey?: string
  databaseId: string
}

type D1ApiResponse<T> = {
  success?: boolean
  errors?: { message?: string }[]
  result?: Array<{
    success?: boolean
    results?: T[]
    meta?: { changes?: number }
    error?: string
  }>
}

function getProcessEnv(): RuntimeEnv {
  return typeof process === "undefined" ? {} : process.env
}

export async function getMergedEnv(): Promise<RuntimeEnv> {
  const bindings = await import("./cloudflare").then((module) => module.getCloudflareBindings())
  const bindingEnv = bindings ? Object.fromEntries(
    Object.entries(bindings).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  ) : {}
  return { ...getProcessEnv(), ...bindingEnv }
}

export function normalizeD1Sql(text: string, values: unknown[] = []) {
  const orderedValues: unknown[] = []
  const sql = text
    .replace(/\$(\d+)/g, (_match, index: string) => {
      orderedValues.push(values[Number(index) - 1])
      return "?"
    })
    .replace(/::jsonb/g, "")
    .replace(/::int/g, "")
    .replace(/::timestamptz/g, "")
    .replace(/::date/g, "")
    .replace(/now\(\)/gi, "datetime('now')")
  return { sql, values: orderedValues.length ? orderedValues : values }
}

export function getD1ApiConfig(env: RuntimeEnv = getProcessEnv()): D1ApiConfig | null {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim()
  const apiToken = env.CLOUDFLARE_API_TOKEN?.trim()
  const apiEmail = env.CLOUDFLARE_EMAIL?.trim()
  const globalApiKey = (env.CLOUDFLARE_GLOBAL_API_KEY || env.CLOUDFLARE_API_KEY)?.trim()
  const databaseId = env.CLOUDFLARE_D1_DATABASE_ID?.trim()
  if (!accountId || !databaseId || (!apiToken && (!apiEmail || !globalApiKey))) return null
  return apiToken
    ? { accountId, apiToken, databaseId }
    : { accountId, apiEmail, globalApiKey, databaseId }
}

export function getCloudflareRuntimeMode(input: {
  env?: RuntimeEnv
  hasD1Binding?: boolean
} = {}): CloudflareRuntimeMode {
  if (input.hasD1Binding) return "cloudflare-binding"
  if (getD1ApiConfig(input.env || getProcessEnv())) {
    if ((input.env || getProcessEnv()).VERCEL) return "vercel"
    if ((input.env || getProcessEnv()).DOCKER_ENV === "true") return "docker"
    return "cloudflare-api"
  }
  return "local"
}

export function isD1ReadStatement(sql: string) {
  const firstWord = sql.trim().split(/\s+/, 1)[0]?.toLowerCase()
  return firstWord === "select" || firstWord === "with" || firstWord === "pragma"
}

export async function getDatabaseRuntimeMode(): Promise<CloudflareRuntimeMode> {
  return getCloudflareRuntimeMode({
    env: await getMergedEnv(),
    hasD1Binding: Boolean(await getD1Database()),
  })
}

export async function isDatabaseConfigured() {
  return Boolean((await getD1Database()) || getD1ApiConfig(await getMergedEnv()))
}

async function queryD1Binding<T>(text: string, values: unknown[]) {
  const d1 = await getD1Database()
  if (!d1) return null

  const normalized = normalizeD1Sql(text, values)
  const statement = d1.prepare(normalized.sql)
  const bound = normalized.values.length ? statement.bind(...normalized.values) : statement
  if (!isD1ReadStatement(normalized.sql)) {
    const result = await bound.run()
    return {
      rows: [] as T[],
      rowCount: result.meta?.changes ?? 0,
    }
  }

  const result = await bound.all<T>()
  const rows = (result.results || []) as T[]
  return {
    rows,
    rowCount: rows.length,
  }
}

function d1ApiUrl(config: D1ApiConfig) {
  return `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.databaseId}/query`
}

async function queryD1Api<T>(text: string, values: unknown[]) {
  const config = getD1ApiConfig(await getMergedEnv())
  if (!config) {
    throw new Error("Cloudflare D1 is not configured. Set LEARN_DB binding or Cloudflare D1 API credentials.")
  }

  const normalized = normalizeD1Sql(text, values)
  const response = await fetch(d1ApiUrl(config), {
    method: "POST",
    headers: {
      ...(config.apiToken
        ? { authorization: `Bearer ${config.apiToken}` }
        : { "x-auth-email": String(config.apiEmail), "x-auth-key": String(config.globalApiKey) }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ sql: normalized.sql, params: normalized.values }),
  })
  const json = await response.json().catch(() => ({})) as D1ApiResponse<T>
  if (!response.ok || json.success === false) {
    const message = json.errors?.map((error) => error.message).filter(Boolean).join("; ") || "Cloudflare D1 API query failed."
    throw new Error(message)
  }

  const result = Array.isArray(json.result) ? json.result[0] : null
  if (result?.success === false) throw new Error(result.error || "Cloudflare D1 API statement failed.")
  const rows = (result?.results || []) as T[]
  const isRead = isD1ReadStatement(normalized.sql)
  return {
    rows,
    rowCount: isRead ? rows.length : result?.meta?.changes ?? rows.length,
  }
}

export async function query<T = QueryResultRow>(
  text: string,
  values: unknown[] = [],
): Promise<{ rows: T[]; rowCount: number }> {
  try {
    const bindingResult = await queryD1Binding<T>(text, values)
    if (bindingResult) return bindingResult
  } catch (error) {
    if (!getD1ApiConfig(await getMergedEnv())) throw error
  }
  return queryD1Api<T>(text, values)
}

function normalizeBatchResults<T>(statements: DatabaseStatement[], results: NonNullable<D1ApiResponse<T>["result"]>): DatabaseResult<T>[] {
  if (results.length !== statements.length) throw new Error("Cloudflare D1 returned an incomplete batch result.")
  return results.map((result, index) => {
    if (result.success === false) throw new Error(result.error || "Cloudflare D1 batch statement failed.")
    const rows = result.results || []
    if (isD1ReadStatement(statements[index].sql)) return { rows, rowCount: rows.length }
    const changes = result.meta?.changes
    if (typeof changes !== "number" || !Number.isSafeInteger(changes) || changes < 0) {
      throw new Error("Cloudflare D1 batch result omitted a valid change count.")
    }
    return { rows, rowCount: changes }
  })
}

/** Executes one transaction against an explicit binding, including a D1 session. */
export async function queryBatchWithBinding<T = QueryResultRow>(
  binding: Pick<D1DatabaseLike, "prepare" | "batch">,
  statements: DatabaseStatement[],
): Promise<DatabaseResult<T>[]> {
  const prepared = statements.map(({ sql, params }) => {
    const normalized = normalizeD1Sql(sql, params)
    const statement = binding.prepare(normalized.sql)
    return normalized.values.length ? statement.bind(...normalized.values) : statement
  })
  return normalizeBatchResults(statements, await binding.batch<T>(prepared))
}

/** A failed or lost transaction response is never replayed through another transport. */
export async function queryBatch<T = QueryResultRow>(statements: DatabaseStatement[]): Promise<DatabaseResult<T>[]> {
  if (!statements.length) return []
  const binding = await getD1Database()
  if (binding) return queryBatchWithBinding<T>(binding, statements)

  const config = getD1ApiConfig(await getMergedEnv())
  if (!config) throw new Error("Cloudflare D1 is not configured. Set LEARN_DB binding or D1 API credentials.")
  const response = await fetch(d1ApiUrl(config), {
    method: "POST",
    headers: {
      ...(config.apiToken
        ? { authorization: `Bearer ${config.apiToken}` }
        : { "x-auth-email": String(config.apiEmail), "x-auth-key": String(config.globalApiKey) }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ batch: statements.map(({ sql, params }) => {
      const normalized = normalizeD1Sql(sql, params)
      return { sql: normalized.sql, params: normalized.values }
    }) }),
  })
  const json = await response.json() as D1ApiResponse<T>
  if (!response.ok || json.success === false) {
    throw new Error(json.errors?.map(error => error.message).filter(Boolean).join("; ") || "Cloudflare D1 batch failed.")
  }
  if (!Array.isArray(json.result)) throw new Error("Cloudflare D1 returned no batch results.")
  return normalizeBatchResults(statements, json.result)
}

