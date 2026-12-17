/**
 * pfire-docs #312 / #313 — Admin recalculation endpoints (the Recalculation
 * panel's backend surface).
 *
 * GET  /api/admin/recalc/status                    — wallets' runner + per-portfolio state
 * POST /api/admin/recalc/:portfolioId/recompute    — force a recalculation pass
 *
 * Both proxy wallets' internal routes through the
 * `internalServiceUrl(process.env.API_WALLETS_URL, …, "wallets")` allowlist —
 * the internal endpoints have no auth of their own (same trust model as
 * `/internal/apply-split`), so the admin JWT + `portfoliost_admin` group gate
 * applied by the `admin` router in index.ts is what protects them. The
 * recompute proxy deliberately drops no ownership information: the wallets
 * internal route has no ownership check by design (the admin acts on other
 * users' portfolios), and the caller's identity is carried in the logs.
 *
 * Error handling mirrors market-data.ts / sheets-sync.ts: wallets unreachable
 * (or answering non-2xx / non-JSON) → 502 + log. A status panel that silently
 * rendered an empty table while wallets was down would be worse than none —
 * and a recompute button that silently did nothing would be worse still.
 */
import { Hono } from "hono"
import { internalServiceUrl } from "./internal-url.js"

// ── Local mirror of the wallets contract (pfire-docs #312) ──────────────────
// The shape source of truth is @marx-org/contracts `RecalcStatus` (what
// wallets types its route against); this is the established local-mirror
// pattern for admin proxies (see sheets-sync/price-audit in the SPA client).

export interface RecalcStatusRunnerTask {
  portfolioId: string
  enqueuedAt: string
}

export interface RecalcStatusRunner {
  active: { portfolioId: string; startedAt: string } | null
  queued: RecalcStatusRunnerTask[]
  /** Portfolios whose mutation-coalescing grace timer has not fired yet. */
  gracePending: string[]
}

export interface RecalcStatusBackfill {
  status: "pending" | "complete" | "failed"
  startedAt: string | null
  completedAt: string | null
  errorMessage: string | null
}

export interface RecalcStatusCharting {
  status: "pending" | "complete" | "failed" | "stale"
  /** Earliest date whose chart facts are stale; null when current. */
  dirtyFrom: string | null
  version: number
  updatedAt: string
}

export interface RecalcStatusPortfolio {
  portfolioId: string
  name: string
  /** Null when the portfolio has no persisted backfill row yet. */
  backfill: RecalcStatusBackfill | null
  /** Null when the portfolio has never been projected. */
  charting: RecalcStatusCharting | null
}

export interface RecalcStatus {
  generatedAt: string
  runner: RecalcStatusRunner
  portfolios: RecalcStatusPortfolio[]
}

const UPSTREAM_TIMEOUT_MS = 10_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function registerRecalcStatusRoutes(admin: Hono) {
  admin.get("/recalc/status", async (c) => {
    const walletsUrl = internalServiceUrl(process.env.API_WALLETS_URL, "", "wallets")
    if (!walletsUrl) {
      console.error("[recalc-status] API_WALLETS_URL not configured")
      return c.json({ error: "API_WALLETS_URL not configured" }, 502)
    }
    try {
      const res = await fetch(`${walletsUrl}/internal/recalc-status`, {
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      const text = await res.text()
      if (!res.ok) {
        console.error("[recalc-status] wallets responded", res.status, text.slice(0, 200))
        return c.json({ error: `wallets responded ${res.status}` }, 502)
      }
      let body: RecalcStatus
      try {
        body = JSON.parse(text) as RecalcStatus
      } catch {
        console.error("[recalc-status] wallets returned non-JSON:", text.slice(0, 200))
        return c.json({ error: "Upstream error" }, 502)
      }
      return c.json(body)
    } catch (err) {
      console.error("[recalc-status] wallets unreachable", err)
      return c.json({ error: "Upstream unavailable" }, 502)
    }
  })

  // pfire-docs #313 — force a recalculation pass for one portfolio. Proxies
  // wallets' POST /internal/recompute/:portfolioId (the same core as the
  // user-facing recompute route: FULL delete+rebuild by default,
  // ?mode=upsert additive). The response means "queued", not "done" — the
  // status endpoint above shows the drain.
  admin.post("/recalc/:portfolioId/recompute", async (c) => {
    const portfolioId = c.req.param("portfolioId")
    if (!UUID_RE.test(portfolioId)) {
      return c.json({ error: "portfolioId must be a uuid" }, 422)
    }
    const walletsUrl = internalServiceUrl(process.env.API_WALLETS_URL, "", "wallets")
    if (!walletsUrl) {
      console.error("[recalc] recompute: API_WALLETS_URL not configured")
      return c.json({ error: "API_WALLETS_URL not configured" }, 502)
    }
    const mode = c.req.query("mode") === "upsert" ? "?mode=upsert" : ""
    try {
      const res = await fetch(`${walletsUrl}/internal/recompute/${portfolioId}${mode}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      const text = await res.text()
      // A missing portfolio is the caller's 404, not an upstream failure.
      if (res.status === 404) {
        return c.json({ error: "Portfolio not found" }, 404)
      }
      if (!res.ok) {
        console.error("[recalc] recompute rejected", res.status, text.slice(0, 200))
        return c.json({ error: `wallets responded ${res.status}` }, 502)
      }
      let body: { backfillStatus: string }
      try {
        body = JSON.parse(text) as { backfillStatus: string }
      } catch {
        console.error("[recalc] recompute returned non-JSON:", text.slice(0, 200))
        return c.json({ error: "Upstream error" }, 502)
      }
      return c.json(body)
    } catch (err) {
      console.error("[recalc] recompute: wallets unreachable", err)
      return c.json({ error: "Upstream unavailable" }, 502)
    }
  })
}
