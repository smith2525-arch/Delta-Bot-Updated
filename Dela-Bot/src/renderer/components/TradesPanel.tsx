import React, { useMemo } from 'react';
import type { OptionLeg, AdjustmentHistoryEntry, OrderLedgerRecord } from '@types/strategy';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/TradesPanel.css';

function fmtPrice(v: number | undefined) {
  return v !== undefined && v > 0 ? '$' + v.toFixed(2) : '-';
}

function fmtTime(iso: string | undefined) {
  return iso ? new Date(iso).toLocaleTimeString() : '-';
}

export const TradesPanel: React.FC = () => {
  const { state } = useStrategyStore();

  const fixedAtm = state?.initialAtm ?? 60000;

  const activeLegs = useMemo<OptionLeg[]>(() => {
    const src = state?.actualPositions ?? [];
    return [...src]
      .filter((l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED')
      .sort((a, b) => {
        if (b.strikePrice !== a.strikePrice) return b.strikePrice - a.strikePrice;
        return a.legType === 'CE' ? -1 : 1;
      });
  }, [state?.actualPositions]);

  const adjustmentHistory = useMemo<AdjustmentHistoryEntry[]>(() => {
    return [...(state?.adjustmentHistory ?? [])].reverse();
  }, [state?.adjustmentHistory]);

  const pendingAndRejected = useMemo<OrderLedgerRecord[]>(() => {
    return [
      ...(state?.pendingOrders ?? []),
      ...(state?.rejectedOrders ?? []),
    ].reverse();
  }, [state?.pendingOrders, state?.rejectedOrders]);

  return (
    <div className="trades-panel">
      {/* ── Adjustment & Reconciliation History (Section 9) ── */}
      <div className="tp-section">
        <div className="tp-section-header">
          <span className="tp-section-title">Adjustment &amp; Reconciliation History</span>
          <span className="tp-section-count">{adjustmentHistory.length} events</span>
        </div>
        <div className="trades-table-container">
          <table className="trades-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Dir</th>
                <th>Crossed</th>
                <th>Trigger BTC</th>
                <th>Scenario</th>
                <th>Incremental Preview</th>
                <th>Reconciliation</th>
              </tr>
            </thead>
            <tbody>
              {adjustmentHistory.length === 0 ? (
                <tr>
                  <td colSpan={7} className="no-trades">
                    No adjustments triggered yet
                  </td>
                </tr>
              ) : (
                adjustmentHistory.map((adj) => (
                  <tr key={adj.id} className="trade-row">
                    <td className="col-time">{fmtTime(adj.timestamp)}</td>
                    <td>{adj.direction}{adj.isReversal ? ' (REV)' : ''}</td>
                    <td>{adj.crossedLevel.toLocaleString()}</td>
                    <td>${adj.triggerPrice.toFixed(0)}</td>
                    <td>{adj.scenarioName}</td>
                    <td>
                      {adj.orderPreview.length === 0
                        ? '0 orders'
                        : adj.orderPreview
                            .map((o) => `${o.strikePrice} ${o.legType} ${o.side} x${o.quantity}`)
                            .join(', ')}
                    </td>
                    <td className={adj.reconciled && adj.approved ? 'col-pnl profit' : 'col-pnl loss'}>
                      {adj.reconciliationMessage}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Pending & Rejected Orders ── */}
      {pendingAndRejected.length > 0 && (
        <div className="tp-section">
          <div className="tp-section-header">
            <span className="tp-section-title">Pending &amp; Rejected Orders</span>
            <span className="tp-section-count">{pendingAndRejected.length} records</span>
          </div>
          <div className="trades-table-container">
            <table className="trades-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Status</th>
                  <th>Strike</th>
                  <th>Type</th>
                  <th>Side</th>
                  <th>Qty</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {pendingAndRejected.map((rec) => (
                  <tr key={rec.orderId} className="trade-row">
                    <td className="col-time">{fmtTime(rec.timestamp)}</td>
                    <td>
                      <span className={`status-badge ${rec.status.toLowerCase()}`}>
                        {rec.status}
                      </span>
                    </td>
                    <td>{rec.requestedStrike.toLocaleString()}</td>
                    <td>{rec.legType}</td>
                    <td>{rec.side}</td>
                    <td>{rec.quantity}</td>
                    <td>{rec.reason ?? '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Active Positions (Vertical Order) ── */}
      <div className="tp-section">
        <div className="tp-section-header">
          <span className="tp-section-title">
            All Open {state?.executionMode ?? 'PAPER'} Positions (Vertical)
          </span>
          <span className="tp-section-count">
            {activeLegs.length} open / {(state?.expectedPositions ?? []).length} expected
          </span>
        </div>
        <div className="trades-table-container">
          <table className="trades-table">
            <thead>
              <tr>
                <th>Strike</th>
                <th>Type</th>
                <th>Side</th>
                <th>Qty</th>
                <th>Mode</th>
                <th>Status</th>
                <th>Entry</th>
                <th>Mark</th>
                <th>PnL</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {activeLegs.length === 0 ? (
                <tr>
                  <td colSpan={10} className="no-trades">
                    No open PAPER positions
                  </td>
                </tr>
              ) : (
                activeLegs.map((leg) => (
                  <tr
                    key={leg.id}
                    className={`trade-row ${leg.strikePrice === fixedAtm ? 'atm-row' : ''}`}
                  >
                    <td>{leg.strikePrice.toLocaleString()}</td>
                    <td className="col-type">
                      <span className={`leg-type ${leg.legType.toLowerCase()}`}>{leg.legType}</span>
                    </td>
                    <td>
                      <span className={`side-badge ${leg.side.toLowerCase()}`}>{leg.side}</span>
                    </td>
                    <td>{leg.quantity}</td>
                    <td>{leg.executionMode ?? 'PAPER'}</td>
                    <td>
                      <span className={`status-badge ${leg.status.toLowerCase()}`}>
                        {leg.status}
                      </span>
                    </td>
                    <td>{fmtPrice(leg.entryPrice)}</td>
                    <td>{fmtPrice(leg.currentPrice)}</td>
                    <td
                      className={`col-pnl ${leg.pnl !== undefined ? (leg.pnl >= 0 ? 'profit' : 'loss') : ''}`}
                    >
                      {leg.pnl !== undefined
                        ? `${leg.pnl >= 0 ? '+' : ''}$${leg.pnl.toFixed(Math.abs(leg.pnl) > 0 && Math.abs(leg.pnl) < 1 ? 4 : 2)}`
                        : '-'}
                    </td>
                    <td className="col-time">{fmtTime(leg.entryTime)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

