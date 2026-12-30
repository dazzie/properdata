/** Weekly register run: Tailte valuations, derelict sites, planning applications. */

import { notifySlack } from '@properdata/shared';
import { snapshotDerelict } from './derelict';
import { ingestPlanning } from './planning';
import { snapshotTailte } from './tailte';
import type { SnapshotResult } from './register';

export const REGISTER_SOURCES = ['tailte', 'derelict', 'planning'] as const;
export type RegisterSource = (typeof REGISTER_SOURCES)[number];

export interface RegisterRun {
  source: RegisterSource;
  ok: boolean;
  result?: SnapshotResult | { council: string; fetched: number };
  error?: string;
}

const PLANNING_LOOKBACK_DAYS = 730;

export async function runRegisters(opts: {
  sources?: readonly RegisterSource[];
  /** Accept snapshots the sanity checks would reject. Name one source when using this. */
  force?: boolean;
}): Promise<RegisterRun[]> {
  const now = new Date();
  const snapshotDate = now.toISOString().slice(0, 10);
  const receivedSince = new Date(now.getTime() - PLANNING_LOOKBACK_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const { force } = opts;

  const runs: RegisterRun[] = [];
  // One source failing must not cost us the others' snapshot.
  for (const source of opts.sources ?? REGISTER_SOURCES) {
    try {
      const result =
        source === 'tailte'
          ? await snapshotTailte({ snapshotDate, force })
          : source === 'derelict'
            ? await snapshotDerelict({ snapshotDate, force })
            : await ingestPlanning({ receivedSince });
      const rejected = 'status' in result && result.status === 'rejected';
      runs.push({ source, ok: !rejected, result });
    } catch (error) {
      console.error(`Register run failed: ${source}`, error);
      runs.push({ source, ok: false, error: (error as Error).message });
    }
  }

  const failures = runs.filter((run) => !run.ok);
  if (failures.length > 0) {
    const lines = failures.map(({ source, error, result }) => {
      const reason = error ?? (result && 'reason' in result ? result.reason : null);
      return `• ${source}: ${reason ?? 'unknown error'}`;
    });
    await notifySlack(`ProperData register run needs a look\n${lines.join('\n')}`);
  }
  return runs;
}
