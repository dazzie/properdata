/**
 * Register change tracking — shared by every source that publishes only its
 * current state (Tailte valuations, derelict sites register).
 *
 * planSnapshot() is pure: it compares a fresh fetch with the stored current
 * records and returns what to write. applyPlan() writes it in one transaction.
 *
 * Guards against false alerts:
 *   - the first snapshot is a baseline and emits no changes
 *   - a sharp drop in rows, or a mass reclassification, rejects the snapshot
 *   - a record must be missing from two snapshots before it counts as removed
 */

import { createHash } from 'node:crypto';

export type Significance = 'high' | 'medium' | 'low';

export interface RegisterRecord<T extends object = object> {
  entityKey: string;
  address: string | null;
  eircode: string | null;
  lng: number | null;
  lat: number | null;
  data: T;
}

export interface StoredRecord<T extends object = object> extends RegisterRecord<T> {
  id: number;
  contentHash: string;
  missingSince: string | null;
}

export interface DetectedChange {
  changeType: string;
  significance: Significance;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

export interface RegisterChange extends DetectedChange {
  entityKey: string;
  address: string | null;
}

export interface SnapshotLimits {
  /** Fewer rows than this means the fetch or parse failed. */
  minRows: number;
  /** Reject if the register shrinks by more than this share. */
  maxDropShare: number;
  /** Reject if more than this share of records has a high-significance edit. */
  maxHighChangeShare: number;
  /** Shares are meaningless on small registers; always allow this many. */
  alwaysAllow: number;
}

export interface SnapshotPlan<T extends object = object> {
  status: 'baseline' | 'applied' | 'rejected';
  reason: string | null;
  rowCount: number;
  inserts: Array<RegisterRecord<T> & { contentHash: string }>;
  closures: Array<{ id: number; validTo: string }>;
  markMissing: number[];
  clearMissing: number[];
  changes: RegisterChange[];
  stats: Record<string, number>;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashRecord(record: RegisterRecord): string {
  const { address, eircode, lng, lat, data } = record;
  return createHash('sha256')
    .update(stableStringify({ address, eircode, lng, lat, data }))
    .digest('hex');
}

export function planSnapshot<T extends object>(opts: {
  stored: StoredRecord<T>[];
  incoming: RegisterRecord<T>[];
  snapshotDate: string;
  limits: SnapshotLimits;
  detect: (before: RegisterRecord<T>, after: RegisterRecord<T>) => DetectedChange[];
  /** What to show for an added or removed record. */
  describe: (record: RegisterRecord<T>) => Record<string, unknown>;
  /** Accept a snapshot the guards would reject, after a manual check. */
  force?: boolean;
}): SnapshotPlan<T> {
  const { stored, snapshotDate, limits, detect, describe, force = false } = opts;

  // Duplicate keys: keep the lowest hash, so row order cannot fake a change.
  const incoming = new Map<string, RegisterRecord<T> & { contentHash: string }>();
  let duplicates = 0;
  for (const record of opts.incoming) {
    const candidate = { ...record, contentHash: hashRecord(record) };
    const existing = incoming.get(record.entityKey);
    if (existing) duplicates++;
    if (!existing || candidate.contentHash < existing.contentHash) {
      incoming.set(record.entityKey, candidate);
    }
  }

  const plan: SnapshotPlan<T> = {
    status: stored.length === 0 ? 'baseline' : 'applied',
    reason: null,
    rowCount: incoming.size,
    inserts: [],
    closures: [],
    markMissing: [],
    clearMissing: [],
    changes: [],
    stats: { duplicates },
  };

  const reject = (reason: string): SnapshotPlan<T> => ({
    ...plan,
    status: 'rejected',
    reason,
    inserts: [],
    closures: [],
    markMissing: [],
    clearMissing: [],
    changes: [],
  });

  // Not forceable: an empty or tiny fetch is never a real register.
  if (incoming.size < limits.minRows) {
    return reject(`Only ${incoming.size} rows; expected at least ${limits.minRows}`);
  }

  if (stored.length === 0) {
    plan.inserts = [...incoming.values()];
    return plan;
  }

  let highEdits = 0;
  let missing = 0;
  const seen = new Set<string>();

  for (const current of stored) {
    seen.add(current.entityKey);
    const next = incoming.get(current.entityKey);

    if (!next) {
      missing++;
      if (current.missingSince === null) {
        plan.markMissing.push(current.id);
      } else if (current.missingSince < snapshotDate) {
        plan.closures.push({ id: current.id, validTo: current.missingSince });
        plan.changes.push({
          entityKey: current.entityKey,
          address: current.address,
          changeType: 'removed',
          significance: 'medium',
          before: describe(current),
          after: null,
        });
      }
      continue;
    }

    if (next.contentHash === current.contentHash) {
      if (current.missingSince !== null) plan.clearMissing.push(current.id);
      continue;
    }

    plan.closures.push({ id: current.id, validTo: snapshotDate });
    plan.inserts.push(next);
    const detected = detect(current, next);
    if (detected.some((c) => c.significance === 'high')) highEdits++;
    for (const change of detected) {
      plan.changes.push({ entityKey: next.entityKey, address: next.address, ...change });
    }
  }

  for (const next of incoming.values()) {
    if (seen.has(next.entityKey)) continue;
    plan.inserts.push(next);
    plan.changes.push({
      entityKey: next.entityKey,
      address: next.address,
      changeType: 'added',
      significance: 'medium',
      before: null,
      after: describe(next),
    });
  }

  if (!force) {
    const allowed = (share: number) => Math.max(limits.alwaysAllow, stored.length * share);
    if (missing > allowed(limits.maxDropShare)) {
      return reject(`${missing} of ${stored.length} records are missing; likely a partial fetch`);
    }
    if (highEdits > allowed(limits.maxHighChangeShare)) {
      return reject(
        `${highEdits} of ${stored.length} records were reclassified at once; likely a format change`,
      );
    }
  }

  for (const change of plan.changes) {
    plan.stats[change.changeType] = (plan.stats[change.changeType] ?? 0) + 1;
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export async function loadCurrentRecords<T extends object>(
  source: string,
  scope: string,
): Promise<StoredRecord<T>[]> {
  const { db, registerRecords } = await import('@properdata/db');
  const { and, eq, isNull } = await import('drizzle-orm');

  const rows = await db
    .select()
    .from(registerRecords)
    .where(
      and(
        eq(registerRecords.source, source),
        eq(registerRecords.scope, scope),
        isNull(registerRecords.validTo),
      ),
    );

  return rows.map((row) => ({
    id: row.id,
    entityKey: row.entityKey,
    contentHash: row.contentHash,
    address: row.address,
    eircode: row.eircode,
    lng: row.lng,
    lat: row.lat,
    missingSince: row.missingSince,
    data: row.data as T,
  }));
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Write a plan atomically (neon-http runs db.batch as a single transaction). */
export async function applyPlan<T extends object>(
  source: string,
  scope: string,
  snapshotDate: string,
  plan: SnapshotPlan<T>,
): Promise<void> {
  const { db, registerSnapshots, registerRecords, registerChanges } =
    await import('@properdata/db');
  const { inArray } = await import('drizzle-orm');
  const WRITE_BATCH = 500;

  const closuresByDate = new Map<string, number[]>();
  for (const { id, validTo } of plan.closures) {
    closuresByDate.set(validTo, [...(closuresByDate.get(validTo) ?? []), id]);
  }

  // Close old versions before inserting: only one current row is allowed per key.
  await db.batch([
    db.insert(registerSnapshots).values({
      source,
      scope,
      snapshotDate,
      status: plan.status,
      rowCount: plan.rowCount,
      reason: plan.reason,
      stats: plan.stats,
    }),
    ...[...closuresByDate].map(([validTo, ids]) =>
      db.update(registerRecords).set({ validTo }).where(inArray(registerRecords.id, ids)),
    ),
    ...(plan.markMissing.length > 0
      ? [
          db
            .update(registerRecords)
            .set({ missingSince: snapshotDate })
            .where(inArray(registerRecords.id, plan.markMissing)),
        ]
      : []),
    ...(plan.clearMissing.length > 0
      ? [
          db
            .update(registerRecords)
            .set({ missingSince: null })
            .where(inArray(registerRecords.id, plan.clearMissing)),
        ]
      : []),
    ...chunk(plan.inserts, WRITE_BATCH).map((rows) =>
      db.insert(registerRecords).values(
        rows.map((r) => ({
          source,
          scope,
          entityKey: r.entityKey,
          contentHash: r.contentHash,
          address: r.address,
          eircode: r.eircode,
          lng: r.lng,
          lat: r.lat,
          data: r.data as Record<string, unknown>,
          validFrom: snapshotDate,
        })),
      ),
    ),
    ...chunk(plan.changes, WRITE_BATCH).map((rows) =>
      db
        .insert(registerChanges)
        .values(rows.map((c) => ({ source, scope, detectedOn: snapshotDate, ...c }))),
    ),
  ]);
}

export interface SnapshotResult {
  source: string;
  scope: string;
  status: SnapshotPlan['status'];
  reason: string | null;
  rowCount: number;
  stats: Record<string, number>;
}

/** Load current records, plan against a fresh fetch, and write the result. */
export async function runSnapshot<T extends object>(
  opts: Omit<Parameters<typeof planSnapshot<T>>[0], 'stored'> & { source: string; scope: string },
): Promise<SnapshotResult> {
  const { source, scope, ...rest } = opts;
  const stored = await loadCurrentRecords<T>(source, scope);
  const plan = planSnapshot({ ...rest, stored });
  await applyPlan(source, scope, rest.snapshotDate, plan);
  return {
    source,
    scope,
    status: plan.status,
    reason: plan.reason,
    rowCount: plan.rowCount,
    stats: plan.stats,
  };
}
