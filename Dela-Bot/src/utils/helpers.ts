import CryptoJS from 'crypto-js';
import type { StrategyConfig } from '@types/strategy';

export function generateLegId(): string {
  return `leg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

export function generateOrderId(): string {
  return `order_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
}

export function buildPositionKey(
  underlying: string,
  expiry: string | undefined,
  strike: number,
  legType: 'CE' | 'PE',
  side: 'BUY' | 'SELL',
): string {
  const normUnderlying = (underlying || 'BTC').toUpperCase().replace(/USD[TC]?$|PERP$/, '') || underlying.toUpperCase();
  const normExpiry = expiry && expiry.trim().length > 0 ? expiry.trim() : 'ALL';
  return `${normUnderlying}|${normExpiry}|${strike}|${legType}|${side}`;
}

export function round(value: number, decimals: number = 2): number {
  return Math.round((value + Number.EPSILON) * Math.pow(10, decimals)) / Math.pow(10, decimals);
}

export function calculatePnL(entryPrice: number, exitPrice: number, quantity: number, side: 'BUY' | 'SELL'): number {
  if (side === 'BUY') {
    return (exitPrice - entryPrice) * quantity;
  } else {
    return (entryPrice - exitPrice) * quantity;
  }
}

export function formatTimestamp(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  return d.toISOString();
}

export function calculateATMStrike(currentPrice: number, strikeRounding: number = 10): number {
  return Math.round(currentPrice / strikeRounding) * strikeRounding;
}

export function isWithinRange(value: number, target: number, range: number): boolean {
  return Math.abs(value - target) <= range;
}

export function hashSecret(secret: string): string {
  return CryptoJS.SHA256(secret).toString();
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function exponentialBackoff(attempt: number, baseDelay: number = 1000, maxDelay: number = 30000): number {
  const d = Math.min(baseDelay * Math.pow(2, attempt), maxDelay);
  return d + Math.random() * d * 0.1; // Add jitter
}

export class RetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableError';
  }
}

export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxAttempts: number = 3,
  baseDelay: number = 1000
): Promise<T> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < maxAttempts - 1) {
        const waitTime = exponentialBackoff(attempt, baseDelay);
        await delay(waitTime);
      }
    }
  }

  throw lastError;
}

export function normalizeStrategyConfig(raw: Partial<StrategyConfig>): StrategyConfig {
  const initialAtm =
    typeof raw.initialAtm === 'number' && Number.isFinite(raw.initialAtm) && raw.initialAtm > 0
      ? raw.initialAtm
      : 60000;
  const initialStrikeSpacing =
    typeof raw.initialStrikeSpacing === 'number' && Number.isFinite(raw.initialStrikeSpacing) && raw.initialStrikeSpacing > 0
      ? raw.initialStrikeSpacing
      : 800;
  const adjustmentMovement =
    typeof raw.adjustmentMovement === 'number' && Number.isFinite(raw.adjustmentMovement) && raw.adjustmentMovement > 0
      ? raw.adjustmentMovement
      : 400;
  const adjustmentStrikeSpacing =
    typeof raw.adjustmentStrikeSpacing === 'number' && Number.isFinite(raw.adjustmentStrikeSpacing) && raw.adjustmentStrikeSpacing > 0
      ? raw.adjustmentStrikeSpacing
      : 400;
  const initialStraddleCount =
    typeof raw.initialStraddleCount === 'number' &&
    Number.isInteger(raw.initialStraddleCount) &&
    raw.initialStraddleCount >= 1 &&
    raw.initialStraddleCount % 2 === 1
      ? raw.initialStraddleCount
      : 5;

  const executionMode = raw.executionMode === 'LIVE' ? 'LIVE' : 'PAPER';
  const maxOpenLegs =
    typeof raw.maxOpenLegs === 'number' && Number.isFinite(raw.maxOpenLegs) && raw.maxOpenLegs > 0
      ? Math.floor(raw.maxOpenLegs)
      : undefined;

  return {
    apiKey: raw.apiKey?.trim() ?? '',
    apiSecret: raw.apiSecret?.trim() ?? '',
    symbol: raw.symbol?.trim() || 'BTCUSD',
    initialAtm,
    initialStrikeSpacing,
    adjustmentMovement,
    adjustmentStrikeSpacing,
    initialStraddleCount,
    executionMode,
    strikeFallbackMap: raw.strikeFallbackMap ?? {},
    workbookPath: raw.workbookPath,
    maxOpenLegs,
    numLegsPerSide: raw.numLegsPerSide ?? Math.max(1, Math.floor((initialStraddleCount - 1) / 2)),
    legSpacing: raw.legSpacing ?? initialStrikeSpacing,
    atmRange: raw.atmRange ?? adjustmentMovement,
    quantity: raw.quantity as number,
    maxOrderRetries: raw.maxOrderRetries ?? 3,
    orderTimeout: raw.orderTimeout ?? 5000,
    wsUrl: raw.wsUrl || 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me',
    restUrl: raw.restUrl?.trim() || 'https://cdn-ind.testnet.deltaex.org',
    expiryDate: raw.expiryDate ?? '',
    riskLimit: raw.riskLimit,
    maxOpenOrders: raw.maxOpenOrders,
  };
}

export function validateConfig(config: any): { isValid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!config.apiKey || typeof config.apiKey !== 'string') {
    errors.push('apiKey is required and must be a string');
  }

  if (!config.apiSecret || typeof config.apiSecret !== 'string') {
    errors.push('apiSecret is required and must be a string');
  }

  if (!config.symbol || typeof config.symbol !== 'string') {
    errors.push('symbol is required and must be a string');
  }

  if (
    config.executionMode !== undefined &&
    config.executionMode !== 'PAPER' &&
    config.executionMode !== 'LIVE'
  ) {
    errors.push('executionMode must be PAPER or LIVE');
  }

  if (config.executionMode === 'LIVE') {
    if (
      !config.expiryDate ||
      typeof config.expiryDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(config.expiryDate.trim())
    ) {
      errors.push('expiryDate (YYYY-MM-DD) is required when executionMode is LIVE');
    }
  }

  if (config.initialAtm !== undefined && (typeof config.initialAtm !== 'number' || !Number.isFinite(config.initialAtm) || config.initialAtm <= 0)) {
    errors.push('initialAtm must be a positive number');
  }

  if (
    config.initialStrikeSpacing !== undefined &&
    (typeof config.initialStrikeSpacing !== 'number' || !Number.isFinite(config.initialStrikeSpacing) || config.initialStrikeSpacing <= 0)
  ) {
    errors.push('initialStrikeSpacing must be a positive number');
  }

  if (
    config.adjustmentMovement !== undefined &&
    (typeof config.adjustmentMovement !== 'number' || !Number.isFinite(config.adjustmentMovement) || config.adjustmentMovement <= 0)
  ) {
    errors.push('adjustmentMovement must be a positive number');
  }

  if (
    config.adjustmentStrikeSpacing !== undefined &&
    (typeof config.adjustmentStrikeSpacing !== 'number' || !Number.isFinite(config.adjustmentStrikeSpacing) || config.adjustmentStrikeSpacing <= 0)
  ) {
    errors.push('adjustmentStrikeSpacing must be a positive number');
  }

  if (
    config.initialStraddleCount !== undefined &&
    (typeof config.initialStraddleCount !== 'number' ||
      !Number.isInteger(config.initialStraddleCount) ||
      config.initialStraddleCount < 1 ||
      config.initialStraddleCount % 2 === 0)
  ) {
    errors.push('initialStraddleCount must be an odd positive integer (e.g. 5)');
  }

  if (
    typeof config.quantity !== 'number' ||
    !Number.isInteger(config.quantity) ||
    config.quantity < 1 ||
    config.quantity > 1000
  ) {
    errors.push('quantity is required and must be an integer between 1 and 1000');
  }

  return {
    isValid: errors.length === 0,
    errors,
  };
}

