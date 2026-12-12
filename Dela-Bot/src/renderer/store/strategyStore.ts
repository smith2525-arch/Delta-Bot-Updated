import { create } from 'zustand';
import { StrategyState, StrategyConfig, StrategyMetrics, ManualOrderParams } from '@types/strategy';

// Guard against double-registration caused by React re-renders / StrictMode
let ipcListenersRegistered = false;

// Synthesize a short "order placed" beep via Web Audio API (no files needed)
function playOrderSound() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);          // A5
    osc.frequency.setValueAtTime(1100, ctx.currentTime + 0.08);  // chirp up
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.25);
    osc.onended = () => ctx.close();
  } catch { /* audio not available */ }
}

export interface AccountInfo {
  name: string;
  email: string;
  availableBalance: number;
  totalBalance: number;
  currency: string;
}

interface StrategyStoreState {
  config: StrategyConfig | null;
  state: StrategyState | null;
  metrics: StrategyMetrics | null;
  accountInfo: AccountInfo | null;
  logs: string[];
  isInitialized: boolean;
  isActive: boolean;
  isLoading: boolean;
  error: string | null;

  // Actions
  initialize: () => Promise<void>;
  reInitialize: () => Promise<void>;
  loadConfig: () => Promise<void>;
  saveConfig: (config: StrategyConfig) => Promise<void>;
  startStrategy: () => Promise<void>;
  stopStrategy: () => Promise<void>;
  pauseStrategy: () => Promise<void>;
  resumeStrategy: () => Promise<void>;
  placeManualOrder: (params: ManualOrderParams) => Promise<any>;
  refreshAccountInfo: () => Promise<void>;
  addLog: (message: string) => void;
  setError: (error: string | null) => void;
  updateState: (state: StrategyState) => void;
  updateMetrics: (metrics: StrategyMetrics) => void;
}

export const useStrategyStore = create<StrategyStoreState>((set, get) => ({
  config: null,
  state: null,
  metrics: null,
  accountInfo: null,
  logs: [],
  isInitialized: false,
  isActive: false,
  isLoading: false,
  error: null,

  initialize: async () => {
    try {
      set({ isLoading: true });

      if (!window.electronAPI) {
        set({
          isLoading: false,
          error: 'Electron preload bridge (window.electronAPI) is unavailable. Restart via npm run dev.',
        });
        return;
      }

      // Always register IPC listeners on first call, regardless of whether config exists.
      // This ensures events fired during saveConfig → strategy.initialize() are received.
      if (!ipcListenersRegistered) {
        ipcListenersRegistered = true;
        window.electronAPI.on('strategy:log', (message: string) => {
          get().addLog(message);
        });
        window.electronAPI.on('strategy:stateChanged', (state: StrategyState) => {
          get().updateState(state);
          set({ isActive: state.isActive });
        });
        window.electronAPI.on('strategy:error', (error: string) => {
          get().setError(error);
          get().addLog(`ERROR: ${error}`);
        });
        window.electronAPI.on('strategy:legPlaced', (leg) => {
          playOrderSound();
          get().addLog(`Leg placed: ${leg.legType} ${leg.strikePrice}`);
        });
        window.electronAPI.on('strategy:legClosed', (leg) => {
          get().addLog(`Leg closed: ${leg.legType} ${leg.strikePrice} PnL: ${leg.pnl?.toFixed(2)}`);
        });
        window.electronAPI.on('strategy:rolled', (event) => {
          get().addLog(`Rolled ${event.direction} to ${event.newAtmPrice} at ${event.timestamp}`);
        });
      }

      // Load saved config; if one exists, auto-initialize the strategy so the
      // panel is fully ready without requiring a manual RE-INIT after restart.
      const config = await window.electronAPI.strategy.getConfig();
      if (config) {
        set({ config, isInitialized: true });

        // Try to sync existing live state first (strategy still running from prev session)
        let stateLoaded = false;
        try {
          const s = await window.electronAPI.strategy.getState();
          if (s) { set({ state: s, isActive: s.isActive }); stateLoaded = true; }
        } catch { /* strategy not alive yet — will initialize below */ }

        // If strategy wasn't alive, initialize it now so START is ready immediately
        if (!stateLoaded) {
          try {
            await window.electronAPI.strategy.initialize();
            const s = await window.electronAPI.strategy.getState();
            if (s) set({ state: s, isActive: s.isActive });
          } catch (initErr) {
            const msg = initErr instanceof Error ? initErr.message : String(initErr);
            get().addLog(`Auto-init failed: ${msg} — click RE-INIT to retry`);
          }
        }

        // Fetch account info (best-effort — don't block startup)
        try {
          const info = await window.electronAPI.account.getInfo();
          set({ accountInfo: info });
        } catch { /* ignore — shown as N/A in UI */ }
      }

      set({ isLoading: false });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Initialization error: ${message}`);
    }
  },

  loadConfig: async () => {
    try {
      const config = await window.electronAPI.strategy.getConfig();
      if (config) {
        set({ config });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      get().setError(message);
    }
  },

  saveConfig: async (config: StrategyConfig) => {
    try {
      const nextMode = config.executionMode === 'LIVE' ? 'LIVE' : 'PAPER';
      set((prev) => ({
        isLoading: true,
        config: { ...config, executionMode: nextMode },
        state: prev.state
          ? { ...prev.state, executionMode: nextMode, isInitialized: false }
          : null,
        error: null,
      }));

      await window.electronAPI.strategy.saveConfig({ ...config, executionMode: nextMode });
      const savedConfig = await window.electronAPI.strategy.getConfig();
      if (savedConfig) {
        set({ config: savedConfig });
      }
      get().addLog(`Configuration saved (${savedConfig?.executionMode ?? nextMode} mode)`);

      // Initialize strategy after saving config
      await window.electronAPI.strategy.initialize();

      // Sync the initial state immediately so the dashboard renders
      try {
        const s = await window.electronAPI.strategy.getState();
        if (s) set({ state: s, isActive: s.isActive });
      } catch {
        /* state will arrive via stateChanged event */
      }

      set({ isInitialized: true, isLoading: false });
      get().addLog('Strategy initialized');

      // Refresh account info with new credentials
      try {
        const info = await window.electronAPI.account.getInfo();
        set({ accountInfo: info });
      } catch {
        /* best-effort */
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Save config error: ${message}`);
      throw error;
    }
  },

  startStrategy: async () => {
    try {
      set({ isLoading: true });
      await window.electronAPI.strategy.start();
      set({ isActive: true, isLoading: false, error: null });
      get().addLog('Strategy started');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Start error: ${message}`);
      throw error;
    }
  },

  stopStrategy: async () => {
    try {
      set({ isLoading: true });
      await window.electronAPI.strategy.stop();
      set({ isActive: false, isLoading: false, error: null });
      get().addLog('Strategy stopped');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Stop error: ${message}`);
      throw error;
    }
  },

  pauseStrategy: async () => {
    try {
      set({ isLoading: true });
      await window.electronAPI.strategy.pause();
      set({ isLoading: false, error: null });
      get().addLog('Strategy paused');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Pause error: ${message}`);
      throw error;
    }
  },

  resumeStrategy: async () => {
    try {
      set({ isLoading: true });
      await window.electronAPI.strategy.resume();
      set({ isLoading: false, error: null });
      get().addLog('Strategy resumed');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Resume error: ${message}`);
      throw error;
    }
  },

  reInitialize: async () => {
    try {
      set({ isLoading: true, error: null });
      get().addLog('Re-initializing strategy...');
      await window.electronAPI.strategy.initialize();
      const s = await window.electronAPI.strategy.getState();
      if (s) set({ state: s, isActive: s.isActive });
      // Refresh balance on re-init
      try {
        const info = await window.electronAPI.account.getInfo();
        set({ accountInfo: info });
      } catch { /* best-effort */ }
      set({ isLoading: false });
      get().addLog('Strategy re-initialized');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ isLoading: false, error: message });
      get().addLog(`Re-initialize error: ${message}`);
      throw error;
    }
  },

  refreshAccountInfo: async () => {
    try {
      const info = await window.electronAPI.account.getInfo();
      set({ accountInfo: info });
    } catch { /* best-effort */ }
  },

  placeManualOrder: async (params: ManualOrderParams) => {
    try {
      const result = await window.electronAPI.strategy.placeManualOrder(params);
      get().addLog(`[Manual] Order placed → id=${result.id} status=${result.state ?? result.order_status}`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      get().addLog(`[Manual] Order failed: ${message}`);
      throw error;
    }
  },

  addLog: (message: string) => {
    const timestamp = new Date().toLocaleTimeString();
    const logEntry = `[${timestamp}] ${message}`;
    set((state) => ({
      logs: [...state.logs.slice(-99), logEntry], // Keep last 100 logs
    }));
  },

  setError: (error: string | null) => {
    set({ error });
  },

  updateState: (state: StrategyState) => {
    set({ state });
  },

  updateMetrics: (metrics: StrategyMetrics) => {
    set({ metrics });
  },
}));

