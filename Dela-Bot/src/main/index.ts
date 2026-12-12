import { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage } from 'electron';
import path from 'path';
import fs from 'fs';
import { RollingATMStrategy } from '@strategies/rollingATM';
import { DeltaExchangeAPI } from '@api/deltaExchange';
import type { StrategyConfig, StrategyState, ManualOrderParams } from '@types/strategy';
import { validateConfig, normalizeStrategyConfig, generateOrderId } from '@utils/helpers';

// ── Simple file-based persistent config ──────────────────────────────────────
function getConfigPath(): string {
  return path.join(app.getPath('userData'), 'delta-bot-config.json');
}

function getStatePath(): string {
  return path.join(app.getPath('userData'), 'delta-bot-state.json');
}

// Map of old/wrong URLs → correct India URLs
const URL_MIGRATIONS: Record<string, { rest: string; ws: string }> = {
  'https://testnet-api.delta.exchange':  { rest: 'https://cdn-ind.testnet.deltaex.org',   ws: 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me' },
  'https://api.delta.exchange':          { rest: 'https://api.india.delta.exchange',       ws: 'wss://socket.india.delta.exchange/v2/stream/me' },
};

function loadConfig(): StrategyConfig | null {
  try {
    const filePath = getConfigPath();
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StrategyConfig;
      const cfg = normalizeStrategyConfig(raw);
      // Migrate old global URLs to correct India URLs
      const migration = URL_MIGRATIONS[cfg.restUrl];
      if (migration) {
        cfg.restUrl = migration.rest;
        cfg.wsUrl   = migration.ws;
        persistConfig(cfg); // persist so UI reflects the migrated URL
      }
      return cfg;
    }
  } catch {
    // corrupted file – ignore
  }
  return null;
}

function persistConfig(config: StrategyConfig): void {
  const normalized = normalizeStrategyConfig(config);
  const filePath = getConfigPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(normalized, null, 2), 'utf-8');
}

function loadPersistedState(): StrategyState | null {
  try {
    const filePath = getStatePath();
    if (!fs.existsSync(filePath)) return null;
    const state = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StrategyState;
    return state;
  } catch {
    // corrupted file - ignore
    return null;
  }
}

function persistStrategyState(state: StrategyState): void {
  const filePath = getStatePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf-8');
}

function clearPersistedState(): void {
  try {
    const filePath = getStatePath();
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore
  }
}
// ─────────────────────────────────────────────────────────────────────────────

let mainWindow: BrowserWindow | null = null;
let strategy: RollingATMStrategy | null = null;
let tray: Tray | null = null;
let isQuitting = false;

function hideMainWindow(): void {
  if (!mainWindow) return;
  mainWindow.hide();
}

function showMainWindow(): void {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function persistCurrentStrategyState(): void {
  if (!strategy) return;
  try {
    persistStrategyState(strategy.getState());
  } catch (e) {
    console.error('Failed to persist strategy state:', e);
  }
}

function resolvePreloadPath(): string {
  for (const name of ['preload.js', 'preload.cjs', 'preload.mjs']) {
    const candidate = path.join(__dirname, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(__dirname, 'preload.js');
}

function createWindow(): void {
  const preload = resolvePreloadPath();

  mainWindow = new BrowserWindow({
    width: 1600,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // electron-vite sets ELECTRON_RENDERER_URL in dev mode
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Keep strategy and positions running when user closes the window.
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    hideMainWindow();
  });

  createMenu();
}

async function createTray(): Promise<void> {
  if (tray) return;
  try {
    let icon = nativeImage.createEmpty();
    try {
      icon = await app.getFileIcon(process.execPath);
    } catch {
      // Fallback to empty NativeImage if executable icon extraction fails in dev
    }
    tray = new Tray(icon);
    tray.setToolTip('Delta Bot is running in background (PAPER Mode)');
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: 'Show Delta Bot',
        click: () => showMainWindow(),
      },
      {
        label: 'Exit',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]));
    tray.on('double-click', () => showMainWindow());
  } catch (err) {
    console.warn('Tray initialization skipped:', err);
  }
}

function createMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Exit',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

ipcMain.handle('strategy:getConfig', async () => {
  return loadConfig();
});

ipcMain.handle('strategy:saveConfig', async (_event, config: StrategyConfig) => {
  const validation = validateConfig(config);
  if (!validation.isValid) {
    throw new Error(`Invalid config: ${validation.errors.join(', ')}`);
  }
  persistConfig(config);
  // Clear stale persisted state when saving new config while stopped so new Initial ATM
  // and spacing parameters take effect immediately on initialize().
  if (!strategy || !strategy.getState().isActive) {
    clearPersistedState();
  }
  return { success: true };
});

ipcMain.handle('strategy:initialize', async () => {
  try {
    const config = loadConfig();
    if (!config) {
      throw new Error('No configuration saved');
    }

    const persistedState = loadPersistedState();
    strategy = new RollingATMStrategy(config, persistedState);

    // Set up message passing
    strategy.on('log', (message: string) => {
      mainWindow?.webContents.send('strategy:log', message);
    });

    strategy.on('stateChanged', (state: StrategyState) => {
      mainWindow?.webContents.send('strategy:stateChanged', state);
      persistStrategyState(state);
    });

    strategy.on('error', (error: Error) => {
      mainWindow?.webContents.send('strategy:error', error.message);
    });

    strategy.on('legPlaced', (leg) => {
      mainWindow?.webContents.send('strategy:legPlaced', leg);
      persistCurrentStrategyState();
    });

    strategy.on('legClosed', (leg) => {
      mainWindow?.webContents.send('strategy:legClosed', leg);
      persistCurrentStrategyState();
    });

    strategy.on('rolled', (event) => {
      mainWindow?.webContents.send('strategy:rolled', event);
    });

    await strategy.initialize();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(`Initialization failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

ipcMain.handle('strategy:start', async () => {
  try {
    if (!strategy) {
      throw new Error('Strategy not initialized');
    }
    await strategy.start();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(`Start failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

ipcMain.handle('strategy:stop', async () => {
  try {
    if (!strategy) {
      throw new Error('Strategy not initialized');
    }
    await strategy.stop();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(`Stop failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

ipcMain.handle('strategy:pause', async () => {
  try {
    if (!strategy) throw new Error('Strategy not initialized');
    await strategy.pause();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(`Pause failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

ipcMain.handle('strategy:resume', async () => {
  try {
    if (!strategy) throw new Error('Strategy not initialized');
    await strategy.resume();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(`Resume failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

ipcMain.handle('strategy:getState', async () => {
  if (!strategy) {
    throw new Error('Strategy not initialized');
  }
  return strategy.getState();
});

ipcMain.handle('strategy:getMetrics', async () => {
  if (!strategy) {
    throw new Error('Strategy not initialized');
  }
  return strategy.getMetrics();
});

/**
 * Fetch account profile (name/email) and available balance.
 * Accepts optional credentials so it works both before and after strategy init.
 */
ipcMain.handle('account:getInfo', async (_event, params?: { apiKey: string; apiSecret: string; restUrl: string }) => {
  const cfg = params ?? loadConfig();
  if (!cfg) throw new Error('No configuration saved. Please save config first.');
  const api = new DeltaExchangeAPI(cfg.apiKey, cfg.apiSecret, cfg.restUrl);
  return api.getAccountInfo();
});

/**
 * Fetch raw profile + balance responses for debugging field names.
 */
ipcMain.handle('account:getRawDebug', async () => {
  const cfg = loadConfig();
  if (!cfg) throw new Error('No configuration saved.');
  const api = new DeltaExchangeAPI(cfg.apiKey, cfg.apiSecret, cfg.restUrl);
  const [profile, balances] = await Promise.all([
    api.getProfile(),
    api.getBalance(),
  ]);
  console.log('[account:getRawDebug] profile:', JSON.stringify(profile));
  console.log('[account:getRawDebug] balances:', JSON.stringify(balances));
  return { profile, balances };
});

/**
 * Fetch available expiry dates from Delta Exchange using supplied credentials.
 * Accepts credentials directly so it can be called before a strategy session.
 */
ipcMain.handle('strategy:getExpiries', async (_event, params: { apiKey: string; apiSecret: string; restUrl: string }) => {
  const api = new DeltaExchangeAPI(params.apiKey, params.apiSecret, params.restUrl);
  return api.getExpiryDates();
});

/**
 * Place a one-off manual order — strictly in PAPER mode until live execution is authorized.
 */
ipcMain.handle('strategy:placeManualOrder', async (_event, params: ManualOrderParams) => {
  const config = loadConfig();
  if (!config) throw new Error('No configuration saved. Please save config first.');
  if (config.executionMode !== 'PAPER') {
    throw new Error('Live execution is disabled — executionMode must be PAPER.');
  }

  const simPrice = params.orderType === 'LIMIT' ? (params.price ?? 0) : 100;
  const paperOrder = {
    id: generateOrderId(),
    state: 'closed',
    order_status: 'FILLED',
    average_fill_price: simPrice,
    average_price: simPrice,
    filled_quantity: params.quantity,
    side: params.side,
  };

  mainWindow?.webContents.send(
    'strategy:log',
    `[Manual][PAPER] ${params.side} ${params.legType} @${params.strike} qty=${params.quantity} → simulated order ${paperOrder.id}`,
  );

  return paperOrder;
});

ipcMain.handle('app:quit', async () => {
  hideMainWindow();
  return { success: true };
});

// App lifecycle
app.on('ready', () => {
  createWindow();
  createTray();
});

app.on('window-all-closed', () => {
  // Keep app alive in background after all windows are hidden/closed.
  // Quitting is handled explicitly from tray/menu Exit.
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});

app.on('before-quit', async () => {
  isQuitting = true;
});

export { mainWindow };

