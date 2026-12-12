import React, { useEffect, useRef } from 'react';
import { useStrategyStore } from '../store/strategyStore';
import '../styles/LogsPanel.css';

export const LogsPanel: React.FC = () => {
  const { logs } = useStrategyStore();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Scroll only the logs container itself, not the outer page.
    const el = containerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs]);

  return (
    <div className="logs-panel">
      <h3>Activity Log</h3>
      <div className="logs-container" ref={containerRef}>
        {logs.length === 0 ? (
          <div className="logs-empty">No activity yet...</div>
        ) : (
          logs.map((log, idx) => (
            <div key={idx} className="log-entry">
              {log}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
