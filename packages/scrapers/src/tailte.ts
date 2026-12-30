/**
 * Tailte Éireann commercial valuations.
 *
 * Source: https://opendata.tailte.ie/api/Property/GetProperties (CC BY 4.0).
 * The API returns current state only and publishes no changelog, so history is
 * whatever we snapshot.
 *
 * Quirks seen in the live Westmeath response (Dec 2026):
 *   - Uses is a comma-separated string with "-" placeholders in any position
 *   - Eircode may be null, "NA", "NM" or padded with spaces
 *   - pubs and hotels have a total Valuation but an empty ValuationReport
 *   - Central Valuation List entries (network utilities) have no coordinates
 */

import proj4 from 'proj4';
import {
  runSnapshot,
  type DetectedChange,
  type RegisterRecord,
  type SnapshotLimits,
  type SnapshotResult,
} from './register';

export const TAILTE_SOURCE = 'tailte_valuations';
export const TAILTE_ATTRIBUTION = 'Commercial valuations © Tailte Éireann, CC BY 4.0';

const TAILTE_API = 'https://opendata.tailte.ie/api/Property/GetProperties';

// EPSG:2157 — Irish Transverse Mercator
const ITM =
  '+proj=tmerc +lat_0=53.5 +lon_0=-8 +k=0.99982 +x_0=600000 +y_0=750000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';

export const TAILTE_LIMITS: SnapshotLimits = {
  minRows: 500,
  maxDropShare: 0.1,
  maxHighChangeShare: 0.1,
  alwaysAllow: 25,
};

export interface TailteFloor {
  level: string;
  use: string;
  area: number;
  nav: number;
  navPerM2: number;
}

export interface TailteData {
  category: string | null;
  uses: string[];
  valuation: number | null;
  valuationDate: string | null;
  publicationDate: string | null;
  floorArea: number | null;
  carParks: number | null;
  additionalItems: number | null;
  floors: TailteFloor[];
}

const EXPECTED_KEYS = [
  'PropertyNumber',
  'Category',
  'Uses',
  'Valuation',
  'ValuationDate',
  'PublicationDate',
  'ValuationReport',
  'Eircode',
  'Address1',
  'Xitm',
  'Yitm',
];

type Raw = Record<string, unknown>;

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.replace(/\s+/g, ' ').trim() || null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

function isoDate(value: unknown): string | null {
  const match = text(value)?.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

export function normaliseEircode(value: unknown): string | null {
  const compact = text(value)?.toUpperCase().replace(/\s/g, '') ?? '';
  return /^[A-Z]\d[\dW][0-9A-Z]{4}$/.test(compact)
    ? `${compact.slice(0, 3)} ${compact.slice(3)}`
    : null;
}

export function parseUses(value: unknown): string[] {
  const parts = (text(value) ?? '')
    .split(',')
    .map((use) => use.trim().toUpperCase())
    .filter((use) => use !== '' && use !== '-');
  return [...new Set(parts)].sort();
}

export function parseTailteRecords(payload: unknown): RegisterRecord<TailteData>[] {
  if (!Array.isArray(payload)) throw new Error('Tailte response is not an array');
  const rows = payload as Raw[];

  // A renamed field would otherwise look like every property changing at once.
  const absent = EXPECTED_KEYS.filter((key) => !rows.some((row) => key in row));
  if (rows.length > 0 && absent.length > 0) {
    throw new Error(`Tailte response is missing expected fields: ${absent.join(', ')}`);
  }

  return rows.flatMap((row) => {
    if (typeof row.PropertyNumber !== 'number') return [];

    const floors = (Array.isArray(row.ValuationReport) ? (row.ValuationReport as Raw[]) : [])
      .map((floor) => ({
        level: text(floor.Level) ?? '',
        use: text(floor.FloorUse) ?? '',
        area: num(floor.Area) ?? 0,
        nav: num(floor.Nav) ?? 0,
        navPerM2: num(floor.NavPerM2) ?? 0,
      }))
      .sort((a, b) => {
        const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
        return x < y ? -1 : x > y ? 1 : 0;
      });

    const x = num(row.Xitm);
    const y = num(row.Yitm);
    const [lng, lat] = x && y ? proj4(ITM, 'EPSG:4326', [x, y]) : [null, null];

    const address = [row.Address1, row.Address2, row.Address3, row.Address4, row.Address5]
      .map(text)
      .filter((line) => line !== null)
      .map((line) => line.replace(/,+$/, ''))
      .join(', ');

    return [
      {
        entityKey: String(row.PropertyNumber),
        address: address || null,
        eircode: normaliseEircode(row.Eircode),
        lng: lng == null ? null : Number(lng.toFixed(6)),
        lat: lat == null ? null : Number(lat.toFixed(6)),
        data: {
          category: text(row.Category)?.toUpperCase() ?? null,
          uses: parseUses(row.Uses),
          valuation: num(row.Valuation),
          valuationDate: isoDate(row.ValuationDate),
          publicationDate: isoDate(row.PublicationDate),
          floorArea: floors.length > 0 ? num(floors.reduce((sum, f) => sum + f.area, 0)) : null,
          carParks: num(row.CarPark),
          additionalItems: num(row.AdditionalItems),
          floors,
        },
      },
    ];
  });
}

function relativeChange(before: number | null, after: number | null): number {
  if (before === after) return 0;
  if (!before || after === null) return 1;
  return Math.abs(after - before) / Math.abs(before);
}

export function describeValuation(record: RegisterRecord<TailteData>): Record<string, unknown> {
  const { category, uses, valuation, publicationDate } = record.data;
  return { category, uses, valuation, publicationDate };
}

export function detectValuationChanges(
  before: RegisterRecord<TailteData>,
  after: RegisterRecord<TailteData>,
): DetectedChange[] {
  const [a, b] = [before.data, after.data];
  const changes: DetectedChange[] = [];
  const add = (
    changeType: string,
    significance: DetectedChange['significance'],
    key?: 'floorArea',
  ) =>
    changes.push({
      changeType,
      significance,
      before: { ...describeValuation(before), ...(key && { [key]: a[key] }) },
      after: { ...describeValuation(after), ...(key && { [key]: b[key] }) },
    });

  if (a.uses.join('|') !== b.uses.join('|') || a.category !== b.category)
    add('use_changed', 'high');

  if (a.valuationDate !== b.valuationDate) {
    // County-wide revaluation: every value moves, so it says nothing about this property.
    add('revalued', 'low');
  } else if (a.valuation !== b.valuation) {
    add('valuation_changed', relativeChange(a.valuation, b.valuation) >= 0.1 ? 'medium' : 'low');
  }

  if (relativeChange(a.floorArea, b.floorArea) >= 0.05)
    add('floor_area_changed', 'medium', 'floorArea');

  if (changes.length === 0) add('record_corrected', 'low');
  return changes;
}

export async function fetchTailteRecords(
  localAuthority: string,
): Promise<RegisterRecord<TailteData>[]> {
  const params = new URLSearchParams({
    Fields: '*',
    LocalAuthority: localAuthority,
    Format: 'json',
    Download: 'false',
  });
  const response = await fetch(`${TAILTE_API}?${params.toString().replace(/\+/g, '%20')}`, {
    headers: { 'User-Agent': 'ProperData/1.0 (valuation snapshot)' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Tailte API returned ${response.status}`);
  return parseTailteRecords(await response.json());
}

export async function snapshotTailte(opts: {
  snapshotDate: string;
  localAuthority?: string;
  force?: boolean;
}): Promise<SnapshotResult> {
  const localAuthority = opts.localAuthority ?? 'WESTMEATH COUNTY COUNCIL';
  return runSnapshot({
    source: TAILTE_SOURCE,
    scope: localAuthority,
    incoming: await fetchTailteRecords(localAuthority),
    snapshotDate: opts.snapshotDate,
    limits: TAILTE_LIMITS,
    detect: detectValuationChanges,
    describe: describeValuation,
    force: opts.force,
  });
}
