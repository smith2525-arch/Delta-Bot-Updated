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
} from '@types/strategy';
import {
  generateLegId,
  generateOrderId,
  buildPositionKey,
  normalizeStrategyConfig,
  retryWithBackoff,
} from '@utils/helpers';
import {
  ScenarioBook,
  isReversalStepPath,
  formatStepPathKey,
  type ParsedLegSpec,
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
    if (config.executionMode !== undefined && config.executionMode !== 'PAPER') {
      throw new Error('Live execution is disabled — executionMode must be PAPER');
    }
    this.config = normalizeStrategyConfig(config);
    this.api = new DeltaExchangeAPI(this.config.apiKey, this.config.apiSecret, this.config.restUrl);
    this.persistedState = persistedState;
    this.scenarioBook = ScenarioBook.loadDefault(this.config.workbookPath);
    this.mapUnderlying = this.deriveBaseUnderlying(this.config.symbol);
    this.state = this.buildInitialState();
  }

  private deriveBaseUnderlying(symbol: string): string {
    const cleaned = (symbol || 'BTCUSD').toUpperCase().replace(/USD[TC]?$|PERP$/, '').replace(/[^A-Z]/g, '');
    return cleaned || 'BTC';
  }

  private buildInitialState(): StrategyState {
    const fixedAtm = this.config.initialAtm ?? 60000;
    const move = this.config.adjustmentMovement ?? 400;
    return {
      isActive: false,
      isInitialized: false,
      executionMode: 'PAPER',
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
      activeScenario: 'Idle (PAPER Mode)',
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
      this.assertPaperMode();
      this.updateStatus('INITIALIZING');
      this.log(`Initializing Dynamic Short-Straddle Ladder [PAPER MODE] | Workbook: ${this.scenarioBook.getSource()}`);

      // Load live option contracts when credentials/network are available so contract
      // availability and lot sizes match the exchange, while keeping execution strictly PAPER.
      try {
        const products = (await retryWithBackoff(
          () => this.api.getAvailableOptions(),
          2,
          300,
        )) as ProductRecord[];
        this.log(`Fetched ${products.length} option contracts from exchange`);
        this.buildProductIdMap(products);
        const ceCount = Array.from(this.productIdMap.keys()).filter((k) => k.endsWith('_CE')).length;
        const peCount = Array.from(this.productIdMap.keys()).filter((k) => k.endsWith('_PE')).length;
        this.log(
          `Product map built: ${this.productIdMap.size} contracts (${ceCount} CE, ${peCount} PE) | underlying: "${this.mapUnderlying}" | expiry: "${this.config.expiryDate || 'ALL'}"`,
        );
      } catch (prodErr) {
        this.log(
          `⚠ Option chain fetch skipped/unavailable (${this.errMsg(prodErr)}) — running PAPER mode with configured strikes`,
        );
      }

      // Non-blocking credential check (preserves existing authentication check)
      try {
        await this.api.getBalance();
        this.log('API key authenticated ✓ (execution remains locked to PAPER mode)');
      } catch (authErr) {
        this.log(`⚠ Auth note: ${this.errMsg(authErr)} (PAPER mode remains operational)`);
      }

      // Seed live BTC price if reachable; fall back to configured fixed Initial ATM
      let price = this.config.initialAtm ?? 60000;
      try {
        price = await this.fetchBTCPrice();
      } catch {
        this.log(`Live BTC feed unreachable during init — seeding PAPER price at Initial ATM $${price}`);
      }
      this.cachedBTCPrice = price;
      this.state.currentPrice = price;
      this.state.lastPrice = price;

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

      this.state.isActive = false;
      this.state.status = 'IDLE';
      this.state.isInitialized = true;

      this.log(
        `Ready [PAPER]. BTC=$${price.toFixed(2)} | Fixed Initial ATM=$${this.state.initialAtm} | ` +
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
    this.assertPaperMode();
    if (!this.state.isInitialized) throw new Error('Strategy not initialized');
    if (this.state.isActive) throw new Error('Strategy already running');

    try {
      this.state.isActive = true;
      this.updateStatus('ROLLING');

      if (this.hasOpenPosition() && this.state.expectedPositions.length > 0) {
        this.log('Starting [PAPER] — reconciling recovered portfolio state (no duplicate full-snapshot orders)...');
        await this.reconcileAndExecutePaper({
          triggerPrice: this.state.currentPrice || this.state.initialAtm,
          crossedLevel: this.state.lastTriggerLevel,
          direction: 'INITIAL',
          isReversal: isReversalStepPath(this.state.triggerPath),
          scenarioId: 'RECOVERED_STATE',
          scenarioName: this.state.activeScenario || 'Recovered Portfolio',
          approved: true,
        });
      } else {
        this.log('Starting [PAPER] — building initial symmetric short-straddle ladder...');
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
    this.log('Stop requested [PAPER] — halting price loop...');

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
        }, 5_000);
      });
    }

    try {
      if (this.hasOpenPosition()) {
        this.log('Closing all open PAPER positions...');
        await this.closeAllOpenPaperLegs();
      }
      this.state.position = null;
      this.state.expectedPositions = [];
    } catch (error) {
      this.addError('Paper position close during stop failed: ' + this.errMsg(error));
    }

    this.stopRequested = false;
    this.updateStatus('IDLE');
    this.state.activeScenario = 'Stopped (PAPER Mode)';
    this.log('Stopped [PAPER]');
    this.emit('stateChanged', this.getState());
  }

  async pause(): Promise<void> {
    if (this.state.status !== 'ROLLING') return;
    this.isPaused = true;
    this.updateStatus('PAUSED');
    this.log('Paused — trigger processing suspended, PAPER positions intact');
    this.emit('stateChanged', this.getState());
  }

  async resume(): Promise<void> {
    if (this.state.status !== 'PAUSED') return;
    this.isPaused = false;
    this.updateStatus('ROLLING');
    this.log('Resumed — trigger monitoring active [PAPER]');
    this.emit('stateChanged', this.getState());
  }

  // ── Core Strategy: Initial Ladder, Multi-Level Triggers, Reversals ─────────

  /**
   * Build and reconcile the initial symmetric short-straddle ladder around fixed `initialAtm`.
   * Default: 5 straddles spaced by 800 pts around 60,000 =>
   *   61,600, 60,800, 60,000, 59,200, 58,400 (CE SELL + PE SELL at each = 10 legs).
   */
  public async placeInitialStructure(): Promise<void> {
    this.assertPaperMode();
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
      );
      const strikePrice = resolved ?? rawStrike;
      for (const legType of ['CE', 'PE'] as const) {
        this.state.expectedPositions.push(
          this.createTargetLeg(rawStrike, strikePrice, legType, 'SELL'),
        );
      }
    }
    this.sortExpectedPositionsDescending();

    const scenarioName = `Initial ${fixedAtm} (${count} Short Straddles / ${this.state.expectedPositions.length} Legs)`;
    this.state.activeScenario = scenarioName;
    this.state.activeScenarioApproved = true;

    await this.reconcileAndExecutePaper({
      triggerPrice: this.state.currentPrice || fixedAtm,
      crossedLevel: fixedAtm,
      direction: 'INITIAL',
      isReversal: false,
      scenarioId: 'INITIAL_LADDER',
      scenarioName,
      approved: true,
    });
  }

  /**
   * Deterministic price evaluation entrypoint.
   * Processes 0, 1, or multiple newly crossed `adjustmentMovement` (400-pt) levels
   * sequentially in a single tick without requiring intermediate price ticks.
   *
   * Unified directional rule (continuations AND reversals):
   *   - Price moves UP   => add CE SELL + PE SELL in the UP direction (starting at
   *     crossedLevel + wingOffset, stepping +adjustmentStrikeSpacing if already open,
   *     and resolving to nearest available strike if unlisted on exchange).
   *   - Price moves DOWN => add CE SELL + PE SELL in the DOWN direction (starting at
   *     crossedLevel - wingOffset, stepping -adjustmentStrikeSpacing if already open,
   *     and resolving to nearest available strike if unlisted on exchange).
   */
  public async processPriceTick(price: number): Promise<void> {
    this.assertPaperMode();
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

      const { requestedStrike, resolvedStrike } = this.selectNextStraddleStrike(
        crossedLevel,
        stepDir,
      );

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

      await this.reconcileAndExecutePaper({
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

  /**
   * Select the next target straddle strike in the direction of the price move:
   *   1. Start at `crossedLevel ± wingOffset` (where wingOffset = ((count - 1)/2) * initialStrikeSpacing,
   *      e.g. 2 * 800 = 1600).
   *   2. If that strike already has a straddle in expected/actual positions, step outward
   *      in the move direction by `adjustmentStrikeSpacing` (e.g. ±400) until unoccupied.
   *   3. If live exchange option chain is loaded and that strike is unlisted, apply explicit
   *      `strikeFallbackMap` or select the nearest listed unoccupied straddle strike.
   */
  private selectNextStraddleStrike(
    crossedLevel: number,
    stepDir: 'UP' | 'DOWN',
  ): { requestedStrike: number; resolvedStrike: number } {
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

    const resolved = this.resolveListedStraddleStrike(candidate, stepDir) ?? candidate;
    return { requestedStrike: candidate, resolvedStrike: resolved };
  }

  private isStrikeOccupied(strike: number): boolean {
    const inExpected = this.state.expectedPositions.some(
      (p) => p.strikePrice === strike || p.requestedStrike === strike,
    );
    if (inExpected) return true;
    return this.state.actualPositions.some(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED' && l.strikePrice === strike,
    );
  }

  private getListedUnoccupiedStraddleStrikes(): number[] {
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
      if (peStrikes.has(s) && !this.isStrikeOccupied(s)) {
        both.push(s);
      }
    }
    return both.sort((a, b) => a - b);
  }

  private resolveListedStraddleStrike(
    requestedStrike: number,
    _preferredDir: 'UP' | 'DOWN' | 'NEAREST',
  ): number | null {
    // 1. Honor explicit user-configured strikeFallbackMap override first (if unoccupied)
    const explicit = this.resolveConfiguredFallbackStrike(requestedStrike);
    if (explicit !== null && !this.isStrikeOccupied(explicit)) {
      this.log(
        `[Strike Fallback] ${requestedStrike} mapped via configured fallback -> ${explicit}`,
      );
      return explicit;
    }

    // 2. In PAPER mode, always preserve the exact configured mathematical ladder strike
    //    (e.g. 47600, 48400, 61600) rather than snapping to Delta's 500/1000-pt listed grid.
    if (this.config.executionMode === 'PAPER') {
      return requestedStrike;
    }

    return requestedStrike;
  }

  // ── Section 8: Target-vs-Actual Reconciliation & PAPER Execution ───────────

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

  /**
   * Returns a substitute strike ONLY if explicitly configured in `config.strikeFallbackMap`.
   * Automatic nearest-strike guessing is intentionally prohibited per Section 8.
   */
  private resolveConfiguredFallbackStrike(requestedStrike: number): number | null {
    const map = this.config.strikeFallbackMap;
    if (!map) return null;
    const mapped = map[String(requestedStrike)];
    if (typeof mapped === 'number' && Number.isFinite(mapped) && mapped > 0) {
      return mapped;
    }
    return null;
  }

  /**
   * Compute incremental missing orders by comparing expectedPositions against
   * actualPositions + pendingOrders. Never re-submits already-open legs.
   */
  public previewIncrementalOrders(expected: TargetPositionLeg[] = this.state.expectedPositions): IncrementalOrderItem[] {
    // Aggregate expected quantities by canonical key.
    // Note: if two requested strikes map to the same fallback strike without explicit
    // stacking authorization, we cap at single-leg quantity per unique key to avoid
    // inventing duplicate-strike stacking (Section 12).
    const expectedMap = new Map<string, TargetPositionLeg>();
    for (const exp of expected) {
      if (!expectedMap.has(exp.key)) {
        expectedMap.set(exp.key, { ...exp });
      }
    }

    // Aggregate actual open + pending quantities per canonical key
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
        coveredQtyByKey.set(pending.key, (coveredQtyByKey.get(pending.key) ?? 0) + pending.quantity);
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

  private async reconcileAndExecutePaper(context: {
    triggerPrice: number;
    crossedLevel: number;
    direction: 'INITIAL' | 'UP' | 'DOWN';
    isReversal: boolean;
    scenarioId: string;
    scenarioName: string;
    approved: boolean;
  }): Promise<void> {
    this.assertPaperMode();

    const preview = this.previewIncrementalOrders(this.state.expectedPositions);
    const submittedOrderIds: string[] = [];
    const rejectedReasons: string[] = [];

    if (preview.length === 0) {
      this.log(`[Reconcile] ${context.scenarioName}: 0 incremental orders needed (portfolio already aligned)`);
    } else {
      const previewDesc = preview
        .map((i) => `${i.side} ${i.quantity}x ${i.strikePrice} ${i.legType}`)
        .join(', ');
      this.log(`[Preview][PAPER] ${context.scenarioName}: ${preview.length} incremental order(s) -> ${previewDesc}`);
    }

    // Best-effort fetch of live option mark prices for any strikes listed on Delta Exchange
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
            const mark = Number(t.mark_price) > 0 ? Number(t.mark_price) : Number(t.last_price);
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

      // Apply explicit strikeFallbackMap if configured; never reject custom mathematical
      // strikes in PAPER mode even when Delta's live option chain uses 500/1000-pt intervals.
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
            this.state.pendingOrders = this.state.pendingOrders.filter((o) => o.orderId !== orderId);
            this.state.rejectedOrders.push(ledgerRecord);
            rejectedReasons.push(dupMsg);
            this.log(`[PAPER Skip] ${dupMsg}`);
            continue;
          }
        }
      }

      // Execute simulated PAPER fill (ZERO live exchange orders)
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

    // Final post-execution reconciliation check
    const remainingMissing = this.previewIncrementalOrders(this.state.expectedPositions);
    const reconciled = remainingMissing.length === 0 && rejectedReasons.length === 0;
    const openLegsCount = this.state.actualPositions.filter(
      (l) => l.status !== 'CLOSED' && l.status !== 'CANCELLED',
    ).length;

    const reconciliationMessage = reconciled
      ? `Reconciled OK (${openLegsCount} open PAPER legs match ${this.state.expectedPositions.length} expected)`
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
    // Simple deterministic paper premium estimate (intrinsic + decaying time value)
    // Replaced with real option mark_price whenever updateMarkPrices() polls tickers.
    const distance = Math.abs(spot - strike);
    const timeValue = Math.max(25, 600 * Math.exp(-distance / 2500));
    return Math.round((intrinsic + timeValue) * 100) / 100;
  }

  private async closeAllOpenPaperLegs(): Promise<void> {
    this.assertPaperMode();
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

  /**
   * Keep `state.position` synchronized from `actualPositions` (sorted descending by strike)
   * so existing panels and selectors continue working seamlessly alongside the vertical ladder.
   */
  private syncLegacyPositionMirror(): void {
    const openOrAll = [...this.state.actualPositions].sort((a, b) => b.strikePrice - a.strikePrice);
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

  private assertPaperMode(): void {
    if (this.config.executionMode !== 'PAPER' || this.state.executionMode !== 'PAPER') {
      throw new Error('SECURITY GUARD: Live trading is disabled. Execution mode must remain PAPER.');
    }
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
          `Monitoring [PAPER] | BTC=$${price.toFixed(0)} | Fixed ATM=$${this.state.initialAtm} | ` +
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
      if (refreshUnlistedFromSpot && !hasExchangeProduct) {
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
          // If ticker fetch fails, fall back to synthetic spot-based mark estimate
          for (const leg of openLegs) {
            leg.currentPrice = this.estimatePaperFillPrice(leg.strikePrice, leg.legType);
          }
        }
      }
    }

    // Always recompute synthetic marks for unlisted strikes (e.g. 47600, 48400) and sum unrealized P&L
    this.recomputePaperPnLFromCurrentPrices(true);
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

    // Only recover persisted state if there are OPEN in-flight positions from a crash/restart
    // AND the configured Initial ATM matches the persisted session's Initial ATM.
    // When stopped (0 open legs) or after the user updates Initial ATM in Settings,
    // start fresh using the newly configured Initial ATM & spacing parameters.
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
      `Recovered PAPER ladder state: ${openCount} open actual legs, ${this.state.expectedPositions.length} expected legs, path=${formatStepPathKey(this.state.triggerPath)}`,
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

