import { describe, expect, it } from 'vitest';
import { isChangeOfUse, matchConfidence, type ChangeDigest } from '@properdata/db';
import { derelict, digest, planning, register, rtf, tailte } from '@properdata/scrapers';

// Shapes copied from the live Westmeath response; addresses and values are invented.
function rawProperty(overrides: Record<string, unknown> = {}) {
  return {
    PropertyNumber: 1000001,
    County: 'WESTMEATH',
    LocalAuthority: 'WESTMEATH COUNTY COUNCIL',
    Category: 'RETAIL (SHOPS)',
    Uses: 'SHOP, -',
    Valuation: 10000,
    ValuationDate: '30/10/2015',
    PublicationDate: '10/07/2025',
    Address1: '12 EXAMPLE STREET,',
    Address2: 'MULLINGAR',
    Address3: null,
    Address4: null,
    Address5: null,
    Eircode: ' n91 ab12',
    CarPark: 0,
    AdditionalItems: 0,
    Xitm: 643800,
    Yitm: 753000,
    ValuationReport: [
      { Level: '0 ', FloorUse: 'RETAIL ZONE A', Area: 40, Nav: 8000, NavPerM2: 200 },
      { Level: '1', FloorUse: 'STORE', Area: 20, Nav: 2000, NavPerM2: 100 },
    ],
    ...overrides,
  };
}

const parseOne = (overrides?: Record<string, unknown>) =>
  tailte.parseTailteRecords([rawProperty(overrides)])[0]!;

describe('Tailte parsing', () => {
  it('normalises uses, dates, eircode, address and coordinates', () => {
    const record = parseOne();
    expect(record).toMatchObject({
      entityKey: '1000001',
      address: '12 EXAMPLE STREET, MULLINGAR',
      eircode: 'N91 AB12',
      data: { uses: ['SHOP'], valuationDate: '2015-10-30', floorArea: 60 },
    });
    expect(record.lng).toBeCloseTo(-7.34, 1);
    expect(record.lat).toBeCloseTo(53.52, 1);
  });

  it('ignores placeholder position, floor order and junk eircodes', () => {
    expect(tailte.parseUses('-, WORKSHOP')).toEqual(tailte.parseUses('WORKSHOP, -'));
    expect(tailte.parseUses('CAR PARK, BANK')).toEqual(['BANK', 'CAR PARK']);
    expect(tailte.normaliseEircode('NA')).toBeNull();
    const reversed = parseOne({ ValuationReport: [...rawProperty().ValuationReport].reverse() });
    expect(register.hashRecord(reversed)).toBe(register.hashRecord(parseOne()));
  });

  it('keeps records without coordinates or a floor breakdown', () => {
    const pub = parseOne({ Uses: 'PUB, -', ValuationReport: [], Xitm: null, Yitm: null });
    expect(pub).toMatchObject({
      lng: null,
      lat: null,
      data: { floorArea: null, valuation: 10000 },
    });
  });

  it('fails loudly when a field is renamed', () => {
    const { Uses, ...rest } = rawProperty();
    expect(() => tailte.parseTailteRecords([{ ...rest, PropertyUses: Uses }])).toThrow(/Uses/);
  });
});

describe('Tailte change detection', () => {
  const types = (overrides: Record<string, unknown>) =>
    tailte.detectValuationChanges(parseOne(), parseOne(overrides)).map((c) => c.changeType);

  it('separates real changes from revaluations and corrections', () => {
    expect(types({ Uses: 'TAKE AWAY, -' })).toEqual(['use_changed']);
    expect(types({ Valuation: 12000 })).toEqual(['valuation_changed']);
    expect(types({ Valuation: 12000, ValuationDate: '01/02/2026' })).toEqual(['revalued']);
    expect(types({ Eircode: 'N91 AB13' })).toEqual(['record_corrected']);
  });
});

describe('snapshot planning', () => {
  const limits = { minRows: 1, maxDropShare: 0.1, maxHighChangeShare: 0.1, alwaysAllow: 1 };
  const rows = (n: number, uses = 'SHOP, -') =>
    tailte.parseTailteRecords(
      Array.from({ length: n }, (_, i) => rawProperty({ PropertyNumber: i + 1, Uses: uses })),
    );
  const store = (records: ReturnType<typeof rows>, missingSince: string | null = null) =>
    records.map((r, i) => ({ ...r, id: i + 1, contentHash: register.hashRecord(r), missingSince }));
  const plan = (
    stored: ReturnType<typeof store>,
    incoming: ReturnType<typeof rows>,
    extra: { force?: boolean } = {},
  ) =>
    register.planSnapshot({
      stored,
      incoming,
      snapshotDate: '2027-01-10',
      limits,
      detect: tailte.detectValuationChanges,
      describe: tailte.describeValuation,
      ...extra,
    });

  it('treats the first snapshot as a baseline', () => {
    const result = plan([], rows(5));
    expect(result.status).toBe('baseline');
    expect(result.inserts).toHaveLength(5);
    expect(result.changes).toEqual([]);
  });

  it('writes nothing when nothing changed', () => {
    const result = plan(store(rows(5)), rows(5));
    expect([result.inserts, result.closures, result.changes]).toEqual([[], [], []]);
  });

  it('needs two misses on different days before reporting a removal', () => {
    const first = plan(store(rows(5)), rows(4));
    expect(first.markMissing).toEqual([5]);
    expect(first.changes).toEqual([]);

    const stored = store(rows(5));
    stored[4]!.missingSince = '2027-01-10';
    expect(plan(stored, rows(4)).changes).toEqual([]);

    stored[4]!.missingSince = '2027-01-03';
    const confirmed = plan(stored, rows(4));
    expect(confirmed.changes.map((c) => c.changeType)).toEqual(['removed']);
    expect(confirmed.closures).toEqual([{ id: 5, validTo: '2027-01-03' }]);
    expect(plan(stored, rows(5)).clearMissing).toEqual([5]);
  });

  it('rejects partial fetches and mass reclassification unless forced', () => {
    expect(plan(store(rows(50)), rows(30)).status).toBe('rejected');
    const relabelled = plan(store(rows(50)), rows(50, 'RETAIL UNIT, -'));
    expect(relabelled).toMatchObject({ status: 'rejected', inserts: [], changes: [] });
    expect(plan(store(rows(50)), rows(50, 'RETAIL UNIT, -'), { force: true }).status).toBe(
      'applied',
    );
    expect(plan(store(rows(50)), [], { force: true }).status).toBe('rejected');
  });

  it('resolves duplicate keys the same way whatever the row order', () => {
    const a = parseOne({ Valuation: 1 });
    const b = parseOne({ Valuation: 2 });
    expect(plan([], [a, b]).inserts).toEqual(plan([], [b, a]).inserts);
  });
});

describe('derelict register', () => {
  const row = (cells: string[]) =>
    `\\trowd\\cellx1000\\cellx2000\\pard\\intbl ${cells.join('\\cell ')}\\cell\\row\n`;
  const document = (body: string) =>
    `{\\rtf1\\ansi\\uc1{\\fonttbl{\\f0 Arial;}}{\\*\\generator Word;}\\pard Register intro\\par\n${body}}`;
  // Headings as published in December 2026; the sites are invented.
  const header = [
    'DS File No',
    'Address of Property',
    'Town / Townlands',
    'INTENTION TO S8 (2) REGISTER Notice Issued',
    'WORKS REQUIRED S11 Notice served',
    'ENTRY ONTO REGISTER S8 (7) Notice Served',
  ];
  const blank = ['', '', '', '', '', ''];
  const parse = (...sites: string[][]) =>
    derelict.parseDerelictRegister(document([header, ...sites, blank].map(row).join('')));
  const site = ['101', '1 Test Road, Moate n37ab12', 'Moate', '9/9/99', '', ''];

  it('reads RTF table cells and escapes', () => {
    const cells = ["O\\'92Example Terrace,\\par Mullingar", 'Ath\\u233?lone'];
    expect(rtf.readRtfRows(document(row(cells)))).toEqual([
      ['O’Example Terrace, Mullingar', 'Athélone'],
    ]);
  });

  it('parses the published layout and skips blank rows', () => {
    expect(parse(site)).toEqual([
      {
        entityKey: 'DS 101',
        address: '1 Test Road, Moate n37ab12',
        eircode: 'N37 AB12',
        lng: null,
        lat: null,
        data: {
          town: 'Moate',
          intentionNotice: '1999-09-09',
          worksNotice: null,
          registerEntry: null,
        },
      },
    ]);
  });

  it('distinguishes entry on the register from notices and reformatting', () => {
    const change = (cells: string[]) =>
      derelict.detectDerelictChanges(parse(site)[0]!, parse(cells)[0]!)[0]?.changeType;
    expect(change([...site.slice(0, 5), '01/02/2027'])).toBe('entered_register');
    expect(change([...site.slice(0, 4), '01/02/2027', ''])).toBe('notice_updated');
    expect(change(['101', '1 Test Rd., Moate', 'Moate', '09/09/1999', '', ''])).toBe(
      'record_corrected',
    );
  });

  it('refuses a layout it does not recognise', () => {
    const renamed = header.map((h) => h.replace(/.*S11.*/, 'Other'));
    expect(() => derelict.parseDerelictRegister(document(row(renamed) + row(site)))).toThrow(
      /no worksNotice column/,
    );
  });

  it('finds the dated link on the same site only', () => {
    const link = (href: string) => `<p><a href="${href}">Derelict Sites Register</a></p>`;
    expect(derelict.findRegisterLink(link('/en/media/DS_Register021226_FULL.rtf'))).toBe(
      'https://www.westmeathcoco.ie/en/media/DS_Register021226_FULL.rtf',
    );
    expect(() => derelict.findRegisterLink(link('/en/media/register.pdf'))).toThrow(/no longer/);
    expect(() => derelict.findRegisterLink(link('https://evil.example/r.rtf'))).toThrow(/another/);
  });
});

describe('planning feed', () => {
  it('maps statuses and never keeps applicant details', () => {
    const decide = (Decision: string, ApplicationStatus = 'DECISION MADE') =>
      planning.classifyDecision({ Decision, ApplicationStatus });
    expect(decide('CONDITIONAL')).toBe('granted');
    expect(decide('UNCONDITIONAL')).toBe('granted');
    expect(decide('REFUSED')).toBe('refused');
    expect(decide('N/A', 'NEW APPLICATION')).toBe('pending');
    expect(decide('N/A', 'INCOMPLETED APPLICATION')).toBe('invalid');

    const parsed = planning.parsePlanningFeature({
      attributes: {
        PlanningAuthority: 'Westmeath County Council',
        ApplicationNumber: '2625',
        ReceivedDate: 1795046400000,
        ApplicantSurname: 'Person',
      },
      geometry: { x: -7.34, y: 53.52 },
    });
    expect(parsed).toMatchObject({ receivedDate: '2026-11-19', location: { lng: -7.34 } });
    expect(JSON.stringify(parsed)).not.toContain('Person');
  });
});

describe('use signals', () => {
  const base = {
    planningText: '',
    planningAddress: '12 Example Street, Mullingar',
    valuationAddress: '12 EXAMPLE STREET, MULLINGAR',
    eircode: null,
    distanceMeters: 30,
  };

  it('grades matches, and never trusts proximity alone', () => {
    expect(matchConfidence({ ...base, planningText: 'N91AB12', eircode: 'N91 AB12' })).toBe('high');
    expect(matchConfidence(base)).toBe('medium');
    const neighbour = { ...base, valuationAddress: '14 EXAMPLE STREET, MULLINGAR' };
    expect(matchConfidence(neighbour)).toBeNull();
    expect(matchConfidence({ ...neighbour, distanceMeters: 8 })).toBe('possible');
  });

  it('recognises change of use but not attic conversions', () => {
    expect(isChangeOfUse('Retention of change of use from shop to takeaway')).toBe(true);
    expect(isChangeOfUse('Conversion of attic to bedroom')).toBe(false);
  });
});

describe('digest text', () => {
  const empty: ChangeDigest = {
    since: '2027-01-03T05:00:00.000Z',
    until: '2027-01-10T05:00:00.000Z',
    changes: [],
    minorCounts: {},
    signals: [],
    sales: { count: 0, medianPrice: null, top: [] },
    snapshots: [
      {
        source: 'tailte_valuations',
        status: 'applied',
        createdAt: '2027-01-10T03:30:00Z',
        reason: null,
      },
      {
        source: 'derelict_sites',
        status: 'applied',
        createdAt: '2027-01-10T03:30:00Z',
        reason: null,
      },
      {
        source: 'planning_apps',
        status: 'applied',
        createdAt: '2027-01-10T03:30:00Z',
        reason: null,
      },
    ],
  };

  it('says so when nothing changed, and keeps attribution', () => {
    const { text } = digest.formatChangeDigest(empty);
    expect(text).toContain('No changes this period.');
    expect(text).toContain('© Tailte Éireann, CC BY 4.0');
    expect(text).not.toContain('DATA PROBLEMS');
  });

  it('does not call a site registered when it only has an intention notice', () => {
    const added = (address: string, registerEntry: string | null) => ({
      source: 'derelict_sites',
      changeType: 'added',
      address,
      before: null,
      after: { intentionNotice: '2026-07-22', registerEntry },
      detectedOn: '2027-01-10',
    });
    const { text } = digest.formatChangeDigest({
      ...empty,
      changes: [added('1 Test Road', null), added('2 Test Road', '2027-01-05')],
    });
    expect(text).toContain(
      'ENTERED ON THE DERELICT REGISTER (1)\n- 2 Test Road: entered 2027-01-05',
    );
    expect(text).toContain(
      'NOT YET ON THE REGISTER (1)\n- 1 Test Road: intention notice 2026-07-22',
    );
  });

  it('surfaces a rejected or stale source instead of implying no change', () => {
    const { text } = digest.formatChangeDigest({
      ...empty,
      snapshots: [
        {
          source: 'tailte_valuations',
          status: 'rejected',
          createdAt: '2027-01-10T03:30:00Z',
          reason: 'Too few',
        },
        {
          source: 'planning_apps',
          status: 'applied',
          createdAt: '2027-01-03T03:30:00Z',
          reason: null,
        },
      ],
    });
    expect(text).toContain('last snapshot rejected. Too few');
    expect(text).toContain('derelict_sites: no data yet');
    expect(text).toContain('planning_apps: not refreshed for 7 days');
  });
});
