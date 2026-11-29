// Fails when a vitest JSON report shows skipped or pending tests. scripts/e2e.sh uses it for the suites a
// stack run requires: a suite that quietly skips itself (a missing env flag, a failed probe) is a failure there.
//   node scripts/require-all-ran.mjs <report.json> [<report.json> ...]
import { readFileSync } from 'node:fs';

let bad = 0;
for (const file of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(file, 'utf8'));
  const skipped = [];
  for (const f of r.testResults ?? []) {
    for (const t of f.assertionResults ?? []) {
      if (t.status !== 'passed' && t.status !== 'failed') skipped.push(`${t.fullName} (${t.status})`);
    }
  }
  if (r.numTotalTests === 0) skipped.push('no tests ran');
  if (skipped.length) {
    bad += skipped.length;
    console.error(`${file}: ${skipped.length} test(s) did not run:\n  ${skipped.join('\n  ')}`);
  } else {
    console.log(`${file}: ${r.numPassedTests}/${r.numTotalTests} ran and passed`);
  }
}
process.exit(bad ? 1 : 0);
