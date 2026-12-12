/**
 * Unit tests for rollingATM.ts — rollUp / rollDown logic.
 *
 * All external I/O (API calls, delays) is replaced with lightweight fakes so
 * tests run instantly without network access.
 */

import { RollingATMStrategy } from '@strategies/rollingATM';
import type { StrategyConfig, OptionLeg } from '../types/strategy';

// Cast for private-method access
type S = any;

// ─── Base config ──────────────────────────────────────────────────────────────

const BASE_CONFIG: StrategyConfig = {
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  symbol: 'BTCUSD',
  numLegsPerSide: 2,   // ATM + 2 hedges = 3 per side
  legSpacing: 1000,
  atmRange: 500,
  quantity: 1,
  maxOrderRetries: 1,
  orderTimeout: 5000,
  wsUrl: 'wss://test',
  restUrl: 'https://test',
};

// ─── Record types ─────────────────────────────────────────────────────────────

interface PlaceRecord { strike: number; legType: 'CE' | 'PE'; side: 'BUY' | 'SELL' }
interface CloseRecord { strike: number; legType: 'CE' | 'PE' }

// ─── Helpers ─────────────────────────────────────────────────────────────────

let _idCounter = 0;

function makeLeg(strike: number, legType: 'CE' | 'PE'): OptionLeg {
  return {
    id: `leg_${++_idCounter}`,
    legType,
    strikePrice: strike,
    quantity: 1,
    contractValue: 1,
    side: 'SELL',
    status: 'PLACED',
  };
}

function buildStrategy(config: StrategyConfig = BASE_CONFIG): {
  s: S;
  placed: PlaceRecord[];
  closed: CloseRecord[];
} {
  const s = new RollingATMStrategy(config) as S;
  const placed: PlaceRecord[] = [];
  const closed: CloseRecord[] = [];

  // Fake closeLeg — marks leg CLOSED, records the event; no delays or API calls
  s.closeLeg = async (leg: OptionLeg): Promise<void> => {
    closed.push({ strike: leg.strikePrice, legType: leg.legType });
    leg.status = 'CLOSED';
  };

  // Fake placeOptionOrder — creates a stub OptionLeg; no API calls
  s.placeOptionOrder = async (
    strike: number,
    legType: 'CE' | 'PE',
    side: 'BUY' | 'SELL',
    _label: string,
  ): Promise<OptionLeg | null> => {
    placed.push({ strike, legType, side });
    const leg = makeLeg(strike, legType);
    leg.side = side;
    return leg;
  };

  return { s, placed, closed };
}

/**
 * Inject a pre-built position into the strategy.
 * ceLegs[0] / peLegs[0] are the ATM legs tracked by atmCallId / atmPutId.
 */
function injectPosition(
  s: S,
  atmPrice: number,
  ceLegs: OptionLeg[],
  peLegs: OptionLeg[],
): void {
  s.state.position = {
    atmCallId: ceLegs[0].id,
    atmPutId:  peLegs[0].id,
    ceLegs:    [...ceLegs],
    peLegs:    [...peLegs],
    atmPrice,
    numLegsSide: BASE_CONFIG.numLegsPerSide,
    legSpacing:  BASE_CONFIG.legSpacing,
  };
  s.state.atmPrice = atmPrice;
  s.state.isActive = true;
}

/** Returns ascending-sorted strike prices of all non-CLOSED legs on the given side. */
function openStrikes(s: S, side: 'CE' | 'PE'): number[] {
  const pos = s.state.position;
  if (!pos) return [];
  const legs: OptionLeg[] = side === 'CE' ? pos.ceLegs : pos.peLegs;
  return legs
    .filter((l: OptionLeg) => l.status !== 'CLOSED')
    .map((l: OptionLeg) => l.strikePrice)
    .sort((a: number, b: number) => a - b);
}

// ─────────────────────────────────────────────────────────────────────────────
// Sanity check
// ─────────────────────────────────────────────────────────────────────────────

describe('Sanity: can instantiate strategy', () => {
  it('builds without error', () => {
    const { s } = buildStrategy();
    expect(s).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S1: rollUp — no existing CE at newATM (new CE placed)
//   Entry:  CE=[69000(atm),70000,71000]  PE=[69000(atm),68000,67000]  ATM=69000
//   Action: rollUp(69500) — no CE@69500 pre-exists
//   Close:  NONE  (accumulating strategy — legs are never closed during a roll)
//   Add:    PE@69500 (new ATM PE), CE@72000 (new outermost), CE@69500 (new ATM CE)
//   Exit:   CE=[69000,69500,70000,71000,72000]  PE=[67000,68000,69000,69500]
// ─────────────────────────────────────────────────────────────────────────────

describe('S1: rollUp — no existing CE at newATM', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];

  beforeEach(async () => {
    ({ s, placed, closed } = buildStrategy());
    const ce69000 = makeLeg(69000, 'CE');
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000]);
    await s.rollUp(69500);
  });

  it('closes ZERO legs (accumulating — nothing closed during roll)', () => {
    expect(closed.length).toBe(0);
  });

  it('places new CE@69500', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 69500 && p.legType === 'CE')).toBe(true);
  });

  it('places new PE@69500', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 69500 && p.legType === 'PE')).toBe(true);
  });

  it('places new outermost CE@72000 (71000 + legSpacing)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 72000 && p.legType === 'CE')).toBe(true);
  });

  it('places exactly 3 new orders (PE@69500, CE@72000, CE@69500)', () => {
    expect(placed.length).toBe(3);
  });

  it('old CE@69000 remains open (no removals)', () => {
    expect(openStrikes(s, 'CE')).toContain(69000);
  });

  it('open CE strikes = [69000, 69500, 70000, 71000, 72000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([69000, 69500, 70000, 71000, 72000]);
  });

  it('open PE strikes = [67000, 68000, 69000, 69500]', () => {
    expect(openStrikes(s, 'PE')).toEqual([67000, 68000, 69000, 69500]);
  });

  it('atmCallId points to new CE@69500', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(69500);
  });

  it('atmPutId points to new PE@69500', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(69500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S2: rollUp — existing CE at newATM (CE reused, no duplicate order)
//   Entry:  CE=[69000(atm),69500,70000,71000]  PE=[69000(atm),68000,67000]  ATM=69000
//   Action: rollUp(69500) — CE@69500 pre-exists as hedge
//   Close:  NONE
//   Reuse:  CE@69500 → new ATM CE (no new CE order)
//   Add:    PE@69500 (new ATM PE), CE@72000 (new outermost, 71000+1000)
//   Exit:   CE=[69000,69500,70000,71000,72000]  PE=[67000,68000,69000,69500]
// ─────────────────────────────────────────────────────────────────────────────

describe('S2: rollUp — existing CE at newATM (CE reused, no duplicate order)', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];
  let ce69500: OptionLeg;

  beforeEach(async () => {
    ({ s, placed, closed } = buildStrategy());
    const ce69000 = makeLeg(69000, 'CE');
    ce69500        = makeLeg(69500, 'CE');
    const ce70000  = makeLeg(70000, 'CE');
    const ce71000  = makeLeg(71000, 'CE');
    const pe69000  = makeLeg(69000, 'PE');
    const pe68000  = makeLeg(68000, 'PE');
    const pe67000  = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce69500, ce70000, ce71000], [pe69000, pe68000, pe67000]);
    await s.rollUp(69500);
  });

  it('closes ZERO legs (accumulating — nothing closed during roll)', () => {
    expect(closed.length).toBe(0);
  });

  it('does NOT place a duplicate CE@69500 (reuses existing leg)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 69500 && p.legType === 'CE')).toBe(false);
  });

  it('atmCallId is reassigned to the pre-existing CE@69500', () => {
    expect(s.state.position.atmCallId).toBe(ce69500.id);
  });

  it('places new PE@69500', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 69500 && p.legType === 'PE')).toBe(true);
  });

  it('places new outermost CE@72000 (71000 + legSpacing)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 72000 && p.legType === 'CE')).toBe(true);
  });

  it('places exactly 2 new orders (PE@69500 + CE@72000)', () => {
    expect(placed.length).toBe(2);
  });

  it('open CE strikes = [69000, 69500, 70000, 71000, 72000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([69000, 69500, 70000, 71000, 72000]);
  });

  it('open PE strikes = [67000, 68000, 69000, 69500]', () => {
    expect(openStrikes(s, 'PE')).toEqual([67000, 68000, 69000, 69500]);
  });

  it('atmPutId points to new PE@69500', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(69500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S3: rollDown — no existing PE at newATM (new PE placed)
//   Entry:  CE=[69000(atm),70000,71000]  PE=[69000(atm),68000,67000]  ATM=69000
//   Action: rollDown(68500) — no PE@68500 pre-exists
//   Close:  NONE
//   Add:    CE@68500 (new ATM CE), PE@66000 (new outermost, 67000-1000), PE@68500 (new ATM PE)
//   Exit:   CE=[68500,69000,70000,71000]  PE=[66000,67000,68000,68500,69000]
// ─────────────────────────────────────────────────────────────────────────────

describe('S3: rollDown — no existing PE at newATM', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];

  beforeEach(async () => {
    ({ s, placed, closed } = buildStrategy());
    const ce69000 = makeLeg(69000, 'CE');
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000]);
    await s.rollDown(68500);
  });

  it('closes ZERO legs (accumulating — nothing closed during roll)', () => {
    expect(closed.length).toBe(0);
  });

  it('places new CE@68500', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 68500 && p.legType === 'CE')).toBe(true);
  });

  it('places new PE@68500', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 68500 && p.legType === 'PE')).toBe(true);
  });

  it('places new outermost PE@66000 (67000 - legSpacing)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 66000 && p.legType === 'PE')).toBe(true);
  });

  it('places exactly 3 new orders (CE@68500, PE@66000, PE@68500)', () => {
    expect(placed.length).toBe(3);
  });

  it('old PE@69000 remains open (no removals)', () => {
    expect(openStrikes(s, 'PE')).toContain(69000);
  });

  it('open CE strikes = [68500, 69000, 70000, 71000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([68500, 69000, 70000, 71000]);
  });

  it('open PE strikes = [66000, 67000, 68000, 68500, 69000]', () => {
    expect(openStrikes(s, 'PE')).toEqual([66000, 67000, 68000, 68500, 69000]);
  });

  it('atmCallId points to new CE@68500', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(68500);
  });

  it('atmPutId points to new PE@68500', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(68500);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// S4: rollDown — existing PE at newATM (PE reused, no duplicate order)
//   Entry:  CE=[69000(atm),70000,71000]  PE=[69000(atm),68000,67000,66000]  ATM=69000
//   Action: rollDown(68000) — PE@68000 pre-exists as hedge
//   Close:  NONE
//   Add:    CE@68000 (new ATM CE), PE@65000 (new outermost, 66000-1000)
//   Reuse:  PE@68000 → new ATM PE (no new PE order)
//   Exit:   CE=[68000,69000,70000,71000]  PE=[65000,66000,67000,68000,69000]
// ─────────────────────────────────────────────────────────────────────────────

describe('S4: rollDown — existing PE at newATM (PE reused, no duplicate order)', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];
  let pe68000: OptionLeg;

  beforeEach(async () => {
    ({ s, placed, closed } = buildStrategy());
    const ce69000   = makeLeg(69000, 'CE');
    const ce70000   = makeLeg(70000, 'CE');
    const ce71000   = makeLeg(71000, 'CE');
    const pe69000   = makeLeg(69000, 'PE');
    const pe68000_l = makeLeg(68000, 'PE');
    pe68000 = pe68000_l;
    const pe67000   = makeLeg(67000, 'PE');
    const pe66000   = makeLeg(66000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000_l, pe67000, pe66000]);
    await s.rollDown(68000);
  });

  it('closes ZERO legs (accumulating — nothing closed during roll)', () => {
    expect(closed.length).toBe(0);
  });

  it('does NOT place a duplicate PE@68000 (reuses existing leg)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 68000 && p.legType === 'PE')).toBe(false);
  });

  it('atmPutId is reassigned to the pre-existing PE@68000', () => {
    expect(s.state.position.atmPutId).toBe(pe68000.id);
  });

  it('places new CE@68000', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 68000 && p.legType === 'CE')).toBe(true);
  });

  it('places new outermost PE@65000 (66000 - legSpacing)', () => {
    expect(placed.some((p: PlaceRecord) => p.strike === 65000 && p.legType === 'PE')).toBe(true);
  });

  it('places exactly 2 new orders (CE@68000 + PE@65000)', () => {
    expect(placed.length).toBe(2);
  });

  it('open CE strikes = [68000, 69000, 70000, 71000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([68000, 69000, 70000, 71000]);
  });

  it('open PE strikes = [65000, 66000, 67000, 68000, 69000]', () => {
    expect(openStrikes(s, 'PE')).toEqual([65000, 66000, 67000, 68000, 69000]);
  });

  it('atmCallId points to new CE@68000', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(68000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Idempotency guards
// ─────────────────────────────────────────────────────────────────────────────

describe('Idempotency guards', () => {
  it('rollUp is a no-op if PE already open at newATM', async () => {
    const { s, placed, closed } = buildStrategy();
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe70000 = makeLeg(70000, 'PE'); // triggers the guard
    const pe69000 = makeLeg(69000, 'PE');
    injectPosition(s, 70000, [ce70000, ce71000], [pe70000, pe69000]);
    await s.rollUp(70000);
    expect(closed.length).toBe(0);
    expect(placed.length).toBe(0);
  });

  it('rollDown is a no-op if CE already open at newATM', async () => {
    const { s, placed, closed } = buildStrategy();
    const ce68000 = makeLeg(68000, 'CE'); // triggers the guard
    const ce69000 = makeLeg(69000, 'CE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 68000, [ce68000, ce69000], [pe68000, pe67000]);
    await s.rollDown(68000);
    expect(closed.length).toBe(0);
    expect(placed.length).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Chained: two consecutive rollUps (position accumulates)
// ─────────────────────────────────────────────────────────────────────────────

describe('Chained: two consecutive rollUps (position accumulates)', () => {
  let s: S;

  beforeEach(async () => {
    ({ s } = buildStrategy());
    const ce69000 = makeLeg(69000, 'CE');
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000]);

    await s.rollUp(69500);               // Roll #1 — no CE@69500, places CE@69500+PE@69500+CE@72000
    s.state.atmPrice = 69500;
    s.state.position.atmPrice = 69500;

    await s.rollUp(70000);               // Roll #2 — CE@70000 exists, reuses it; adds PE@70000+CE@73000
    s.state.atmPrice = 70000;
    s.state.position.atmPrice = 70000;
  });

  it('position grows: 6 CE legs after two rolls', () => {
    expect(openStrikes(s, 'CE').length).toBe(6);
  });

  it('position grows: 5 PE legs after two rolls', () => {
    expect(openStrikes(s, 'PE').length).toBe(5);
  });

  it('open CE strikes = [69000, 69500, 70000, 71000, 72000, 73000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([69000, 69500, 70000, 71000, 72000, 73000]);
  });

  it('open PE strikes = [67000, 68000, 69000, 69500, 70000]', () => {
    expect(openStrikes(s, 'PE')).toEqual([67000, 68000, 69000, 69500, 70000]);
  });

  it('original CE@69000 is still open (no removals)', () => {
    expect(openStrikes(s, 'CE')).toContain(69000);
  });

  it('original PE@67000 is still open (no removals)', () => {
    expect(openStrikes(s, 'PE')).toContain(67000);
  });

  it('atmCallId points to CE@70000 after second roll', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(70000);
  });

  it('atmPutId points to PE@70000 after second roll', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(70000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Chained: two consecutive rollDowns (position accumulates)
// ─────────────────────────────────────────────────────────────────────────────

describe('Chained: two consecutive rollDowns (position accumulates)', () => {
  let s: S;

  beforeEach(async () => {
    ({ s } = buildStrategy());
    const ce69000 = makeLeg(69000, 'CE');
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000]);

    await s.rollDown(68500);             // Roll #1 — no PE@68500, places CE@68500+PE@66000+PE@68500
    s.state.atmPrice = 68500;
    s.state.position.atmPrice = 68500;

    await s.rollDown(68000);             // Roll #2 — PE@68000 exists, reuses it; adds CE@68000+PE@65000
    s.state.atmPrice = 68000;
    s.state.position.atmPrice = 68000;
  });

  it('position grows: 5 CE legs after two rolls', () => {
    expect(openStrikes(s, 'CE').length).toBe(5);
  });

  it('position grows: 6 PE legs after two rolls', () => {
    expect(openStrikes(s, 'PE').length).toBe(6);
  });

  it('open CE strikes = [68000, 68500, 69000, 70000, 71000]', () => {
    expect(openStrikes(s, 'CE')).toEqual([68000, 68500, 69000, 70000, 71000]);
  });

  it('open PE strikes = [65000, 66000, 67000, 68000, 68500, 69000]', () => {
    expect(openStrikes(s, 'PE')).toEqual([65000, 66000, 67000, 68000, 68500, 69000]);
  });

  it('original CE@69000 is still open (no removals)', () => {
    expect(openStrikes(s, 'CE')).toContain(69000);
  });

  it('original PE@69000 is still open (no removals)', () => {
    expect(openStrikes(s, 'PE')).toContain(69000);
  });

  it('atmCallId points to CE@68000 after second roll', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(68000);
  });

  it('atmPutId points to PE@68000 after second roll', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(68000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// calcATM rounding (uses atmRange directly — BASE_CONFIG.atmRange = 500)
// ─────────────────────────────────────────────────────────────────────────────

describe('calcATM rounding (BASE_CONFIG.atmRange = 500)', () => {
  let s: S;

  beforeEach(() => {
    ({ s } = buildStrategy()); // BASE_CONFIG: atmRange=500
  });

  const cases: [number, number][] = [
    [69000,       69000],
    [69249,       69000],
    [69250,       69500],
    [69499,       69500],
    [69500,       69500],
    [69749,       69500],
    [69750,       70000],
    [69999,       70000],
    [69249.999,   69500],  // Math.round(69249.999)=69250 = midpoint → rounds UP
    [69250.001,   69500],
  ];

  test.each(cases)('calcATM(%s) === %s', (price: number, expected: number) => {
    expect(s.calcATM(price)).toBe(expected);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Leg count grows with each roll (accumulating strategy — never shrinks)
// ─────────────────────────────────────────────────────────────────────────────

describe('Leg count grows with each roll (accumulating strategy)', () => {
  function totalOpen(s: S): number {
    return openStrikes(s, 'CE').length + openStrikes(s, 'PE').length;
  }

  async function setupAndRoll(rollFn: (s: S) => Promise<void>): Promise<{ before: number; after: number }> {
    const { s } = buildStrategy();
    const ce69000 = makeLeg(69000, 'CE');
    const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE');
    const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000]);
    const before = totalOpen(s);
    await rollFn(s);
    return { before, after: totalOpen(s) };
  }

  it('rollUp (no existing CE) adds exactly 3 legs', async () => {
    const { before, after } = await setupAndRoll((s) => s.rollUp(69500));
    expect(after - before).toBe(3);
  });

  it('rollUp (existing CE reused) adds exactly 2 legs', async () => {
    const { s } = buildStrategy();
    const ce69000 = makeLeg(69000, 'CE'); const ce69500 = makeLeg(69500, 'CE');
    const ce70000 = makeLeg(70000, 'CE'); const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE'); const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE');
    injectPosition(s, 69000, [ce69000, ce69500, ce70000, ce71000], [pe69000, pe68000, pe67000]);
    const before = totalOpen(s);
    await s.rollUp(69500);
    expect(totalOpen(s) - before).toBe(2);
  });

  it('rollDown (no existing PE) adds exactly 3 legs', async () => {
    const { before, after } = await setupAndRoll((s) => s.rollDown(68500));
    expect(after - before).toBe(3);
  });

  it('rollDown (existing PE reused) adds exactly 2 legs', async () => {
    const { s } = buildStrategy();
    const ce69000 = makeLeg(69000, 'CE'); const ce70000 = makeLeg(70000, 'CE');
    const ce71000 = makeLeg(71000, 'CE');
    const pe69000 = makeLeg(69000, 'PE'); const pe68000 = makeLeg(68000, 'PE');
    const pe67000 = makeLeg(67000, 'PE'); const pe66000 = makeLeg(66000, 'PE');
    injectPosition(s, 69000, [ce69000, ce70000, ce71000], [pe69000, pe68000, pe67000, pe66000]);
    const before = totalOpen(s);
    await s.rollDown(68000);
    expect(totalOpen(s) - before).toBe(2);
  });
});

