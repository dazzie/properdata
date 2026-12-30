/**
 * Planning applications from the National Planning Application Database.
 *
 * Source: Department of Housing ArcGIS feature service (CC BY 4.0). Covers every
 * council, so no per-council ePlanning scraping is needed.
 *
 * Applicant names and addresses are in the feed but are never requested: nothing
 * here uses them, and they are personal data.
 */

export const PLANNING_SOURCE = 'planning_apps';
export const PLANNING_ATTRIBUTION =
  'Planning data: National Planning Application Database, Department of Housing, CC BY 4.0';

const PLANNING_QUERY_URL =
  'https://services.arcgis.com/NzlPQPKn5QF9v2US/arcgis/rest/services/IrishPlanningApplications/FeatureServer/0/query';
const PAGE_SIZE = 1000;
const MAX_PAGES = 50;

const OUT_FIELDS = [
  'OBJECTID',
  'PlanningAuthority',
  'ApplicationNumber',
  'DevelopmentDescription',
  'DevelopmentAddress',
  'DevelopmentPostcode',
  'ApplicationStatus',
  'ApplicationType',
  'Decision',
  'NumResidentialUnits',
  'FloorArea',
  'ReceivedDate',
  'WithdrawnDate',
  'DecisionDate',
  'GrantDate',
  'AppealStatus',
  'AppealDecision',
  'LinkAppDetails',
];

export type PlanningDecision = 'granted' | 'refused' | 'withdrawn' | 'pending' | 'invalid';

export interface PlanningRow {
  sourceCouncil: string;
  referenceNumber: string;
  receivedDate: string | null;
  decisionDate: string | null;
  decision: PlanningDecision;
  description: string | null;
  addressRaw: string | null;
  location: { lng: number; lat: number } | null;
  residentialUnits: number | null;
  developmentType: string | null;
  sourceUrl: string | null;
  rawData: Record<string, unknown>;
}

interface Feature {
  attributes: Record<string, unknown>;
  geometry?: { x?: unknown; y?: unknown };
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean === '' || clean.toUpperCase() === 'N/A' ? null : clean;
}

function epochDate(value: unknown): string | null {
  return typeof value === 'number' ? new Date(value).toISOString().slice(0, 10) : null;
}

export function classifyDecision(attributes: Record<string, unknown>): PlanningDecision {
  const status = (text(attributes.ApplicationStatus) ?? '').toUpperCase();
  const decision = (text(attributes.Decision) ?? '').toUpperCase();
  if (attributes.WithdrawnDate || /WITHDRAWN/.test(`${status} ${decision}`)) return 'withdrawn';
  if (/INVALID|INCOMPLETE/.test(`${status} ${decision}`)) return 'invalid';
  if (/REFUS/.test(decision)) return 'refused';
  if (/CONDITIONAL|GRANT/.test(decision)) return 'granted';
  return 'pending';
}

export function parsePlanningFeature({ attributes, geometry }: Feature): PlanningRow | null {
  const sourceCouncil = text(attributes.PlanningAuthority);
  const referenceNumber = text(attributes.ApplicationNumber);
  if (!sourceCouncil || !referenceNumber) return null;

  const { x, y } = geometry ?? {};
  const inIreland =
    typeof x === 'number' && typeof y === 'number' && x > -11 && x < -5 && y > 51 && y < 56;
  const units = attributes.NumResidentialUnits;

  return {
    sourceCouncil,
    referenceNumber,
    receivedDate: epochDate(attributes.ReceivedDate),
    decisionDate: epochDate(attributes.DecisionDate),
    decision: classifyDecision(attributes),
    description: text(attributes.DevelopmentDescription),
    addressRaw: text(attributes.DevelopmentAddress),
    location: inIreland ? { lng: x, lat: y } : null,
    residentialUnits: typeof units === 'number' ? Math.round(units) : null,
    developmentType: text(attributes.ApplicationType)?.slice(0, 100) ?? null,
    sourceUrl: text(attributes.LinkAppDetails),
    rawData: Object.fromEntries(OUT_FIELDS.map((key) => [key, attributes[key] ?? null])),
  };
}

export async function fetchPlanningApplications(
  council: string,
  receivedSince: string,
): Promise<PlanningRow[]> {
  const rows = new Map<string, PlanningRow>();

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      where: `PlanningAuthority='${council.replace(/'/g, "''")}' AND ReceivedDate>=DATE '${receivedSince}'`,
      outFields: OUT_FIELDS.join(','),
      orderByFields: 'OBJECTID',
      resultOffset: String(page * PAGE_SIZE),
      resultRecordCount: String(PAGE_SIZE),
      outSR: '4326',
      f: 'json',
    });
    const response = await fetch(`${PLANNING_QUERY_URL}?${params}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Planning service returned ${response.status}`);

    const body = (await response.json()) as {
      error?: { message?: string };
      features?: Feature[];
      exceededTransferLimit?: boolean;
    };
    // ArcGIS reports query errors in the body with HTTP 200.
    if (body.error || !body.features) {
      throw new Error(`Planning query failed: ${body.error?.message ?? 'no features returned'}`);
    }

    for (const feature of body.features) {
      const row = parsePlanningFeature(feature);
      if (row) rows.set(row.referenceNumber, row);
    }
    if (!body.exceededTransferLimit) return [...rows.values()];
  }
  throw new Error(`Planning query exceeded ${MAX_PAGES} pages`);
}

export async function ingestPlanning(opts: {
  receivedSince: string;
  council?: string;
}): Promise<{ council: string; fetched: number }> {
  const council = opts.council ?? 'Westmeath County Council';
  const rows = await fetchPlanningApplications(council, opts.receivedSince);

  const { db, planningApps, sql } = await import('@properdata/db');
  const WRITE_BATCH = 250;

  for (let i = 0; i < rows.length; i += WRITE_BATCH) {
    await db
      .insert(planningApps)
      .values(rows.slice(i, i + WRITE_BATCH))
      .onConflictDoUpdate({
        target: [planningApps.sourceCouncil, planningApps.referenceNumber],
        set: {
          receivedDate: sql`excluded.received_date`,
          decisionDate: sql`excluded.decision_date`,
          decision: sql`excluded.decision`,
          description: sql`excluded.description`,
          addressRaw: sql`excluded.address_raw`,
          location: sql`excluded.location`,
          residentialUnits: sql`excluded.residential_units`,
          developmentType: sql`excluded.development_type`,
          sourceUrl: sql`excluded.source_url`,
          rawData: sql`excluded.raw_data`,
          updatedAt: sql`now()`,
        },
      });
  }
  return { council, fetched: rows.length };
}
