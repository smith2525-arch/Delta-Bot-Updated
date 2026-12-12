import React, { useState, useEffect } from 'react';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/StrategyDashboard.css';

export const StrategyDashboard: React.FC = () => {
  const { state, isActive, isLoading, startStrategy, stopStrategy, pauseStrategy, resumeStrategy } = useStrategyStore();
  const [metrics, setMetrics] = useState<any>(null);

  const statusLabel: Record<string, string> = {
    IDLE: 'IDLE', INITIALIZING: 'INITIALIZING',
    ROLLING: 'RUNNING', PAUSED: 'PAUSED',
    STOPPING: 'STOPPING', ERROR: 'ERROR',
  };
  const statusCls = {
    IDLE: 'status-idle', INITIALIZING: 'status-init',
    ROLLING: 'status-running', PAUSED: 'status-paused',
    STOPPING: 'status-stopping', ERROR: 'status-error',
  }[state?.status ?? 'IDLE'] ?? 'status-idle';

  useEffect(() => {
    const fetchMetrics = async () => {
      if (state?.isActive) {
        try {
          const m = await window.electronAPI.strategy.getMetrics();
          setMetrics(m);
        } catch (err) {
          console.error('Failed to fetch metrics:', err);
        }
      }
    };

    const interval = setInterval(fetchMetrics, 2000);
    return () => clearInterval(interval);
  }, [state?.isActive]);

  const handleStart = async () => {
    try { await startStrategy(); }
    catch (err) { console.error('Start failed:', err); }
  };

  const handlePause = async () => {
    try { await pauseStrategy(); }
    catch (err) { console.error('Pause failed:', err); }
  };

  const handleResume = async () => {
    try { await resumeStrategy(); }
    catch (err) { console.error('Resume failed:', err); }
  };

  const handleStop = async () => {
    try { await stopStrategy(); }
    catch (err) { console.error('Stop failed:', err); }
  };

  if (!state) {
    return <div className="dashboard">Loading...</div>;
  }

  return (
    <div className="dashboard">
      <div className="dashboard-header">
        <div className={`status-badge ${statusCls}`}>
          <div className={`status-dot ${statusCls}`}></div>
          <span>{statusLabel[state.status] ?? state.status}</span>
        </div>

        <div className="dashboard-buttons">
          {/* START — only when idle and initialized */}
          {!isActive && (
            <button
              className="btn-start"
              onClick={handleStart}
              disabled={isLoading || !state.isInitialized}
            >
              START
            </button>
          )}

          {/* PAUSE — only while actively rolling */}
          {isActive && state.status === 'ROLLING' && (
            <button className="btn-pause" onClick={handlePause} disabled={isLoading}>
              PAUSE
            </button>
          )}

          {/* RESUME — only while paused */}
          {isActive && state.status === 'PAUSED' && (
            <button className="btn-resume" onClick={handleResume} disabled={isLoading}>
              RESUME
            </button>
          )}

          {/* STOP — whenever running or paused; interrupts rolling immediately */}
          {isActive && (
            <button className="btn-stop" onClick={handleStop} disabled={isLoading}>
              STOP
            </button>
          )}
        </div>
      </div>

      <div className="dashboard-grid">
        <div className="dashboard-card">
          <h3>Current Price</h3>
          <div className="card-value">${state.currentPrice.toFixed(2)}</div>
          <div className="card-detail">BTC-USD</div>
        </div>

        <div className="dashboard-card">
          <h3>ATM Strike</h3>
          <div className="card-value">${state.atmPrice.toFixed(2)}</div>
          <div className="card-detail">At The Money</div>
        </div>

        <div className="dashboard-card">
          <h3>Total PnL</h3>
          <div className={`card-value ${state.totalPnL >= 0 ? 'positive' : 'negative'}`}>
            ${state.totalPnL.toFixed(2)}
          </div>
          <div className="card-detail">Cumulative P&L</div>
        </div>

        <div className="dashboard-card">
          <h3>Active Position Size</h3>
          <div className="card-value">
            {state.position
              ? state.position.ceLegs.filter((l) => l.status !== 'CLOSED').length +
                state.position.peLegs.filter((l) => l.status !== 'CLOSED').length
              : 0}
          </div>
          <div className="card-detail">Open Legs</div>
        </div>
      </div>

      {metrics && (
        <div className="metrics-section">
          <h2>Strategy Metrics</h2>
          <div className="metrics-grid">
            <div className="metric">
              <span className="metric-label">Total Trades</span>
              <span className="metric-value">{metrics.totalTrades}</span>
            </div>

            <div className="metric">
              <span className="metric-label">Winning Trades</span>
              <span className="metric-value">{metrics.winningTrades}</span>
            </div>

            <div className="metric">
              <span className="metric-label">Win Rate</span>
              <span className="metric-value">{metrics.winRate.toFixed(2)}%</span>
            </div>

            <div className="metric">
              <span className="metric-label">Avg Win Size</span>
              <span className="metric-value">${metrics.avgWinSize.toFixed(2)}</span>
            </div>

            <div className="metric">
              <span className="metric-label">Avg Loss Size</span>
              <span className="metric-value">${metrics.avgLossSize.toFixed(2)}</span>
            </div>

            <div className="metric">
              <span className="metric-label">Current Exposure</span>
              <span className="metric-value">{metrics.currentExposure}</span>
            </div>
          </div>
        </div>
      )}

      {state.position && (
        <div className="position-section">
          <h2>Current Position</h2>

          <div className="position-legs">
            <div className="legs-column">
              <h3>Call Legs (CE)</h3>
              <div className="legs-list">
                {state.position.ceLegs.map((leg, idx) => (
                  <div key={leg.id} className={`leg-item ${leg.status.toLowerCase()}`}>
                    <span className="leg-label">
                      {idx === 0 ? 'ATM' : `+${(leg.strikePrice - state.atmPrice) / state.position!.legSpacing} legs`}
                    </span>
                    <span className="leg-strike">${leg.strikePrice.toFixed(2)}</span>
                    <span className={`leg-status ${leg.status.toLowerCase()}`}>{leg.status}</span>
                    {leg.pnl !== undefined && (
                      <span className={`leg-pnl ${leg.pnl >= 0 ? 'profit' : 'loss'}`}>
                        ${leg.pnl.toFixed(2)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="legs-column">
              <h3>Put Legs (PE)</h3>
              <div className="legs-list">
                {state.position.peLegs.map((leg, idx) => (
                  <div key={leg.id} className={`leg-item ${leg.status.toLowerCase()}`}>
                    <span className="leg-label">
                      {idx === 0 ? 'ATM' : `-${(state.atmPrice - leg.strikePrice) / state.position!.legSpacing} legs`}
                    </span>
                    <span className="leg-strike">${leg.strikePrice.toFixed(2)}</span>
                    <span className={`leg-status ${leg.status.toLowerCase()}`}>{leg.status}</span>
                    {leg.pnl !== undefined && (
                      <span className={`leg-pnl ${leg.pnl >= 0 ? 'profit' : 'loss'}`}>
                        ${leg.pnl.toFixed(2)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
