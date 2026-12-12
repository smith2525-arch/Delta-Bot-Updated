import axios, { AxiosInstance } from 'axios';
import CryptoJS from 'crypto-js';
import type { DeltaExchangeOrder, DeltaExchangeTick } from '@types/strategy';

export class DeltaExchangeAPI {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseUrl: string;
  private readonly client: AxiosInstance;
  private requestCount = 0;
  private lastRequestTime = 0;
  private readonly REQUEST_LIMIT = 100; // requests per second
  private readonly RATE_LIMIT_WINDOW = 1000;

  constructor(apiKey: string, apiSecret: string, baseUrl: string = 'https://cdn-ind.testnet.deltaex.org') {
    this.apiKey = apiKey.trim();
    this.apiSecret = apiSecret.trim();
    this.baseUrl = baseUrl.trim();

    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 10000,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  }

  private generateSignature(method: string, path: string, body: string, timestamp: number): string {
    // Delta Exchange signature: HMAC-SHA256 of "method + timestamp + path + body"
    const message = `${method}${timestamp}${path}${body}`;
    return CryptoJS.HmacSHA256(message, this.apiSecret).toString(CryptoJS.enc.Hex);
  }

  private async waitForRateLimit(): Promise<void> {
    const now = Date.now();
    if (now - this.lastRequestTime < this.RATE_LIMIT_WINDOW) {
      this.requestCount++;
      if (this.requestCount > this.REQUEST_LIMIT) {
        const waitTime = this.RATE_LIMIT_WINDOW - (now - this.lastRequestTime);
        await new Promise((resolve) => setTimeout(resolve, waitTime));
        this.requestCount = 0;
        this.lastRequestTime = Date.now();
      }
    } else {
      this.requestCount = 0;
      this.lastRequestTime = now;
    }
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown
  ): Promise<T> {
    await this.waitForRateLimit();

    // Delta Exchange requires Unix timestamp in SECONDS
    const timestamp = Math.floor(Date.now() / 1000);

    // Per Delta docs: signature = HMAC-SHA256(method + timestamp + path + queryString + body)
    // For GETs the query string is already embedded in `path`; body is empty.
    // For POSTs the path has no query string; body is the raw JSON string.
    // We pre-stringify here and pass the SAME string to axios to guarantee
    // the signed payload == the transmitted payload byte-for-byte.
    const body = data ? JSON.stringify(data) : '';
    const signature = this.generateSignature(method, path, body, timestamp);

    try {
      const response = await this.client({
        method,
        url: path,
        // Pass the pre-serialised string, not the object, so axios sends exactly
        // what was signed (avoids any re-serialisation divergence).
        data: body || undefined,
        headers: {
          'api-key': this.apiKey,
          'timestamp': timestamp.toString(),
          'signature': signature,
          'User-Agent': 'rest-client',
          'Content-Type': 'application/json',
        },
      });

      // Delta Exchange wraps all responses: { result: T, success: boolean }
      const envelope = response.data as { result: T; success: boolean; error?: { code: string; message: string } };
      if (!envelope.success) {
        const errMsg = envelope.error?.message || envelope.error?.code || 'Unknown API error';
        throw new Error(`Delta API Error: ${errMsg}`);
      }
      return envelope.result;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const message =
          error.response?.data?.error?.message ||
          error.response?.data?.error?.code ||
          error.response?.data?.message ||
          error.message;
        throw new Error(`Delta API Error: ${error.response?.status} ${message}`);
      }
      throw error;
    }
  }

  /**
   * Like request<T> but also returns the `meta` field from the response envelope.
   * Used for paginated list endpoints.
   */
  private async requestFull<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    data?: unknown,
  ): Promise<{ result: T; meta?: { after?: string; total_count?: number } }> {
    await this.waitForRateLimit();
    const timestamp = Math.floor(Date.now() / 1000);
    const body = data ? JSON.stringify(data) : '';
    const signature = this.generateSignature(method, path, body, timestamp);

    try {
      const response = await this.client({
        method,
        url: path,
        data: body || undefined,
        headers: {
          'api-key': this.apiKey,
          'timestamp': timestamp.toString(),
          'signature': signature,
          'User-Agent': 'rest-client',
          'Content-Type': 'application/json',
        },
      });

      const envelope = response.data as {
        result: T;
        success: boolean;
        meta?: { after?: string; total_count?: number };
        error?: { code: string; message: string };
      };
      if (!envelope.success) {
        const errMsg = envelope.error?.message || envelope.error?.code || 'Unknown API error';
        throw new Error(`Delta API Error: ${errMsg}`);
      }
      return { result: envelope.result, meta: envelope.meta };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const message =
          error.response?.data?.error?.message ||
          error.response?.data?.error?.code ||
          error.response?.data?.message ||
          error.message;
        throw new Error(`Delta API Error: ${error.response?.status} ${message}`);
      }
      throw error;
    }
  }

  async getAvailableOptions(): Promise<unknown[]> {
    // Fetch ALL live call/put option contracts by paginating through all pages.
    // Delta Exchange returns max 500 per page; exchanges with many expiries/strikes
    // can easily exceed 500 contracts, causing strikes to be silently missing.
    const allProducts: unknown[] = [];
    let after: string | undefined;

    do {
      const url =
        `/v2/products?contract_types=call_options,put_options&states=live&page_size=500` +
        (after ? `&after=${encodeURIComponent(after)}` : '');

      const { result, meta } = await this.requestFull<unknown[]>('GET', url);
      const page = Array.isArray(result) ? result : [];
      allProducts.push(...page);

      // If the page is smaller than page_size we've reached the last page.
      if (page.length < 500) break;

      // Advance cursor; stop if the API doesn't return one.
      after = meta?.after;
    } while (after);

    return allProducts;
  }

  /**
   * Returns a sorted list of unique expiry date strings (YYYY-MM-DD) extracted
   * from live option contracts. Used to populate the expiry-date picker in the UI.
   */
  async getExpiryDates(): Promise<string[]> {
    const products = await this.getAvailableOptions() as Array<{ settlement_time?: string }>;
    const dates = new Set<string>();
    for (const p of products) {
      if (p.settlement_time) {
        dates.add(p.settlement_time.slice(0, 10)); // keep YYYY-MM-DD
      }
    }
    return Array.from(dates).sort();
  }

  /**
   * Find the product_id for a specific strike / type / expiry combination.
   * Expiry is matched as a prefix of settlement_time (YYYY-MM-DD).
   */
  async findProductId(strike: number, legType: 'CE' | 'PE', expiryDate?: string): Promise<number | null> {
    const contractType = legType === 'CE' ? 'call_options' : 'put_options';
    const products = await this.getAvailableOptions() as Array<{
      id: number; strike_price: number; contract_type: string; settlement_time?: string;
    }>;
    const match = products.find((p) => {
      if (p.contract_type !== contractType) return false;
      if (Number(p.strike_price) !== strike) return false;
      if (expiryDate && p.settlement_time && !p.settlement_time.startsWith(expiryDate)) return false;
      return true;
    });
    return match?.id ?? null;
  }

  /**
   * Fetch the BTC index price from the real-time tickers endpoint.
   * Uses the first BTC perpetual ticker as a proxy for the index price.
   */
  async getBTCIndexPrice(symbol: string = 'BTCUSD'): Promise<number> {
    const tickers = await this.request<DeltaExchangeTick[]>(
      'GET',
      '/v2/tickers?contract_types=perpetual_futures',
    );
    if (!Array.isArray(tickers)) throw new Error('BTC index price not available from Delta Exchange tickers');
    // 1. Exact match on the configured symbol (e.g. BTCUSD) — most reliable
    const exact = tickers.find((t) => t.symbol?.toUpperCase() === symbol.toUpperCase() && t.index_price > 0);
    if (exact) return exact.index_price;
    // 2. Fallback: any perpetual whose symbol starts with the base currency of config.symbol
    //    e.g. symbol='BTCUSD' → base='BTC', catches BTCUSDT, BTCUSD_T, etc.
    const base = symbol.toUpperCase().replace(/USD[TC]?$|PERP$/, '').replace(/[^A-Z]/, '');
    const fallback = tickers.find((t) => t.symbol?.toUpperCase().startsWith(base) && t.index_price > 0);
    if (fallback) return fallback.index_price;
    throw new Error('BTC index price not available from Delta Exchange tickers');
  }

  async getOptionDetails(productId: number): Promise<unknown> {
    return this.request<unknown>('GET', `/v2/products/${productId}`);
  }

  async getOrderBook(productId: number): Promise<any> {
    return this.request('GET', `/v2/orderbook/product/${productId}`);
  }

  async getTicker(productId: number): Promise<DeltaExchangeTick> {
    const tickers = await this.request<DeltaExchangeTick[]>('GET', `/v2/tickers?product_ids=${productId}`);
    return tickers[0];
  }

  async getTickers(productIds: number[]): Promise<DeltaExchangeTick[]> {
    const ids = productIds.join(',');
    return this.request<DeltaExchangeTick[]>('GET', `/v2/tickers?product_ids=${ids}`);
  }

  async placeOrder(
    productId: number,
    side: 'BUY' | 'SELL',
    quantity: number,
    price: number,
    orderType: 'LIMIT' | 'MARKET' = 'LIMIT',
    clientOrderId?: string
  ): Promise<DeltaExchangeOrder> {
    const data: Record<string, unknown> = {
      product_id: productId,
      size: quantity,
      side: side.toLowerCase(),              // Delta expects 'buy' / 'sell'
      order_type: orderType === 'MARKET' ? 'market_order' : 'limit_order',
      time_in_force: 'gtc',
    };
    if (orderType === 'LIMIT') {
      data['limit_price'] = String(price);   // Delta expects string, only for LIMIT
    }
    if (clientOrderId) {
      data['client_order_id'] = clientOrderId;
    }
    return this.request<DeltaExchangeOrder>('POST', '/v2/orders', data);
  }

  async cancelOrder(orderId: string): Promise<DeltaExchangeOrder> {
    return this.request<DeltaExchangeOrder>('DELETE', `/v2/orders/${orderId}`);
  }

  async getOrderStatus(orderId: string): Promise<DeltaExchangeOrder> {
    return this.request<DeltaExchangeOrder>('GET', `/v2/orders/${orderId}`);
  }

  /**
   * Fetch individual fill records for an order from the fills endpoint.
   * Delta Exchange populates average_fill_price=null in the order record but
   * always has the execution price available via /v2/fills?order_id=<id>.
   * Returns the volume-weighted average fill price, or null if no fills yet.
   */
  async getFillPriceByOrderId(orderId: string): Promise<number | null> {
    try {
      const fills = await this.request<Array<{ fill_price?: string | number; size?: string | number }>>
        ('GET', `/v2/fills?order_id=${orderId}`);
      if (!Array.isArray(fills) || fills.length === 0) return null;
      // Volume-weighted average across partial fills
      let totalValue = 0;
      let totalSize = 0;
      for (const f of fills) {
        const price = Number(f.fill_price);
        const size  = Number(f.size ?? 1);
        if (price > 0) { totalValue += price * size; totalSize += size; }
      }
      return totalSize > 0 ? totalValue / totalSize : null;
    } catch {
      return null;
    }
  }

  async getActiveOrders(productId?: number): Promise<DeltaExchangeOrder[]> {
    const path = productId ? `/v2/orders?product_id=${productId}&statuses=OPEN` : '/v2/orders?statuses=OPEN';
    return this.request<DeltaExchangeOrder[]>('GET', path);
  }

  async getAllOrders(productId?: number): Promise<DeltaExchangeOrder[]> {
    const path = productId ? `/v2/orders?product_id=${productId}` : '/v2/orders';
    return this.request<DeltaExchangeOrder[]>('GET', path);
  }

  async getBalance(): Promise<unknown> {
    return this.request<unknown>('GET', '/v2/wallet/balances');
  }

  async getProfile(): Promise<{ name?: string; email?: string; id?: number; first_name?: string; last_name?: string; full_name?: string; username?: string; [key: string]: unknown }> {
    return this.request<{ name?: string; email?: string; id?: number; first_name?: string; last_name?: string; full_name?: string; username?: string; [key: string]: unknown }>('GET', '/v2/profile');
  }

  /**
   * Fetch account name and available balance.
   * Handles multiple possible field name variants across Delta Exchange regions/versions.
   */
  async getAccountInfo(): Promise<{ name: string; email: string; availableBalance: number; totalBalance: number; currency: string }> {
    const [profile, rawBalances] = await Promise.all([
      this.getProfile(),
      this.request<unknown>('GET', '/v2/wallet/balances'),
    ]);

    // Build display name: try full_name, name, first+last (if non-empty), account_name, nick_name, email
    const firstName = String(profile.first_name ?? '').trim();
    const lastName  = String(profile.last_name ?? '').trim();
    const combinedName = [firstName, lastName].filter(Boolean).join(' ');
    const displayName =
      String(profile.full_name  ?? '').trim() ||
      String(profile.name       ?? '').trim() ||
      combinedName ||
      String(profile.account_name ?? '').trim() ||
      String(profile.nick_name  ?? '').trim() ||
      String(profile.email      ?? profile.id ?? 'Unknown');

    // Balances can be an array or an object keyed by asset_symbol
    type BalanceEntry = { asset_symbol?: string; available_balance?: string | number; balance?: string | number; available_margin?: string | number; [key: string]: unknown };
    let balances: BalanceEntry[] = [];
    if (Array.isArray(rawBalances)) {
      balances = rawBalances as BalanceEntry[];
    } else if (rawBalances && typeof rawBalances === 'object') {
      // Object form: { INR: { available_balance: ... }, ... }
      balances = Object.entries(rawBalances as Record<string, unknown>).map(([symbol, v]) => ({
        asset_symbol: symbol,
        ...((v as object) ?? {}),
      }));
    }

    // Find first entry with non-zero available balance (strings must be parseFloat'd)
    const getAvail = (b: BalanceEntry) => parseFloat(String(b.available_balance ?? b.available_margin ?? 0));
    const getTotal = (b: BalanceEntry) => parseFloat(String(b.balance ?? 0));
    const entry =
      balances.find((b) => getAvail(b) > 0) ??
      balances.find((b) => getTotal(b) > 0) ??
      balances[0];

    const avail = getAvail(entry ?? {});
    const total = getTotal(entry ?? {}) || avail;

    return {
      name:             displayName,
      email:            String(profile.email ?? ''),
      availableBalance: avail,
      totalBalance:     total,
      currency:         String(entry?.asset_symbol ?? '—'),
    };
  }

  async getPositions(): Promise<unknown[]> {
    return this.request<unknown[]>('GET', '/v2/positions');
  }

  async closePosition(productId: number): Promise<unknown> {
    return this.request<unknown>('PUT', `/v2/positions/${productId}/close`);
  }

  async getTradesHistory(productId?: number): Promise<unknown[]> {
    const path = productId ? `/v2/trades?product_id=${productId}` : '/v2/trades';
    return this.request<unknown[]>('GET', path);
  }

  async getFundingRates(productId: number): Promise<unknown> {
    return this.request<unknown>('GET', `/v2/funding-rates?product_id=${productId}`);
  }
}

export const DELTA_EXCHANGE_WS_URL = 'wss://cdn-ind.testnet.deltaex.org/v2/stream/me';
export const DELTA_EXCHANGE_REST_URL = 'https://cdn-ind.testnet.deltaex.org';
