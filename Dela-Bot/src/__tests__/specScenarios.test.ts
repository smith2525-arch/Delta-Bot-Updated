/**
 * Spec scenario tests -- confirms the exact rolling behavior for the
 * accumulating strangle strategy:
 *
 *   legSpacing = 1000  ->  legs are 1000 pts apart
 *   atmRange = 1000    ->  roll fires when price reaches the next hedge strike
 *   numLegsPerSide = 3 ->  ATM + 3 hedges = 4 legs per side, 8 total
 *
 * Legs are NEVER closed during a roll -- position only grows.
 *
 * Initial structure (ATM = 78000):
 *   CE: 78000  79000  80000  81000
 *   PE: 75000  76000  77000  78000
 *
 * Roll UP 78000 -> 79000  (CE@79000 pre-exists as hedge; reused)
 *   close: nothing
 *   reuse: CE@79000  (becomes new ATM CE)
 *   add:   PE@79000  (new ATM PE)  +  CE@82000  (new outermost CE)
 *   final CE: 78000 79000 80000 81000 82000
 *   final PE: 75000 76000 77000 78000 79000
 *
 * Roll DOWN 78000 -> 77000  (PE@77000 pre-exists as hedge; reused)
 *   close: nothing
 *   reuse: PE@77000  (becomes new ATM PE)
 *   add:   CE@77000  (new ATM CE)  +  PE@74000  (new outermost PE)
 *   final CE: 77000 78000 79000 80000 81000
 *   final PE: 74000 75000 76000 77000 78000
 */

import { RollingATMStrategy } from '@strategies/rollingATM';
import type { StrategyConfig, OptionLeg } from '../types/strategy';

type S = any;

// â”€â”€â”€ Spec config â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const SPEC_CONFIG: StrategyConfig = {
  apiKey:          'test-key',
  apiSecret:       'test-secret',
  symbol:          'BTCUSD',
  numLegsPerSide:  3,     // ATM + 3 hedges = 4 legs per side, 8 total
  legSpacing:      1000,
  atmRange:        1000,  // roll trigger = leg spacing (fires when price reaches next hedge)
  quantity:        1,
  maxOrderRetries: 1,
  orderTimeout:    5000,
  wsUrl:           'wss://test',
  restUrl:         'https://test',
};

// â”€â”€â”€ Record types â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

interface PlaceRecord { strike: number; legType: 'CE' | 'PE' }
interface CloseRecord { strike: number; legType: 'CE' | 'PE' }

// â”€â”€â”€ Helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

let _id = 0;
function leg(strike: number, legType: 'CE' | 'PE'): OptionLeg {
  return {
    id: `leg_${++_id}`,
    legType,
    strikePrice: strike,
    quantity: 1,
    contractValue: 1,
    side: 'SELL',
    status: 'PLACED',
  };
}

function build(): { s: S; placed: PlaceRecord[]; closed: CloseRecord[] } {
  const s = new RollingATMStrategy(SPEC_CONFIG) as S;
  const placed: PlaceRecord[] = [];
  const closed: CloseRecord[] = [];

  s.closeLeg = async (l: OptionLeg): Promise<void> => {
    closed.push({ strike: l.strikePrice, legType: l.legType });
    l.status = 'CLOSED';
  };

  s.placeOptionOrder = async (
    strike: number,
    legType: 'CE' | 'PE',
    side: 'BUY' | 'SELL',
    _label: string,
  ): Promise<OptionLeg> => {
    placed.push({ strike, legType });
    const l = leg(strike, legType);
    l.side = side;
    return l;
  };

  return { s, placed, closed };
}

/**
 * Inject a pre-built position.
 * ceLegs[0] = ATM CE (atmCallId), peLegs[0] = ATM PE (atmPutId).
 */
function inject(s: S, atm: number, ce: OptionLeg[], pe: OptionLeg[]) {
  s.state.position = {
    atmCallId:   ce[0].id,
    atmPutId:    pe[0].id,
    ceLegs:      [...ce],
    peLegs:      [...pe],
    atmPrice:    atm,
    numLegsSide: SPEC_CONFIG.numLegsPerSide,
    legSpacing:  SPEC_CONFIG.legSpacing,
  };
  s.state.atmPrice = atm;
  s.state.isActive = true;
}

function openStrikes(s: S, side: 'CE' | 'PE'): number[] {
  const pos = s.state.position;
  const legs: OptionLeg[] = side === 'CE' ? pos.ceLegs : pos.peLegs;
  return legs
    .filter((l: OptionLeg) => l.status !== 'CLOSED')
    .map((l: OptionLeg) => l.strikePrice)
    .sort((a: number, b: number) => a - b);
}

// =============================================================================
// calcATM -- roll grid with atmRange=1000
// =============================================================================

describe('calcATM -- atmRange=1000 (roll grid: 77000,78000,79000,...)', () => {
  let s: S;
  beforeEach(() => { ({ s } = build()); });

  const cases: [number, number][] = [
    [78000,   78000],  // exact grid point
    [78001,   78000],  // just above
    [78499,   78000],  // below midpoint -> stays at 78000
    [78500,   79000],  // midpoint -> rounds UP (JS Math.round behaviour)
    [78999,   79000],  // below next grid
    [79000,   79000],  // exact grid point
    [77501,   78000],  // above lower midpoint -> 78000
    [77500,   78000],  // lower midpoint -> rounds UP to 78000
    [77499,   77000],  // just below lower midpoint -> 77000
  ];

  test.each(cases)('calcATM(%s) === %s', (price: number, expected: number) => {
    expect(s.calcATM(price)).toBe(expected);
  });
});

// =============================================================================
// Roll UP: 78000 -> 79000
// CE@79000 pre-exists as hedge -- reused as new ATM CE
// No legs closed (accumulating strategy)
// =============================================================================

describe('Roll UP: 78000 -> 79000 (CE@79000 pre-exists as hedge; reused)', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];
  let ce79000: OptionLeg;

  beforeEach(async () => {
    ({ s, placed, closed } = build());
    ce79000 = leg(79000, 'CE');
    inject(s, 78000,
      [leg(78000, 'CE'), ce79000, leg(80000, 'CE'), leg(81000, 'CE')],
      [leg(78000, 'PE'), leg(77000, 'PE'), leg(76000, 'PE'), leg(75000, 'PE')],
    );
    await s.rollUp(79000);
  });

  it('closes ZERO legs (accumulating -- nothing closed during roll)', () => expect(closed.length).toBe(0));
  it('does NOT place a new CE@79000 (reuses existing hedge)',          () => expect(placed.some(p => p.strike === 79000 && p.legType === 'CE')).toBe(false));
  it('atmCallId reassigned to pre-existing CE@79000',                  () => expect(s.state.position.atmCallId).toBe(ce79000.id));
  it('adds PE@79000 (new ATM PE)',                                      () => expect(placed.some(p => p.strike === 79000 && p.legType === 'PE')).toBe(true));
  it('adds CE@82000 (new outermost CE, 81000 + legSpacing)',           () => expect(placed.some(p => p.strike === 82000 && p.legType === 'CE')).toBe(true));
  it('places exactly 2 new orders (PE@79000 + CE@82000)',              () => expect(placed.length).toBe(2));
  it('old CE@78000 remains open (no removals)',                         () => expect(openStrikes(s, 'CE')).toContain(78000));
  it('old PE@78000 remains open (no removals)',                         () => expect(openStrikes(s, 'PE')).toContain(78000));
  it('final CE = [78000, 79000, 80000, 81000, 82000]',                 () => expect(openStrikes(s, 'CE')).toEqual([78000, 79000, 80000, 81000, 82000]));
  it('final PE = [75000, 76000, 77000, 78000, 79000]',                 () => expect(openStrikes(s, 'PE')).toEqual([75000, 76000, 77000, 78000, 79000]));
  it('atmPutId points to new PE@79000', () => {
    const pos = s.state.position;
    const atm = pos.peLegs.find((l: OptionLeg) => l.id === pos.atmPutId);
    expect(atm?.strikePrice).toBe(79000);
  });
});

// =============================================================================
// Roll DOWN: 78000 -> 77000
// PE@77000 pre-exists as hedge -- reused as new ATM PE
// No legs closed (accumulating strategy)
// =============================================================================

describe('Roll DOWN: 78000 -> 77000 (PE@77000 pre-exists as hedge; reused)', () => {
  let s: S;
  let placed: PlaceRecord[];
  let closed: CloseRecord[];
  let pe77000: OptionLeg;

  beforeEach(async () => {
    ({ s, placed, closed } = build());
    pe77000 = leg(77000, 'PE');
    inject(s, 78000,
      [leg(78000, 'CE'), leg(79000, 'CE'), leg(80000, 'CE'), leg(81000, 'CE')],
      [leg(78000, 'PE'), pe77000, leg(76000, 'PE'), leg(75000, 'PE')],
    );
    await s.rollDown(77000);
  });

  it('closes ZERO legs (accumulating -- nothing closed during roll)', () => expect(closed.length).toBe(0));
  it('does NOT place a new PE@77000 (reuses existing hedge)',          () => expect(placed.some(p => p.strike === 77000 && p.legType === 'PE')).toBe(false));
  it('atmPutId reassigned to pre-existing PE@77000',                   () => expect(s.state.position.atmPutId).toBe(pe77000.id));
  it('adds CE@77000 (new ATM CE)',                                      () => expect(placed.some(p => p.strike === 77000 && p.legType === 'CE')).toBe(true));
  it('adds PE@74000 (new outermost PE, 75000 - legSpacing)',           () => expect(placed.some(p => p.strike === 74000 && p.legType === 'PE')).toBe(true));
  it('places exactly 2 new orders (CE@77000 + PE@74000)',              () => expect(placed.length).toBe(2));
  it('old CE@78000 remains open (no removals)',                         () => expect(openStrikes(s, 'CE')).toContain(78000));
  it('old PE@78000 remains open (no removals)',                         () => expect(openStrikes(s, 'PE')).toContain(78000));
  it('final CE = [77000, 78000, 79000, 80000, 81000]',                 () => expect(openStrikes(s, 'CE')).toEqual([77000, 78000, 79000, 80000, 81000]));
  it('final PE = [74000, 75000, 76000, 77000, 78000]',                 () => expect(openStrikes(s, 'PE')).toEqual([74000, 75000, 76000, 77000, 78000]));
  it('atmCallId points to new CE@77000', () => {
    const pos = s.state.position;
    const atm = pos.ceLegs.find((l: OptionLeg) => l.id === pos.atmCallId);
    expect(atm?.strikePrice).toBe(77000);
  });
});

// =============================================================================
// Chained UP: 78000 -> 79000 -> 80000
// Position accumulates -- no legs ever closed
// =============================================================================

describe('Chained UP: 78000 -> 79000 -> 80000 (position accumulates)', () => {
  let s: S;

  beforeEach(async () => {
    ({ s } = build());
    inject(s, 78000,
      [leg(78000, 'CE'), leg(79000, 'CE'), leg(80000, 'CE'), leg(81000, 'CE')],
      [leg(78000, 'PE'), leg(77000, 'PE'), leg(76000, 'PE'), leg(75000, 'PE')],
    );
    await s.rollUp(79000);   // CE@79000 reused, add PE@79000 + CE@82000
    await s.rollUp(80000);   // CE@80000 reused, add PE@80000 + CE@83000
  });

  it('final CE = [78000, 79000, 80000, 81000, 82000, 83000]', () => expect(openStrikes(s, 'CE')).toEqual([78000, 79000, 80000, 81000, 82000, 83000]));
  it('final PE = [75000, 76000, 77000, 78000, 79000, 80000]', () => expect(openStrikes(s, 'PE')).toEqual([75000, 76000, 77000, 78000, 79000, 80000]));
  it('6 CE open (grew from 4)',                                () => expect(openStrikes(s, 'CE').length).toBe(6));
  it('6 PE open (grew from 4)',                                () => expect(openStrikes(s, 'PE').length).toBe(6));
  it('original CE@78000 still open',                           () => expect(openStrikes(s, 'CE')).toContain(78000));
  it('original PE@75000 still open',                           () => expect(openStrikes(s, 'PE')).toContain(75000));
});

// =============================================================================
// Chained DOWN: 78000 -> 77000 -> 76000
// Position accumulates -- no legs ever closed
// =============================================================================

describe('Chained DOWN: 78000 -> 77000 -> 76000 (position accumulates)', () => {
  let s: S;

  beforeEach(async () => {
    ({ s } = build());
    inject(s, 78000,
      [leg(78000, 'CE'), leg(79000, 'CE'), leg(80000, 'CE'), leg(81000, 'CE')],
      [leg(78000, 'PE'), leg(77000, 'PE'), leg(76000, 'PE'), leg(75000, 'PE')],
    );
    await s.rollDown(77000);   // PE@77000 reused, add CE@77000 + PE@74000
    await s.rollDown(76000);   // PE@76000 reused, add CE@76000 + PE@73000
  });

  it('final CE = [76000, 77000, 78000, 79000, 80000, 81000]', () => expect(openStrikes(s, 'CE')).toEqual([76000, 77000, 78000, 79000, 80000, 81000]));
  it('final PE = [73000, 74000, 75000, 76000, 77000, 78000]', () => expect(openStrikes(s, 'PE')).toEqual([73000, 74000, 75000, 76000, 77000, 78000]));
  it('6 CE open (grew from 4)',                                () => expect(openStrikes(s, 'CE').length).toBe(6));
  it('6 PE open (grew from 4)',                                () => expect(openStrikes(s, 'PE').length).toBe(6));
  it('original CE@78000 still open',                           () => expect(openStrikes(s, 'CE')).toContain(78000));
  it('original PE@78000 still open',                           () => expect(openStrikes(s, 'PE')).toContain(78000));
});

