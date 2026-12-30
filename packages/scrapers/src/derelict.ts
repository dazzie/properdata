/**
 * Westmeath derelict sites register (Derelict Sites Act 1990, section 8).
 *
 * The council publishes the register as an RTF file with the date in its name,
 * so the current link is read from the council page on each run.
 *
 * The file lists sites at three stages, one date column each:
 *   S8(2) intention to register -> S11 works required -> S8(7) entry on register
 * So a listed site is only on the statutory register once it has an S8(7) date.
 */

import { readRtfRows } from './rtf';
import { normaliseEircode } from './tailte';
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

// The file listed 76 sites in December 2026.
export const DERELICT_LIMITS: SnapshotLimits = {
  minRows: 20,
  maxDropShare: 0.25,
  maxHighChangeShare: 0.25,
  alwaysAllow: 10,
};

export interface DerelictData {
  town: string | null;
  intentionNotice: string | null;
  worksNotice: string | null;
  registerEntry: string | null;
}

const COLUMNS = {
  fileNumber: /file no/i,
  address: /address/i,
  town: /town/i,
  intentionNotice: /S\.?\s*8\s*\(2\)|intention/i,
  worksNotice: /S\.?\s*11|works required/i,
  registerEntry: /S\.?\s*8\s*\(7\)|entry onto/i,
};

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

/** The register mixes 9/9/99 and 09/09/1999; reformatting a date is not a change. */
export function normaliseDates(value: string): string {
  return value.replace(
    /\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g,
    (_, day: string, month: string, year: string) => {
      const fullYear = year.length === 4 ? year : `${Number(year) >= 90 ? '19' : '20'}${year}`;
      return `${fullYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    },
  );
}

export function parseDerelictRegister(rtf: string): RegisterRecord<DerelictData>[] {
  const rows = readRtfRows(rtf);
  const headerIndex = rows.findIndex((row) => row.some((c) => COLUMNS.fileNumber.test(c)));
  const header = rows[headerIndex] ?? [];
  const column = (name: keyof typeof COLUMNS) => {
    const index = header.findIndex((c) => COLUMNS[name].test(c));
    if (index < 0) {
      throw new Error(`Register layout not recognised: no ${name} column in ${rows.length} rows`);
    }
    return index;
  };
  // Resolved by name up front, so a reworked layout fails rather than shifting dates.
  const at = {
    fileNumber: column('fileNumber'),
    address: column('address'),
    town: column('town'),
    intentionNotice: column('intentionNotice'),
    worksNotice: column('worksNotice'),
    registerEntry: column('registerEntry'),
  };

  return rows.slice(headerIndex + 1).flatMap((row) => {
    const fileNumber = row[at.fileNumber];
    const address = row[at.address];
    const isRepeatedHeader = COLUMNS.fileNumber.test(fileNumber ?? '');
    if (!fileNumber || !address || isRepeatedHeader) return [];

    const eircode = address.match(/\b[A-Z]\d[\dW]\s?[0-9A-Z]{4}\b/i)?.[0];
    return [
      {
        entityKey: `DS ${fileNumber}`,
        address,
        eircode: normaliseEircode(eircode),
        lng: null,
        lat: null,
        data: {
          town: row[at.town] || null,
          intentionNotice: normaliseDates(row[at.intentionNotice] ?? '') || null,
          worksNotice: normaliseDates(row[at.worksNotice] ?? '') || null,
          registerEntry: normaliseDates(row[at.registerEntry] ?? '') || null,
        },
      },
    ];
  });
}

export function detectDerelictChanges(
  before: RegisterRecord<DerelictData>,
  after: RegisterRecord<DerelictData>,
): DetectedChange[] {
  const [a, b] = [before.data, after.data];
  const change = (changeType: string, significance: DetectedChange['significance']) => [
    { changeType, significance, before: { ...a }, after: { ...b } },
  ];
  if (!a.registerEntry && b.registerEntry) return change('entered_register', 'high');
  if (a.registerEntry !== b.registerEntry) return change('notice_updated', 'medium');
  if (a.intentionNotice !== b.intentionNotice || a.worksNotice !== b.worksNotice) {
    return change('notice_updated', 'medium');
  }
  return change('record_corrected', 'low');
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
    describe: (record) => ({ ...record.data }),
    force: opts.force,
  });
}
