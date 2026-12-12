import React from 'react';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/StatusPanel.css';

export const StatusPanel: React.FC = () => {
  const { state, error } = useStrategyStore();

  if (!state) {
    return <div className="status-panel">Loading...</div>;
  }

  return (
    <div className="status-panel">
      <h3>Status</h3>

      <div className="status-row">
        <span className="label">Strategy Status:</span>
        <span className={`value status-${state.status.toLowerCase()}`}>{state.status}</span>
      </div>

      <div className="status-row">
        <span className="label">Is Active:</span>
        <span className={`value ${state.isActive ? 'active' : 'inactive'}`}>
          {state.isActive ? '● Running' : '○ Stopped'}
        </span>
      </div>

      <div className="status-row">
        <span className="label">Is Initialized:</span>
        <span className={`value ${state.isInitialized ? 'active' : 'inactive'}`}>
          {state.isInitialized ? '✓ Yes' : '✗ No'}
        </span>
      </div>

      <div className="status-row">
        <span className="label">Last Roll:</span>
        <span className="value">{state.lastRollTime ? new Date(state.lastRollTime).toLocaleTimeString() : 'None'}</span>
      </div>

      {error && (
        <div className="error-box">
          <span className="error-icon">⚠</span>
          <span className="error-text">{error}</span>
        </div>
      )}

      {state.errors.length > 0 && (
        <div className="errors-summary">
          <span className="label">Recent Errors ({state.errors.length}):</span>
          <div className="error-list">
            {state.errors.slice(-3).map((err, idx) => (
              <div key={idx} className="error-item">
                {err}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
