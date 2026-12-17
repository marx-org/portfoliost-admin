import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import app from "./index.js"

// pfire-docs #312 — GET /api/admin/recalc/status proxies wallets'
// /internal/recalc-status. The route sits behind the admin JWT + group gate
// (admin.use("*") in index.ts), so the interesting cases are the upstream
// ones: passthrough, unreachable → 502, non-2xx → 502, non-JSON → 502,
// unconfigured URL → 502.

const adminHeaders = {
  "X-User-Id": "admin-1",
  "X-User-Email": "admin@example.com",
  "X-User-Groups": "portfoliost_admin",
}

const FIXTURE = {
  generatedAt: "2026-12-16T21:00:00.000Z",
  runner: {
    active: { portfolioId: "11111111-1111-1111-1111-111111111111", startedAt: "2026-12-16T20:59:58.000Z" },
    queued: [{ portfolioId: "22222222-2222-2222-2222-222222222222", enqueuedAt: "2026-12-16T20:59:50.000Z" }],
    gracePending: ["33333333-3333-3333-3333-333333333333"],
  },
  portfolios: [
    {
      portfolioId: "11111111-1111-1111-1111-111111111111",
      name: "Transakcje",
      backfill: {
        status: "pending" as const,
        startedAt: "2026-12-16T20:59:58.000Z",
        completedAt: null,
        errorMessage: null,
      },
      charting: { status: "stale" as const, dirtyFrom: "2026-01-15", version: 4, updatedAt: "2026-12-16T20:30:00.000Z" },
    },
  ],
}

describe("GET /api/admin/recalc/status (pfire-docs #312)", () => {
  let origFetch: typeof globalThis.fetch
  let origWalletsUrl: string | undefined

  beforeEach(() => {
    origFetch = globalThis.fetch
    origWalletsUrl = process.env.API_WALLETS_URL
    process.env.API_WALLETS_URL = "http://wallets-test:3000"
  })

  afterEach(() => {
    globalThis.fetch = origFetch
    if (origWalletsUrl !== undefined) process.env.API_WALLETS_URL = origWalletsUrl
    else delete process.env.API_WALLETS_URL
  })

  it("rejects missing auth", async () => {
    const res = await app.request("/api/admin/recalc/status")
    expect(res.status).toBe(401)
  })

  it("passes the wallets response through untouched", async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : (input as Request).url)
      return new Response(JSON.stringify(FIXTURE), {
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const res = await app.request("/api/admin/recalc/status", { headers: adminHeaders })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(FIXTURE)
    expect(urls).toEqual(["http://wallets-test:3000/internal/recalc-status"])
  })

  it("returns 502 when wallets is unreachable", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as typeof fetch

    const res = await app.request("/api/admin/recalc/status", { headers: adminHeaders })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Upstream unavailable" })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("returns 502 when wallets answers non-2xx", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "Internal error" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })) as typeof fetch

    const res = await app.request("/api/admin/recalc/status", { headers: adminHeaders })
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error).toContain("500")
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("returns 502 when wallets answers non-JSON", async () => {
    globalThis.fetch = (async () =>
      new Response("<html>gateway</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })) as typeof fetch

    const res = await app.request("/api/admin/recalc/status", { headers: adminHeaders })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Upstream error" })
  })

  it("returns 502 when API_WALLETS_URL is not configured", async () => {
    delete process.env.API_WALLETS_URL
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const res = await app.request("/api/admin/recalc/status", { headers: adminHeaders })
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error).toContain("API_WALLETS_URL")
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

// ── pfire-docs #313 — POST /api/admin/recalc/:portfolioId/recompute ─────────

const PF_ID = "11111111-1111-4111-8111-111111111111"

describe("POST /api/admin/recalc/:portfolioId/recompute (pfire-docs #313)", () => {
  let origFetch: typeof globalThis.fetch
  let origWalletsUrl: string | undefined

  beforeEach(() => {
    origFetch = globalThis.fetch
    origWalletsUrl = process.env.API_WALLETS_URL
    process.env.API_WALLETS_URL = "http://wallets-test:3000"
  })

  afterEach(() => {
    globalThis.fetch = origFetch
    if (origWalletsUrl !== undefined) process.env.API_WALLETS_URL = origWalletsUrl
    else delete process.env.API_WALLETS_URL
  })

  it("rejects missing auth", async () => {
    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, { method: "POST" })
    expect(res.status).toBe(401)
  })

  it("422s a non-uuid portfolio id without calling wallets", async () => {
    let called = false
    globalThis.fetch = (async () => {
      called = true
      return new Response("{}")
    }) as typeof fetch
    const res = await app.request("/api/admin/recalc/not-a-uuid/recompute", {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(422)
    expect(called).toBe(false)
  })

  it("passes the queued response through and calls the internal route (full mode)", async () => {
    const calls: Array<{ url: string; method: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: typeof input === "string" ? input : (input as Request).url, method: init?.method ?? "GET" })
      return new Response(JSON.stringify({ backfillStatus: "pending" }), {
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ backfillStatus: "pending" })
    expect(calls).toEqual([{ url: `http://wallets-test:3000/internal/recompute/${PF_ID}`, method: "POST" }])
  })

  it("forwards mode=upsert", async () => {
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : (input as Request).url)
      return new Response(JSON.stringify({ backfillStatus: "pending" }), {
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch

    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute?mode=upsert`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(200)
    expect(urls).toEqual([`http://wallets-test:3000/internal/recompute/${PF_ID}?mode=upsert`])
  })

  it("passes a wallets 404 through as 404 (the caller's error, not an upstream failure)", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "NotFound" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })) as typeof fetch
    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(404)
  })

  it("returns 502 when wallets is unreachable", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as typeof fetch
    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Upstream unavailable" })
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("returns 502 when wallets answers non-2xx", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    globalThis.fetch = (async () =>
      new Response("boom", { status: 500, headers: { "content-type": "text/plain" } })) as typeof fetch
    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(502)
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("returns 502 when API_WALLETS_URL is not configured", async () => {
    delete process.env.API_WALLETS_URL
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const res = await app.request(`/api/admin/recalc/${PF_ID}/recompute`, {
      method: "POST",
      headers: adminHeaders,
    })
    expect(res.status).toBe(502)
    expect((await res.json()).error).toContain("API_WALLETS_URL")
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})
