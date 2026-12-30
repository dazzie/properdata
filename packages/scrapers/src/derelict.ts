/**
 * Westmeath derelict sites register (Derelict Sites Act 1990, section 8).
 *
 * The council publishes the register as an RTF file with the date in its name,
 * so the current link is read from the council page on each run.
 *
 * Owner and occupier columns are dropped on parse: they are personal data and
 * tracking a site's status does not need them.
 */

import { readRtfRows } from './rtf';
import {
  runSnapshot,
  type DetectedChange,
  type RegisterRecord,
  type SnapshotLimits,
  type SnapshotResult,
} from './register';

export const DERELICT_SOURCE = 'derelict_sites';
export const DERELICT_ATTRIBUTION = 'Derelict Sites Register: Westmeath County Council';

const REGISTER_PAGE =
  'https://www.westmeathcoco.ie/en/ourservices/regenerationandcapitalprojects/derelictsites/';

// The register held 70 entries in September 2026.
export const DERELICT_LIMITS: SnapshotLimits = {
  minRows: 20,
  maxDropShare: 0.25,
  maxHighChangeShare: 0.25,
  alwaysAllow: 10,
};

export interface DerelictData {
  fields: Record<string, string>;
}

const ADDRESS_HEADER = /address|location|situat|description of (site|land|property)/i;
const PERSONAL_HEADER = /owner|occupier|name|contact/i;
const ROW_NUMBER_HEADER = /^(no\.?|#|item|row)$/i;

export function findRegisterLink(html: string, pageUrl = REGISTER_PAGE): string {
  const links = [...html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  const match = links.find(([, href, label]) => {
    const isFile = /\.(rtf|pdf|docx?|xlsx?|csv)(\?|$)/i.test(href ?? '');
    const labelText = (label ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    return (
      isFile && (/derelict sites register/i.test(labelText) || /DS_?Register/i.test(href ?? ''))
    );
  });
  if (!match?.[1]) throw new Error('No derelict sites register link on the council page');

  const url = new URL(match[1].replace(/&amp;/g, '&'), pageUrl);
  if (url.hostname !== new URL(pageUrl).hostname) {
    throw new Error(`Register link points to another site: ${url.hostname}`);
  }
  if (!/\.rtf$/i.test(url.pathname)) {
    throw new Error(`Register is no longer an RTF file: ${url.pathname}`);
  }
  return url.toString();
}

function addressKey(address: string): string {
  return address
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\bCO(UNTY)? WESTMEATH\b/g, '')
    .trim()
    .slice(0, 280);
}

export function parseDerelictRegister(rtf: string): RegisterRecord<DerelictData>[] {
  const rows = readRtfRows(rtf);
  const headerIndex = rows.findIndex(
    (row) => row.length > 1 && row.some((c) => c.length < 60 && ADDRESS_HEADER.test(c)),
  );
  const header = rows[headerIndex];
  if (!header) {
    throw new Error(`Register layout not recognised: ${rows.length} table rows, no address column`);
  }
  const addressColumn = header.findIndex((c) => ADDRESS_HEADER.test(c));
  const headerText = header.join('|');

  const occurrences = new Map<string, number>();
  return rows.slice(headerIndex + 1).flatMap((row) => {
    const address = row[addressColumn];
    const isRepeatedHeader = row.join('|') === headerText;
    if (!address || isRepeatedHeader || row.length < 2) return [];

    const fields: Record<string, string> = {};
    header.forEach((label, i) => {
      if (!label || i === addressColumn) return;
      if (PERSONAL_HEADER.test(label) || ROW_NUMBER_HEADER.test(label)) return;
      fields[label] = row[i] ?? '';
    });

    // Two sites can share an address, so number the repeats.
    const key = addressKey(address);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);

    return [
      {
        entityKey: occurrence === 1 ? key : `${key} #${occurrence}`,
        address,
        eircode: null,
        lng: null,
        lat: null,
        data: { fields },
      },
    ];
  });
}

export function detectDerelictChanges(
  before: RegisterRecord<DerelictData>,
  after: RegisterRecord<DerelictData>,
): DetectedChange[] {
  const [a, b] = [before.data.fields, after.data.fields];
  const changed = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
  if (changed.length === 0) {
    return [{ changeType: 'record_corrected', significance: 'low', before: null, after: null }];
  }
  const pick = (source: Record<string, string>) =>
    Object.fromEntries(changed.map((key) => [key, source[key] ?? null]));
  return [{ changeType: 'entry_updated', significance: 'medium', before: pick(a), after: pick(b) }];
}

export async function fetchDerelictRegister(): Promise<RegisterRecord<DerelictData>[]> {
  const get = async (url: string) => {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'ProperData/1.0 (derelict register snapshot)' },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`Council site returned ${response.status} for ${url}`);
    return response;
  };
  const page = await get(REGISTER_PAGE);
  const file = await get(findRegisterLink(await page.text()));
  return parseDerelictRegister(Buffer.from(await file.arrayBuffer()).toString('latin1'));
}

export async function snapshotDerelict(opts: {
  snapshotDate: string;
  force?: boolean;
}): Promise<SnapshotResult> {
  return runSnapshot({
    source: DERELICT_SOURCE,
    scope: 'Westmeath County Council',
    incoming: await fetchDerelictRegister(),
    snapshotDate: opts.snapshotDate,
    limits: DERELICT_LIMITS,
    detect: detectDerelictChanges,
    describe: (record) => ({ ...record.data.fields }),
    force: opts.force,
  });
}
