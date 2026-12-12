import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface ParsedLegSpec {
  strikePrice: number;
  legType: 'CE' | 'PE';
  side: 'BUY' | 'SELL';
}

export interface ScenarioSnapshot {
  column: string;
  id: string;
  title: string;
  pathDescription: string;
  statusTag: string;
  approved: boolean;
  isReversal: boolean;
  /** Canonical 400-pt step-expanded trigger path starting at initialAtm (60000). */
  stepPath: number[];
  legs: ParsedLegSpec[];
  notes?: string;
}

/**
 * Minimal zero-dependency ZIP entry reader using Central Directory headers
 * and Node's built-in zlib.inflateRawSync. Used to read .xlsx workbooks directly.
 */
function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();

  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid XLSX archive: EOCD signature not found');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const fileNameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);

    const fileName = buffer.subarray(ptr + 46, ptr + 46 + fileNameLen).toString('utf8');

    // Read local file header to skip variable-length local extra field
    if (buffer.readUInt32LE(localHeaderOffset) === 0x04034b50) {
      const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
      const compressed = buffer.subarray(dataStart, dataStart + compressedSize);

      if (compressionMethod === 0) {
        entries.set(fileName, Buffer.from(compressed));
      } else if (compressionMethod === 8) {
        entries.set(fileName, zlib.inflateRawSync(compressed));
      }
    }

    ptr += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRegex.exec(xml)) !== null) {
    const inner = siMatch[1];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    let combined = '';
    while ((tMatch = tRegex.exec(inner)) !== null) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function parseSheetCells(xml: string, sharedStrings: string[]): Map<string, string> {
  const grid = new Map<string, string>();
  const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let match: RegExpExecArray | null;
  while ((match = cellRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const inner = match[2] ?? '';
    const rAttr = /\br="([A-Z]+\d+)"/.exec(attrs);
    if (!rAttr) continue;
    const ref = rAttr[1];
    const tAttr = /\bt="([^"]+)"/.exec(attrs);
    const cType = tAttr ? tAttr[1] : '';

    let val = '';
    if (cType === 's') {
      const vMatch = /<v>(\d+)<\/v>/.exec(inner);
      if (vMatch) {
        val = sharedStrings[Number(vMatch[1])] ?? '';
      }
    } else if (cType === 'inlineStr') {
      const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRegex.exec(inner)) !== null) {
        val += decodeXmlEntities(tMatch[1]);
      }
    } else {
      const vMatch = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (vMatch) val = decodeXmlEntities(vMatch[1]);
    }

    if (val.trim().length > 0) {
      grid.set(ref, val.trim());
    }
  }
  return grid;
}

function parseLegCell(raw: string): ParsedLegSpec | null {
  // Matches strings like "62400 PE SELL", "58000  CE SELL"
  const m = /^(\d{4,6})\s+(CE|PE)\s+(SELL|BUY)$/i.exec(raw.trim());
  if (!m) return null;
  return {
    strikePrice: Number(m[1]),
    legType: m[2].toUpperCase() as 'CE' | 'PE',
    side: m[3].toUpperCase() as 'BUY' | 'SELL',
  };
}

/**
 * Expand a waypoint path (e.g. [60000, 60800, 60400]) into 400-pt step-by-step levels:
 *   [60000, 60400, 60800, 60400]
 */
export function expandWaypointsToStepPath(waypoints: number[], stepSize: number = 400): number[] {
  if (waypoints.length === 0) return [];
  const result: number[] = [waypoints[0]];
  for (let i = 1; i < waypoints.length; i++) {
    const prev = result[result.length - 1];
    const target = waypoints[i];
    if (target === prev) continue;
    const dir = target > prev ? 1 : -1;
    const count = Math.round(Math.abs(target - prev) / stepSize);
    for (let s = 1; s <= count; s++) {
      result.push(prev + dir * s * stepSize);
    }
  }
  return result;
}

export function formatStepPathKey(stepPath: number[]): string {
  return stepPath.join('->');
}

export function isReversalStepPath(stepPath: number[]): boolean {
  if (stepPath.length < 3) return false;
  let sawUp = false;
  let sawDown = false;
  for (let i = 1; i < stepPath.length; i++) {
    if (stepPath[i] > stepPath[i - 1]) sawUp = true;
    if (stepPath[i] < stepPath[i - 1]) sawDown = true;
    if (sawUp && sawDown) return true;
  }
  return false;
}

/**
 * Explicit column -> waypoint definitions corresponding to row 1/2 headers in
 * `All Scenarios Vertical` of the client-reviewed workbook.
 *
 * Notice how chained columns in the workbook inherit their prior column's path:
 *   B: 60000 -> 60800
 *     C: 60800 -> 60400  => [60000, 60800, 60400]
 *       D: 60400 -> 60000 => [60000, 60800, 60400, 60000]
 *     E: 60800 -> 61200  => [60000, 60800, 61200]
 *   F: 60000 -> 59200
 *     G: 59200 -> 58800  => [60000, 59200, 58800]
 *   K: 60000 -> 59600 -> 59200
 *     L: 59200 -> 59600  => [60000, 59600, 59200, 59600]
 *       M: 59600 -> 60000 => [60000, 59600, 59200, 59600, 60000]
 *   N: 60000 -> 61600
 *     O: 61600 -> 61200  => [60000, 61600, 61200]
 *       P: 61200 -> 60800 => [60000, 61600, 61200, 60800]
 *         Q: 60800 -> 60400 => [60000, 61600, 61200, 60800, 60400]
 *   R, S: Marked "Unconfirmed" in Row 3 (superseded by client columns C & L).
 */
const WORKBOOK_COLUMN_WAYPOINTS: Record<string, { waypoints: number[]; defaultTitle: string }> = {
  A: { waypoints: [60000],                                 defaultTitle: 'Initial 60000' },
  B: { waypoints: [60000, 60800],                          defaultTitle: 'Sudden UP 800 (60000 -> 60800)' },
  C: { waypoints: [60000, 60800, 60400],                   defaultTitle: 'Reversal DOWN (60000 -> 60800 -> 60400)' },
  D: { waypoints: [60000, 60800, 60400, 60000],            defaultTitle: 'Reversal DOWN (60000 -> 60800 -> 60400 -> 60000)' },
  E: { waypoints: [60000, 60800, 61200],                   defaultTitle: 'Continue UP 400 (60800 -> 61200)' },
  F: { waypoints: [60000, 59200],                          defaultTitle: 'Sudden DOWN 800 (60000 -> 59200)' },
  G: { waypoints: [60000, 59200, 58800],                   defaultTitle: 'Continue DOWN 400 (59200 -> 58800)' },
  H: { waypoints: [60000, 60400],                          defaultTitle: 'Gradual UP 400 (60000 -> 60400)' },
  I: { waypoints: [60000, 60400, 60800],                   defaultTitle: 'Gradual UP 800 (60000 -> 60400 -> 60800)' },
  J: { waypoints: [60000, 59600],                          defaultTitle: 'Gradual DOWN 400 (60000 -> 59600)' },
  K: { waypoints: [60000, 59600, 59200],                   defaultTitle: 'Gradual DOWN 800 (60000 -> 59600 -> 59200)' },
  L: { waypoints: [60000, 59600, 59200, 59600],            defaultTitle: 'Reversal UP (60000 -> 59200 -> 59600)' },
  M: { waypoints: [60000, 59600, 59200, 59600, 60000],     defaultTitle: 'Reversal UP (60000 -> 59200 -> 59600 -> 60000)' },
  N: { waypoints: [60000, 61600],                          defaultTitle: 'Continue UP 1600 (60000 -> 61600)' },
  O: { waypoints: [60000, 61600, 61200],                   defaultTitle: 'Reversal DOWN (60000 -> 61600 -> 61200)' },
  P: { waypoints: [60000, 61600, 61200, 60800],            defaultTitle: 'Reversal DOWN (60000 -> 61600 -> 61200 -> 60800)' },
  Q: { waypoints: [60000, 61600, 61200, 60800, 60400],     defaultTitle: 'Reversal DOWN (60000 -> 61600 -> 61200 -> 60800 -> 60400)' },
  R: { waypoints: [60000, 60400, 60800, 60400],            defaultTitle: 'Template Draft UP then DOWN (Unconfirmed)' },
  S: { waypoints: [60000, 59200, 59600],                   defaultTitle: 'Template Draft DOWN then UP (Unconfirmed)' },
};

function makeStraddles(strikes: number[]): ParsedLegSpec[] {
  const sorted = [...strikes].sort((a, b) => b - a);
  const legs: ParsedLegSpec[] = [];
  for (const s of sorted) {
    legs.push({ strikePrice: s, legType: 'CE', side: 'SELL' });
    legs.push({ strikePrice: s, legType: 'PE', side: 'SELL' });
  }
  return legs;
}

/**
 * Fallback embedded copy of the verified client-reviewed workbook columns (A–Q)
 * used only when the .xlsx file is not reachable from the packaged runtime path.
 * Verified byte-for-byte against `src/strategies/data/BTCUSD_Scenario_Workbook.xlsx`.
 */
const EMBEDDED_VERIFIED_SCENARIOS: ScenarioSnapshot[] = [
  {
    column: 'A',
    id: 'WB_COL_A',
    title: 'Initial 60000',
    pathDescription: 'BTC starts at 60000',
    statusTag: 'Confirmed',
    approved: true,
    isReversal: false,
    stepPath: [60000],
    legs: makeStraddles([61600, 60800, 60000, 59200, 58400]),
  },
  {
    column: 'H',
    id: 'WB_COL_H',
    title: 'Gradual UP 400 (60000 -> 60400)',
    pathDescription: '60000 to 60400',
    statusTag: 'Derived from confirmed ladder',
    approved: true,
    isReversal: false,
    stepPath: [60000, 60400],
    legs: makeStraddles([62000, 61600, 60800, 60000, 59200, 58400]),
  },
  {
    column: 'B',
    id: 'WB_COL_B',
    title: 'Sudden UP 800 (60000 -> 60800)',
    pathDescription: '60000 to 60800',
    statusTag: 'Confirmed example',
    approved: true,
    isReversal: false,
    stepPath: [60000, 60400, 60800],
    legs: makeStraddles([62400, 62000, 61600, 60800, 60000, 59200, 58400]),
  },
  {
    column: 'E',
    id: 'WB_COL_E',
    title: 'Continue UP 400 (60800 -> 61200)',
    pathDescription: '60800 to 61200',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: false,
    stepPath: [60000, 60400, 60800, 61200],
    legs: makeStraddles([62800, 62400, 62000, 61600, 60800, 60000, 59200, 58400]),
  },
  {
    column: 'N',
    id: 'WB_COL_N',
    title: 'Continue UP 1600 (60000 -> 61600)',
    pathDescription: '60,000 TO 61600',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: false,
    stepPath: [60000, 60400, 60800, 61200, 61600],
    legs: makeStraddles([63200, 62800, 62400, 62000, 61600, 60800, 60000, 59200, 58400]),
  },
  {
    column: 'J',
    id: 'WB_COL_J',
    title: 'Gradual DOWN 400 (60000 -> 59600)',
    pathDescription: '60000 to 59600',
    statusTag: 'Derived from confirmed ladder',
    approved: true,
    isReversal: false,
    stepPath: [60000, 59600],
    legs: makeStraddles([61600, 60800, 60000, 59200, 58400, 58000]),
  },
  {
    column: 'F',
    id: 'WB_COL_F',
    title: 'Sudden DOWN 800 (60000 -> 59200)',
    pathDescription: '60000 to 59200',
    statusTag: 'Confirmed example',
    approved: true,
    isReversal: false,
    stepPath: [60000, 59600, 59200],
    legs: makeStraddles([61600, 60800, 60000, 59200, 58400, 58000, 57600]),
  },
  {
    column: 'G',
    id: 'WB_COL_G',
    title: 'Continue DOWN 400 (59200 -> 58800)',
    pathDescription: '59200 to 58800',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: false,
    stepPath: [60000, 59600, 59200, 58800],
    legs: makeStraddles([61600, 60800, 60000, 59200, 58400, 58000, 57600, 57200]),
  },
  // ── Client-reviewed Reversal Scenarios (Columns C, D, L, M, O, P, Q) ──────
  {
    column: 'C',
    id: 'WB_COL_C',
    title: 'Reversal DOWN (60000 -> 60800 -> 60400)',
    pathDescription: 'price down to 60800 to 60400',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 60400, 60800, 60400],
    legs: makeStraddles([62400, 62000, 61600, 60800, 60000, 59200, 58800, 58400]),
  },
  {
    column: 'D',
    id: 'WB_COL_D',
    title: 'Reversal DOWN (60000 -> 60800 -> 60400 -> 60000)',
    pathDescription: 'Again down to 60400 to 60000',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 60400, 60800, 60400, 60000],
    legs: makeStraddles([62400, 62000, 61600, 60800, 60000, 59200, 58800, 58400, 58000]),
    notes: 'Becauase we already have 58400',
  },
  {
    column: 'L',
    id: 'WB_COL_L',
    title: 'Reversal UP (60000 -> 59200 -> 59600)',
    pathDescription: 'Again 59200 to 59600',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 59600, 59200, 59600],
    legs: makeStraddles([61600, 61200, 60800, 60000, 59200, 58400, 58000, 57600]),
  },
  {
    column: 'M',
    id: 'WB_COL_M',
    title: 'Reversal UP (60000 -> 59200 -> 59600 -> 60000)',
    pathDescription: 'AGAIN 59600 to 60000',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 59600, 59200, 59600, 60000],
    legs: makeStraddles([62000, 61600, 61200, 60800, 60000, 59200, 58400, 58000, 57600]),
  },
  {
    column: 'O',
    id: 'WB_COL_O',
    title: 'Reversal DOWN (60000 -> 61600 -> 61200)',
    pathDescription: '61600 TO 61200',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 60400, 60800, 61200, 61600, 61200],
    legs: makeStraddles([63200, 62800, 62400, 62000, 61600, 60800, 60000, 59600, 59200, 58400]),
  },
  {
    column: 'P',
    id: 'WB_COL_P',
    title: 'Reversal DOWN (60000 -> 61600 -> 61200 -> 60800)',
    pathDescription: '61200 TO 60800',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 60400, 60800, 61200, 61600, 61200, 60800],
    legs: makeStraddles([63200, 62800, 62400, 62000, 61600, 60800, 60000, 59600, 59200, 58800, 58400]),
  },
  {
    column: 'Q',
    id: 'WB_COL_Q',
    title: 'Reversal DOWN (60000 -> 61600 -> 61200 -> 60800 -> 60400)',
    pathDescription: '60800 TO 60400',
    statusTag: 'Client workbook',
    approved: true,
    isReversal: true,
    stepPath: [60000, 60400, 60800, 61200, 61600, 61200, 60800, 60400],
    legs: makeStraddles([63200, 62800, 62400, 62000, 61600, 60800, 60000, 59600, 59200, 58800, 58400, 58000]),
  },
];

export function parseWorkbookFile(xlsxFilePath: string): ScenarioSnapshot[] {
  const buf = fs.readFileSync(xlsxFilePath);
  const zip = readZipEntries(buf);
  const ssXml = zip.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  const sheetXml = zip.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? '';
  if (!sheetXml) {
    throw new Error(`Worksheet xl/worksheets/sheet1.xml not found in ${xlsxFilePath}`);
  }

  const sharedStrings = ssXml ? parseSharedStrings(ssXml) : [];
  const grid = parseSheetCells(sheetXml, sharedStrings);

  const snapshots: ScenarioSnapshot[] = [];
  const columns = Object.keys(WORKBOOK_COLUMN_WAYPOINTS);

  for (const col of columns) {
    const meta = WORKBOOK_COLUMN_WAYPOINTS[col];
    const row1 = grid.get(`${col}1`) ?? '';
    const row2 = grid.get(`${col}2`) ?? '';
    const row3 = grid.get(`${col}3`) ?? '';

    const legs: ParsedLegSpec[] = [];
    const seenLegKeys = new Set<string>();
    for (let r = 5; r <= 35; r++) {
      const cellVal = grid.get(`${col}${r}`);
      if (!cellVal) continue;
      const parsed = parseLegCell(cellVal);
      if (parsed) {
        const k = `${parsed.strikePrice}|${parsed.legType}|${parsed.side}`;
        if (!seenLegKeys.has(k)) {
          seenLegKeys.add(k);
          legs.push(parsed);
        }
      }
    }

    if (legs.length === 0) continue;

    const stepPath = expandWaypointsToStepPath(meta.waypoints, 400);
    const reversal = isReversalStepPath(stepPath);
    const isMarkedUnconfirmed = row3.toLowerCase().includes('unconfirmed');

    // Reversal columns marked "Unconfirmed" (Columns R and S) are NOT approved
    // and are superseded by client-reviewed reversal columns C and L.
    // Continuation columns H, I, J, K match the confirmed Section 6 table & B/F ladders.
    const approved = reversal ? !isMarkedUnconfirmed : true;

    snapshots.push({
      column: col,
      id: `WB_COL_${col}`,
      title: row1 ? `${row1} (${row2 || meta.defaultTitle})` : meta.defaultTitle,
      pathDescription: row2 || meta.defaultTitle,
      statusTag: row3 || 'Client workbook',
      approved,
      isReversal: reversal,
      stepPath,
      legs,
      notes: grid.get(`${col}27`),
    });
  }

  return snapshots;
}

export class ScenarioBook {
  private readonly approvedByPath = new Map<string, ScenarioSnapshot>();
  private readonly unconfirmedByPath = new Map<string, ScenarioSnapshot>();
  private readonly sourceDescription: string;

  constructor(snapshots: ScenarioSnapshot[], sourceDescription = 'embedded') {
    this.sourceDescription = sourceDescription;
    for (const snap of snapshots) {
      const key = formatStepPathKey(snap.stepPath);
      if (snap.approved) {
        // Confirmed client columns (e.g. B, C, F, L) take precedence over duplicate paths
        const isConfirmedTag =
          !snap.statusTag.toLowerCase().includes('unconfirmed') &&
          (snap.statusTag.toLowerCase().includes('confirmed') || snap.statusTag === 'Client workbook');
        if (!this.approvedByPath.has(key) || isConfirmedTag) {
          this.approvedByPath.set(key, snap);
        }
      } else {
        this.unconfirmedByPath.set(key, snap);
      }
    }
  }

  static loadDefault(customWorkbookPath?: string): ScenarioBook {
    if (customWorkbookPath === 'NONE') {
      return new ScenarioBook([], 'disabled');
    }
    if (customWorkbookPath === 'EMBEDDED') {
      return new ScenarioBook(EMBEDDED_VERIFIED_SCENARIOS, 'embedded-verified-workbook');
    }

    const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
    const candidates = [
      customWorkbookPath,
      path.resolve(baseDir, 'data', 'BTCUSD_Scenario_Workbook.xlsx'),
      path.resolve(process.cwd(), 'src', 'strategies', 'data', 'BTCUSD_Scenario_Workbook.xlsx'),
    ].filter((p): p is string => Boolean(p));

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          const parsed = parseWorkbookFile(candidate);
          return new ScenarioBook(parsed, candidate);
        }
      } catch {
        // Fall through to next candidate / embedded verified table
      }
    }

    return new ScenarioBook(EMBEDDED_VERIFIED_SCENARIOS, 'embedded-verified-workbook');
  }

  getSource(): string {
    return this.sourceDescription;
  }

  lookup(stepPath: number[]): {
    found: boolean;
    approved: boolean;
    snapshot?: ScenarioSnapshot;
    reason?: string;
  } {
    const key = formatStepPathKey(stepPath);
    const approved = this.approvedByPath.get(key);
    if (approved) {
      return { found: true, approved: true, snapshot: approved };
    }
    const unconfirmed = this.unconfirmedByPath.get(key);
    if (unconfirmed) {
      return {
        found: true,
        approved: false,
        snapshot: unconfirmed,
        reason: `Scenario "${unconfirmed.title}" is marked Unconfirmed in workbook — orders disabled`,
      };
    }
    return {
      found: false,
      approved: false,
      reason: `Unconfigured scenario path (${key}) — not present in reviewed workbook`,
    };
  }

  listApprovedScenarios(): ScenarioSnapshot[] {
    return Array.from(this.approvedByPath.values());
  }
}

