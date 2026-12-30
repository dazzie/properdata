/**
 * Register snapshot cron job.
 *
 * Schedule: Sunday 03:30 UTC (see vercel.json), after PPR ingest and before the
 * change digest.
 *
 * Query params, for manual runs:
 *   source=tailte|derelict|planning  run one source
 *   force=1                          accept a snapshot the sanity checks rejected
 */

import { NextResponse } from 'next/server';
import { REGISTER_SOURCES, runRegisters } from '@properdata/scrapers';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request) {
  const authHeader = request.headers.get('Authorization');
  const expected = `Bearer ${process.env.CRON_SECRET}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const params = new URL(request.url).searchParams;
  const requested = params.get('source');
  const source = REGISTER_SOURCES.find((s) => s === requested);
  const force = params.get('force') === '1';
  if (requested && !source) {
    return NextResponse.json({ error: `Unknown source: ${requested}` }, { status: 400 });
  }
  if (force && !source) {
    return NextResponse.json({ error: 'force needs a source' }, { status: 400 });
  }

  const runs = await runRegisters({ sources: source ? [source] : undefined, force });
  const ok = runs.every((run) => run.ok);
  return NextResponse.json(
    {
      status: ok ? 'ok' : 'error',
      pipeline: 'register-snapshot',
      runs,
      timestamp: new Date().toISOString(),
    },
    { status: ok ? 200 : 500 },
  );
}
