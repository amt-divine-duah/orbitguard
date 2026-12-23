import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardState, DemoProgress, FirewallAuditEvent } from "./types";

type EventFilter = "all" | "approved" | "blocked" | "control";

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function shortAddr(addr: string): string {
  if (!addr || addr.length < 14) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-6)}`;
}

function formatTime(iso: string): string {
  return timeFormatter.format(new Date(iso));
}

function eventBadgeLabel(ev: FirewallAuditEvent): string {
  if (ev.kind === "PAYMENT_APPROVED") return "APPROVED";
  if (ev.kind === "CONTROL_ACTION") return "CONTROL TX";
  if (ev.guardrailCode && ev.contractErrorCode) {
    return `BLOCKED · ${ev.guardrailCode} (#${ev.contractErrorCode})`;
  }
  return "BLOCKED";
}

function explorerAccountUrl(network: string, addr: string): string {
  const slug = network === "mainnet" || network === "public" ? "public" : "testnet";
  const kind = addr.startsWith("C") ? "contract" : "account";
  return `https://stellar.expert/explorer/${slug}/${kind}/${addr}`;
}

function readInitialFilter(): EventFilter {
  const param = new URLSearchParams(window.location.search).get("filter");
  if (param === "approved" || param === "blocked" || param === "control") return param;
  return "all";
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
  const [filter, setFilter] = useState<EventFilter>(readInitialFilter);
  const [copiedId, setCopiedId] = useState<string | null>(null);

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

  function updateFilter(next: EventFilter) {
    setFilter(next);
    const url = new URL(window.location.href);
    if (next === "all") url.searchParams.delete("filter");
    else url.searchParams.set("filter", next);
    window.history.replaceState({}, "", url);
  }

  async function copyAddress(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(key);
      setTimeout(() => setCopiedId((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // ignore clipboard denial in insecure contexts
    }
  }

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

  const filterCounts = useMemo(() => {
    const events = state?.events ?? [];
    return {
      all: events.length,
      approved: events.filter((e) => e.kind === "PAYMENT_APPROVED").length,
      blocked: events.filter((e) => e.kind === "PAYMENT_BLOCKED").length,
      control: events.filter((e) => e.kind === "CONTROL_ACTION").length,
    };
  }, [state?.events]);

  const filteredEvents = useMemo(() => {
    const events = state?.events ?? [];
    if (filter === "all") return events;
    if (filter === "approved") return events.filter((e) => e.kind === "PAYMENT_APPROVED");
    if (filter === "blocked") return events.filter((e) => e.kind === "PAYMENT_BLOCKED");
    return events.filter((e) => e.kind === "CONTROL_ACTION");
  }, [state?.events, filter]);

  const isRunningDemo = Boolean(state?.demoRunning || demoProgress?.running);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to main content
      </a>

      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2.5L20 6v5.5c0 4.8-3.3 8.6-8 10-4.7-1.4-8-5.2-8-10V6l8-3.5Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="11.5" r="2.75" fill="currentColor" />
            </svg>
          </div>
          <div>
            <div className="brand-title-row">
              <h1 translate="no">OrbitGuard</h1>
              <span className="protocol-chip" translate="no">
                STELLAR PROTOCOL 30
              </span>
            </div>
            <p className="brand-sub">
              Agent Spend Firewall &amp; Live x402 Inspector on Soroban
            </p>
          </div>
        </div>

        <div className="topbar-actions">
          <div className="network-pill" translate="no">
            <span className={`dot ${connected ? "" : "offline"}`} aria-hidden="true" />
            <span>{connected ? "TESTNET LIVE" : "RECONNECTING…"}</span>
            {state && (
              <>
                <span aria-hidden="true">·</span>
                <a href={state.contractExplorerUrl} target="_blank" rel="noreferrer">
                  {shortAddr(state.contractId)} ↗
                </a>
              </>
            )}
          </div>

          <button
            type="button"
            className="btn-primary"
            disabled={!state || isRunningDemo || Boolean(busyAction)}
            onClick={() => void postAction("demo", "/api/demo/run")}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M4 2.5v11l9.5-5.5L4 2.5Z" />
            </svg>
            {isRunningDemo ? "Running Demo Agent…" : "Run Demo Agent"}
          </button>
        </div>
      </header>

      <nav className="flow-strip" aria-label="OrbitGuard payment flow">
        <div className="flow-step">
          <span className="flow-num">1</span>
          <div style={{ minWidth: 0 }}>
            <div className="flow-label">AI Agent Requests API</div>
            <div className="flow-sub">Receives HTTP 402 + nonce</div>
          </div>
        </div>
        <div className="flow-step">
          <span className="flow-num">2</span>
          <div style={{ minWidth: 0 }}>
            <div className="flow-label">Soroban Policy Check</div>
            <div className="flow-sub">Caps, allowlist &amp; kill switch</div>
          </div>
        </div>
        <div className="flow-step">
          <span className="flow-num">3</span>
          <div style={{ minWidth: 0 }}>
            <div className="flow-label">Fee-Bump Settlement</div>
            <div className="flow-sub">Agent key only, never owner</div>
          </div>
        </div>
        <div className="flow-step">
          <span className="flow-num">4</span>
          <div style={{ minWidth: 0 }}>
            <div className="flow-label">XDR Event Verified</div>
            <div className="flow-sub">API unlocks paid response</div>
          </div>
        </div>
      </nav>

      <div aria-live="polite">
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

        {errorMsg && (
          <div className="error-banner" role="alert">
            <strong>Action failed:</strong> {errorMsg}
          </div>
        )}
      </div>

      <main id="main-content">
        {!state ? (
          <div className="card">
            Connecting to OrbitGuard Proxy on Stellar Testnet… Start the stack with{" "}
            <code>npm run dev</code>.
          </div>
        ) : (
          <>
            <section className="kpi-grid" aria-label="Vault telemetry">
              <div className="card">
                <div className="card-label">
                  <span>Vault Balance</span>
                  <span translate="no">SEP-41 {symbol}</span>
                </div>
                <div className="kpi-value">
                  {state.vault.balanceDisplay} {symbol}
                </div>
                <div className="kpi-meta">
                  <span>Owner holds custody</span>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={Boolean(busyAction) || isRunningDemo}
                    onClick={() => void postAction("fund", "/api/control/fund", { amount: "10" })}
                  >
                    {busyAction === "fund" ? "Funding…" : `Top Up +10 ${symbol}`}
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
                <div
                  className="progress-track"
                  role="progressbar"
                  aria-valuenow={spendPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="Rolling 24-hour budget used"
                >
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

              <div className={`card ${state.agent.policy.active ? "card-active" : "card-revoked"}`}>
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
                  <span>Instant contract toggle</span>
                  <button
                    type="button"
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
                <div className="kpi-value kpi-split">
                  <span className="kpi-approved">{state.stats.approvedCount} Approved</span>
                  <span className="kpi-blocked">{state.stats.blockedCount} Blocked</span>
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
                    Trigger individual paid HTTP 402 requests through OrbitGuard to test policy
                    changes live.
                  </p>
                  <div className="endpoint-list">
                    <div className="endpoint-row">
                      <div className="endpoint-info">
                        <div className="endpoint-name" translate="no">
                          GET /api/market-sentiment
                        </div>
                        <div className="endpoint-sub">2.50 {symbol} · AlphaPulse (Approved)</div>
                      </div>
                      <button
                        type="button"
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
                      <div className="endpoint-info">
                        <div className="endpoint-name" translate="no">
                          GET /api/untrusted-scraper
                        </div>
                        <div className="endpoint-sub">2.50 {symbol} · ShadyData (Unapproved)</div>
                      </div>
                      <button
                        type="button"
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
                      <div className="endpoint-info">
                        <div className="endpoint-name" translate="no">
                          GET /api/deep-research
                        </div>
                        <div className="endpoint-sub">
                          6.00 {symbol} · Current Max/Tx: {state.agent.policy.maxPerTxDisplay}{" "}
                          {symbol}
                        </div>
                      </div>
                      <button
                        type="button"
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
                    Updated atomically via <code>update_limits()</code> without touching the Kill
                    Switch or allowlist.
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
                          name="maxPerTx"
                          inputMode="decimal"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="5.00…"
                          value={maxPerTxInput}
                          onChange={(e) => setMaxPerTxInput(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="dailyLimit">Rolling 24h Limit ({symbol})</label>
                        <input
                          id="dailyLimit"
                          name="dailyLimit"
                          inputMode="decimal"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="20.00…"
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
                    Payments to any address outside this list revert on-chain with{" "}
                    <code>MerchantNotAllowed (#4)</code>.
                  </p>

                  {displayedMerchants.map((m) => {
                    const allowed = allowlistSet.has(m.address);
                    return (
                      <div className="merchant-row" key={m.address}>
                        <div style={{ minWidth: 0 }}>
                          <div className="merchant-name-row">
                            <span>{m.name}</span>
                            <span
                              className={`badge ${allowed ? "badge-approved" : "badge-blocked"}`}
                            >
                              {allowed ? "ALLOWED" : "BLOCKED"}
                            </span>
                          </div>
                          <a
                            className="mono-addr"
                            href={explorerAccountUrl(state.network, m.address)}
                            target="_blank"
                            rel="noreferrer"
                            translate="no"
                          >
                            {shortAddr(m.address)} ↗
                          </a>
                        </div>
                        <button
                          type="button"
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
                      aria-label="Custom Stellar merchant address"
                      name="customMerchant"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="G… or C… Stellar address…"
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
                  <div className="identities-list">
                    {[
                      { key: "Contract", addr: state.contractId },
                      { key: "Owner", addr: state.identities.owner },
                      { key: "Agent", addr: state.identities.agent },
                      { key: symbol, addr: state.token.id },
                    ].map((item) => (
                      <div className="identity-row" key={item.key} translate="no">
                        <div className="identity-left">
                          <span className="identity-key">{item.key}</span>
                          <a
                            href={explorerAccountUrl(state.network, item.addr)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {shortAddr(item.addr)} ↗
                          </a>
                        </div>
                        <button
                          type="button"
                          className="btn-ghost-icon"
                          aria-label={`Copy ${item.key} address`}
                          onClick={() => void copyAddress(item.key, item.addr)}
                        >
                          {copiedId === item.key ? "Copied" : "Copy"}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="card">
                <h2 className="section-title">
                  <span>Live Firewall &amp; Settlement Inspector</span>
                  <span className="mono-addr">{state.events.length} events</span>
                </h2>
                <p className="section-desc">
                  Real-time SSE stream of every x402 payment attempt, exact Soroban error code, and
                  Stellar Testnet transaction hash.
                </p>

                <div className="filter-bar" role="tablist" aria-label="Filter firewall events">
                  {(
                    [
                      { id: "all", label: "All" },
                      { id: "approved", label: "Approved" },
                      { id: "blocked", label: "Blocked" },
                      { id: "control", label: "Control Txs" },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={filter === tab.id}
                      className={`filter-tab ${filter === tab.id ? "active" : ""}`}
                      onClick={() => updateFilter(tab.id)}
                    >
                      <span>{tab.label}</span>
                      <span className="filter-count">{filterCounts[tab.id]}</span>
                    </button>
                  ))}
                </div>

                <div className="feed-list">
                  {filteredEvents.length === 0 ? (
                    <div className="feed-empty">
                      {state.events.length === 0 ? (
                        <>
                          No events yet. Click <strong>Run Demo Agent</strong> above (or any
                          endpoint on the left) to watch OrbitGuard settle approved x402 calls and
                          block policy violations on Stellar Testnet.
                        </>
                      ) : (
                        <>No events match the current filter.</>
                      )}
                    </div>
                  ) : (
                    filteredEvents.map((ev) => {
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
                            <span className="event-resource" translate="no">
                              {ev.resource}
                            </span>
                            <span className={`badge ${badgeCls}`} translate="no">
                              {eventBadgeLabel(ev)}
                            </span>
                          </div>
                          <div className="event-reason">{ev.reason}</div>
                          <div className="event-meta">
                            <span>{formatTime(ev.timestamp)}</span>
                            {ev.amountDisplay && <span>Amount: {ev.amountDisplay}</span>}
                            {ev.merchantName && <span>Merchant: {ev.merchantName}</span>}
                            <span>Latency: {ev.latencyMs}ms</span>
                            {ev.ledger && <span>Ledger #{ev.ledger}</span>}
                            {ev.stellarExpertUrl && ev.txHash && (
                              <a
                                className="tx-link"
                                href={ev.stellarExpertUrl}
                                target="_blank"
                                rel="noreferrer"
                                translate="no"
                              >
                                Stellar Expert {ev.txHash.slice(0, 10)}… ↗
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
      </main>
    </div>
  );
}
