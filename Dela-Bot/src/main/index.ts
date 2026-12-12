import { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage } from 'electron';
import path from 'path';
import fs from 'fs';
import { RollingATMStrategy } from '@strategies/rollingATM';
import { DeltaExchangeAPI } from '@api/deltaExchange';
import type { StrategyConfig, StrategyState, ManualOrderParams } from '@types/strategy';
import { validateConfig, normalizeStrategyConfig, generateOrderId } from '@utils/helpers';

// ── Fault-tolerant file persistence (handles C:\ ENOSPC by falling back to app drive) ──
let useFallbackDataDir = false;
let lastDiskWarnMs = 0;
let cachedConfig: StrategyConfig | null = null;

function getDataDir(): string {
  if (useFallbackDataDir) {
    return path.join(process.cwd(), '.delta-bot-data');
  }
  return app.getPath('userData');
}

function safeWriteJson(
  fileName: 'delta-bot-config.json' | 'delta-bot-state.json',
  payload: unknown,
): void {
  const json = JSON.stringify(payload);
  try {
    const target = path.join(getDataDir(), fileName);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, json, 'utf-8');
  } catch (err: any) {
    if (
      !useFallbackDataDir &&
      (err?.code === 'ENOSPC' || String(err?.message).includes('no space left'))
    ) {
      useFallbackDataDir = true;
      try {
        const fallbackTarget = path.join(getDataDir(), fileName);
        fs.mkdirSync(path.dirname(fallbackTarget), { recursive: true });
        fs.writeFileSync(fallbackTarget, json, 'utf-8');
        return;
      } catch {
        // Ignore secondary write failure so tick loop never crashes
      }
    }
    const now = Date.now();
    if (now - lastDiskWarnMs > 60_000) {
      lastDiskWarnMs = now;
      console.warn(`[Persist Warning] Could not save ${fileName}:`, err?.message ?? err);
    }
  }
}

// Map of old/wrong URLs → correct India URLs
const URL_MIGRATIONS: Record<string, { rest: string; ws: string }> = {
  'https://testnet-api.delta.exchange': {
    rest: 'https://cdn-ind.testnet.deltaex.org',
    ws: 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me',
  },
  'https://api.delta.exchange': {
    rest: 'https://api.india.delta.exchange',
    ws: 'wss://socket.india.delta.exchange/v2/stream/me',
  },
};

function loadConfig(): StrategyConfig | null {
  if (cachedConfig) {
    return { ...cachedConfig };
  }
  const candidates = [
    path.join(process.cwd(), '.delta-bot-data', 'delta-bot-config.json'),
    path.join(app.getPath('userData'), 'delta-bot-config.json'),
  ];
  // Prefer most recently modified config if both exist
  const existing = candidates
    .filter((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    })
    .sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

  for (const filePath of existing) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StrategyConfig;
      const cfg = normalizeStrategyConfig(raw);
      const migration = URL_MIGRATIONS[cfg.restUrl];
      if (migration) {
        cfg.restUrl = migration.rest;
        cfg.wsUrl = migration.ws;
        persistConfig(cfg);
      }
      cachedConfig = cfg;
      return { ...cfg };
    } catch {
      // try next candidate
    }
  }
  return null;
}

function persistConfig(config: StrategyConfig): void {
  const normalized = normalizeStrategyConfig(config);
  cachedConfig = normalized;
  safeWriteJson('delta-bot-config.json', normalized);
}

function loadPersistedState(): StrategyState | null {
  const candidates = [
    path.join(process.cwd(), '.delta-bot-data', 'delta-bot-state.json'),
    path.join(app.getPath('userData'), 'delta-bot-state.json'),
  ];
  const existing = candidates
    .filter((p) => {
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    })
    .sort((a, b) => {
      try {
        return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs;
      } catch {
        return 0;
      }
    });

  for (const filePath of existing) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StrategyState;
    } catch {
      // try next
    }
  }
  return null;
}

function persistStrategyState(state: StrategyState): void {
  safeWriteJson('delta-bot-state.json', state);
}

function clearPersistedState(): void {
  for (const dir of [app.getPath('userData'), path.join(process.cwd(), '.delta-bot-data')]) {
    try {
      const filePath = path.join(dir, 'delta-bot-state.json');
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // ignore
    }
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
  persistStrategyState(strategy.getState());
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

  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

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
    tray.setToolTip('Delta Bot is running in background');
    tray.setContextMenu(
      Menu.buildFromTemplate([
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
      ]),
    );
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

    strategy.on('log', (message: string) => {
      mainWindow?.webContents.send('strategy:log', message);
    });

    strategy.on('stateChanged', (state: StrategyState) => {
      // UI-only push — do NOT write disk on every 200ms flat price tick!
      mainWindow?.webContents.send('strategy:stateChanged', state);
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
      persistCurrentStrategyState();
    });

    await strategy.initialize();
    persistCurrentStrategyState();
    return { success: true };
  } catch (error) {
    throw new Error(
      `Initialization failed: ${error instanceof Error ? error.message : String(error)}`,
    );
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

ipcMain.handle(
  'account:getInfo',
  async (_event, params?: { apiKey: string; apiSecret: string; restUrl: string }) => {
    const cfg = params ?? loadConfig();
    if (!cfg) throw new Error('No configuration saved. Please save config first.');
    const api = new DeltaExchangeAPI(cfg.apiKey, cfg.apiSecret, cfg.restUrl);
    return api.getAccountInfo();
  },
);

ipcMain.handle('account:getRawDebug', async () => {
  const cfg = loadConfig();
  if (!cfg) throw new Error('No configuration saved.');
  const api = new DeltaExchangeAPI(cfg.apiKey, cfg.apiSecret, cfg.restUrl);
  const [profile, balances] = await Promise.all([api.getProfile(), api.getBalance()]);
  console.log('[account:getRawDebug] profile:', JSON.stringify(profile));
  console.log('[account:getRawDebug] balances:', JSON.stringify(balances));
  return { profile, balances };
});

ipcMain.handle(
  'strategy:getExpiries',
  async (_event, params: { apiKey: string; apiSecret: string; restUrl: string }) => {
    const api = new DeltaExchangeAPI(params.apiKey, params.apiSecret, params.restUrl);
    return api.getExpiryDates();
  },
);

ipcMain.handle('strategy:placeManualOrder', async (_event, params: ManualOrderParams) => {
  const config = loadConfig();
  if (!config) throw new Error('No configuration saved. Please save config first.');

  if (config.executionMode !== 'LIVE') {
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
  }

  // LIVE mode manual order execution
  const api = new DeltaExchangeAPI(config.apiKey, config.apiSecret, config.restUrl);
  try {
    await api.getBalance();
  } catch (authErr) {
    const msg = authErr instanceof Error ? authErr.message : String(authErr);
    throw new Error(
      `Credential check failed: ${msg}. Verify your API key, secret and environment in Settings.`,
    );
  }

  const expiryDate = params.expiryDate ?? config.expiryDate;
  const productId = await api.findProductId(params.strike, params.legType, expiryDate);
  if (!productId) {
    const expiryNote = expiryDate ? ` expiry=${expiryDate}` : '';
    throw new Error(`No live product found for ${params.legType} @${params.strike}${expiryNote}`);
  }

  const order = await api.placeOrder(
    productId,
    params.side,
    params.quantity,
    params.price ?? 0,
    params.orderType,
  );

  mainWindow?.webContents.send(
    'strategy:log',
    `[Manual][LIVE] ${params.side} ${params.legType} @${params.strike} qty=${params.quantity} → order ${order.id}`,
  );

  return order;
});

ipcMain.handle('app:quit', async () => {
  hideMainWindow();
  return { success: true };
});

app.on('ready', () => {
  createWindow();
  createTray();
});

app.on('window-all-closed', () => {
  // Keep app alive in background after all windows are hidden/closed.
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

