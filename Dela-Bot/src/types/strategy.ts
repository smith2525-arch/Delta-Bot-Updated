export type ExecutionMode = 'PAPER' | 'LIVE';

export interface OptionLeg {
  id: string;
  key?: string;
  underlying?: string;
  expiry?: string;
  requestedStrike?: number;
  legType: 'CE' | 'PE'; // Call/Put
  strikePrice: number;
  quantity: number;
  contractValue: number;  // lot size in underlying units (e.g. 0.001 BTC per lot)
  side: 'BUY' | 'SELL';
  status: 'PLACED' | 'FILLED' | 'CLOSED' | 'CANCELLED';
  executionMode?: ExecutionMode;
  orderId?: string;
  entryPrice?: number;
  currentPrice?: number;
  exitPrice?: number;
  pnl?: number;
  entryTime?: string;
  exitTime?: string;
}

export interface TargetPositionLeg {
  key: string; // "<UNDERLYING>|<EXPIRY>|<STRIKE>|<CE|PE>|<BUY|SELL>"
  underlying: string;
  expiry: string;
  requestedStrike: number;
  strikePrice: number;
  legType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
  quantity: number;
}

export interface IncrementalOrderItem {
  key: string;
  underlying: string;
  expiry: string;
  requestedStrike: number;
  strikePrice: number;
  legType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
  quantity: number;
  action: 'ADD' | 'CLOSE';
}

export interface OrderLedgerRecord {
  orderId: string;
  key: string;
  underlying: string;
  expiry: string;
  requestedStrike: number;
  strikePrice: number;
  legType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
  quantity: number;
  executionMode: ExecutionMode;
  status: 'INTENDED' | 'PENDING' | 'FILLED' | 'REJECTED';
  fillPrice?: number;
  reason?: string;
  timestamp: string;
}

export interface AdjustmentHistoryEntry {
  id: string;
  timestamp: string;
  triggerPrice: number;
  crossedLevel: number;
  direction: 'INITIAL' | 'UP' | 'DOWN';
  isReversal: boolean;
  scenarioId: string;
  scenarioName: string;
  approved: boolean;
  orderPreview: IncrementalOrderItem[];
  submittedOrderIds: string[];
  rejectedReasons: string[];
  reconciled: boolean;
  reconciliationMessage: string;
}

export interface StrategyPosition {
  atmCallId: string;
  atmPutId: string;
  ceLegs: OptionLeg[]; // Call legs
  peLegs: OptionLeg[]; // Put legs
  atmPrice: number;
  numLegsSide: number;
  legSpacing: number;
}

export interface StrategyState {
  isActive: boolean;
  isInitialized: boolean;
  executionMode: ExecutionMode;
  initialAtm: number;
  currentPrice: number;
  lastPrice: number;
  atmPrice: number;
  previousAtmPrice: number;
  range: number;
  direction: 'INITIAL' | 'UP' | 'DOWN' | 'FLAT';
  crossedLevels: number[];
  triggerPath: number[];
  lastTriggerLevel: number;
  maxUpLevelCrossed: number;
  minDownLevelCrossed: number;
  nextTriggers: { up: number; down: number };
  activeScenario: string;
  activeScenarioApproved: boolean;
  expectedPositions: TargetPositionLeg[];
  actualPositions: OptionLeg[];
  pendingOrders: OrderLedgerRecord[];
  rejectedOrders: OrderLedgerRecord[];
  orderLedger: OrderLedgerRecord[];
  adjustmentHistory: AdjustmentHistoryEntry[];
  position: StrategyPosition | null;
  lastRollTime?: string;
  totalPnL: number;
  unrealizedPnL: number;
  trades: OptionLeg[];
  errors: string[];
  status: 'IDLE' | 'INITIALIZING' | 'ROLLING' | 'PAUSED' | 'ERROR' | 'STOPPING';
}

export interface DeltaExchangeOrder {
  id: string;
  product_id: number;
  contract_id?: number;
  symbol?: string;
  side: 'BUY' | 'SELL';
  price: number;
  quantity: number;
  order_type: 'MARKET' | 'LIMIT';
  time_in_force?: 'GTC' | 'FOK';
  state: 'open' | 'pending' | 'closed' | 'cancelled';
  order_status?: 'OPEN' | 'FILLED' | 'CANCELLED' | 'REJECTED'; // legacy alias
  filled_quantity: number;
  average_fill_price: number;  // actual execution price (market orders)
  average_price: number;        // limit price (0 for market orders)
  created_at: string;
  updated_at?: string;
  client_order_id?: string;
}

export interface DeltaExchangeTick {
  id: string;
  product_id?: number;
  symbol: string;
  last_price: number;
  bid: number;
  ask: number;
  mark_price: number;
  index_price: number;
  open_interest?: number;
  volume_24?: number;
  timestamp: number;
}

export interface StrategyConfig {
  apiKey: string;
  apiSecret: string;
  symbol: string; // e.g., "BTCUSD"

  // Dynamic Short-Straddle Ladder parameters (v1.0 spec)
  initialAtm?: number; // Fixed ATM for the strategy run (default 60000)
  initialStrikeSpacing?: number; // Default 800 (editable)
  adjustmentMovement?: number; // Default 400 (editable)
  adjustmentStrikeSpacing?: number; // Default 400 (editable)
  initialStraddleCount?: number; // Default 5 (editable odd integer >= 1)
  executionMode?: ExecutionMode; // 'PAPER' (default) or 'LIVE'
  strikeFallbackMap?: Record<string, number>; // Explicit client-approved fallback mappings
  workbookPath?: string; // Optional custom path to client-reviewed .xlsx workbook
  maxOpenLegs?: number; // Optional cap on total open legs (safety limit in LIVE mode)

  // Legacy / shared fields preserved for compatibility
  numLegsPerSide?: number;
  legSpacing?: number;
  atmRange?: number;
  quantity: number; // Explicit contracts per leg
  maxOrderRetries: number;
  orderTimeout: number;
  wsUrl: string;
  restUrl: string;
  expiryDate?: string; // ISO date string (YYYY-MM-DD) to filter which contracts to use
  riskLimit?: number;
  maxOpenOrders?: number;
}

export interface ManualOrderParams {
  strike: number;
  legType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
  orderType: 'MARKET' | 'LIMIT';
  quantity: number;
  price?: number;        // required for LIMIT orders
  expiryDate?: string;   // override config expiry for this order
}

export interface StrategyMetrics {
  totalTrades: number;
  winningTrades: number;
  totalPnL: number;
  avgWinSize: number;
  avgLossSize: number;
  winRate: number;
  currentExposure: number;
  lastUpdate: string;
}

