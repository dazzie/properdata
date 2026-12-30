import 'server-only';

import { db } from '../client';
import { sql } from 'drizzle-orm';

export type MatchConfidence = 'high' | 'medium' | 'possible';

export interface UseSignal {
  /** planned: change of use applied for. outdated: granted 6+ months ago, valuation not revised. */
  kind: 'planned' | 'outdated';
  confidence: MatchConfidence;
  referenceNumber: string;
  description: string;
  planningAddress: string;
  decision: string;
  decisionDate: string | null;
  sourceUrl: string | null;
  propertyNumber: string;
  valuationAddress: string;
  recordedUses: string[];
  distanceMeters: number | null;
}

const GENERIC_WORDS = new Set([
  'CO',
  'COUNTY',
  'WESTMEATH',
  'MULLINGAR',
  'ATHLONE',
  'MOATE',
  'KILBEGGAN',
  'KINNEGAD',
  'CASTLEPOLLARD',
  'STREET',
  'ST',
  'ROAD',
  'RD',
  'THE',
  'UNIT',
  'NO',
  'AT',
  'OF',
  'AND',
  'GROUND',
  'FLOOR',
  'FIRST',
  'IRELAND',
]);

function addressTokens(address: string): Set<string> {
  const words = address
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .split(' ');
  return new Set(words.filter((w) => w !== '' && !GENERIC_WORDS.has(w)));
}

export function isChangeOfUse(description: string): boolean {
  if (/\bchanges? of use\b/i.test(description)) return true;
  return /\bconver(t|ting|sion)\b/i.test(description) && !/\b(attic|garage)\b/i.test(description);
}

/**
 * How sure we are that a planning application is about a given commercial
 * property. Planning points are often approximate, so in a town centre distance
 * alone only ever makes a "possible" match.
 */
export function matchConfidence(opts: {
  planningText: string;
  planningAddress: string;
  valuationAddress: string;
  eircode: string | null;
  distanceMeters: number | null;
}): MatchConfidence | null {
  const { planningText, planningAddress, valuationAddress, eircode, distanceMeters } = opts;
  if (eircode) {
    const compact = planningText.toUpperCase().replace(/\s/g, '');
    if (compact.includes(eircode.replace(/\s/g, ''))) return 'high';
  }
  if (distanceMeters === null) return null;

  const planning = addressTokens(planningAddress);
  const shared = [...addressTokens(valuationAddress)].filter((token) => planning.has(token));
  const sharesNumber = shared.some((token) => /^\d/.test(token));
  const sharesName = shared.some((token) => !/^\d/.test(token));
  if (distanceMeters <= 60 && sharesNumber && sharesName) return 'medium';
  return distanceMeters <= 15 ? 'possible' : null;
}

const RANK: Record<MatchConfidence, number> = { high: 0, medium: 1, possible: 2 };

/** Change-of-use applications matched to current commercial valuation records. */
export async function findUseSignals(opts: {
  since: Date;
  until: Date;
  council: string;
  localAuthority: string;
}): Promise<UseSignal[]> {
  const since = opts.since.toISOString();
  const until = opts.until.toISOString();

  const result = await db.execute<{
    kind: UseSignal['kind'];
    reference_number: string;
    description: string;
    planning_address: string;
    decision: string;
    decision_date: string | null;
    source_url: string | null;
    entity_key: string;
    valuation_address: string;
    eircode: string | null;
    uses: string[];
    distance: number | null;
  }>(sql`
    WITH apps AS (
      SELECT
        CASE
          WHEN decision = 'granted'
            AND decision_date + 180 > ${since}::timestamptz::date
            AND decision_date + 180 <= ${until}::timestamptz::date
          THEN 'outdated'
          ELSE 'planned'
        END AS kind,
        reference_number, description, COALESCE(address_raw, '') AS planning_address,
        decision, decision_date, source_url, location
      FROM planning_apps
      WHERE source_council = ${opts.council}
        AND description ~* 'change[s]? of use|conver(t|sion)'
        AND (
          (
            decision IN ('pending', 'granted')
            AND created_at > ${since}::timestamptz AND created_at <= ${until}::timestamptz
            AND received_date >= ${until}::timestamptz::date - 60
          ) OR (
            decision = 'granted'
            AND decision_date + 180 > ${since}::timestamptz::date
            AND decision_date + 180 <= ${until}::timestamptz::date
          )
        )
    )
    SELECT
      a.kind, a.reference_number, a.description, a.planning_address, a.decision::text AS decision,
      a.decision_date::text AS decision_date, a.source_url,
      r.entity_key, COALESCE(r.address, '') AS valuation_address, r.eircode,
      r.data->'uses' AS uses,
      ST_Distance(
        a.location::geography, ST_SetSRID(ST_MakePoint(r.lng, r.lat), 4326)::geography
      ) AS distance
    FROM apps a
    JOIN register_records r
      ON r.source = 'tailte_valuations'
      AND r.scope = ${opts.localAuthority}
      AND r.valid_to IS NULL
      AND (
        ST_DWithin(
          a.location::geography, ST_SetSRID(ST_MakePoint(r.lng, r.lat), 4326)::geography, 60
        )
        OR (
          r.eircode IS NOT NULL
          AND POSITION(
            REPLACE(r.eircode, ' ', '')
            IN UPPER(REGEXP_REPLACE(a.planning_address || a.description, '\\s', '', 'g'))
          ) > 0
        )
      )
    -- Revised since the grant means the register has already caught up.
    WHERE a.kind = 'planned'
      OR (r.data->>'publicationDate')::date < a.decision_date
  `);

  const best = new Map<string, UseSignal>();
  for (const row of result.rows) {
    if (!isChangeOfUse(row.description)) continue;
    const distanceMeters = row.distance === null ? null : Math.round(Number(row.distance));
    const confidence = matchConfidence({
      planningText: `${row.planning_address} ${row.description}`,
      planningAddress: row.planning_address,
      valuationAddress: row.valuation_address,
      eircode: row.eircode,
      distanceMeters,
    });
    if (!confidence) continue;

    const signal: UseSignal = {
      kind: row.kind,
      confidence,
      referenceNumber: row.reference_number,
      description: row.description,
      planningAddress: row.planning_address,
      decision: row.decision,
      decisionDate: row.decision_date,
      sourceUrl: row.source_url,
      propertyNumber: row.entity_key,
      valuationAddress: row.valuation_address,
      recordedUses: row.uses,
      distanceMeters,
    };
    const current = best.get(row.reference_number);
    const closer = (distanceMeters ?? Infinity) < (current?.distanceMeters ?? Infinity);
    if (
      !current ||
      RANK[confidence] < RANK[current.confidence] ||
      (RANK[confidence] === RANK[current.confidence] && closer)
    ) {
      best.set(row.reference_number, signal);
    }
  }
  return [...best.values()].sort((a, b) => RANK[a.confidence] - RANK[b.confidence]);
}
