import React, { useEffect, useMemo, useRef, useState } from 'react';
import { OptionLeg, TargetPositionLeg } from '@types/strategy';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/AlgoPanel.css';

const fmt = (n: number, decimals = 2) =>
  n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

const fmtPnl = (n: number) => {
  const decimals = n !== 0 && Math.abs(n) < 1 ? 4 : 2;
  return `${n >= 0 ? '+' : ''}$${fmt(n, decimals)}`;
};

const fmtTime = (iso?: string) => {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString();
};

const STATUS_META: Record<string, { label: string; cls: string }> = {
  IDLE: { label: 'IDLE', cls: 'idle' },
  INITIALIZING: { label: 'INITIALIZING', cls: 'init' },
  ROLLING: { label: 'RUNNING', cls: 'running' },
  PAUSED: { label: 'PAUSED', cls: 'paused' },
  STOPPING: { label: 'STOPPING', cls: 'stopping' },
  ERROR: { label: 'ERROR', cls: 'error' },
};

interface VerticalStrikeRow {
  strike: number;
  expectedCe?: TargetPositionLeg;
  expectedPe?: TargetPositionLeg;
  actualCe?: OptionLeg;
  actualPe?: OptionLeg;
}

export const AlgoPanel: React.FC = () => {
  const {
    state,
    config,
    isActive,
    isLoading,
    accountInfo,
    refreshAccountInfo,
    startStrategy,
    stopStrategy,
    pauseStrategy,
    resumeStrategy,
    reInitialize,
  } = useStrategyStore();

  const [metrics, setMetrics] = useState<any>(null);
  const [balanceRefreshing, setBalanceRefreshing] = useState(false);
  const [confirmStartLive, setConfirmStartLive] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startConfirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const execMode = config?.executionMode ?? state?.executionMode ?? 'PAPER';
  const isLiveMode = execMode === 'LIVE';
  const isTestnet =
    (config?.restUrl ?? '').includes('testnet') ||
    (config?.restUrl ?? '').includes('testnet.deltaex');

  const handleRefreshBalance = async () => {
    setBalanceRefreshing(true);
    try {
      await refreshAccountInfo();
    } catch {
      /* ignore */
    } finally {
      setBalanceRefreshing(false);
    }
  };

  useEffect(() => {
    const poll = async () => {
      if (!state?.isActive) return;
      try {
        const m = await window.electronAPI.strategy.getMetrics();
        setMetrics(m);
      } catch {
        /* ignore */
      }
    };
    poll();
    const id = setInterval(poll, 2000);
    return () => clearInterval(id);
  }, [state?.isActive]);

  const handleStartClick = () => {
    if (!isLiveMode) {
      startStrategy().catch(() => {});
      return;
    }
    setConfirmStartLive(true);
    startConfirmTimer.current = setTimeout(() => setConfirmStartLive(false), 6000);
  };

  const doStartLive = async () => {
    if (startConfirmTimer.current) clearTimeout(startConfirmTimer.current);
    setConfirmStartLive(false);
    try {
      await startStrategy();
    } catch {
      /* logged in store */
    }
  };

  const cancelStartLive = () => {
    if (startConfirmTimer.current) clearTimeout(startConfirmTimer.current);
    setConfirmStartLive(false);
  };

  const requestStop = () => {
    setConfirmStop(true);
    confirmTimer.current = setTimeout(() => setConfirmStop(false), 4000);
  };
  const doStop = async () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    setConfirmStop(false);
    try {
      await stopStrategy();
    } catch {
      /* logged in store */
    }
  };
  const cancelStop = () => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    setConfirmStop(false);
  };

  const status = state?.status ?? 'IDLE';
  const meta = STATUS_META[status] ?? STATUS_META.IDLE;

  const realizedPnL = state?.totalPnL ?? 0;
  const unrealizedPnL = state?.unrealizedPnL ?? 0;
  const totalPnL = realizedPnL + unrealizedPnL;

  const openActual = useMemo(
    () =>
      (state?.actualPositions ?? []).filter(
        (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
      ),
    [state?.actualPositions],
  );
  const expectedPositions = state?.expectedPositions ?? [];

  const ladderRows = useMemo<VerticalStrikeRow[]>(() => {
    const strikes = new Set<number>();
    for (const e of expectedPositions) strikes.add(e.strikePrice);
    for (const a of openActual) strikes.add(a.strikePrice);

    return Array.from(strikes)
      .sort((a, b) => b - a)
      .map((strike) => ({
        strike,
        expectedCe: expectedPositions.find(
          (e) => e.strikePrice === strike && e.legType === 'CE',
        ),
        expectedPe: expectedPositions.find(
          (e) => e.strikePrice === strike && e.legType === 'PE',
        ),
        actualCe: openActual.find(
          (a) => a.strikePrice === strike && a.legType === 'CE',
        ),
        actualPe: openActual.find(
          (a) => a.strikePrice === strike && a.legType === 'PE',
        ),
      }));
  }, [expectedPositions, openActual]);

  const fixedAtm = state?.initialAtm ?? config?.initialAtm ?? 60000;
  const crossedDisplay =
    state?.crossedLevels && state.crossedLevels.length > 0
      ? state.crossedLevels.join(' → ')
      : 'None';

  const renderLegSide = (
    legType: 'CE' | 'PE',
    expected?: TargetPositionLeg,
    actual?: OptionLeg,
  ) => {
    if (!expected && !actual) {
      return <div className="ap-vl-cell empty">—</div>;
    }
    const expQty = expected?.quantity ?? 0;
    const actQty = actual?.quantity ?? 0;
    const aligned = expQty === actQty && actQty > 0;
    const side = actual?.side ?? expected?.side ?? 'SELL';
    const strike = actual?.strikePrice ?? expected?.strikePrice ?? 0;

    return (
      <div className={`ap-vl-cell ${aligned ? 'aligned' : 'mismatch'}`}>
        <span className={`ap-vl-leglabel ${legType.toLowerCase()}`}>
          {strike} {legType} {side}
        </span>
        <span className="ap-vl-meta">
          <span className={`ap-reconcile-pill ${aligned ? 'ok' : 'warn'}`}>
            Act {actQty} / Exp {expQty}
          </span>
          {actual?.entryPrice !== undefined && (
            <span className="ap-leg-entry">@${fmt(actual.entryPrice)}</span>
          )}
          {actual?.pnl !== undefined && (
            <span className={`ap-leg-pnl ${actual.pnl >= 0 ? 'profit' : 'loss'}`}>
              {fmtPnl(actual.pnl)}
            </span>
          )}
        </span>
      </div>
    );
  };

  const badgeLabel = !isLiveMode
    ? 'PAPER MODE'
    : isTestnet
      ? 'LIVE · TESTNET'
      : 'LIVE · PRODUCTION';

  return (
    <div className="algo-panel">
      {/* ── TOP HEADER ─────────────────────────────────────────────────────── */}
      <div className="ap-header">
        <div className="ap-header-left">
          <div className={`ap-status-pill ${meta.cls}`}>
            <span className={`ap-status-dot ${meta.cls}`} />
            {meta.label}
          </div>
          <div className="ap-title-block">
            <span className="ap-title">Dynamic Short-Straddle Ladder</span>
            <span className="ap-subtitle">
              {config?.symbol ?? 'BTCUSD'} · {execMode} Execution
            </span>
          </div>
        </div>
        <div className="ap-header-right">
          {accountInfo && (
            <div className="ap-account-info">
              <div className="ap-account-name" title={accountInfo.email}>
                <span className="ap-account-icon">👤</span>
                <span>{accountInfo.name}</span>
              </div>
              <div className="ap-account-balance">
                <span className="ap-balance-label">Available</span>
                <span className="ap-balance-value">
                  {accountInfo.currency}&nbsp;{fmt(accountInfo.availableBalance)}
                </span>
                <button
                  className={`ap-refresh-btn ${balanceRefreshing ? 'spinning' : ''}`}
                  onClick={handleRefreshBalance}
                  disabled={balanceRefreshing}
                  title="Refresh balance"
                >
                  ⟳
                </button>
              </div>
            </div>
          )}
          <span className={`ap-env-badge ${isLiveMode && !isTestnet ? 'live' : 'testnet'}`}>
            {badgeLabel}
          </span>
          {config?.expiryDate && (
            <span className="ap-expiry-badge">Expiry: {config.expiryDate}</span>
          )}
        </div>
      </div>

      {/* ── CONTROL BAR ─────────────────────────────────────────────────────── */}
      <div className="ap-controls">
        {!isActive && !confirmStartLive && (
          <button
            className="ap-btn ap-btn-start"
            onClick={handleStartClick}
            disabled={isLoading || !state?.isInitialized}
          >
            <span className="ap-btn-icon">▶</span>
            {isLiveMode ? 'START LIVE' : 'START PAPER'}
          </button>
        )}

        {!isActive && confirmStartLive && (
          <div className="ap-confirm-stop">
            <span className="ap-confirm-label">
              Place REAL MARKET orders on {isTestnet ? 'Testnet' : 'LIVE Production'}?
            </span>
            <button className="ap-btn ap-btn-start" onClick={doStartLive}>
              YES, START LIVE
            </button>
            <button className="ap-btn ap-btn-cancel" onClick={cancelStartLive}>
              Cancel
            </button>
          </div>
        )}

        {isActive && status === 'ROLLING' && (
          <button
            className="ap-btn ap-btn-pause"
            onClick={() => pauseStrategy().catch(() => {})}
            disabled={isLoading}
          >
            <span className="ap-btn-icon">⏸</span>
            PAUSE
          </button>
        )}

        {isActive && status === 'PAUSED' && (
          <button
            className="ap-btn ap-btn-resume"
            onClick={() => resumeStrategy().catch(() => {})}
            disabled={isLoading}
          >
            <span className="ap-btn-icon">▶</span>
            RESUME
          </button>
        )}

        {isActive && !confirmStop && (
          <button className="ap-btn ap-btn-stop" onClick={requestStop} disabled={isLoading}>
            <span className="ap-btn-icon">■</span>
            STOP
          </button>
        )}
        {isActive && confirmStop && (
          <div className="ap-confirm-stop">
            <span className="ap-confirm-label">Close all {execMode} positions?</span>
            <button className="ap-btn ap-btn-stop-confirm" onClick={doStop}>
              YES, STOP
            </button>
            <button className="ap-btn ap-btn-cancel" onClick={cancelStop}>
              Cancel
            </button>
          </div>
        )}

        {!isActive && (status === 'IDLE' || status === 'ERROR') && (
          <button
            className="ap-btn ap-btn-reinit"
            onClick={() => reInitialize().catch(() => {})}
            disabled={isLoading || !config}
            title="Rebuild product map and re-fetch BTC price"
          >
            ↺ RE-INIT
          </button>
        )}

        {isLoading && <span className="ap-spinner" title="Working..." />}

        {!isActive && !isLoading && !state?.isInitialized && (
          <span className="ap-init-hint">
            {state === null ? '⏳ Initializing…' : '⚠ Not ready — click ↺ RE-INIT'}
          </span>
        )}
      </div>

      {/* ── MONITORING STATS STRIP (Section 9) ──────────────────────────────── */}
      <div className="ap-stats">
        <div className="ap-stat">
          <span className="ap-stat-label">Fixed ATM</span>
          <span className="ap-stat-value accent">${fmt(fixedAtm, 0)}</span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">Current BTC</span>
          <span className="ap-stat-value primary">${fmt(state?.currentPrice ?? 0, 2)}</span>
          <span className="ap-stat-sub">Last: ${fmt(state?.lastPrice ?? 0, 2)}</span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">Direction</span>
          <span className="ap-stat-value small">{state?.direction ?? 'INITIAL'}</span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">Next Trigger</span>
          <span className="ap-stat-value small">
            ↑ ${fmt(state?.nextTriggers?.up ?? fixedAtm + 400, 0)} · ↓ $
            {fmt(state?.nextTriggers?.down ?? fixedAtm - 400, 0)}
          </span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">Crossed Levels</span>
          <span className="ap-stat-value small">{crossedDisplay}</span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">Actual / Expected</span>
          <span className="ap-stat-value">
            {openActual.length} / {expectedPositions.length}
          </span>
          <span className="ap-stat-sub">
            Pending: {state?.pendingOrders?.length ?? 0} · Rejected:{' '}
            {state?.rejectedOrders?.length ?? 0}
          </span>
        </div>
        <div className="ap-stat-divider" />
        <div className="ap-stat">
          <span className="ap-stat-label">{isLiveMode ? 'Total P&L' : 'Paper P&L'}</span>
          <span className={`ap-stat-value ${totalPnL >= 0 ? 'profit' : 'loss'}`}>
            {fmtPnl(totalPnL)}
          </span>
          <span className="ap-stat-sub">
            R: {fmtPnl(realizedPnL)} · U:{' '}
            <span className={unrealizedPnL >= 0 ? 'profit' : 'loss'}>
              {fmtPnl(unrealizedPnL)}
            </span>
          </span>
        </div>
      </div>

      {/* ── ACTIVE SCENARIO BANNER ──────────────────────────────────────────── */}
      <div
        className={`ap-scenario-banner ${state?.activeScenarioApproved === false ? 'unapproved' : 'approved'}`}
      >
        <span className="ap-scenario-tag">
          {state?.activeScenarioApproved === false ? 'PAUSED / GATED' : 'ACTIVE SCENARIO'}
        </span>
        <span className="ap-scenario-name">{state?.activeScenario ?? 'Idle'}</span>
        <span className="ap-scenario-path">
          Path: {(state?.triggerPath ?? [fixedAtm]).join(' → ')}
        </span>
      </div>

      {/* ── MAIN BODY: params + vertical straddle ladder ────────────────────── */}
      <div className="ap-body">
        <div className="ap-params-card">
          <div className="ap-card-title">Ladder Parameters</div>
          <table className="ap-params-table">
            <tbody>
              <tr>
                <td>Execution</td>
                <td className={isLiveMode && !isTestnet ? 'ap-param-live' : 'ap-param-testnet'}>
                  {badgeLabel}
                </td>
              </tr>
              <tr>
                <td>Symbol</td>
                <td>{config?.symbol ?? 'BTCUSD'}</td>
              </tr>
              <tr>
                <td>Fixed ATM</td>
                <td>${fmt(fixedAtm, 0)}</td>
              </tr>
              <tr>
                <td>Initial Straddles</td>
                <td>{config?.initialStraddleCount ?? 5}</td>
              </tr>
              <tr>
                <td>Initial Spacing</td>
                <td>{config?.initialStrikeSpacing ?? 800} pts</td>
              </tr>
              <tr>
                <td>Adj Movement</td>
                <td>{config?.adjustmentMovement ?? 400} pts</td>
              </tr>
              <tr>
                <td>Adj Spacing</td>
                <td>{config?.adjustmentStrikeSpacing ?? 400} pts</td>
              </tr>
              <tr>
                <td>Qty / Leg</td>
                <td>{config?.quantity ?? 1}</td>
              </tr>
              {config?.maxOpenLegs ? (
                <tr>
                  <td>Max Open Legs</td>
                  <td>{config.maxOpenLegs}</td>
                </tr>
              ) : null}
              <tr>
                <td>Expiry</td>
                <td>{config?.expiryDate || '(all)'}</td>
              </tr>
            </tbody>
          </table>

          {state?.errors && state.errors.length > 0 && (
            <div className="ap-errors">
              <div className="ap-errors-title">⚠ Recent Notices</div>
              {state.errors.slice(-3).map((e, i) => (
                <div key={i} className="ap-error-item">
                  {e}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Right column – Vertical Short-Straddle Ladder (CE | Strike | PE) */}
        <div className="ap-position-card">
          <div className="ap-card-title">
            Vertical Open Portfolio ({ladderRows.length} Strikes · {openActual.length} Open SELL
            Legs)
          </div>

          {ladderRows.length === 0 ? (
            <div className="ap-no-position">No {execMode} positions open</div>
          ) : (
            <div className="ap-vertical-ladder">
              <div className="ap-vl-header">
                <span>CALL (CE SELL)</span>
                <span>STRIKE</span>
                <span>PUT (PE SELL)</span>
              </div>
              {ladderRows.map((row) => {
                const isFixedAtm = row.strike === fixedAtm;
                return (
                  <div
                    key={row.strike}
                    className={`ap-vl-row ${isFixedAtm ? 'fixed-atm' : ''}`}
                  >
                    {renderLegSide('CE', row.expectedCe, row.actualCe)}
                    <div className="ap-vl-strike">
                      <span>${fmt(row.strike, 0)}</span>
                      {isFixedAtm && <span className="ap-atm-badge">FIXED ATM</span>}
                    </div>
                    {renderLegSide('PE', row.expectedPe, row.actualPe)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* ── METRICS BAR ──────────────────────────────────────────────────────── */}
      {metrics && (
        <div className="ap-metrics">
          <div className="ap-metric">
            <span className="ap-metric-label">Total Orders</span>
            <span className="ap-metric-value">{metrics.totalTrades}</span>
          </div>
          <div className="ap-metric-sep" />
          <div className="ap-metric">
            <span className="ap-metric-label">Open Exposure</span>
            <span className="ap-metric-value">{metrics.currentExposure} legs</span>
          </div>
          <div className="ap-metric-sep" />
          <div className="ap-metric">
            <span className="ap-metric-label">Updated</span>
            <span className="ap-metric-value small">{fmtTime(metrics.lastUpdate)}</span>
          </div>
        </div>
      )}
    </div>
  );
};

