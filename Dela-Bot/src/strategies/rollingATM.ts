import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import axios from 'axios';
import { DeltaExchangeAPI } from '@api/deltaExchange';
import type {
  StrategyState,
  StrategyConfig,
  OptionLeg,
  StrategyMetrics,
  TargetPositionLeg,
  IncrementalOrderItem,
  OrderLedgerRecord,
  AdjustmentHistoryEntry,
  ExecutionMode,
} from '@types/strategy';
import {
  generateLegId,
  generateOrderId,
  buildPositionKey,
  normalizeStrategyConfig,
  retryWithBackoff,
  delay,
} from '@utils/helpers';
import {
  ScenarioBook,
  isReversalStepPath,
  formatStepPathKey,
} from '@strategies/scenarioBook';

// ── Local product record shape returned by Delta Exchange /v2/products ────────
interface ProductRecord {
  id: number;
  strike_price: number;
  contract_type: string; // 'call_options' | 'put_options'
  contract_value?: string; // e.g. "0.001" — BTC per lot for BTC options
  underlying_asset: { symbol: string } | string | null;
  settlement_time?: string; // ISO 8601 expiry timestamp e.g. "2025-01-31T12:00:00.000Z"
  [key: string]: unknown;
}

interface ExchangePositionRecord {
  product_id?: number;
  size?: number | string;
  entry_price?: number | string;
  mark_price?: number | string;
  [key: string]: unknown;
}

const NON_RETRYABLE_ERROR_PATTERNS = [
  'insufficient_margin',
  'out_of_bankruptcy',
  'no_counterparty',
  'invalid_api_key',
  'unauthorized',
  'bad_schema',
  '401',
  '403',
];

export class RollingATMStrategy extends EventEmitter {
  private readonly config: StrategyConfig;
  private readonly api: DeltaExchangeAPI;
  private readonly state: StrategyState;
  private readonly persistedState: StrategyState | null;
  private readonly scenarioBook: ScenarioBook;
  private readonly productIdMap: Map<string, number> = new Map();
  private readonly productLotSizeMap: Map<string, number> = new Map();
  private mapUnderlying: string = 'BTC';
  private priceUpdateInterval: NodeJS.Timeout | null = null;

  /** Synchronous tick semaphore — prevents concurrent tick executions. */
  private isRolling = false;
  /** Set synchronously in stop() — aborts in-flight tick processing. */
  private stopRequested = false;
  /** Set in pause() — suspends trigger processing while keeping positions intact. */
  private isPaused = false;
  /** Throttle flat monitoring log lines. */
  private lastFlatLogTime = 0;
  /** Throttle mark-price REST calls to once per 2 s. */
  private lastMarkPriceUpdateTime = 0;
  private readonly MARK_PRICE_REFRESH_MS = 2000;
  /** Latest BTC price updated by WebSocket or background REST poller. */
  private cachedBTCPrice = 0;
  private pricePoller: NodeJS.Timeout | null = null;
  private wsClient: WebSocket | null = null;
  private wsConnected = false;
  private wsReconnectTimer: NodeJS.Timeout | null = null;
  private wsFailCount = 0;
  private wsHeartbeatTimer: NodeJS.Timeout | null = null;
  private lastWsPriceMs = 0;

  private readonly PRICE_POLL_MS = 200;

  constructor(config: StrategyConfig, persistedState: StrategyState | null = null) {
    super();
    if (
      config.executionMode !== undefined &&
      config.executionMode !== 'PAPER' &&
      config.executionMode !== 'LIVE'
    ) {
      throw new Error('executionMode must be PAPER or LIVE');
    }
    this.config = normalizeStrategyConfig(config);
    this.api = new DeltaExchangeAPI(
      this.config.apiKey,
      this.config.apiSecret,
      this.config.restUrl,
    );
    this.persistedState = persistedState;
    this.scenarioBook = ScenarioBook.loadDefault(this.config.workbookPath);
    this.mapUnderlying = this.deriveBaseUnderlying(this.config.symbol);
    this.state = this.buildInitialState();
  }

  private get mode(): ExecutionMode {
    return this.config.executionMode === 'LIVE' ? 'LIVE' : 'PAPER';
  }

  private get isLive(): boolean {
    return this.mode === 'LIVE';
  }

  private deriveBaseUnderlying(symbol: string): string {
    const cleaned = (symbol || 'BTCUSD')
      .toUpperCase()
      .replace(/USD[TC]?$|PERP$/, '')
      .replace(/[^A-Z]/g, '');
    return cleaned || 'BTC';
  }

  private buildInitialState(): StrategyState {
    const fixedAtm = this.config.initialAtm ?? 60000;
    const move = this.config.adjustmentMovement ?? 400;
    const execMode: ExecutionMode = this.config.executionMode === 'LIVE' ? 'LIVE' : 'PAPER';
    return {
      isActive: false,
      isInitialized: false,
      executionMode: execMode,
      initialAtm: fixedAtm,
      currentPrice: 0,
      lastPrice: 0,
      atmPrice: fixedAtm,
      previousAtmPrice: fixedAtm,
      range: move,
      direction: 'INITIAL',
      crossedLevels: [],
      triggerPath: [fixedAtm],
      lastTriggerLevel: fixedAtm,
      maxUpLevelCrossed: fixedAtm,
      minDownLevelCrossed: fixedAtm,
      nextTriggers: {
        up: fixedAtm + move,
        down: fixedAtm - move,
      },
      activeScenario: `Idle (${execMode} Mode)`,
      activeScenarioApproved: true,
      expectedPositions: [],
      actualPositions: [],
      pendingOrders: [],
      rejectedOrders: [],
      orderLedger: [],
      adjustmentHistory: [],
      position: null,
      totalPnL: 0,
      unrealizedPnL: 0,
      trades: [],
      errors: [],
      status: 'IDLE',
    };
  }

  getState(): StrategyState {
    return {
      ...this.state,
      crossedLevels: [...this.state.crossedLevels],
      triggerPath: [...this.state.triggerPath],
      nextTriggers: { ...this.state.nextTriggers },
      expectedPositions: this.state.expectedPositions.map((p) => ({ ...p })),
      actualPositions: this.state.actualPositions.map((p) => ({ ...p })),
      pendingOrders: this.state.pendingOrders.map((o) => ({ ...o })),
      rejectedOrders: this.state.rejectedOrders.map((o) => ({ ...o })),
      orderLedger: this.state.orderLedger.map((o) => ({ ...o })),
      adjustmentHistory: this.state.adjustmentHistory.map((h) => ({
        ...h,
        orderPreview: h.orderPreview.map((i) => ({ ...i })),
        submittedOrderIds: [...h.submittedOrderIds],
        rejectedReasons: [...h.rejectedReasons],
      })),
      trades: this.state.trades.map((t) => ({ ...t })),
      errors: [...this.state.errors],
      position: this.state.position
        ? {
            ...this.state.position,
            ceLegs: this.state.position.ceLegs.map((l) => ({ ...l })),
            peLegs: this.state.position.peLegs.map((l) => ({ ...l })),
          }
        : null,
    };
  }

  getAPI(): DeltaExchangeAPI {
    return this.api;
  }

  getScenarioBook(): ScenarioBook {
    return this.scenarioBook;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  async initialize(): Promise<void> {
    try {
      this.updateStatus('INITIALIZING');
      this.log(
        `Initializing Dynamic Short-Straddle Ladder [${this.mode} MODE] | Endpoint: ${this.config.restUrl}`,
      );

      if (this.isLive && !this.config.expiryDate?.trim()) {
        throw new Error('LIVE mode requires an explicit Options Expiry Date (YYYY-MM-DD) in Settings.');
      }

      // 1. Load live option contracts from Delta Exchange
      try {
        const products = (await retryWithBackoff(
          () => this.api.getAvailableOptions(),
          3,
          300,
        )) as ProductRecord[];
        this.log(`Fetched ${products.length} option contracts from exchange`);
        this.buildProductIdMap(products);
        const ceCount = Array.from(this.productIdMap.keys()).filter((k) =>
          k.endsWith('_CE'),
        ).length;
        const peCount = Array.from(this.productIdMap.keys()).filter((k) =>
          k.endsWith('_PE'),
        ).length;
        this.log(
          `Product map built: ${this.productIdMap.size} contracts (${ceCount} CE, ${peCount} PE) | underlying: "${this.mapUnderlying}" | expiry: "${this.config.expiryDate || 'ALL'}"`,
        );

        if (this.isLive && this.productIdMap.size === 0) {
          throw new Error(
            `No live ${this.mapUnderlying} option contracts found for expiry "${this.config.expiryDate}". Select a valid expiry in Settings.`,
          );
        }
      } catch (prodErr) {
        if (this.isLive) {
          throw prodErr;
        }
        this.log(
          `⚠ Option chain fetch skipped/unavailable (${this.errMsg(prodErr)}) — running PAPER mode with configured strikes`,
        );
      }

      // 2. Credential & trading permission validation (mandatory in LIVE mode)
      try {
        await this.api.getBalance();
        this.log(`API key authenticated ✓ (${this.mode} mode)`);
      } catch (authErr) {
        if (this.isLive) {
          throw new Error(
            `LIVE mode authentication failed: ${this.errMsg(authErr)}. Verify API key, secret, Trading permission, and environment URL.`,
          );
        }
        this.log(`⚠ Auth note: ${this.errMsg(authErr)} (PAPER mode remains operational)`);
      }

      // 3. Fetch live BTC price (mandatory in LIVE mode)
      let price = this.config.initialAtm ?? 60000;
      try {
        price = await this.fetchBTCPrice();
      } catch (priceErr) {
        if (this.isLive) {
          throw new Error(`LIVE mode requires a live BTC price feed: ${this.errMsg(priceErr)}`);
        }
        this.log(
          `Live BTC feed unreachable during init — seeding PAPER price at Initial ATM $${price}`,
        );
      }
      this.cachedBTCPrice = price;
      this.state.currentPrice = price;
      this.state.lastPrice = price;

      // 4. Restore persisted state if valid; in LIVE mode also sync open exchange positions
      const restored = this.restoreFromPersistedState();
      if (!restored) {
        const fixedAtm = this.config.initialAtm ?? 60000;
        this.state.initialAtm = fixedAtm;
        this.state.atmPrice = fixedAtm;
        this.state.previousAtmPrice = fixedAtm;
        this.state.lastTriggerLevel = fixedAtm;
        this.state.maxUpLevelCrossed = fixedAtm;
        this.state.minDownLevelCrossed = fixedAtm;
        this.state.triggerPath = [fixedAtm];
        this.state.crossedLevels = [];
        const move = this.config.adjustmentMovement ?? 400;
        this.state.nextTriggers = { up: fixedAtm + move, down: fixedAtm - move };
      }

      if (this.isLive) {
        await this.syncLiveExchangePositions();
      }

      this.state.isActive = false;
      this.state.status = 'IDLE';
      this.state.isInitialized = true;

      this.log(
        `Ready [${this.mode}]. BTC=$${price.toFixed(2)} | Fixed Initial ATM=$${this.state.initialAtm} | ` +
          `Initial Spacing=${this.config.initialStrikeSpacing} | Move=${this.config.adjustmentMovement} | Adj Spacing=${this.config.adjustmentStrikeSpacing}`,
      );
      this.emit('stateChanged', this.getState());
    } catch (error) {
      this.addError(`Init failed: ${this.errMsg(error)}`);
      this.updateStatus('ERROR');
      throw error;
    }
  }

  async start(): Promise<void> {
    if (!this.state.isInitialized) throw new Error('Strategy not initialized');
    if (this.state.isActive) throw new Error('Strategy already running');

    try {
      this.state.isActive = true;
      this.updateStatus('ROLLING');

      if (this.isLive) {
        await this.syncLiveExchangePositions();
      }

      if (this.hasOpenPosition() && this.state.expectedPositions.length > 0) {
        this.log(
          `Starting [${this.mode}] — reconciling recovered portfolio state (no duplicate full-snapshot orders)...`,
        );
        await this.reconcileAndExecute({
          triggerPrice: this.state.currentPrice || this.state.initialAtm,
          crossedLevel: this.state.lastTriggerLevel,
          direction: 'INITIAL',
          isReversal: isReversalStepPath(this.state.triggerPath),
          scenarioId: 'RECOVERED_STATE',
          scenarioName: this.state.activeScenario || 'Recovered Portfolio',
          approved: true,
        });
      } else {
        this.log(
          `Starting [${this.mode}] — building initial symmetric short-straddle ladder...`,
        );
        await this.placeInitialStructure();
      }

      this.startPriceLoop();
      this.emit('stateChanged', this.getState());
    } catch (error) {
      this.state.isActive = false;
      this.updateStatus('ERROR');
      this.addError(`Start failed: ${this.errMsg(error)}`);
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.state.status === 'IDLE') return;

    this.updateStatus('STOPPING');
    this.log(`Stop requested [${this.mode}] — halting price loop...`);

    this.stopRequested = true;
    this.state.isActive = false;
    this.isPaused = false;

    this.stopWebSocketFeed();
    if (this.pricePoller) {
      clearInterval(this.pricePoller);
      this.pricePoller = null;
    }
    if (this.priceUpdateInterval) {
      clearInterval(this.priceUpdateInterval);
      this.priceUpdateInterval = null;
    }

    if (this.isRolling) {
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (!this.isRolling) {
            clearInterval(poll);
            resolve();
          }
        }, 50);
        setTimeout(() => {
          clearInterval(poll);
          resolve();
        }, 10_000);
      });
    }

    try {
      if (this.hasOpenPosition()) {
        this.log(`Closing all open ${this.mode} positions...`);
        if (this.isLive) {
          await this.closeAllOpenLiveLegs();
        } else {
          await this.closeAllOpenPaperLegs();
        }
      }
      if (!this.hasOpenPosition()) {
        this.state.position = null;
        this.state.expectedPositions = [];
      }
    } catch (error) {
      this.addError(`Position close during stop failed: ${this.errMsg(error)}`);
    }

    this.stopRequested = false;
    this.updateStatus('IDLE');
    this.state.activeScenario = `Stopped (${this.mode} Mode)`;
    this.log(`Stopped [${this.mode}]`);
    this.emit('stateChanged', this.getState());
  }

  async pause(): Promise<void> {
    if (this.state.status !== 'ROLLING') return;
    this.isPaused = true;
    this.updateStatus('PAUSED');
    this.log(`Paused — trigger processing suspended, ${this.mode} positions intact`);
    this.emit('stateChanged', this.getState());
  }

  async resume(): Promise<void> {
    if (this.state.status !== 'PAUSED') return;
    this.isPaused = false;
    this.updateStatus('ROLLING');
    this.log(`Resumed — trigger monitoring active [${this.mode}]`);
    this.emit('stateChanged', this.getState());
  }

  // ── Core Strategy: Initial Ladder, Multi-Level Triggers, Reversals ─────────

  public async placeInitialStructure(): Promise<void> {
    const fixedAtm = this.config.initialAtm ?? 60000;
    const count = this.config.initialStraddleCount ?? 5;
    const spacing = this.config.initialStrikeSpacing ?? 800;
    const move = this.config.adjustmentMovement ?? 400;
    const half = Math.floor((count - 1) / 2);

    this.state.initialAtm = fixedAtm;
    this.state.atmPrice = fixedAtm;
    this.state.previousAtmPrice = fixedAtm;
    this.state.direction = 'INITIAL';
    this.state.crossedLevels = [];
    this.state.triggerPath = [fixedAtm];
    this.state.lastTriggerLevel = fixedAtm;
    this.state.maxUpLevelCrossed = fixedAtm;
    this.state.minDownLevelCrossed = fixedAtm;
    this.state.nextTriggers = {
      up: fixedAtm + move,
      down: fixedAtm - move,
    };

    const rawStrikes: number[] = [];
    for (let k = half; k >= -half; k--) {
      rawStrikes.push(fixedAtm + k * spacing);
    }

    this.state.expectedPositions = [];
    for (const rawStrike of rawStrikes) {
      const resolved = this.resolveListedStraddleStrike(
        rawStrike,
        rawStrike > fixedAtm ? 'UP' : rawStrike < fixedAtm ? 'DOWN' : 'NEAREST',
        true, // allow matching pre-existing synced actual positions during initial ladder build
      );
      if (resolved === null) {
        throw new Error(
          `Unable to resolve an unoccupied listed straddle strike near ${rawStrike} on expiry "${this.config.expiryDate || 'ALL'}"`,
        );
      }
      for (const legType of ['CE', 'PE'] as const) {
        this.state.expectedPositions.push(
          this.createTargetLeg(rawStrike, resolved, legType, 'SELL'),
        );
      }
    }
    this.sortExpectedPositionsDescending();

    const scenarioName = `Initial ${fixedAtm} (${count} Short Straddles / ${this.state.expectedPositions.length} Legs)`;
    this.state.activeScenario = scenarioName;
    this.state.activeScenarioApproved = true;

    await this.reconcileAndExecute({
      triggerPrice: this.state.currentPrice || fixedAtm,
      crossedLevel: fixedAtm,
      direction: 'INITIAL',
      isReversal: false,
      scenarioId: 'INITIAL_LADDER',
      scenarioName,
      approved: true,
    });
  }

  public async processPriceTick(price: number): Promise<void> {
    if (!this.state.isActive || this.stopRequested || this.isPaused) return;
    if (!Number.isFinite(price) || price <= 0) return;

    this.state.lastPrice = this.state.currentPrice > 0 ? this.state.currentPrice : price;
    this.state.currentPrice = price;
    this.recomputePaperPnLFromCurrentPrices(true);

    const move = this.config.adjustmentMovement ?? 400;
    let currentRef = this.state.lastTriggerLevel;

    const diff = price - currentRef;
    if (Math.abs(diff) < move) {
      this.state.nextTriggers = {
        up: currentRef + move,
        down: currentRef - move,
      };
      return;
    }

    const stepDir: 'UP' | 'DOWN' = diff > 0 ? 'UP' : 'DOWN';
    const stepsCrossed = Math.floor(Math.abs(diff) / move);

    for (let step = 1; step <= stepsCrossed; step++) {
      if (this.stopRequested || this.isPaused) break;

      const prevLevel = currentRef;
      const crossedLevel = stepDir === 'UP' ? prevLevel + move : prevLevel - move;
      const candidatePath = [...this.state.triggerPath, crossedLevel];

      const hadPriorReversal = isReversalStepPath(this.state.triggerPath);
      const hadOppositeExcursion =
        (stepDir === 'UP' && this.state.minDownLevelCrossed < this.state.initialAtm) ||
        (stepDir === 'DOWN' && this.state.maxUpLevelCrossed > this.state.initialAtm);
      const insidePriorBoundary =
        (stepDir === 'UP' && crossedLevel <= this.state.maxUpLevelCrossed) ||
        (stepDir === 'DOWN' && crossedLevel >= this.state.minDownLevelCrossed);

      const isReversal = hadPriorReversal || hadOppositeExcursion || insidePriorBoundary;

      const selection = this.selectNextStraddleStrike(crossedLevel, stepDir);
      if (selection.resolvedStrike === null) {
        const msg = `[${this.mode}] No unoccupied listed straddle strikes available for ${stepDir} move @${crossedLevel} — pausing strategy`;
        this.addError(msg);
        this.isPaused = true;
        this.updateStatus('PAUSED');
        break;
      }

      // Commit trigger history for this newly crossed level
      currentRef = crossedLevel;
      this.state.lastTriggerLevel = crossedLevel;
      this.state.crossedLevels.push(crossedLevel);
      this.state.triggerPath = candidatePath;
      this.state.direction = stepDir;
      if (stepDir === 'UP') {
        this.state.maxUpLevelCrossed = Math.max(this.state.maxUpLevelCrossed, crossedLevel);
      } else {
        this.state.minDownLevelCrossed = Math.min(this.state.minDownLevelCrossed, crossedLevel);
      }
      this.state.nextTriggers = {
        up: crossedLevel + move,
        down: crossedLevel - move,
      };

      const { requestedStrike, resolvedStrike } = selection;

      for (const legType of ['CE', 'PE'] as const) {
        const targetLeg = this.createTargetLeg(requestedStrike, resolvedStrike, legType, 'SELL');
        if (!this.state.expectedPositions.some((e) => e.key === targetLeg.key)) {
          this.state.expectedPositions.push(targetLeg);
        }
      }
      this.sortExpectedPositionsDescending();

      const wbMatch = this.isStandardWorkbookParams()
        ? this.scenarioBook.lookup(this.state.triggerPath)
        : { found: false, approved: true, snapshot: undefined };

      const moveTypeLabel = isReversal ? 'Reversal' : 'Continuation';
      const scenarioId =
        wbMatch.snapshot?.id ?? `${isReversal ? 'REV' : 'CONT'}_${stepDir}_${crossedLevel}`;
      const scenarioName =
        wbMatch.snapshot?.title ??
        `${moveTypeLabel} ${stepDir} @ ${crossedLevel} (+${resolvedStrike} CE/PE SELL)`;

      this.state.activeScenario = scenarioName;
      this.state.activeScenarioApproved = true;

      await this.reconcileAndExecute({
        triggerPrice: price,
        crossedLevel,
        direction: stepDir,
        isReversal,
        scenarioId,
        scenarioName,
        approved: true,
      });

      this.state.lastRollTime = new Date().toISOString();
      this.emit('rolled', {
        direction: stepDir,
        prevATM: prevLevel,
        newAtmPrice: crossedLevel,
        addedStrike: resolvedStrike,
        isReversal,
        timestamp: this.state.lastRollTime,
      });
    }
  }

  private selectNextStraddleStrike(
    crossedLevel: number,
    stepDir: 'UP' | 'DOWN',
  ): { requestedStrike: number; resolvedStrike: number | null } {
    const count = this.config.initialStraddleCount ?? 5;
    const initSpacing = this.config.initialStrikeSpacing ?? 800;
    const adjSpacing = this.config.adjustmentStrikeSpacing ?? 400;
    const half = Math.floor((count - 1) / 2);
    const wingOffset = half * initSpacing;
    const dirSign = stepDir === 'UP' ? 1 : -1;

    let candidate = crossedLevel + dirSign * wingOffset;
    let safety = 0;
    while (
      this.isStrikeOccupied(candidate) &&
      candidate + dirSign * adjSpacing > 0 &&
      safety < 500
    ) {
      candidate += dirSign * adjSpacing;
      safety++;
    }

    const resolved = this.resolveListedStraddleStrike(candidate, stepDir);
    return { requestedStrike: candidate, resolvedStrike: resolved };
  }

  private isStrikeOccupied(strike: number, allowExistingActual = false): boolean {
    const inExpected = this.state.expectedPositions.some(
      (p) => p.strikePrice === strike || p.requestedStrike === strike,
    );
    if (inExpected) return true;
    if (allowExistingActual) return false;
    return this.state.actualPositions.some(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.strikePrice === strike,
    );
  }

  private getListedUnoccupiedStraddleStrikes(allowExistingActual = false): number[] {
    const prefix = this.mapUnderlying + '_';
    const ceStrikes = new Set<number>();
    const peStrikes = new Set<number>();

    for (const key of this.productIdMap.keys()) {
      if (!key.startsWith(prefix)) continue;
      if (key.endsWith('_CE')) {
        const s = Number(key.slice(prefix.length, key.length - 3));
        if (!Number.isNaN(s)) ceStrikes.add(s);
      } else if (key.endsWith('_PE')) {
        const s = Number(key.slice(prefix.length, key.length - 3));
        if (!Number.isNaN(s)) peStrikes.add(s);
      }
    }

    const both: number[] = [];
    for (const s of ceStrikes) {
      if (peStrikes.has(s) && !this.isStrikeOccupied(s, allowExistingActual)) {
        both.push(s);
      }
    }
    return both.sort((a, b) => a - b);
  }

  private resolveListedStraddleStrike(
    requestedStrike: number,
    preferredDir: 'UP' | 'DOWN' | 'NEAREST',
    allowExistingActual = false,
  ): number | null {
    const explicit = this.resolveConfiguredFallbackStrike(requestedStrike);

    // ── PAPER mode: preserve exact mathematical strikes unless explicit fallback set ──
    if (!this.isLive) {
      if (explicit !== null && !this.isStrikeOccupied(explicit, allowExistingActual)) {
        this.log(
          `[Strike Fallback][PAPER] ${requestedStrike} mapped via configured fallback -> ${explicit}`,
        );
        return explicit;
      }
      return requestedStrike;
    }

    // ── LIVE mode: must resolve to a real unoccupied listed straddle on Delta Exchange ──
    if (
      explicit !== null &&
      !this.isStrikeOccupied(explicit, allowExistingActual) &&
      this.getProductId(explicit, 'CE') !== null &&
      this.getProductId(explicit, 'PE') !== null
    ) {
      this.log(
        `[Strike Fallback][LIVE] ${requestedStrike} mapped via configured fallback -> ${explicit}`,
      );
      return explicit;
    }

    if (
      !this.isStrikeOccupied(requestedStrike, allowExistingActual) &&
      this.getProductId(requestedStrike, 'CE') !== null &&
      this.getProductId(requestedStrike, 'PE') !== null
    ) {
      return requestedStrike;
    }

    const available = this.getListedUnoccupiedStraddleStrikes(allowExistingActual);
    if (available.length === 0) return null;

    let chosen: number | undefined;
    if (preferredDir === 'UP') {
      chosen = available.find((s) => s >= requestedStrike);
    } else if (preferredDir === 'DOWN') {
      const below = available.filter((s) => s <= requestedStrike);
      chosen = below.length > 0 ? below[below.length - 1] : undefined;
    }

    if (chosen === undefined) {
      chosen = available.reduce((best, cur) =>
        Math.abs(cur - requestedStrike) < Math.abs(best - requestedStrike) ? cur : best,
      );
    }

    this.log(
      `[Strike Snap][LIVE] Requested @${requestedStrike} not listed on expiry "${this.config.expiryDate}" — snapped to nearest listed unoccupied straddle @${chosen}`,
    );
    return chosen;
  }

  // ── Target-vs-Actual Reconciliation & Dual Execution (PAPER / LIVE) ────────

  private createTargetLeg(
    requestedStrike: number,
    strikePrice: number,
    legType: 'CE' | 'PE',
    side: 'BUY' | 'SELL',
  ): TargetPositionLeg {
    const expiry = this.config.expiryDate?.trim() || 'ALL';
    const qty = this.config.quantity;
    const key = buildPositionKey(this.mapUnderlying, expiry, strikePrice, legType, side);

    return {
      key,
      underlying: this.mapUnderlying,
      expiry,
      requestedStrike,
      strikePrice,
      legType,
      side,
      quantity: qty,
    };
  }

  private resolveConfiguredFallbackStrike(requestedStrike: number): number | null {
    const map = this.config.strikeFallbackMap;
    if (!map) return null;
    const mapped = map[String(requestedStrike)];
    if (typeof mapped === 'number' && Number.isFinite(mapped) && mapped > 0) {
      return mapped;
    }
    return null;
  }

  public previewIncrementalOrders(
    expected: TargetPositionLeg[] = this.state.expectedPositions,
  ): IncrementalOrderItem[] {
    const expectedMap = new Map<string, TargetPositionLeg>();
    for (const exp of expected) {
      if (!expectedMap.has(exp.key)) {
        expectedMap.set(exp.key, { ...exp });
      }
    }

    const coveredQtyByKey = new Map<string, number>();
    for (const leg of this.state.actualPositions) {
      if (leg.status === 'CLOSED' || leg.status === 'CANCELLED') continue;
      const k =
        leg.key ??
        buildPositionKey(
          leg.underlying ?? this.mapUnderlying,
          leg.expiry ?? this.config.expiryDate,
          leg.strikePrice,
          leg.legType,
          leg.side,
        );
      coveredQtyByKey.set(k, (coveredQtyByKey.get(k) ?? 0) + leg.quantity);
    }

    for (const pending of this.state.pendingOrders) {
      if (pending.status === 'PENDING' || pending.status === 'INTENDED') {
        coveredQtyByKey.set(
          pending.key,
          (coveredQtyByKey.get(pending.key) ?? 0) + pending.quantity,
        );
      }
    }

    const preview: IncrementalOrderItem[] = [];
    for (const [key, target] of expectedMap.entries()) {
      const covered = coveredQtyByKey.get(key) ?? 0;
      const delta = target.quantity - covered;
      if (delta > 0) {
        preview.push({
          key,
          underlying: target.underlying,
          expiry: target.expiry,
          requestedStrike: target.requestedStrike,
          strikePrice: target.strikePrice,
          legType: target.legType,
          side: target.side,
          quantity: delta,
          action: 'ADD',
        });
      }
    }

    return preview;
  }

  private async reconcileAndExecute(context: {
    triggerPrice: number;
    crossedLevel: number;
    direction: 'INITIAL' | 'UP' | 'DOWN';
    isReversal: boolean;
    scenarioId: string;
    scenarioName: string;
    approved: boolean;
  }): Promise<void> {
    const preview = this.previewIncrementalOrders(this.state.expectedPositions);

    if (preview.length === 0) {
      this.log(
        `[Reconcile][${this.mode}] ${context.scenarioName}: 0 incremental orders needed (portfolio aligned)`,
      );
      this.recordAdjustmentHistory(context, [], [], []);
      return;
    }

    // Optional Max Open Legs cap check
    if (this.config.maxOpenLegs && this.config.maxOpenLegs > 0) {
      const currentOpen = this.state.actualPositions.filter(
        (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
      ).length;
      if (currentOpen + preview.length > this.config.maxOpenLegs) {
        const capMsg = `Max Open Legs limit (${this.config.maxOpenLegs}) reached (${currentOpen} open + ${preview.length} requested) — pausing strategy`;
        this.addError(capMsg);
        this.isPaused = true;
        this.updateStatus('PAUSED');
        // Roll back newly appended expected legs that were not placed
        const previewKeys = new Set(preview.map((p) => p.key));
        this.state.expectedPositions = this.state.expectedPositions.filter(
          (e) => !previewKeys.has(e.key),
        );
        this.recordAdjustmentHistory(context, preview, [], [capMsg]);
        return;
      }
    }

    const previewDesc = preview
      .map((i) => `${i.side} ${i.quantity}x ${i.strikePrice} ${i.legType}`)
      .join(', ');
    this.log(
      `[Preview][${this.mode}] ${context.scenarioName}: ${preview.length} incremental order(s) -> ${previewDesc}`,
    );

    if (this.isLive) {
      await this.executeLivePreview(context, preview);
    } else {
      await this.executePaperPreview(context, preview);
    }
  }

  private async executePaperPreview(
    context: {
      triggerPrice: number;
      crossedLevel: number;
      direction: 'INITIAL' | 'UP' | 'DOWN';
      isReversal: boolean;
      scenarioId: string;
      scenarioName: string;
      approved: boolean;
    },
    preview: IncrementalOrderItem[],
  ): Promise<void> {
    const submittedOrderIds: string[] = [];
    const rejectedReasons: string[] = [];

    const liveEntryMarks = new Map<number, number>();
    if (this.productIdMap.size > 0 && preview.length > 0) {
      const pids = Array.from(
        new Set(
          preview
            .map((i) => this.getProductId(i.strikePrice, i.legType))
            .filter((id): id is number => id !== null),
        ),
      );
      if (pids.length > 0) {
        try {
          const tickers = await this.api.getTickers(pids);
          for (const t of tickers) {
            const tid = t.product_id !== undefined ? Number(t.product_id) : Number(t.id);
            const mark =
              Number(t.mark_price) > 0 ? Number(t.mark_price) : Number(t.last_price);
            if (tid > 0 && mark > 0) liveEntryMarks.set(tid, mark);
          }
        } catch {
          // Fall back to synthetic paper fill price
        }
      }
    }

    for (const item of preview) {
      const orderId = generateOrderId();
      const ledgerRecord: OrderLedgerRecord = {
        orderId,
        key: item.key,
        underlying: item.underlying,
        expiry: item.expiry,
        requestedStrike: item.requestedStrike,
        strikePrice: item.strikePrice,
        legType: item.legType,
        side: item.side,
        quantity: item.quantity,
        executionMode: 'PAPER',
        status: 'INTENDED',
        timestamp: new Date().toISOString(),
      };

      this.state.orderLedger.push(ledgerRecord);
      ledgerRecord.status = 'PENDING';
      this.state.pendingOrders.push(ledgerRecord);

      if (item.requestedStrike === item.strikePrice) {
        const fallback = this.resolveConfiguredFallbackStrike(item.requestedStrike);
        if (fallback !== null && fallback !== item.strikePrice) {
          item.strikePrice = fallback;
          item.key = buildPositionKey(
            item.underlying,
            item.expiry,
            fallback,
            item.legType,
            item.side,
          );
          ledgerRecord.strikePrice = fallback;
          ledgerRecord.key = item.key;

          const alreadyOpen = this.state.actualPositions.some(
            (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.key === item.key,
          );
          if (alreadyOpen) {
            const dupMsg = `Fallback strike ${fallback} ${item.legType} already open — skipping duplicate order`;
            ledgerRecord.status = 'REJECTED';
            ledgerRecord.reason = dupMsg;
            this.state.pendingOrders = this.state.pendingOrders.filter(
              (o) => o.orderId !== orderId,
            );
            this.state.rejectedOrders.push(ledgerRecord);
            rejectedReasons.push(dupMsg);
            this.log(`[PAPER Skip] ${dupMsg}`);
            continue;
          }
        }
      }

      const lotSize = this.getLotSize(item.strikePrice, item.legType);
      const pid = this.getProductId(item.strikePrice, item.legType);
      const fillPrice =
        (pid !== null ? liveEntryMarks.get(pid) : undefined) ??
        this.estimatePaperFillPrice(item.strikePrice, item.legType);

      ledgerRecord.status = 'FILLED';
      ledgerRecord.fillPrice = fillPrice;
      this.state.pendingOrders = this.state.pendingOrders.filter((o) => o.orderId !== orderId);
      submittedOrderIds.push(orderId);

      const leg: OptionLeg = {
        id: generateLegId(),
        key: item.key,
        underlying: item.underlying,
        expiry: item.expiry,
        requestedStrike: item.requestedStrike,
        legType: item.legType,
        strikePrice: item.strikePrice,
        quantity: item.quantity,
        contractValue: lotSize,
        side: item.side,
        status: 'FILLED',
        executionMode: 'PAPER',
        orderId,
        entryPrice: fillPrice,
        currentPrice: fillPrice,
        entryTime: ledgerRecord.timestamp,
      };

      this.state.actualPositions.push(leg);
      this.state.trades.push(leg);
      this.emit('legPlaced', leg);
      this.log(
        `[PAPER FILL] ${leg.side} ${leg.quantity}x ${leg.strikePrice} ${leg.legType} @ $${fillPrice.toFixed(2)} (${orderId})`,
      );
    }

    this.syncLegacyPositionMirror();
    this.recordAdjustmentHistory(context, preview, submittedOrderIds, rejectedReasons);
  }

  /**
   * Execute incremental orders on LIVE Delta Exchange using MARKET orders
   * with Paired Straddle Atomicity:
   *   - Straddle pairs (CE + PE at the same strike) are dispatched concurrently.
   *   - If one leg fills and its sibling rejects (e.g. margin or empty orderbook),
   *     the filled sibling leg is immediately auto-closed via BUY MARKET and the
   *     strategy pauses so no unhedged single-sided leg stays open.
   */
  private async executeLivePreview(
    context: {
      triggerPrice: number;
      crossedLevel: number;
      direction: 'INITIAL' | 'UP' | 'DOWN';
      isReversal: boolean;
      scenarioId: string;
      scenarioName: string;
      approved: boolean;
    },
    preview: IncrementalOrderItem[],
  ): Promise<void> {
    const submittedOrderIds: string[] = [];
    const rejectedReasons: string[] = [];

    // Group preview items by strikePrice while preserving order
    const groupsByStrike = new Map<number, IncrementalOrderItem[]>();
    for (const item of preview) {
      const existing = groupsByStrike.get(item.strikePrice) ?? [];
      existing.push(item);
      groupsByStrike.set(item.strikePrice, existing);
    }

    for (const [strike, items] of groupsByStrike.entries()) {
      if (this.stopRequested || this.isPaused) break;

      if (items.length === 2) {
        const [firstItem, secondItem] = items;
        const firstPid = this.getProductId(firstItem.strikePrice, firstItem.legType);
        const secondPid = this.getProductId(secondItem.strikePrice, secondItem.legType);

        if (!firstPid || !secondPid) {
          const msg = `[LIVE] Missing product_id for straddle @${strike} (CE=${firstPid ?? 'null'}, PE=${secondPid ?? 'null'}) — pausing`;
          for (const it of items) {
            this.recordRejectedLiveItem(it, msg);
          }
          rejectedReasons.push(msg);
          this.removeExpectedKeys(items.map((i) => i.key));
          this.addError(msg);
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }

        const [res1, res2] = await Promise.allSettled([
          this.placeLiveLegOrder(firstItem, firstPid),
          this.placeLiveLegOrder(secondItem, secondPid),
        ]);

        if (res1.status === 'fulfilled' && res2.status === 'fulfilled') {
          for (const leg of [res1.value, res2.value]) {
            if (leg.orderId) submittedOrderIds.push(leg.orderId);
          }
          continue;
        }

        // Handle half-filled straddle: auto-close the filled sibling leg & pause!
        if (res1.status === 'fulfilled' && res2.status === 'rejected') {
          const filledLeg = res1.value;
          const failMsg = this.errMsg(res2.reason);
          rejectedReasons.push(`${secondItem.strikePrice} ${secondItem.legType}: ${failMsg}`);
          this.addError(
            `[LIVE SAFETY] ${secondItem.legType} @${strike} failed (${failMsg}) — auto-closing sibling ${filledLeg.legType} @${strike} and pausing!`,
          );
          await this.closeLiveLeg(filledLeg);
          this.removeExpectedKeys(items.map((i) => i.key));
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }

        if (res2.status === 'fulfilled' && res1.status === 'rejected') {
          const filledLeg = res2.value;
          const failMsg = this.errMsg(res1.reason);
          rejectedReasons.push(`${firstItem.strikePrice} ${firstItem.legType}: ${failMsg}`);
          this.addError(
            `[LIVE SAFETY] ${firstItem.legType} @${strike} failed (${failMsg}) — auto-closing sibling ${filledLeg.legType} @${strike} and pausing!`,
          );
          await this.closeLiveLeg(filledLeg);
          this.removeExpectedKeys(items.map((i) => i.key));
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }

        // Both rejected
        if (res1.status === 'rejected' && res2.status === 'rejected') {
          const msg1 = `${firstItem.strikePrice} ${firstItem.legType}: ${this.errMsg(res1.reason)}`;
          const msg2 = `${secondItem.strikePrice} ${secondItem.legType}: ${this.errMsg(res2.reason)}`;
          rejectedReasons.push(msg1, msg2);
          this.addError(`[LIVE] Both straddle legs @${strike} failed — pausing strategy`);
          this.removeExpectedKeys(items.map((i) => i.key));
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }
      } else {
        // Single missing leg (e.g. startup reconciliation)
        const single = items[0];
        const pid = this.getProductId(single.strikePrice, single.legType);
        if (!pid) {
          const msg = `[LIVE] Missing product_id for ${single.strikePrice} ${single.legType}`;
          this.recordRejectedLiveItem(single, msg);
          rejectedReasons.push(msg);
          this.addError(msg);
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }
        try {
          const leg = await this.placeLiveLegOrder(single, pid);
          if (leg.orderId) submittedOrderIds.push(leg.orderId);
        } catch (err) {
          const failMsg = `${single.strikePrice} ${single.legType}: ${this.errMsg(err)}`;
          rejectedReasons.push(failMsg);
          this.addError(`[LIVE] Order failed (${failMsg}) — pausing strategy`);
          this.isPaused = true;
          this.updateStatus('PAUSED');
          break;
        }
      }
    }

    this.syncLegacyPositionMirror();
    this.recordAdjustmentHistory(context, preview, submittedOrderIds, rejectedReasons);
  }

  private removeExpectedKeys(keys: string[]): void {
    const keySet = new Set(keys);
    this.state.expectedPositions = this.state.expectedPositions.filter(
      (e) => !keySet.has(e.key),
    );
  }

  private recordRejectedLiveItem(item: IncrementalOrderItem, reason: string): void {
    const rec: OrderLedgerRecord = {
      orderId: generateOrderId(),
      key: item.key,
      underlying: item.underlying,
      expiry: item.expiry,
      requestedStrike: item.requestedStrike,
      strikePrice: item.strikePrice,
      legType: item.legType,
      side: item.side,
      quantity: item.quantity,
      executionMode: 'LIVE',
      status: 'REJECTED',
      reason,
      timestamp: new Date().toISOString(),
    };
    this.state.orderLedger.push(rec);
    this.state.rejectedOrders.push(rec);
  }

  private isNonRetryableExchangeError(err: unknown): boolean {
    const msg = this.errMsg(err).toLowerCase();
    return NON_RETRYABLE_ERROR_PATTERNS.some((pat) => msg.includes(pat));
  }

  private async callExchangeOrderWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    const maxAttempts = Math.max(1, this.config.maxOrderRetries ?? 3);
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (this.isNonRetryableExchangeError(err) || attempt === maxAttempts - 1) {
          throw err;
        }
        await delay(200 * Math.pow(2, attempt));
      }
    }
    throw lastErr;
  }

  private extractFillPrice(r: Record<string, unknown>): number | undefined {
    for (const k of ['average_fill_price', 'avg_fill_price', 'average_price', 'fill_price']) {
      const n = Number(r[k]);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return undefined;
  }

  private fetchLiveFillAsync(orderId: string, onFill: (price: number) => void): void {
    (async () => {
      let price: number | undefined;
      for (let attempt = 0; attempt < 5 && !price; attempt++) {
        try {
          await delay(300);
          const filled = (await this.api.getOrderStatus(orderId)) as unknown as Record<
            string,
            unknown
          >;
          price = this.extractFillPrice(filled);
        } catch {
          /* best-effort */
        }
      }
      if (!price) {
        try {
          await delay(1200);
          const fillsPrice = await this.api.getFillPriceByOrderId(orderId);
          if (fillsPrice && fillsPrice > 0) price = fillsPrice;
        } catch {
          /* best-effort */
        }
      }
      if (price && price > 0) onFill(price);
    })().catch(() => {});
  }

  private async placeLiveLegOrder(
    item: IncrementalOrderItem,
    productId: number,
  ): Promise<OptionLeg> {
    const clientOrderId = `db_${Date.now().toString(36)}_${item.strikePrice}${item.legType}`;
    const ledgerRecord: OrderLedgerRecord = {
      orderId: clientOrderId,
      key: item.key,
      underlying: item.underlying,
      expiry: item.expiry,
      requestedStrike: item.requestedStrike,
      strikePrice: item.strikePrice,
      legType: item.legType,
      side: item.side,
      quantity: item.quantity,
      executionMode: 'LIVE',
      status: 'INTENDED',
      timestamp: new Date().toISOString(),
    };
    this.state.orderLedger.push(ledgerRecord);
    ledgerRecord.status = 'PENDING';
    this.state.pendingOrders.push(ledgerRecord);

    try {
      const order = await this.callExchangeOrderWithRetry(() =>
        this.api.placeOrder(productId, item.side, item.quantity, 0, 'MARKET', clientOrderId),
      );
      const exchangeOrderId = String(order.id);
      const immediateFill = this.extractFillPrice(order as unknown as Record<string, unknown>);
      const lotSize = this.getLotSize(item.strikePrice, item.legType);

      ledgerRecord.orderId = exchangeOrderId;
      ledgerRecord.status = immediateFill ? 'FILLED' : 'PENDING';
      if (immediateFill) ledgerRecord.fillPrice = immediateFill;
      this.state.pendingOrders = this.state.pendingOrders.filter(
        (o) => o !== ledgerRecord,
      );

      const leg: OptionLeg = {
        id: generateLegId(),
        key: item.key,
        underlying: item.underlying,
        expiry: item.expiry,
        requestedStrike: item.requestedStrike,
        legType: item.legType,
        strikePrice: item.strikePrice,
        quantity: item.quantity,
        contractValue: lotSize,
        side: item.side,
        status: immediateFill ? 'FILLED' : 'PLACED',
        executionMode: 'LIVE',
        orderId: exchangeOrderId,
        entryPrice: immediateFill,
        currentPrice: immediateFill,
        entryTime: ledgerRecord.timestamp,
      };

      this.state.actualPositions.push(leg);
      this.state.trades.push(leg);

      if (!immediateFill) {
        this.fetchLiveFillAsync(exchangeOrderId, (fillPrice) => {
          if (leg.status !== 'CLOSED' && leg.status !== 'CANCELLED') {
            leg.status = 'FILLED';
          }
          leg.entryPrice = fillPrice;
          leg.currentPrice = leg.currentPrice ?? fillPrice;
          ledgerRecord.status = 'FILLED';
          ledgerRecord.fillPrice = fillPrice;
          this.recomputePaperPnLFromCurrentPrices(false);
          this.emit('stateChanged', this.getState());
        });
      }

      this.emit('legPlaced', leg);
      this.log(
        `[LIVE ORDER] ${leg.side} ${leg.quantity}x ${leg.strikePrice} ${leg.legType} -> order ${exchangeOrderId}` +
          (immediateFill ? ` @ $${immediateFill.toFixed(2)}` : ''),
      );
      return leg;
    } catch (err) {
      const reason = this.errMsg(err);
      ledgerRecord.status = 'REJECTED';
      ledgerRecord.reason = reason;
      this.state.pendingOrders = this.state.pendingOrders.filter((o) => o !== ledgerRecord);
      this.state.rejectedOrders.push(ledgerRecord);
      throw err;
    }
  }

  private async closeLiveLeg(leg: OptionLeg): Promise<void> {
    if (leg.status === 'CLOSED' || leg.status === 'CANCELLED') return;
    const closingSide: 'BUY' | 'SELL' = leg.side === 'SELL' ? 'BUY' : 'SELL';
    const productId = this.getProductId(leg.strikePrice, leg.legType);
    if (!productId) {
      throw new Error(
        `Cannot close LIVE leg: product_id not found for ${leg.strikePrice} ${leg.legType}`,
      );
    }

    const clientOrderId = `dbc_${Date.now().toString(36)}_${leg.strikePrice}${leg.legType}`;
    const closeOrder = await this.callExchangeOrderWithRetry(() =>
      this.api.placeOrder(productId, closingSide, leg.quantity, 0, 'MARKET', clientOrderId),
    );

    const now = new Date().toISOString();
    const immediateExit = this.extractFillPrice(
      closeOrder as unknown as Record<string, unknown>,
    );
    leg.status = 'CLOSED';
    leg.exitTime = now;

    const applyExitPrice = (exitPrice: number) => {
      leg.exitPrice = exitPrice;
      if (leg.entryPrice && leg.entryPrice > 0 && exitPrice > 0) {
        const lotValue = leg.contractValue ?? 0.001;
        leg.pnl =
          leg.side === 'SELL'
            ? (leg.entryPrice - exitPrice) * lotValue * leg.quantity
            : (exitPrice - leg.entryPrice) * lotValue * leg.quantity;
        this.state.totalPnL += leg.pnl;
      }
    };

    if (immediateExit) {
      applyExitPrice(immediateExit);
    } else {
      this.fetchLiveFillAsync(String(closeOrder.id), (exitPrice) => {
        applyExitPrice(exitPrice);
        this.emit('stateChanged', this.getState());
      });
    }

    this.state.orderLedger.push({
      orderId: String(closeOrder.id),
      key:
        leg.key ??
        buildPositionKey(
          this.mapUnderlying,
          this.config.expiryDate,
          leg.strikePrice,
          leg.legType,
          closingSide,
        ),
      underlying: leg.underlying ?? this.mapUnderlying,
      expiry: leg.expiry ?? (this.config.expiryDate || 'ALL'),
      requestedStrike: leg.requestedStrike ?? leg.strikePrice,
      strikePrice: leg.strikePrice,
      legType: leg.legType,
      side: closingSide,
      quantity: leg.quantity,
      executionMode: 'LIVE',
      status: 'FILLED',
      fillPrice: immediateExit,
      timestamp: now,
    });

    this.emit('legClosed', leg);
    this.log(
      `[LIVE CLOSE] ${closingSide} ${leg.quantity}x ${leg.strikePrice} ${leg.legType} -> order ${closeOrder.id}`,
    );
  }

  private async closeAllOpenLiveLegs(): Promise<void> {
    for (const leg of this.state.actualPositions) {
      if (leg.status === 'CLOSED' || leg.status === 'CANCELLED') continue;
      try {
        await this.closeLiveLeg(leg);
      } catch (err) {
        this.addError(
          `[LIVE] Failed to close ${leg.strikePrice} ${leg.legType}: ${this.errMsg(err)}`,
        );
      }
    }
    this.recomputePaperPnLFromCurrentPrices(false);
  }

  /**
   * Synchronize any open option positions already held on Delta Exchange for the
   * configured underlying + expiry into `state.actualPositions` so restarts or
   * pre-existing positions never trigger duplicate orders.
   */
  public async syncLiveExchangePositions(): Promise<void> {
    if (!this.isLive || this.productIdMap.size === 0) return;

    const pidToContract = new Map<number, { strike: number; legType: 'CE' | 'PE' }>();
    const prefix = this.mapUnderlying + '_';
    for (const [key, pid] of this.productIdMap.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (key.endsWith('_CE')) {
        const strike = Number(key.slice(prefix.length, key.length - 3));
        if (!Number.isNaN(strike)) pidToContract.set(pid, { strike, legType: 'CE' });
      } else if (key.endsWith('_PE')) {
        const strike = Number(key.slice(prefix.length, key.length - 3));
        if (!Number.isNaN(strike)) pidToContract.set(pid, { strike, legType: 'PE' });
      }
    }

    try {
      const rawPositions = (await this.api.getPositions()) as ExchangePositionRecord[];
      if (!Array.isArray(rawPositions)) return;

      let imported = 0;
      const expiry = this.config.expiryDate?.trim() || 'ALL';

      for (const pos of rawPositions) {
        const pid = Number(pos.product_id);
        const size = Number(pos.size ?? 0);
        if (!pid || !Number.isFinite(size) || size === 0) continue;

        const contract = pidToContract.get(pid);
        if (!contract) continue;

        const side: 'BUY' | 'SELL' = size < 0 ? 'SELL' : 'BUY';
        const qty = Math.abs(size);
        const posKey = buildPositionKey(
          this.mapUnderlying,
          expiry,
          contract.strike,
          contract.legType,
          side,
        );

        const existing = this.state.actualPositions.find(
          (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.key === posKey,
        );
        const entryPx = Number(pos.entry_price) > 0 ? Number(pos.entry_price) : undefined;
        const markPx = Number(pos.mark_price) > 0 ? Number(pos.mark_price) : entryPx;

        if (existing) {
          existing.quantity = qty;
          if (entryPx) existing.entryPrice = entryPx;
          if (markPx) existing.currentPrice = markPx;
        } else {
          const syncedLeg: OptionLeg = {
            id: generateLegId(),
            key: posKey,
            underlying: this.mapUnderlying,
            expiry,
            requestedStrike: contract.strike,
            legType: contract.legType,
            strikePrice: contract.strike,
            quantity: qty,
            contractValue: this.getLotSize(contract.strike, contract.legType),
            side,
            status: 'FILLED',
            executionMode: 'LIVE',
            entryPrice: entryPx,
            currentPrice: markPx,
            entryTime: new Date().toISOString(),
          };
          this.state.actualPositions.push(syncedLeg);
          this.state.trades.push(syncedLeg);
          imported++;
        }
      }

      if (imported > 0) {
        this.syncLegacyPositionMirror();
        this.recomputePaperPnLFromCurrentPrices(false);
        this.log(`[LIVE SYNC] Imported ${imported} open option position(s) from Delta Exchange`);
      }
    } catch (err) {
      this.log(`[LIVE SYNC] Position sync warning: ${this.errMsg(err)}`);
    }
  }

  private recordAdjustmentHistory(
    context: {
      triggerPrice: number;
      crossedLevel: number;
      direction: 'INITIAL' | 'UP' | 'DOWN';
      isReversal: boolean;
      scenarioId: string;
      scenarioName: string;
      approved: boolean;
    },
    preview: IncrementalOrderItem[],
    submittedOrderIds: string[],
    rejectedReasons: string[],
  ): void {
    const remainingMissing = this.previewIncrementalOrders(this.state.expectedPositions);
    const reconciled = remainingMissing.length === 0 && rejectedReasons.length === 0;
    const openLegsCount = this.state.actualPositions.filter(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
    ).length;

    const reconciliationMessage = reconciled
      ? `Reconciled OK (${openLegsCount} open ${this.mode} legs match ${this.state.expectedPositions.length} expected)`
      : `Discrepancy: ${remainingMissing.length} missing leg(s), ${rejectedReasons.length} rejected`;

    this.state.adjustmentHistory.push({
      id: `adj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      triggerPrice: context.triggerPrice,
      crossedLevel: context.crossedLevel,
      direction: context.direction,
      isReversal: context.isReversal,
      scenarioId: context.scenarioId,
      scenarioName: context.scenarioName,
      approved: context.approved,
      orderPreview: preview,
      submittedOrderIds,
      rejectedReasons,
      reconciled,
      reconciliationMessage,
    });
  }

  private estimatePaperFillPrice(strike: number, legType: 'CE' | 'PE'): number {
    const spot = this.state.currentPrice > 0 ? this.state.currentPrice : this.state.initialAtm;
    const intrinsic =
      legType === 'CE' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
    const distance = Math.abs(spot - strike);
    const timeValue = Math.max(25, 600 * Math.exp(-distance / 2500));
    return Math.round((intrinsic + timeValue) * 100) / 100;
  }

  private async closeAllOpenPaperLegs(): Promise<void> {
    const now = new Date().toISOString();
    for (const leg of this.state.actualPositions) {
      if (leg.status === 'CLOSED' || leg.status === 'CANCELLED') continue;
      const exitPrice =
        leg.currentPrice ?? this.estimatePaperFillPrice(leg.strikePrice, leg.legType);
      leg.status = 'CLOSED';
      leg.exitTime = now;
      leg.exitPrice = exitPrice;

      if (leg.entryPrice !== undefined) {
        const lotValue = leg.contractValue ?? 1;
        leg.pnl =
          leg.side === 'SELL'
            ? (leg.entryPrice - exitPrice) * lotValue * leg.quantity
            : (exitPrice - leg.entryPrice) * lotValue * leg.quantity;
        this.state.totalPnL += leg.pnl;
      }

      const closeOrderId = generateOrderId();
      const closeSide: 'BUY' | 'SELL' = leg.side === 'SELL' ? 'BUY' : 'SELL';
      this.state.orderLedger.push({
        orderId: closeOrderId,
        key:
          leg.key ??
          buildPositionKey(
            this.mapUnderlying,
            this.config.expiryDate,
            leg.strikePrice,
            leg.legType,
            closeSide,
          ),
        underlying: leg.underlying ?? this.mapUnderlying,
        expiry: leg.expiry ?? (this.config.expiryDate || 'ALL'),
        requestedStrike: leg.requestedStrike ?? leg.strikePrice,
        strikePrice: leg.strikePrice,
        legType: leg.legType,
        side: closeSide,
        quantity: leg.quantity,
        executionMode: 'PAPER',
        status: 'FILLED',
        fillPrice: exitPrice,
        timestamp: now,
      });

      this.emit('legClosed', leg);
    }
    this.state.unrealizedPnL = 0;
  }

  private sortExpectedPositionsDescending(): void {
    this.state.expectedPositions.sort((a, b) => {
      if (b.strikePrice !== a.strikePrice) return b.strikePrice - a.strikePrice;
      return a.legType === 'CE' ? -1 : 1;
    });
  }

  private syncLegacyPositionMirror(): void {
    const openOrAll = [...this.state.actualPositions].sort(
      (a, b) => b.strikePrice - a.strikePrice,
    );
    const ceLegs = openOrAll.filter((l) => l.legType === 'CE');
    const peLegs = openOrAll.filter((l) => l.legType === 'PE');

    const fixedAtm = this.state.initialAtm;
    const atmCe =
      ceLegs.find((l) => l.status !== 'CLOSED' && l.strikePrice === fixedAtm) ?? ceLegs[0];
    const atmPe =
      peLegs.find((l) => l.status !== 'CLOSED' && l.strikePrice === fixedAtm) ?? peLegs[0];

    this.state.position = {
      atmCallId: atmCe?.id ?? '',
      atmPutId: atmPe?.id ?? '',
      ceLegs,
      peLegs,
      atmPrice: fixedAtm,
      numLegsSide: Math.floor(((this.config.initialStraddleCount ?? 5) - 1) / 2),
      legSpacing: this.config.initialStrikeSpacing ?? 800,
    };
  }

  private isStandardWorkbookParams(): boolean {
    return (
      this.state.initialAtm === 60000 &&
      (this.config.initialStrikeSpacing ?? 800) === 800 &&
      (this.config.adjustmentMovement ?? 400) === 400 &&
      (this.config.adjustmentStrikeSpacing ?? 400) === 400 &&
      (this.config.initialStraddleCount ?? 5) === 5
    );
  }

  // ── Market Data & Tick Loop ────────────────────────────────────────────────

  private startPriceLoop(): void {
    this.startWebSocketFeed();

    this.pricePoller = setInterval(() => {
      const wsStale = this.wsConnected && Date.now() - this.lastWsPriceMs > 10_000;
      if (this.wsConnected && !wsStale) return;
      this.fetchBTCPrice()
        .then((p) => {
          if (p > 0) this.cachedBTCPrice = p;
        })
        .catch(() => {
          /* tick() handles fallback */
        });
    }, 250);

    this.priceUpdateInterval = setInterval(() => {
      if (!this.state.isActive || this.isRolling || this.isPaused) return;
      this.isRolling = true;

      this.tick()
        .catch((error) => this.addError(`Tick error: ${this.errMsg(error)}`))
        .finally(() => {
          this.isRolling = false;
        });
    }, this.PRICE_POLL_MS);
  }

  private async tick(): Promise<void> {
    if (!this.state.isActive || this.stopRequested || this.isPaused) return;

    const price = this.cachedBTCPrice > 0 ? this.cachedBTCPrice : await this.fetchBTCPrice();
    if (this.stopRequested || this.isPaused) return;

    const prevTriggerCount = this.state.crossedLevels.length;
    await this.processPriceTick(price);

    if (this.state.crossedLevels.length === prevTriggerCount) {
      const now = Date.now();
      if (!this.lastFlatLogTime || now - this.lastFlatLogTime > 5_000) {
        this.lastFlatLogTime = now;
        this.log(
          `Monitoring [${this.mode}] | BTC=$${price.toFixed(0)} | Fixed ATM=$${this.state.initialAtm} | ` +
            `Next UP >=$${this.state.nextTriggers.up} | Next DOWN <=$${this.state.nextTriggers.down}`,
        );
      }
    }

    const nowMark = Date.now();
    if (nowMark - this.lastMarkPriceUpdateTime >= this.MARK_PRICE_REFRESH_MS) {
      this.lastMarkPriceUpdateTime = nowMark;
      this.updateMarkPrices()
        .then(() => this.emit('stateChanged', this.getState()))
        .catch(() => {});
    } else {
      this.emit('stateChanged', this.getState());
    }
  }

  private recomputePaperPnLFromCurrentPrices(refreshUnlistedFromSpot: boolean): void {
    const openLegs = this.state.actualPositions.filter(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.entryPrice !== undefined,
    );
    if (openLegs.length === 0) {
      this.state.unrealizedPnL = 0;
      return;
    }

    let unrealized = 0;
    for (const leg of openLegs) {
      const hasExchangeProduct =
        this.productIdMap.size > 0 && this.getProductId(leg.strikePrice, leg.legType) !== null;
      if (!this.isLive && refreshUnlistedFromSpot && !hasExchangeProduct) {
        leg.currentPrice = this.estimatePaperFillPrice(leg.strikePrice, leg.legType);
      }
      const mark = leg.currentPrice ?? leg.entryPrice ?? 0;
      if (mark > 0 && leg.entryPrice !== undefined) {
        const lotValue = leg.contractValue ?? 0.001;
        const legPnl =
          leg.side === 'SELL'
            ? (leg.entryPrice - mark) * lotValue * leg.quantity
            : (mark - leg.entryPrice) * lotValue * leg.quantity;
        leg.pnl = legPnl;
        unrealized += legPnl;
      }
    }
    this.state.unrealizedPnL = unrealized;
    this.syncLegacyPositionMirror();
  }

  private async updateMarkPrices(): Promise<void> {
    const openLegs = this.state.actualPositions.filter(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.entryPrice !== undefined,
    );
    if (openLegs.length === 0) {
      this.state.unrealizedPnL = 0;
      return;
    }

    if (this.productIdMap.size > 0) {
      const productIds = Array.from(
        new Set(
          openLegs
            .map((l) => this.getProductId(l.strikePrice, l.legType))
            .filter((id): id is number => id !== null),
        ),
      );

      if (productIds.length > 0) {
        try {
          const tickers = await this.api.getTickers(productIds);
          for (const leg of openLegs) {
            const pid = this.getProductId(leg.strikePrice, leg.legType);
            if (!pid) continue;
            const tick = tickers.find(
              (t) => (t.product_id !== undefined ? Number(t.product_id) : Number(t.id)) === pid,
            );
            if (tick) {
              const mark =
                Number(tick.mark_price) > 0 ? Number(tick.mark_price) : Number(tick.last_price);
              if (mark > 0) {
                leg.currentPrice = mark;
              }
            }
          }
        } catch {
          if (!this.isLive) {
            for (const leg of openLegs) {
              leg.currentPrice = this.estimatePaperFillPrice(leg.strikePrice, leg.legType);
            }
          }
        }
      }
    }

    this.recomputePaperPnLFromCurrentPrices(!this.isLive);
  }

  private calcATM(price: number): number {
    const interval = this.config.adjustmentMovement ?? this.config.atmRange ?? 400;
    return Math.round(Math.round(price) / interval) * interval;
  }

  private startWebSocketFeed(): void {
    if (!this.config.wsUrl) return;
    try {
      const publicUrl = this.config.wsUrl.includes('testnet')
        ? 'wss://socket-ind-pub.testnet.deltaex.org'
        : 'wss://public-socket.india.delta.exchange';

      const ws = new WebSocket(publicUrl);
      this.wsClient = ws;
      let firstPriceLogged = false;

      ws.on('open', () => {
        this.wsFailCount = 0;
        this.log(`[WS] Connected to ${publicUrl} — subscribing to ticker + spot_price`);
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            payload: {
              channels: [
                { name: 'ticker', symbols: [this.config.symbol] },
                { name: 'spot_price', symbols: ['.DEXBTUSD'] },
              ],
            },
          }),
        );

        this.wsHeartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.ping();
        }, 30_000);
      });

      ws.on('message', (raw: Buffer | string) => {
        try {
          const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString()) as Record<
            string,
            unknown
          >;
          const t = String(msg.type ?? '');

          if (t === 'subscriptions') {
            this.wsConnected = true;
            this.log('[WS] Subscribed OK — ticker + spot_price channels active');
            return;
          }

          if (t === 'spot_price' && msg.sy === '.DEXBTUSD') {
            const price = Number(msg.p);
            if (price > 0) {
              this.cachedBTCPrice = price;
              this.lastWsPriceMs = Date.now();
              if (!firstPriceLogged) {
                firstPriceLogged = true;
                this.log(`[WS] First live price: BTC=$${price.toFixed(2)} (spot_price channel)`);
              }
            }
            return;
          }

          if (t === 'ticker' && msg.sy === this.config.symbol) {
            const price = Number(msg.sp) || Number((msg.d as any)?.[0]?.m) || 0;
            if (price > 0) {
              this.cachedBTCPrice = price;
              this.lastWsPriceMs = Date.now();
              if (!firstPriceLogged) {
                firstPriceLogged = true;
                this.log(`[WS] First live price: BTC=$${price.toFixed(2)} (ticker channel)`);
              }
            }
          }
        } catch {
          /* ignore malformed frames */
        }
      });

      ws.on('pong', () => {
        this.wsConnected = true;
      });

      ws.on('close', () => {
        this.wsConnected = false;
        this.wsClient = null;
        if (this.wsHeartbeatTimer) {
          clearInterval(this.wsHeartbeatTimer);
          this.wsHeartbeatTimer = null;
        }
        if (!this.state.isActive) return;
        this.wsFailCount++;
        if (this.wsFailCount >= 5) {
          this.log('[WS] Price feed gave up after 5 failures — using REST only');
          return;
        }
        const delayMs = Math.min(2_000 * this.wsFailCount, 30_000);
        this.log(
          `[WS] Disconnected — retry ${this.wsFailCount}/5 in ${delayMs / 1000} s (REST fallback active)`,
        );
        this.wsReconnectTimer = setTimeout(() => this.startWebSocketFeed(), delayMs);
      });

      ws.on('error', (err: Error) => {
        this.wsConnected = false;
        this.log(`[WS] Error: ${err.message} — REST fallback active`);
      });
    } catch (err) {
      this.log(
        `[WS] Init failed: ${err instanceof Error ? err.message : String(err)} — using REST only`,
      );
    }
  }

  private stopWebSocketFeed(): void {
    if (this.wsHeartbeatTimer) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = null;
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.wsClient) {
      this.wsClient.removeAllListeners();
      this.wsClient.close();
      this.wsClient = null;
    }
    this.wsConnected = false;
    this.wsFailCount = 0;
  }

  private async fetchBTCPrice(): Promise<number> {
    try {
      const price = await this.api.getBTCIndexPrice(this.config.symbol);
      if (price > 0) return price;
    } catch {
      /* fall through */
    }

    try {
      const resp = await axios.get<{ bitcoin: { usd: number } }>(
        'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd',
        { timeout: 4_000 },
      );
      if (resp.data?.bitcoin?.usd > 0) return resp.data.bitcoin.usd;
    } catch {
      /* fall through */
    }

    if (this.state.currentPrice > 0) return this.state.currentPrice;
    throw new Error('Unable to fetch BTC price from any source');
  }

  // ── Product Map & State Persistence ────────────────────────────────────────

  private buildProductIdMap(products: ProductRecord[]): void {
    this.productIdMap.clear();
    this.productLotSizeMap.clear();

    const expiryFilter = this.config.expiryDate
      ? (p: ProductRecord) =>
          !!p.settlement_time && p.settlement_time.startsWith(this.config.expiryDate!)
      : () => true;

    for (const p of products) {
      if (!p.strike_price || !p.contract_type) continue;
      if (!expiryFilter(p)) continue;

      const underlying = this.extractUnderlying(p);
      const legType: 'CE' | 'PE' = p.contract_type === 'call_options' ? 'CE' : 'PE';
      const key = underlying + '_' + p.strike_price + '_' + legType;
      this.productIdMap.set(key, p.id);
      const lotSize = p.contract_value ? Number(p.contract_value) : 1;
      this.productLotSizeMap.set(key, lotSize > 0 ? lotSize : 1);
    }

    const filteredUnderlyings = new Set(
      products
        .filter((p) => p.strike_price && p.contract_type && expiryFilter(p))
        .map((p) => this.extractUnderlying(p))
        .filter(Boolean),
    );
    const configUpper = this.config.symbol.toUpperCase();
    this.mapUnderlying =
      Array.from(filteredUnderlyings).find((u) => configUpper.startsWith(u)) ??
      this.deriveBaseUnderlying(this.config.symbol);

    const matchPrefix = this.mapUnderlying + '_';
    for (const key of Array.from(this.productIdMap.keys())) {
      if (!key.startsWith(matchPrefix)) {
        this.productIdMap.delete(key);
        this.productLotSizeMap.delete(key);
      }
    }
  }

  private extractUnderlying(p: ProductRecord): string {
    if (typeof p.underlying_asset === 'object' && p.underlying_asset !== null) {
      return (p.underlying_asset as { symbol: string }).symbol.toUpperCase();
    }
    return String(p.underlying_asset ?? '').toUpperCase();
  }

  private getProductId(strike: number, legType: 'CE' | 'PE'): number | null {
    const key = this.mapUnderlying + '_' + strike + '_' + legType;
    return this.productIdMap.get(key) ?? null;
  }

  private getLotSize(strike: number, legType: 'CE' | 'PE'): number {
    const key = this.mapUnderlying + '_' + strike + '_' + legType;
    return this.productLotSizeMap.get(key) ?? 0.001;
  }

  private hasOpenPosition(): boolean {
    return this.state.actualPositions.some(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
    );
  }

  private restoreFromPersistedState(): boolean {
    const snapshot = this.persistedState;
    if (!snapshot) return false;

    // Do not cross-contaminate PAPER vs LIVE persisted sessions
    if (snapshot.executionMode && snapshot.executionMode !== this.mode) {
      this.log(
        `Execution mode switched (${snapshot.executionMode} -> ${this.mode}) — starting clean session`,
      );
      return false;
    }

    const openLegsInSnapshot = Array.isArray(snapshot.actualPositions)
      ? snapshot.actualPositions.filter(
          (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
        )
      : [];
    if (openLegsInSnapshot.length === 0) return false;

    const configuredAtm = this.config.initialAtm ?? 60000;
    if (
      typeof snapshot.initialAtm === 'number' &&
      snapshot.initialAtm > 0 &&
      snapshot.initialAtm !== configuredAtm
    ) {
      this.log(
        `Config Initial ATM updated (${snapshot.initialAtm} -> ${configuredAtm}) — resetting persisted state to match new config`,
      );
      return false;
    }

    const fixedAtm = configuredAtm;

    this.state.initialAtm = fixedAtm;
    this.state.atmPrice = fixedAtm;
    this.state.previousAtmPrice = fixedAtm;
    this.state.direction = snapshot.direction ?? 'INITIAL';
    this.state.crossedLevels = Array.isArray(snapshot.crossedLevels)
      ? [...snapshot.crossedLevels]
      : [];
    this.state.triggerPath =
      Array.isArray(snapshot.triggerPath) && snapshot.triggerPath.length > 0
        ? [...snapshot.triggerPath]
        : [fixedAtm];
    this.state.lastTriggerLevel =
      typeof snapshot.lastTriggerLevel === 'number' && snapshot.lastTriggerLevel > 0
        ? snapshot.lastTriggerLevel
        : this.state.triggerPath[this.state.triggerPath.length - 1];
    this.state.maxUpLevelCrossed =
      typeof snapshot.maxUpLevelCrossed === 'number' && snapshot.maxUpLevelCrossed > 0
        ? snapshot.maxUpLevelCrossed
        : Math.max(fixedAtm, ...this.state.triggerPath);
    this.state.minDownLevelCrossed =
      typeof snapshot.minDownLevelCrossed === 'number' && snapshot.minDownLevelCrossed > 0
        ? snapshot.minDownLevelCrossed
        : Math.min(fixedAtm, ...this.state.triggerPath);

    const move = this.config.adjustmentMovement ?? 400;
    this.state.nextTriggers = snapshot.nextTriggers ?? {
      up: this.state.lastTriggerLevel + move,
      down: this.state.lastTriggerLevel - move,
    };

    this.state.activeScenario = snapshot.activeScenario ?? 'Recovered State';
    this.state.activeScenarioApproved = snapshot.activeScenarioApproved ?? true;
    this.state.lastRollTime = snapshot.lastRollTime;
    this.state.totalPnL = Number(snapshot.totalPnL) || 0;
    this.state.unrealizedPnL = Number(snapshot.unrealizedPnL) || 0;
    this.state.errors = Array.isArray(snapshot.errors) ? snapshot.errors.slice(-100) : [];

    this.state.expectedPositions = Array.isArray(snapshot.expectedPositions)
      ? snapshot.expectedPositions.map((p) => ({ ...p }))
      : [];
    this.state.actualPositions = Array.isArray(snapshot.actualPositions)
      ? snapshot.actualPositions.map((p) => ({ ...p }))
      : [];
    this.state.pendingOrders = Array.isArray(snapshot.pendingOrders)
      ? snapshot.pendingOrders.map((o) => ({ ...o }))
      : [];
    this.state.rejectedOrders = Array.isArray(snapshot.rejectedOrders)
      ? snapshot.rejectedOrders.map((o) => ({ ...o }))
      : [];
    this.state.orderLedger = Array.isArray(snapshot.orderLedger)
      ? snapshot.orderLedger.map((o) => ({ ...o }))
      : [];
    this.state.adjustmentHistory = Array.isArray(snapshot.adjustmentHistory)
      ? snapshot.adjustmentHistory.map((h) => ({ ...h }))
      : [];

    this.state.trades = Array.isArray(snapshot.trades)
      ? snapshot.trades.map((t) => ({ ...t }))
      : [...this.state.actualPositions];

    this.syncLegacyPositionMirror();

    const openCount = this.state.actualPositions.filter(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
    ).length;
    this.log(
      `Recovered ${this.mode} ladder state: ${openCount} open actual legs, ${this.state.expectedPositions.length} expected legs, path=${formatStepPathKey(this.state.triggerPath)}`,
    );
    return true;
  }

  // ── Metrics & Helpers ──────────────────────────────────────────────────────

  getMetrics(): StrategyMetrics {
    const closed = this.state.trades.filter((t) => t.status === 'CLOSED' && t.pnl !== undefined);
    const wins = closed.filter((t) => (t.pnl ?? 0) > 0);
    const losses = closed.filter((t) => (t.pnl ?? 0) <= 0);

    return {
      totalTrades: this.state.trades.length,
      winningTrades: wins.length,
      totalPnL: this.state.totalPnL,
      avgWinSize: wins.length
        ? wins.reduce((s, t) => s + (t.pnl ?? 0), 0) / wins.length
        : 0,
      avgLossSize: losses.length
        ? losses.reduce((s, t) => s + Math.abs(t.pnl ?? 0), 0) / losses.length
        : 0,
      winRate: closed.length ? (wins.length / closed.length) * 100 : 0,
      currentExposure: this.state.actualPositions.filter(
        (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
      ).length,
      lastUpdate: new Date().toISOString(),
    };
  }

  private log(message: string): void {
    this.emit('log', message);
  }

  private addError(message: string): void {
    const entry = '[' + new Date().toISOString() + '] ' + message;
    this.state.errors.push(entry);
    if (this.state.errors.length > 100) {
      this.state.errors = this.state.errors.slice(-100);
    }
    this.emit('log', 'ERROR: ' + message);
  }

  private updateStatus(status: StrategyState['status']): void {
    this.state.status = status;
    this.emit('statusChanged', status);
  }

  private errMsg(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

