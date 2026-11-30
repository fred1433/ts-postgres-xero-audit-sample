// Decides whether an audit run is what the report claims: every finding (F1 to F4) present and red on
// v-initial, every test present on both revisions and green on the fix, and no test file that failed to load.
export const FINDINGS = ['F1', 'F2', 'F3', 'F4'];
const isFinding = (name) => /^F\d+:/.test(name);

function flatten(report, label, problems) {
  if (!report || !Array.isArray(report.testResults)) {
    problems.push(`${label}: no test report`);
    return [];
  }
  for (const file of report.testResults) {
    if (file.status === 'failed' && !file.assertionResults?.length) {
      problems.push(`${label}: ${file.name.split('/').slice(-2).join('/')} did not load (${String(file.message ?? '').split('\n')[0].slice(0, 160)})`);
    }
  }
  return report.testResults.flatMap((f) => (f.assertionResults ?? []).map((t) => ({ name: t.title, status: t.status })));
}

export function judge(initialReport, fixedReport) {
  const problems = [];
  const initial = flatten(initialReport, 'v-initial', problems);
  const fixed = flatten(fixedReport, 'v-fixed', problems);
  for (const id of FINDINGS) {
    if (!initial.some((t) => t.name.startsWith(id + ':'))) problems.push(`v-initial: no ${id} test ran`);
    if (!fixed.some((t) => t.name.startsWith(id + ':'))) problems.push(`v-fixed: no ${id} test ran`);
  }
  for (const t of fixed) if (!initial.some((x) => x.name === t.name)) problems.push(`only on v-fixed: ${t.name}`);
  const rows = initial.map((t) => {
    const f = fixed.find((x) => x.name === t.name);
    const expected = isFinding(t.name) ? t.status === 'failed' && f?.status === 'passed' : t.status === 'passed' && f?.status === 'passed';
    return { name: t.name, initial: t.status, fixed: f?.status ?? 'missing', expected };
  });
  return { ok: problems.length === 0 && rows.length > 0 && rows.every((r) => r.expected), rows, problems };
}
