/**
 * Change digest cron job.
 *
 * Schedule: Sunday 05:00 UTC (see vercel.json), after the register snapshot.
 *
 * Covers everything since the last digest, then emails and Slacks the operator.
 */

import { NextResponse } from 'next/server';
import { digest } from '@properdata/scrapers';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function GET(request: Request) {
  const authHeader = request.headers.get('Authorization');
  const expected = `Bearer ${process.env.CRON_SECRET}`;
  if (!process.env.CRON_SECRET || authHeader !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { subject, emailed } = await digest.runChangeDigest({});
    return NextResponse.json({
      status: 'ok',
      pipeline: 'change-digest',
      subject,
      emailed,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Change digest failed', error);
    return NextResponse.json(
      { status: 'error', pipeline: 'change-digest', error: (error as Error).message },
      { status: 500 },
    );
  }
}
