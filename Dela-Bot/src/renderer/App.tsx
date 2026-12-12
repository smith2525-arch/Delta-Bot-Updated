import React, { useState, useEffect } from 'react';
import { AlgoPanel } from './components/AlgoPanel';
import { ConfigForm } from './components/ConfigForm';
import { StatusPanel } from './components/StatusPanel';
import { LogsPanel } from './components/LogsPanel';
import { TradesPanel } from './components/TradesPanel';
import { ManualOrderPanel } from './components/ManualOrderPanel';
import { useStrategyStore } from './store/strategyStore';
import './styles/App.css';

export const App: React.FC = () => {
  const [showConfig, setShowConfig] = useState(false);
  const [showManualOrder, setShowManualOrder] = useState(false);
  const { isInitialized, isActive } = useStrategyStore();

  useEffect(() => {
    // Initialize store on mount
    useStrategyStore.getState().initialize();
  }, []);

  return (
    <div className="app-container">
      <header className="app-header">
        <div className="header-content">
          <h1>Delta Bot — BTCUSD Dynamic Short-Straddle Ladder (PAPER)</h1>
          <div className="header-actions">
            <button
              className="config-btn"
              onClick={() => setShowManualOrder(!showManualOrder)}
              disabled={!isInitialized}
              title="Place a one-off manual order"
            >
              {showManualOrder ? 'Hide Manual Order' : 'Manual Order'}
            </button>
            <button
              className="config-btn"
              onClick={() => setShowConfig(!showConfig)}
              disabled={isActive}
            >
              {showConfig ? 'Hide Config' : 'Settings'}
            </button>
          </div>
        </div>
      </header>

      <main className="app-main">
        {!isInitialized ? (
          <div className="welcome-screen">
            <h2>Welcome to Delta Bot</h2>
            <p>Configure your strategy settings to get started</p>
            <ConfigForm />
          </div>
        ) : (
          <div className="dashboard-container">
            {showConfig && <ConfigForm onSaved={() => setShowConfig(false)} />}

            <div className="main-content">
              <AlgoPanel />
            </div>

            {showManualOrder && <ManualOrderPanel />}

            <div className="bottom-panels">
              <div className="panel-row">
                <StatusPanel />
                <div className="divider" />
                <LogsPanel />
              </div>
            </div>

            <TradesPanel />
          </div>
        )}
      </main>
    </div>
  );
};

export default App;

