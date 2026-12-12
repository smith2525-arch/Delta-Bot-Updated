import React, { useEffect, useState } from 'react';
import { StrategyConfig } from '@types/strategy';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/ConfigForm.css';

function formatFallbackMap(map?: Record<string, number>): string {
  if (!map) return '';
  return Object.entries(map)
    .map(([from, to]) => `${from}:${to}`)
    .join(', ');
}

function parseFallbackMap(raw: string): Record<string, number> {
  const result: Record<string, number> = {};
  if (!raw.trim()) return result;
  for (const pair of raw.split(',')) {
    const [k, v] = pair.split(':').map((s) => s.trim());
    const fromNum = Number(k);
    const toNum = Number(v);
    if (Number.isFinite(fromNum) && fromNum > 0 && Number.isFinite(toNum) && toNum > 0) {
      result[String(fromNum)] = toNum;
    }
  }
  return result;
}

interface ConfigFormProps {
  onSaved?: () => void;
}

export const ConfigForm: React.FC<ConfigFormProps> = ({ onSaved }) => {
  const { config, isLoading, error, saveConfig } = useStrategyStore();
  const [formData, setFormData] = useState<Partial<StrategyConfig>>(
    config || {
      apiKey: '',
      apiSecret: '',
      symbol: 'BTCUSD',
      initialAtm: 60000,
      initialStrikeSpacing: 800,
      adjustmentMovement: 400,
      adjustmentStrikeSpacing: 400,
      initialStraddleCount: 5,
      executionMode: 'PAPER',
      quantity: 1,
      maxOrderRetries: 3,
      orderTimeout: 5000,
      wsUrl: 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me',
      restUrl: 'https://cdn-ind.testnet.deltaex.org',
      expiryDate: '',
      strikeFallbackMap: {},
    },
  );
  const [fallbackInput, setFallbackInput] = useState<string>(
    formatFallbackMap(config?.strikeFallbackMap),
  );
  const [availableExpiries, setAvailableExpiries] = useState<string[]>([]);
  const [fetchingExpiries, setFetchingExpiries] = useState(false);
  const [expiryError, setExpiryError] = useState<string | null>(null);

  useEffect(() => {
    if (config) {
      setFormData(config);
      setFallbackInput(formatFallbackMap(config.strikeFallbackMap));
    }
  }, [config]);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  ) => {
    const { name, value, type } = e.target;
    const parsedValue =
      type === 'number' ? (value === '' ? undefined : parseFloat(value)) : value;
    setFormData((prev) => ({
      ...prev,
      [name]: parsedValue,
    }));
  };

  const handleFetchExpiries = async () => {
    if (!formData.apiKey || !formData.apiSecret) {
      setExpiryError('Enter API Key and Secret first');
      return;
    }
    setFetchingExpiries(true);
    setExpiryError(null);
    try {
      const dates = await window.electronAPI.strategy.getExpiries({
        apiKey: formData.apiKey,
        apiSecret: formData.apiSecret,
        restUrl: formData.restUrl || 'https://cdn-ind.testnet.deltaex.org',
      });
      setAvailableExpiries(dates);
      if (dates.length > 0 && !formData.expiryDate) {
        setFormData((prev) => ({ ...prev, expiryDate: dates[0] }));
      }
    } catch (e) {
      setExpiryError(e instanceof Error ? e.message : String(e));
    } finally {
      setFetchingExpiries(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await saveConfig({
        ...(formData as StrategyConfig),
        executionMode: 'PAPER',
        strikeFallbackMap: parseFallbackMap(fallbackInput),
      });
      onSaved?.();
    } catch (err) {
      console.error('Failed to save config:', err);
    }
  };

  return (
    <div className="config-form-container">
      <h2>Dynamic Short-Straddle Ladder Configuration</h2>
      {error && <div className="error-message">{error}</div>}

      <form onSubmit={handleSubmit} className="config-form">
        <div className="form-group">
          <label htmlFor="executionMode">Execution Mode (Locked)</label>
          <input
            type="text"
            id="executionMode"
            value="PAPER — Simulated Execution Only (Live Trading Disabled)"
            disabled
          />
        </div>

        <div className="form-group">
          <label htmlFor="apiKey">API Key * (Market Data &amp; Option Chain)</label>
          <input
            type="password"
            id="apiKey"
            name="apiKey"
            value={formData.apiKey || ''}
            onChange={handleChange}
            required
            disabled={isLoading}
            placeholder="Enter your Delta Exchange API key"
          />
        </div>

        <div className="form-group">
          <label htmlFor="apiSecret">API Secret *</label>
          <textarea
            id="apiSecret"
            name="apiSecret"
            value={formData.apiSecret || ''}
            onChange={handleChange}
            required
            disabled={isLoading}
            placeholder="Enter your Delta Exchange API secret"
            rows={2}
          />
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="symbol">Symbol *</label>
            <input
              type="text"
              id="symbol"
              name="symbol"
              value={formData.symbol || 'BTCUSD'}
              onChange={handleChange}
              required
              disabled={isLoading}
            />
          </div>

          <div className="form-group">
            <label htmlFor="initialAtm">Initial ATM (Fixed for Run) *</label>
            <input
              type="number"
              id="initialAtm"
              name="initialAtm"
              value={formData.initialAtm ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              step="1"
            />
            <small>Fixed reference ATM (e.g. 60000 or 47600)</small>
          </div>
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="initialStraddleCount">Initial Straddle Count *</label>
            <input
              type="number"
              id="initialStraddleCount"
              name="initialStraddleCount"
              value={formData.initialStraddleCount ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              max="15"
              step="2"
            />
            <small>Odd integer (default 5 → 10 SELL legs around Initial ATM)</small>
          </div>

          <div className="form-group">
            <label htmlFor="initialStrikeSpacing">Initial Strike Spacing (pts) *</label>
            <input
              type="number"
              id="initialStrikeSpacing"
              name="initialStrikeSpacing"
              value={formData.initialStrikeSpacing ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              step="1"
            />
            <small>Spacing between initial straddles (default: 800)</small>
          </div>
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="adjustmentMovement">Adjustment Movement (pts) *</label>
            <input
              type="number"
              id="adjustmentMovement"
              name="adjustmentMovement"
              value={formData.adjustmentMovement ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              step="1"
            />
            <small>BTC trigger crossing interval (default: 400)</small>
          </div>

          <div className="form-group">
            <label htmlFor="adjustmentStrikeSpacing">Adjustment Strike Spacing (pts) *</label>
            <input
              type="number"
              id="adjustmentStrikeSpacing"
              name="adjustmentStrikeSpacing"
              value={formData.adjustmentStrikeSpacing ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              step="1"
            />
            <small>Outer ladder extension step (default: 400)</small>
          </div>
        </div>

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="quantity">Quantity per Leg (Explicit) *</label>
            <input
              type="number"
              id="quantity"
              name="quantity"
              value={formData.quantity ?? ''}
              onChange={handleChange}
              required
              disabled={isLoading}
              min="1"
              max="1000"
              step="1"
            />
          </div>

          <div className="form-group">
            <label htmlFor="strikeFallbackMap">Approved Strike Fallbacks (Optional)</label>
            <input
              type="text"
              id="strikeFallbackMap"
              value={fallbackInput}
              onChange={(e) => setFallbackInput(e.target.value)}
              disabled={isLoading}
              placeholder="e.g. 57600:58000"
            />
            <small>Explicit client-approved substitutions only (from:to)</small>
          </div>
        </div>

        <div className="form-group">
          <label htmlFor="restUrl">Market Data Source</label>
          <select
            id="restUrl"
            name="restUrl"
            value={formData.restUrl || 'https://cdn-ind.testnet.deltaex.org'}
            onChange={(e) => {
              const rest = e.target.value;
              const ws =
                rest === 'https://api.india.delta.exchange'
                  ? 'wss://socket.india.delta.exchange/v2/stream/me'
                  : 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me';
              setFormData((prev) => ({ ...prev, restUrl: rest, wsUrl: ws }));
            }}
            disabled={isLoading}
          >
            <option value="https://cdn-ind.testnet.deltaex.org">
              India Demo (Testnet Feed — PAPER Execution)
            </option>
            <option value="https://api.india.delta.exchange">
              India Production (Market Feed Only — PAPER Execution)
            </option>
          </select>
        </div>

        <button type="submit" className="submit-btn" disabled={isLoading}>
          {isLoading ? 'Saving...' : 'Save & Initialize (PAPER)'}
        </button>
      </form>

      {/* ── Expiry Date Picker ─────────────────────────────────── */}
      <div className="expiry-section">
        <h3>Options Expiry Date</h3>
        <p className="expiry-hint">
          Select which expiry to track. Click <em>Fetch Dates</em> to load live expiries from Delta
          Exchange.
        </p>
        <div className="expiry-row">
          <button
            type="button"
            className="fetch-btn"
            onClick={handleFetchExpiries}
            disabled={fetchingExpiries || isLoading}
          >
            {fetchingExpiries ? 'Fetching...' : 'Fetch Dates'}
          </button>

          {availableExpiries.length > 0 ? (
            <select
              name="expiryDate"
              value={formData.expiryDate || ''}
              onChange={handleChange}
              className="expiry-select"
            >
              <option value="">— Use All Expiries —</option>
              {availableExpiries.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              name="expiryDate"
              value={formData.expiryDate || ''}
              onChange={handleChange}
              className="expiry-input"
              placeholder="YYYY-MM-DD  (or fetch above)"
            />
          )}
        </div>
        {expiryError && <div className="expiry-error">{expiryError}</div>}
        {formData.expiryDate && (
          <div className="expiry-active">
            Active expiry: <strong>{formData.expiryDate}</strong>
          </div>
        )}
      </div>

      <div className="config-info">
        <h3>Dynamic Short-Straddle Ladder Rules (v1.0):</h3>
        <ul>
          <li>
            <strong>PAPER Mode Only</strong>: Zero live orders are transmitted to the exchange
          </li>
          <li>
            <strong>Initial Ladder</strong>: 5 symmetric short straddles (CE SELL + PE SELL) spaced
            by 800 pts around fixed Initial ATM (10 short legs)
          </li>
          <li>
            <strong>Continuation</strong>: Each newly crossed 400-pt boundary adds 1 outer short
            straddle spaced by 400 pts (sudden jumps process all crossed levels immediately)
          </li>
          <li>
            <strong>Unified Directional Adjustments (Continuations &amp; Reversals)</strong>: Every
            400-pt move adds CE SELL + PE SELL in the direction of the move; if that strike already
            exists, steps outward to the next available strike on that side
          </li>
        </ul>
      </div>
    </div>
  );
};

