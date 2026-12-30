/** Weekly change digest: plain text, sent to the operator by email and Slack. */

import type { ChangeDigest, DigestChange, UseSignal } from '@properdata/db';
import { DISCLAIMERS, emailOperator, notifySlack } from '@properdata/shared';
import { DERELICT_ATTRIBUTION, DERELICT_SOURCE } from './derelict';
import { PLANNING_ATTRIBUTION, PLANNING_SOURCE } from './planning';
import { TAILTE_ATTRIBUTION, TAILTE_SOURCE } from './tailte';

const MAX_LISTED = 25;
// Runs are weekly, so a source older than this missed its last run.
const STALE_SNAPSHOT_DAYS = 6;

const NOTICES = {
  intentionNotice: 'intention notice (S8(2))',
  worksNotice: 'works notice (S11)',
  registerEntry: 'register entry (S8(7))',
};

const euro = (value: unknown) =>
  typeof value === 'number' ? `€${Math.round(value).toLocaleString('en-IE')}` : 'not stated';

function list(value: unknown): string {
  return Array.isArray(value) && value.length > 0 ? value.join(' + ') : 'no use recorded';
}

function clip(value: string, max = 140): string {
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

function changeLine({ changeType, address, before, after }: DigestChange): string {
  const place = address ?? 'Address not given';
  switch (changeType) {
    case 'use_changed': {
      const sameUses = list(before?.uses) === list(after?.uses);
      return sameUses
        ? `${place}: category ${before?.category ?? 'none'} → ${after?.category ?? 'none'}`
        : `${place}: ${list(before?.uses)} → ${list(after?.uses)}`;
    }
    case 'valuation_changed':
      return `${place}: valuation ${euro(before?.valuation)} → ${euro(after?.valuation)}`;
    case 'floor_area_changed':
      return `${place}: floor area ${before?.floorArea ?? '?'} → ${after?.floorArea ?? '?'} m²`;
    case 'added':
      return after && 'uses' in after
        ? `${place}: ${list(after.uses)}, ${euro(after.valuation)}`
        : place;
    case 'notice_updated': {
      const edits = Object.entries(NOTICES)
        .filter(([key]) => before?.[key] !== after?.[key])
        .map(([key, label]) => `${label} ${before?.[key] ?? 'none'} → ${after?.[key] ?? 'none'}`);
      return `${place}: ${edits.join('; ')}`;
    }
    case 'entered_register':
      return `${place}: entered ${after?.registerEntry}`;
    default:
      return place;
  }
}

function signalLine(signal: UseSignal): string {
  const match =
    signal.confidence === 'high'
      ? 'Eircode match'
      : signal.confidence === 'medium'
        ? 'address match'
        : `possible match, ${signal.distanceMeters} m away`;
  const state =
    signal.kind === 'outdated'
      ? `granted ${signal.decisionDate}, valuation not revised since`
      : signal.decision;
  return (
    `${signal.planningAddress || signal.valuationAddress}: ${clip(signal.description)}\n` +
    `    Register says ${list(signal.recordedUses)} at ${signal.valuationAddress} (${match})\n` +
    `    Ref ${signal.referenceNumber}, ${state}${signal.sourceUrl ? ` ${signal.sourceUrl}` : ''}`
  );
}

export function formatChangeDigest(digest: ChangeDigest): { subject: string; text: string } {
  const blocks: string[] = [];
  const section = (title: string, lines: string[]) => {
    if (lines.length === 0) return;
    const more = lines.length - MAX_LISTED;
    const shown = lines.slice(0, MAX_LISTED).map((line) => `- ${line}`);
    if (more > 0) shown.push(`- and ${more} more in register_changes`);
    blocks.push(`${title.toUpperCase()} (${lines.length})\n${shown.join('\n')}`);
  };
  const linesFor = (source: string, ...types: string[]) =>
    digest.changes
      .filter((c) => c.source === source && types.includes(c.changeType))
      .map(changeLine);

  const problems = digest.snapshots.flatMap((s) => {
    const age = (Date.parse(digest.until) - Date.parse(s.createdAt)) / 86_400_000;
    if (s.status === 'rejected') return [`${s.source}: last snapshot rejected. ${s.reason ?? ''}`];
    return age > STALE_SNAPSHOT_DAYS
      ? [`${s.source}: not refreshed for ${Math.floor(age)} days`]
      : [];
  });
  for (const source of [TAILTE_SOURCE, DERELICT_SOURCE, PLANNING_SOURCE]) {
    if (!digest.snapshots.some((s) => s.source === source)) problems.push(`${source}: no data yet`);
  }

  section('Data problems', problems);
  section('Recorded use changed', linesFor(TAILTE_SOURCE, 'use_changed'));
  section(
    'Granted change of use, register not updated',
    digest.signals.filter((s) => s.kind === 'outdated').map(signalLine),
  );
  section(
    'Change of use applied for',
    digest.signals.filter((s) => s.kind === 'planned').map(signalLine),
  );
  section(
    'Valuation or floor area changed',
    linesFor(TAILTE_SOURCE, 'valuation_changed', 'floor_area_changed'),
  );
  section('New on the valuation list', linesFor(TAILTE_SOURCE, 'added'));
  section('Gone from the valuation list', linesFor(TAILTE_SOURCE, 'removed'));
  // A newly listed site may only have an intention notice, so it is not yet registered.
  const listed = digest.changes.filter(
    (c) => c.source === DERELICT_SOURCE && c.changeType === 'added',
  );
  section('Entered on the derelict register', [
    ...linesFor(DERELICT_SOURCE, 'entered_register'),
    ...listed
      .filter((c) => c.after?.registerEntry)
      .map((c) => `${c.address}: entered ${c.after?.registerEntry}`),
  ]);
  section(
    'Derelict sites newly listed, not yet on the register',
    listed
      .filter((c) => !c.after?.registerEntry)
      .map((c) => `${c.address}: intention notice ${c.after?.intentionNotice ?? 'not dated'}`),
  );
  section('Derelict notices updated', linesFor(DERELICT_SOURCE, 'notice_updated'));
  section('No longer listed as derelict', linesFor(DERELICT_SOURCE, 'removed'));

  const { sales } = digest;
  if (sales.count > 0) {
    const rows = sales.top.map((s) => `- ${s.address}: ${euro(s.price)}, sold ${s.saleDate}`);
    blocks.push(
      `NEWLY RECORDED SALES (${sales.count}, median ${euro(sales.medianPrice)})\n` +
        `Recorded this period; the sales themselves are usually weeks older.\n${rows.join('\n')}`,
    );
  }

  const minor = Object.entries(digest.minorCounts);
  if (minor.length > 0) {
    blocks.push(
      `Minor, not listed: ${minor.map(([t, n]) => `${n} ${t.replace(/_/g, ' ')}`).join(', ')}`,
    );
  }

  const count = digest.changes.length + digest.signals.length;
  if (count === 0 && sales.count === 0) blocks.push('No changes this period.');

  const from = digest.since.slice(0, 10);
  const to = digest.until.slice(0, 10);
  return {
    subject: `Westmeath property changes, ${to}: ${count} change${count === 1 ? '' : 's'}, ${sales.count} sales recorded`,
    text: [
      `Westmeath property changes, ${from} to ${to}`,
      ...blocks,
      'A changed record can be a correction or a late update. Check the source before relying on it.',
      `Sources: ${TAILTE_ATTRIBUTION}. ${PLANNING_ATTRIBUTION}. ${DERELICT_ATTRIBUTION}. Sales: Property Price Register (PSRA).`,
      DISCLAIMERS.general,
    ].join('\n\n'),
  };
}

export async function runChangeDigest(opts: {
  since?: Date;
  /** Build the text without sending or recording it. */
  preview?: boolean;
}): Promise<{ subject: string; text: string; emailed: boolean }> {
  const { assembleChangeDigest, db, events, lastDigestEnd } = await import('@properdata/db');

  const until = new Date();
  const since = opts.since ?? (await lastDigestEnd()) ?? new Date(until.getTime() - 7 * 86_400_000);
  const digest = formatChangeDigest(await assembleChangeDigest({ since, until }));
  if (opts.preview) return { ...digest, emailed: false };

  // Record only after sending: if the email fails, the next run covers this window.
  const emailed = await emailOperator(digest);
  await notifySlack(digest.text);
  await db.insert(events).values({
    eventType: 'change_digest',
    source: 'cron/change-digest',
    payload: { since: since.toISOString(), until: until.toISOString(), emailed, ...digest },
  });
  return { ...digest, emailed };
}
