import { Hono } from "hono"
import { pino } from "pino"
import { validateJwt, userIdentityMiddleware, requireGroup } from "./auth.js"
import { moduleMeta } from "./meta.js"
import { registerJobsRoutes } from "./jobs.js"
import { registerSheetsSyncRoutes, SHEETS_SYNC_JOB_NAME, sheetsSyncImage } from "./sheets-sync.js"
import { registerPriceAuditRoutes } from "./price-audit.js"
import { CASH_AUDIT_JOB_NAME, registerCashAuditRoutes } from "./cash-audit.js"
import { registerFxBackfillRoutes } from "./fx-backfill.js"
import { registerMarketDataRoutes, setMarketDataDb } from "./market-data.js"
import { registerBondCatalogueRoutes, setBondCatalogueDb } from "./bond-catalogue.js"
import { registerRecalcStatusRoutes } from "./recalc-status.js"
import { registerTopologyRoutes } from "./topology.js"
import { registerListingOverrideRoutes, setListingOverridesDb } from "./listing-overrides.js"
import { probeServiceMetas } from "./service-probe.js"
import { listJobVersions, listServiceImages } from "./jobs-version.js"
import { metricsRouteHandler } from "./instrumentation.js"
import { internalServiceUrl } from "./internal-url.js"
import type { components } from "./generated/api-types"

type AdminUser = components["schemas"]["AdminUser"]
type AdminUserListResponse = components["schemas"]["AdminUserListResponse"]

const app = new Hono()

const log = pino({ base: { service: "portfoliost-admin" } })
app.use("*", async (c, next) => {
  const start = Date.now()
  await next()
  log.info({
    method: c.req.method,
    path: c.req.path,
    status: c.res.status,
    duration_ms: Date.now() - start,
    request_id: c.req.header("x-request-id") ?? undefined,
  })
})

app.get("/metrics", metricsRouteHandler)

app.get("/health", (c) => c.json({ status: "ok" }))

// D4 — module identity/verification endpoint
app.get("/__meta", (c) => c.json(moduleMeta()))

// D9 — edge auth preflight: 204 when the bearer token validates, 401 otherwise
app.get("/internal/verify", validateJwt, (c) => c.body(null, 204))

// D50 — admin API: all /api/admin/* routes require valid JWT + portfoliost_admin group
const admin = new Hono()
admin.use("*", userIdentityMiddleware, requireGroup("portfoliost_admin"))

// D46 — system versions: aggregate /__meta from all modules
admin.get("/system/versions", async (c) => {
  const results = await probeServiceMetas()

  // Jobs run as standalone containers in the portfoliost set — report the
  // image ref currently pinned in the cluster (read live from the k8s API),
  // plus the schedule and suspend flag so the SPA can tell a scheduled job
  // from a suspended one (§80.1).
  const jobs = (await listJobVersions()).map((j) => ({
    service: j.name,
    version: j.version,
    impl: j.impl,
    ...(j.schedule ? { schedule: j.schedule } : {}),
    ...(j.suspended ? { suspended: true } : {}),
  }))

  // sheets-sync is an on-demand jobshot Job (no CronJob) — its image is pinned in
  // the admin HelmRelease and supplied via SHEETS_SYNC_IMAGE. `sheetsSyncImage()`
  // throws when it is absent rather than falling back to a stale tag, so catch it
  // HERE: one unconfigured job must not 500 the entire versions page, which is the
  // page an operator opens precisely when something is misconfigured. The error
  // text is surfaced in the version field so the cause is visible in the UI.
  try {
    jobs.push({ service: SHEETS_SYNC_JOB_NAME, version: sheetsSyncImage(), impl: "job" })
    jobs.push({ service: CASH_AUDIT_JOB_NAME, version: sheetsSyncImage(), impl: "job" })
  } catch (err) {
    jobs.push({
      service: SHEETS_SYNC_JOB_NAME,
      version: `not configured — ${err instanceof Error ? err.message : String(err)}`,
      impl: "job",
    })
    jobs.push({
      service: CASH_AUDIT_JOB_NAME,
      version: `not configured — ${err instanceof Error ? err.message : String(err)}`,
      impl: "job",
    })
  }

  // Service pods are Deployments too — attach the full image ref so the SPA
  // can show "version + image" consistently with the job entries.
  const images = new Map((await listServiceImages()).map((d) => [d.name, d.image]))
  const servicesOut = results.map(({ name: svcName, reachable: _reachable, ...r }) => {
    const image = images.get(svcName)
    return image ? { ...r, image } : r
  })

  return c.json({ services: [...servicesOut, ...jobs], fetchedAt: new Date().toISOString() })
})

// D47 — proxy to instruments admin FX rates (§48: fx_rates moved to instruments)
admin.get("/currencies/rates", async (c) => {
  const instrumentsUrl = internalServiceUrl(process.env.API_INSTRUMENTS_URL, "", "instruments")
  if (!instrumentsUrl) return c.json({ items: [], pagination: { total: 0, page: 1, per_page: 50, total_pages: 0 } })

  const params = new URLSearchParams()
  for (const key of ["page", "per_page", "sort_by", "sort_dir", "base_currency", "quote_currency", "date_from", "date_to"]) {
    const val = c.req.query(key)
    if (val) params.set(key, val)
  }

  try {
    const authHeader = c.req.header("Authorization") ?? ""
    const res = await fetch(`${instrumentsUrl}/api/admin/fx-rates?${params}`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = { error: text }
    }
    return c.json(body, res.status as any)
  } catch (error) {
    console.error("FX-rates proxy failed:", error)
    return c.json({ error: "Upstream unavailable" }, 502)
  }
})

// D48b — users: call users-auth + enrich with OIDC UserInfo
admin.get("/users", async (c) => {
  const usersAuthUrl = internalServiceUrl(process.env.API_USERS_AUTH_URL, "", "users-auth")
  if (!usersAuthUrl) {
    const empty: AdminUserListResponse = {
      items: [],
      pagination: { total: 0, page: 1, per_page: 50, total_pages: 0 },
    }
    return c.json(empty)
  }

  const params = new URLSearchParams()
  for (const key of ["page", "per_page", "search"]) {
    const val = c.req.query(key)
    if (val) params.set(key, val)
  }

  try {
    const authHeader = c.req.header("Authorization") ?? ""
    const listRes = await fetch(`${usersAuthUrl}/api/users/admin/list?${params}`, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(5000),
    })
    const listText = await listRes.text()
    let listBody: {
      items: Array<{ userId: string; lastLogin: string | null; createdAt: string }>
      pagination: { total: number; page: number; per_page: number; total_pages: number }
    }
    try {
      listBody = JSON.parse(listText)
    } catch {
      console.error("users-auth admin/list returned non-JSON:", listRes.status, listText.slice(0, 200))
      return c.json({ error: "Upstream error" }, 502)
    }

    // Identity comes from the PocketID Admin API (X-API-KEY) — never stored
    // in portfoliost. Unconfigured/unreachable PocketID degrades to nulls.
    const pocketId = await fetchPocketIdUsers()

    const items = listBody.items.map((item): AdminUser => {
      const identity = pocketId.get(item.userId)
      return {
        id: item.userId,
        email: identity?.email ?? null,
        firstName: identity?.firstName ?? null,
        lastName: identity?.lastName ?? null,
        groups: identity?.groups ?? [],
        lastLogin: item.lastLogin ?? null,
        createdAt: item.createdAt,
      }
    })

    const response: AdminUserListResponse = { items, pagination: listBody.pagination }
    return c.json(response)
  } catch (error) {
    console.error("users proxy failed:", error)
    return c.json({ error: "Upstream unavailable" }, 502)
  }
})

interface PocketIdIdentity {
  email: string | null
  firstName: string | null
  lastName: string | null
  groups: string[]
}

async function fetchPocketIdUsers(): Promise<Map<string, PocketIdIdentity>> {
  const map = new Map<string, PocketIdIdentity>()
  const baseUrl = internalServiceUrl(process.env.POCKETID_BASE_URL, "", "pocket-id")
  const apiKey = process.env.POCKETID_ADMIN_API_KEY
  if (!baseUrl || !apiKey) return map

  try {
    const res = await fetch(`${baseUrl}/api/users`, {
      headers: { "X-API-KEY": apiKey },
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) {
      console.error("PocketID /api/users failed:", res.status)
      return map
    }
    const body = await res.json() as {
      data?: Array<{
        id: string
        email?: string | null
        firstName?: string | null
        lastName?: string | null
        isAdmin?: boolean
        userGroups?: Array<{ name?: string } | string>
      }>
    }
    for (const u of body.data ?? []) {
      const groups = (u.userGroups ?? []).map((g) => (typeof g === "string" ? g : String(g?.name ?? ""))).filter(Boolean)
      if (u.isAdmin && !groups.includes("pocketid_admin")) groups.push("pocketid_admin")
      map.set(u.id, {
        email: u.email ?? null,
        firstName: u.firstName ?? null,
        lastName: u.lastName ?? null,
        groups,
      })
    }
  } catch (error) {
    console.error("PocketID identity fetch failed:", error)
  }
  return map
}

// N — stooq import jobs
registerJobsRoutes(admin)
// §24.9 — Google Sheets sync (admin-triggered jobshot Job)
registerSheetsSyncRoutes(admin)
// §72 — price audit (admin-triggered jobshot Job; script lives in the wallets image)
registerPriceAuditRoutes(admin)
registerCashAuditRoutes(admin)
// §72.24 — the FX history importer has existed since D25 and is wired to nothing.
registerFxBackfillRoutes(admin)
registerMarketDataRoutes(admin)
registerBondCatalogueRoutes(admin)
registerTopologyRoutes(admin)
registerListingOverrideRoutes(admin)
// pfire-docs #312 — recalculation status (proxies wallets /internal/recalc-status)
registerRecalcStatusRoutes(admin)

app.route("/api/admin", admin)

export default app
