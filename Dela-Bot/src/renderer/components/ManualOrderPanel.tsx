import React, { useState } from 'react';
import { ManualOrderParams } from '@types/strategy';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/ManualOrderPanel.css';

interface OrderResult {
  id: string;
  order_status?: string;
  state?: string;
  average_fill_price: number;
  average_price: number;
  filled_quantity: number;
  side: string;
}

export const ManualOrderPanel: React.FC = () => {
  const { config, placeManualOrder } = useStrategyStore();

  const [form, setForm] = useState<ManualOrderParams>({
    strike: 0,
    legType: 'CE',
    side: 'BUY',
    orderType: 'MARKET',
    quantity: 1,
    price: undefined,
    expiryDate: config?.expiryDate ?? '',
  });

  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<OrderResult | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) => {
    const { name, value, type } = e.target;
    setForm((prev) => ({
      ...prev,
      [name]: type === 'number' ? (value === '' ? undefined : parseFloat(value)) : value,
    }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLastError(null);
    setLastResult(null);

    if (!form.strike || form.strike <= 0) {
      setLastError('Strike price must be > 0');
      return;
    }
    if (form.orderType === 'LIMIT' && (!form.price || form.price <= 0)) {
      setLastError('Price is required for LIMIT orders');
      return;
    }

    setSubmitting(true);
    try {
      const result = await placeManualOrder({
        ...form,
        expiryDate: form.expiryDate || config?.expiryDate,
      });
      setLastResult(result as OrderResult);
    } catch (err) {
      setLastError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="manual-order-panel">
      <h2 className="manual-order-title">Manual Order</h2>

      <form onSubmit={handleSubmit} className="manual-order-form">
        {/* Row 1: Strike + Expiry */}
        <div className="mo-row">
          <div className="mo-group">
            <label>Strike Price</label>
            <input
              type="text"
              inputMode="numeric"
              name="strike"
              value={form.strike || ''}
              onChange={(e) => {
                const raw = e.target.value.replace(/[^0-9]/g, '');
                setForm((p) => ({ ...p, strike: raw === '' ? 0 : Number(raw) }));
              }}
              onBlur={() => {
                const interval = config?.atmRange ?? 100;
                if (form.strike > 0) {
                  const snapped = Math.round(form.strike / interval) * interval;
                  setForm((p) => ({ ...p, strike: snapped }));
                }
              }}
              placeholder="e.g. 67000"
              required
            />
          </div>
          <div className="mo-group">
            <label>Expiry Date</label>
            <input
              type="text"
              name="expiryDate"
              value={form.expiryDate ?? ''}
              onChange={handleChange}
              placeholder="YYYY-MM-DD"
            />
          </div>
        </div>

        {/* Row 2: Type + Side */}
        <div className="mo-row">
          <div className="mo-group">
            <label>Option Type</label>
            <div className="mo-toggle-group">
              {(['CE', 'PE'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`mo-toggle ${form.legType === t ? 'active' : ''} ${t === 'CE' ? 'ce' : 'pe'}`}
                  onClick={() => setForm((p) => ({ ...p, legType: t }))}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="mo-group">
            <label>Side</label>
            <div className="mo-toggle-group">
              {(['BUY', 'SELL'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`mo-toggle ${form.side === s ? 'active' : ''} ${s === 'BUY' ? 'buy' : 'sell'}`}
                  onClick={() => setForm((p) => ({ ...p, side: s }))}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Row 3: Order type + Qty + Price */}
        <div className="mo-row">
          <div className="mo-group">
            <label>Order Type</label>
            <div className="mo-toggle-group">
              {(['MARKET', 'LIMIT'] as const).map((ot) => (
                <button
                  key={ot}
                  type="button"
                  className={`mo-toggle ${form.orderType === ot ? 'active' : ''}`}
                  onClick={() => setForm((p) => ({ ...p, orderType: ot, price: ot === 'MARKET' ? undefined : p.price }))}
                >
                  {ot}
                </button>
              ))}
            </div>
          </div>

          <div className="mo-group">
            <label>Quantity</label>
            <input
              type="number"
              name="quantity"
              value={form.quantity}
              onChange={handleChange}
              min="1"
              max="1000"
              required
            />
          </div>

          {form.orderType === 'LIMIT' && (
            <div className="mo-group">
              <label>Limit Price</label>
              <input
                type="number"
                name="price"
                value={form.price ?? ''}
                onChange={handleChange}
                placeholder="0.00"
                min="0"
                step="0.01"
                required
              />
            </div>
          )}
        </div>

        {/* Summary */}
        <div className="mo-summary">
          <span className={`mo-side-label ${form.side === 'BUY' ? 'buy' : 'sell'}`}>{form.side}</span>
          <span>
            {form.quantity}× {form.legType} @{form.strike || '???'}
            {form.expiryDate ? ` exp ${form.expiryDate}` : ''}
            {form.orderType === 'LIMIT' ? ` @ $${form.price ?? '?'}` : ' (MARKET)'}
          </span>
        </div>

        <button
          type="submit"
          className={`mo-submit ${form.side === 'BUY' ? 'buy' : 'sell'}`}
          disabled={submitting}
        >
          {submitting ? 'Placing...' : `Place ${form.side} Order`}
        </button>
      </form>

      {/* Result */}
      {lastResult && (
        <div className="mo-result success">
          <span className="mo-result-label">Order Placed</span>
          <span>ID: {lastResult.id}</span>
          <span>Status: {lastResult.state ?? lastResult.order_status}</span>
          {(lastResult.average_fill_price > 0 || lastResult.average_price > 0) && <span>Avg Price: ${lastResult.average_fill_price || lastResult.average_price}</span>}
          {lastResult.filled_quantity > 0 && <span>Filled: {lastResult.filled_quantity}</span>}
        </div>
      )}
      {lastError && (
        <div className="mo-result error">
          <span className="mo-result-label">Failed</span>
          <span>{lastError}</span>
        </div>
      )}
    </div>
  );
};
