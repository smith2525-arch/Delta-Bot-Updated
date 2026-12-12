import { validateConfig } from '@utils/helpers';
import type { StrategyConfig } from '@types/strategy';

const BASE_CONFIG: StrategyConfig = {
  apiKey: 'k',
  apiSecret: 's',
  symbol: 'BTCUSD',
  numLegsPerSide: 3,
  legSpacing: 1000,
  atmRange: 500,
  quantity: 1,
  maxOrderRetries: 3,
  orderTimeout: 5000,
  wsUrl: 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me',
  restUrl: 'https://cdn-ind.testnet.deltaex.org',
};

describe('validateConfig quantity constraints', () => {
  it('accepts quantity of 1000', () => {
    const result = validateConfig({ ...BASE_CONFIG, quantity: 1000 });
    expect(result.isValid).toBe(true);
  });

  it('rejects quantity above 1000', () => {
    const result = validateConfig({ ...BASE_CONFIG, quantity: 1001 });
    expect(result.isValid).toBe(false);
    expect(result.errors).toContain('quantity is required and must be an integer between 1 and 1000');
  });

  it('rejects non-integer quantity', () => {
    const result = validateConfig({ ...BASE_CONFIG, quantity: 10.5 });
    expect(result.isValid).toBe(false);
    expect(result.errors).toContain('quantity is required and must be an integer between 1 and 1000');
  });
});
