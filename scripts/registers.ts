/**
 * Run the register pipeline by hand.
 *
 * Usage:
 *   export $(grep -v '^#' .env.local | grep '=' | xargs)
 *   export NODE_OPTIONS='--conditions react-server'
 *
 *   pnpm tsx scripts/registers.ts check                  # fetch and parse only; no database
 *   pnpm tsx scripts/registers.ts snapshot [source]      # fetch and store
 *   pnpm tsx scripts/registers.ts digest [YYYY-MM-DD]    # preview the digest; sends nothing
 */

import {
  REGISTER_SOURCES,
  derelict,
  digest,
  planning,
  runRegisters,
  tailte,
} from '../packages/scrapers/src';

async function check() {
  const checks: Array<[string, () => Promise<unknown[]>]> = [
    ['tailte', () => tailte.fetchTailteRecords('WESTMEATH COUNTY COUNCIL')],
    ['derelict', () => derelict.fetchDerelictRegister()],
    [
      'planning',
      () =>
        planning.fetchPlanningApplications(
          'Westmeath County Council',
          new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10),
        ),
    ],
  ];
  for (const [name, run] of checks) {
    try {
      const rows = await run();
      console.log(`\n${name}: ${rows.length} rows. First row:`);
      console.log(JSON.stringify(rows[0], null, 2));
    } catch (error) {
      console.error(`\n${name}: FAILED. ${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
}

async function main() {
  const [command, arg] = process.argv.slice(2);
  if (command === 'check') {
    await check();
  } else if (command === 'snapshot') {
    const source = REGISTER_SOURCES.find((s) => s === arg);
    if (arg && !source) throw new Error(`Unknown source: ${arg}`);
    const runs = await runRegisters({ sources: source ? [source] : undefined });
    console.log(JSON.stringify(runs, null, 2));
    if (runs.some((run) => !run.ok)) process.exitCode = 1;
  } else if (command === 'digest') {
    const since = arg ? new Date(arg) : undefined;
    const { subject, text } = await digest.runChangeDigest({ since, preview: true });
    console.log(`${subject}\n\n${text}`);
  } else {
    console.error('Usage: registers.ts check | snapshot [source] | digest [YYYY-MM-DD]');
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
