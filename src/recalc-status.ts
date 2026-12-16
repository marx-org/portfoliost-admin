/**
 * pfire-docs #312 — Admin recalculation-status proxy.
 *
 * GET /api/admin/recalc/status — proxies wallets' `GET /internal/recalc-status`
 * (the in-process runner snapshot joined with each portfolio's persisted
 * backfill metadata and charting projection state) so the SPA's Recalculation
 * tab can render it. The internal endpoint has no auth of its own — same trust
 * model as `/internal/apply-split`, reached through the same
 * `internalServiceUrl(process.env.API_WALLETS_URL, …, "wallets")` allowlist —
 * so the admin JWT + `portfoliost_admin` group gate applied by the `admin`
 * router in index.ts is what protects it.
 *
 * Error handling mirrors market-data.ts / sheets-sync.ts: wallets unreachable
 * (or answering non-2xx / non-JSON) → 502 + log. A status panel that silently
 * rendered an empty table while wallets was down would be worse than none.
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
}
