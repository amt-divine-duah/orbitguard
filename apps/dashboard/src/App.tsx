import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardState, DemoProgress, FirewallAuditEvent } from "./types";

function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function eventBadgeLabel(ev: FirewallAuditEvent): string {
  if (ev.kind === "PAYMENT_APPROVED") return "APPROVED";
  if (ev.kind === "CONTROL_ACTION") return "CONTROL TX";
  if (ev.guardrailCode && ev.contractErrorCode) {
    return `BLOCKED · ${ev.guardrailCode} (#${ev.contractErrorCode})`;
  }
  return "BLOCKED";
}

type IncomingStateFrame = Omit<DashboardState, "events"> & {
  events?: FirewallAuditEvent[];
};

export function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [connected, setConnected] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [demoProgress, setDemoProgress] = useState<DemoProgress | null>(null);

  // Editable policy inputs seeded once via ref (prevents SSE reconnect on first state frame)
  const [maxPerTxInput, setMaxPerTxInput] = useState("5.00");
  const [dailyLimitInput, setDailyLimitInput] = useState("10.00");
  const [customMerchant, setCustomMerchant] = useState("");
  const policyInitializedRef = useRef(false);

  useEffect(() => {
    let closed = false;
    const es = new EventSource("/api/stream");

    es.onopen = () => {
      if (!closed) {
        setConnected(true);
        setErrorMsg(null);
      }
    };

    es.addEventListener("state", (evt) => {
      const next = JSON.parse((evt as MessageEvent).data) as IncomingStateFrame;
      setState((prev) => ({
        ...next,
        events: next.events ?? prev?.events ?? [],
      }));
      if (!policyInitializedRef.current) {
        setMaxPerTxInput(next.agent.policy.maxPerTxDisplay);
        setDailyLimitInput(next.agent.policy.dailyLimitDisplay);
        policyInitializedRef.current = true;
      }
    });

    es.addEventListener("audit", (evt) => {
      const incoming = JSON.parse((evt as MessageEvent).data) as FirewallAuditEvent;
      setState((prev) => {
        if (!prev) return prev;
        if (prev.events.some((e) => e.id === incoming.id)) return prev;
        const events = [incoming, ...prev.events].slice(0, 100);
        const approvedCount = events.filter((e) => e.kind === "PAYMENT_APPROVED").length;
        const blockedCount = events.filter((e) => e.kind === "PAYMENT_BLOCKED").length;
        return {
          ...prev,
          events,
          stats: { approvedCount, blockedCount, totalAttempts: approvedCount + blockedCount },
        };
      });
    });

    es.addEventListener("demo", (evt) => {
      const progress = JSON.parse((evt as MessageEvent).data) as DemoProgress;
      setDemoProgress(progress);
    });

    es.onerror = () => {
      if (!closed) setConnected(false);
    };

    return () => {
      closed = true;
      es.close();
    };
  }, []);

  async function postAction(label: string, url: string, body?: unknown): Promise<boolean> {
    setBusyAction(label);
    setErrorMsg(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const text = await res.text();
      let data: { error?: string } = {};
      if (text) {
        try {
          data = JSON.parse(text) as { error?: string };
        } catch {
          data = { error: text.slice(0, 200) };
        }
      }
      if (!res.ok) {
        throw new Error(data.error || `Request failed (HTTP ${res.status})`);
      }
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusyAction(null);
    }
  }

  const spendPercent = useMemo(() => {
    if (!state) return 0;
    const spent = BigInt(state.agent.spent24h);
    const limit = BigInt(state.agent.policy.dailyLimit);
    if (limit <= 0n) return 0;
    const pct = Number((spent * 100n) / limit);
    return Math.min(100, Math.max(0, pct));
  }, [state]);

  const symbol = state?.token.symbol ?? "XLM";
  const allowlistSet = new Set(state?.agent.policy.allowedMerchants ?? []);

  const displayedMerchants = useMemo(() => {
    if (!state) return [];
    const known = state.identities.knownMerchants;
    const knownAddrs = new Set(known.map((m) => m.address));
    const extras = state.agent.policy.allowedMerchants
      .filter((addr) => !knownAddrs.has(addr))
      .map((addr) => ({
        address: addr,
        name: "Custom Merchant",
        endpoints: ["Allowlisted manually"],
      }));
    return [...known, ...extras];
  }, [state]);

  const isRunningDemo = Boolean(state?.demoRunning || demoProgress?.running);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon" aria-hidden="true">
            OG
          </div>
          <div>
            <h1>OrbitGuard — Agent Spend Firewall</h1>
            <p className="brand-sub">
              On-chain Soroban Policy Vault + Live x402 Inspector on Stellar Protocol 30
            </p>
          </div>
        </div>

        <div className="topbar-actions">
          <div className="network-pill">
            <span className={`dot ${connected ? "" : "offline"}`} />
            <span>{connected ? "TESTNET LIVE" : "CONNECTING…"}</span>
            {state && (
              <>
                <span>·</span>
                <a href={state.contractExplorerUrl} target="_blank" rel="noreferrer">
                  {shortAddr(state.contractId)} ↗
                </a>
              </>
            )}
          </div>

          <button
            className="btn-primary"
            disabled={!state || isRunningDemo || Boolean(busyAction)}
            onClick={() => void postAction("demo", "/api/demo/run")}
          >
            {isRunningDemo ? "Running Demo Agent…" : "▶ Run Demo Agent"}
          </button>
        </div>
      </header>

      {demoProgress && (
        <div className="demo-banner">
          <div>
            <strong>Demo Agent:</strong> {demoProgress.message}
          </div>
          {demoProgress.running && (
            <span className="badge badge-warn">
              STEP {demoProgress.step} / {demoProgress.total}
            </span>
          )}
        </div>
      )}

      {errorMsg && <div className="error-banner">⚠ {errorMsg}</div>}

      {!state ? (
        <div className="card">
          Connecting to OrbitGuard Proxy on Stellar Testnet… Make sure <code>npm run dev</code> is
          running.
        </div>
      ) : (
        <>
          <section className="kpi-grid">
            <div className="card">
              <div className="card-label">
                <span>Vault Balance</span>
                <span>SEP-41 {symbol}</span>
              </div>
              <div className="kpi-value">
                {state.vault.balanceDisplay} {symbol}
              </div>
              <div className="kpi-meta">
                <span>Owner holds custody</span>
                <button
                  className="btn-secondary"
                  disabled={Boolean(busyAction) || isRunningDemo}
                  onClick={() => void postAction("fund", "/api/control/fund", { amount: "10" })}
                >
                  {busyAction === "fund" ? "Funding…" : `+10 ${symbol}`}
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-label">
                <span>Rolling 24h Budget</span>
                <span>{spendPercent}% used</span>
              </div>
              <div className="kpi-value">
                {state.agent.spent24hDisplay} / {state.agent.policy.dailyLimitDisplay} {symbol}
              </div>
              <div className="progress-track">
                <div
                  className={`progress-fill ${spendPercent >= 80 ? "warn" : ""}`}
                  style={{ width: `${spendPercent}%` }}
                />
              </div>
              <div className="kpi-meta">
                <span>
                  Remaining: {state.agent.remaining24hDisplay} {symbol}
                </span>
                <span>
                  Max/Tx: {state.agent.policy.maxPerTxDisplay} {symbol}
                </span>
              </div>
            </div>

            <div className="card">
              <div className="card-label">
                <span>On-Chain Kill Switch</span>
                <span
                  className={`badge ${state.agent.policy.active ? "badge-approved" : "badge-blocked"}`}
                >
                  {state.agent.policy.active ? "ACTIVE" : "REVOKED"}
                </span>
              </div>
              <div className="kpi-value">
                {state.agent.policy.active ? "Agent Permitted" : "Agent Frozen"}
              </div>
              <div className="kpi-meta">
                <span>Instant contract-level toggle</span>
                <button
                  className={state.agent.policy.active ? "btn-danger" : "btn-success"}
                  disabled={Boolean(busyAction) || isRunningDemo}
                  onClick={() =>
                    void postAction("kill-switch", "/api/control/kill-switch", {
                      active: !state.agent.policy.active,
                    })
                  }
                >
                  {busyAction === "kill-switch"
                    ? "Signing…"
                    : state.agent.policy.active
                      ? "Engage Kill Switch"
                      : "Reactivate Agent"}
                </button>
              </div>
            </div>

            <div className="card">
              <div className="card-label">
                <span>Firewall Telemetry</span>
                <span>{state.agent.txCount} on-chain txs</span>
              </div>
              <div className="kpi-value">
                {state.stats.approvedCount} ✓ &nbsp;/&nbsp; {state.stats.blockedCount} ✕
              </div>
              <div className="kpi-meta">
                <span>
                  Lifetime settled: {state.agent.totalSpentLifetimeDisplay} {symbol}
                </span>
              </div>
            </div>
          </section>

          <section className="main-grid">
            <div className="stack">
              <div className="card">
                <h2 className="section-title">Manual x402 Agent Test Bench</h2>
                <p className="section-desc">
                  Simulate an AI agent hitting paid HTTP 402 endpoints through OrbitGuard.
                </p>
                <div className="endpoint-list">
                  <div className="endpoint-row">
                    <div>
                      <div className="endpoint-name">GET /api/market-sentiment</div>
                      <div className="endpoint-sub">2.50 {symbol} · AlphaPulse (Approved)</div>
                    </div>
                    <button
                      className="btn-secondary"
                      disabled={Boolean(busyAction) || isRunningDemo}
                      onClick={() =>
                        void postAction("call-1", "/api/agent/call", {
                          path: "/api/market-sentiment",
                        })
                      }
                    >
                      {busyAction === "call-1" ? "Calling…" : "Call API"}
                    </button>
                  </div>

                  <div className="endpoint-row">
                    <div>
                      <div className="endpoint-name">GET /api/untrusted-scraper</div>
                      <div className="endpoint-sub">2.50 {symbol} · ShadyData (Unapproved)</div>
                    </div>
                    <button
                      className="btn-secondary"
                      disabled={Boolean(busyAction) || isRunningDemo}
                      onClick={() =>
                        void postAction("call-2", "/api/agent/call", {
                          path: "/api/untrusted-scraper",
                        })
                      }
                    >
                      {busyAction === "call-2" ? "Calling…" : "Call API"}
                    </button>
                  </div>

                  <div className="endpoint-row">
                    <div>
                      <div className="endpoint-name">GET /api/deep-research</div>
                      <div className="endpoint-sub">
                        6.00 {symbol} · Current Max/Tx: {state.agent.policy.maxPerTxDisplay}{" "}
                        {symbol}
                      </div>
                    </div>
                    <button
                      className="btn-secondary"
                      disabled={Boolean(busyAction) || isRunningDemo}
                      onClick={() =>
                        void postAction("call-3", "/api/agent/call", {
                          path: "/api/deep-research",
                        })
                      }
                    >
                      {busyAction === "call-3" ? "Calling…" : "Call API"}
                    </button>
                  </div>
                </div>
              </div>

              <div className="card">
                <h2 className="section-title">On-Chain Guardrails</h2>
                <p className="section-desc">
                  Atomically updated via <code>update_limits()</code> without touching Kill Switch
                  or allowlist.
                </p>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void postAction("policy", "/api/control/policy", {
                      maxPerTx: maxPerTxInput,
                      dailyLimit: dailyLimitInput,
                    });
                  }}
                >
                  <div className="form-row">
                    <div className="field">
                      <label htmlFor="maxPerTx">Max Per Tx ({symbol})</label>
                      <input
                        id="maxPerTx"
                        value={maxPerTxInput}
                        onChange={(e) => setMaxPerTxInput(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="dailyLimit">Rolling 24h Limit ({symbol})</label>
                      <input
                        id="dailyLimit"
                        value={dailyLimitInput}
                        onChange={(e) => setDailyLimitInput(e.target.value)}
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    className="btn-secondary"
                    disabled={Boolean(busyAction) || isRunningDemo}
                  >
                    {busyAction === "policy" ? "Updating On-Chain…" : "Update Limits On-Chain"}
                  </button>
                </form>
              </div>

              <div className="card">
                <h2 className="section-title">
                  <span>Merchant Allowlist</span>
                  <span className="badge badge-control">{allowlistSet.size} allowed</span>
                </h2>
                <p className="section-desc">
                  Payments to any address outside this list revert with{" "}
                  <code>MerchantNotAllowed (#4)</code>.
                </p>

                {displayedMerchants.map((m) => {
                  const allowed = allowlistSet.has(m.address);
                  return (
                    <div className="merchant-row" key={m.address}>
                      <div>
                        <div style={{ fontSize: "13px", fontWeight: 600 }}>{m.name}</div>
                        <div className="mono-addr">{shortAddr(m.address)}</div>
                      </div>
                      <button
                        className={allowed ? "btn-secondary" : "btn-success"}
                        disabled={Boolean(busyAction) || isRunningDemo}
                        onClick={() =>
                          void postAction(`merchant-${m.address}`, "/api/control/merchants", {
                            action: allowed ? "remove" : "add",
                            address: m.address,
                          })
                        }
                      >
                        {busyAction === `merchant-${m.address}`
                          ? "Updating…"
                          : allowed
                            ? "Remove"
                            : "Allowlist"}
                      </button>
                    </div>
                  );
                })}

                <form
                  className="inline-add"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!customMerchant.trim()) return;
                    void postAction("add-custom", "/api/control/merchants", {
                      action: "add",
                      address: customMerchant.trim(),
                    }).then((ok) => {
                      if (ok) setCustomMerchant("");
                    });
                  }}
                >
                  <input
                    placeholder="Add custom Stellar G... or C... address"
                    value={customMerchant}
                    onChange={(e) => setCustomMerchant(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn-secondary"
                    disabled={Boolean(busyAction) || isRunningDemo || !customMerchant.trim()}
                  >
                    Add
                  </button>
                </form>
              </div>

              <div className="card">
                <h2 className="section-title">On-Chain Identities</h2>
                <div className="identities-box">
                  <div>
                    <strong>Contract:</strong>{" "}
                    <a href={state.contractExplorerUrl} target="_blank" rel="noreferrer">
                      {shortAddr(state.contractId)} ↗
                    </a>
                  </div>
                  <div>
                    <strong>Owner:</strong> {shortAddr(state.identities.owner)}
                  </div>
                  <div>
                    <strong>Agent:</strong> {shortAddr(state.identities.agent)}
                  </div>
                  <div>
                    <strong>Token ({symbol}):</strong> {shortAddr(state.token.id)}
                  </div>
                </div>
              </div>
            </div>

            <div className="card">
              <h2 className="section-title">
                <span>Live Firewall &amp; Settlement Inspector</span>
                <span className="mono-addr">{state.events.length} events</span>
              </h2>
              <p className="section-desc">
                Real-time stream of every x402 payment attempt, on-chain block reason, and Stellar
                Testnet transaction hash.
              </p>

              <div className="feed-list">
                {state.events.length === 0 ? (
                  <div className="feed-empty">
                    No events yet. Click <strong>▶ Run Demo Agent</strong> above (or any endpoint on
                    the left) to watch OrbitGuard settle approved x402 calls and block violations on
                    Stellar Testnet.
                  </div>
                ) : (
                  state.events.map((ev) => {
                    const cls =
                      ev.kind === "PAYMENT_APPROVED"
                        ? "approved"
                        : ev.kind === "PAYMENT_BLOCKED"
                          ? "blocked"
                          : "control";
                    const badgeCls =
                      ev.kind === "PAYMENT_APPROVED"
                        ? "badge-approved"
                        : ev.kind === "PAYMENT_BLOCKED"
                          ? "badge-blocked"
                          : "badge-control";
                    return (
                      <article className={`event-item ${cls}`} key={ev.id}>
                        <div className="event-head">
                          <span className="event-resource">{ev.resource}</span>
                          <span className={`badge ${badgeCls}`}>{eventBadgeLabel(ev)}</span>
                        </div>
                        <div className="event-reason">{ev.reason}</div>
                        <div className="event-meta">
                          <span>{formatTime(ev.timestamp)}</span>
                          {ev.amountDisplay && <span>Amount: {ev.amountDisplay}</span>}
                          {ev.merchantName && <span>Merchant: {ev.merchantName}</span>}
                          <span>Latency: {ev.latencyMs}ms</span>
                          {ev.ledger && <span>Ledger #{ev.ledger}</span>}
                          {ev.stellarExpertUrl && ev.txHash && (
                            <a href={ev.stellarExpertUrl} target="_blank" rel="noreferrer">
                              Tx {ev.txHash.slice(0, 10)}… ↗
                            </a>
                          )}
                        </div>
                      </article>
                    );
                  })
                )}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
