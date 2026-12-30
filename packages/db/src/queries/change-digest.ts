import 'server-only';

import { db } from '../client';
import { events, registerChanges } from '../schema';
import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { findUseSignals, type UseSignal } from './use-signals';

export interface DigestChange {
  source: string;
  changeType: string;
  address: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  detectedOn: string;
}

export interface ChangeDigest {
  since: string;
  until: string;
  changes: DigestChange[];
  /** Low-significance changes, counted by type rather than listed. */
  minorCounts: Record<string, number>;
  signals: UseSignal[];
  sales: {
    count: number;
    medianPrice: number | null;
    top: Array<{ address: string; price: number; saleDate: string }>;
  };
  snapshots: Array<{ source: string; status: string; createdAt: string; reason: string | null }>;
}

/** End of the last digest, so a missed week is covered by the next one. */
export async function lastDigestEnd(): Promise<Date | null> {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(eq(events.eventType, 'change_digest'))
    .orderBy(desc(events.occurredAt))
    .limit(1);
  const until = (rows[0]?.payload as { until?: string } | undefined)?.until;
  return until ? new Date(until) : null;
}

export async function assembleChangeDigest(opts: {
  since: Date;
  until: Date;
}): Promise<ChangeDigest> {
  const { since, until } = opts;
  const window = and(gt(registerChanges.createdAt, since), lte(registerChanges.createdAt, until));

  const rows = await db
    .select()
    .from(registerChanges)
    .where(window)
    .orderBy(registerChanges.source, registerChanges.changeType, registerChanges.address);

  const minorCounts: Record<string, number> = {};
  const rank: Record<string, number> = { high: 0, medium: 1 };
  const changes = rows
    .filter((row) => {
      if (row.significance !== 'low') return true;
      minorCounts[row.changeType] = (minorCounts[row.changeType] ?? 0) + 1;
      return false;
    })
    .sort((a, b) => (rank[a.significance] ?? 2) - (rank[b.significance] ?? 2))
    .map(({ source, changeType, address, before, after, detectedOn }) => ({
      source,
      changeType,
      address,
      before,
      after,
      detectedOn,
    }));

  // Recorded in the window, not sold in it: returns can be filed 44+ days after a sale.
  // The sale_date floor keeps a historical backfill out of the digest.
  const sales = await db.execute<{
    address: string;
    price: string;
    sale_date: string;
    total: string;
    median: string | null;
  }>(sql`
    WITH recorded AS (
      SELECT COALESCE(address_normalised, address_raw) AS address, price, sale_date
      FROM sales
      WHERE county = 'Westmeath'
        AND created_at > ${since.toISOString()}::timestamptz
        AND created_at <= ${until.toISOString()}::timestamptz
        AND sale_date >= ${until.toISOString()}::timestamptz::date - 180
    )
    SELECT address, price::text AS price, sale_date::text AS sale_date,
      (SELECT COUNT(*) FROM recorded)::text AS total,
      (SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY price) FROM recorded)::text AS median
    FROM recorded
    ORDER BY price DESC
    LIMIT 10
  `);

  const snapshots = await db.execute<{
    source: string;
    status: string;
    created_at: string;
    reason: string | null;
  }>(sql`
    (
      SELECT DISTINCT ON (source, scope) source, status, created_at::text AS created_at, reason
      FROM register_snapshots
      ORDER BY source, scope, created_at DESC
    )
    UNION ALL
    -- Every planning run touches updated_at, so the latest one dates the last run.
    SELECT 'planning_apps', 'applied', MAX(updated_at)::text, NULL
    FROM planning_apps
    WHERE source_council = 'Westmeath County Council'
    HAVING COUNT(*) > 0
  `);

  const first = sales.rows[0];
  return {
    since: since.toISOString(),
    until: until.toISOString(),
    changes,
    minorCounts,
    signals: await findUseSignals({
      since,
      until,
      council: 'Westmeath County Council',
      localAuthority: 'WESTMEATH COUNTY COUNCIL',
    }),
    sales: {
      count: Number(first?.total ?? 0),
      medianPrice: first?.median ? Math.round(Number(first.median)) : null,
      top: sales.rows.map((s) => ({
        address: s.address,
        price: Number(s.price),
        saleDate: s.sale_date,
      })),
    },
    snapshots: snapshots.rows.map((s) => ({
      source: s.source,
      status: s.status,
      createdAt: s.created_at,
      reason: s.reason,
    })),
  };
}
