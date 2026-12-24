import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  LINUX_TEST_FILES, REQUIRED_LINUX_CASES, parseTapReport, evaluateLinuxTap,
} from '../scripts/verify-linux.mjs';

function tapFor({ skip = null, fail = null } = {}) {
  const lines = REQUIRED_LINUX_CASES.map((name, index) => {
    let status = 'ok'; let suffix = '';
    if (index === skip) suffix = ' # SKIP unavailable on this host';
    if (index === fail) { status = 'not ok'; suffix = ''; }
    return `${status} ${index + 1} - ${name}${suffix}`;
  });
  lines.push('', `1..${REQUIRED_LINUX_CASES.length}`, `# tests ${REQUIRED_LINUX_CASES.length}`);
  lines.push(`# pass ${REQUIRED_LINUX_CASES.length - (skip === null ? 0 : 1) - (fail === null ? 0 : 1)}`);
  lines.push(`# fail ${fail === null ? 0 : 1}`, '# cancelled 0', `# skipped ${skip === null ? 0 : 1}`, '# todo 0');
  return lines.join('\n');
}

test('V061-LINUX-1 Linux TAP parser preserves passed names and SKIP/TODO directives', () => {
  const tap = `TAP version 13\nok 1 - first case\nok 2 - second case # SKIP not available\nnot ok 3 - third case\n# tests 3\n# pass 1\n# fail 1\n# skipped 1\n# todo 0`;
  const parsed = parseTapReport(tap);
  assert.deepEqual(parsed.summary, { tests: 3, pass: 1, fail: 1, skipped: 1, todo: 0 });
  assert.deepEqual(parsed.results, [
    { ok: true, number: 1, name: 'first case', directive: null },
    { ok: true, number: 2, name: 'second case', directive: 'SKIP' },
    { ok: false, number: 3, name: 'third case', directive: null },
  ]);
});

test('V061-LINUX-2 Linux verifier accepts only full pass coverage without skips, TODO or failures', () => {
  assert.equal(evaluateLinuxTap(tapFor()).ok, true);
  for (const variant of [{ skip: 2 }, { fail: 3 }]) {
    const result = evaluateLinuxTap(tapFor(variant));
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  }
});

test('V061-LINUX-3 zero skip/fail cannot hide a missing required Linux fault scenario', () => {
  const lines = REQUIRED_LINUX_CASES.slice(0, -1).map((name, index) => `ok ${index + 1} - ${name}`);
  const missing = REQUIRED_LINUX_CASES.at(-1);
  lines.push(`# tests ${REQUIRED_LINUX_CASES.length - 1}`, `# pass ${REQUIRED_LINUX_CASES.length - 1}`,
    '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0');
  const result = evaluateLinuxTap(lines.join('\n'));
  assert.equal(result.summary.fail, 0);
  assert.equal(result.summary.skipped, 0);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, [missing]);
});

test('V061-LINUX-4 verifier covers POSIX process/filesystem cases plus target/rollback injection', () => {
  assert.ok(LINUX_TEST_FILES.includes('test/v061-extras-safety.test.js'));
  assert.ok(LINUX_TEST_FILES.includes('test/linux-v061-extras-safety.test.mjs'));
  for (const pattern of [/SIGKILL/, /actual special files/, /UNIX domain socket/, /EXDEV/, /rollback/, /install rename failure/]) {
    assert.ok(REQUIRED_LINUX_CASES.some((name) => pattern.test(name)), `missing required case pattern ${pattern}`);
  }
});

test('V061-LINUX-5 required scenario names match executable tests in the runner manifest', async () => {
  const linuxSource = await readFile(new URL('./linux-v061-extras-safety.test.mjs', import.meta.url), 'utf8');
  const portableSource = await readFile(new URL('./v061-extras-safety.test.js', import.meta.url), 'utf8');
  const linuxOnly = REQUIRED_LINUX_CASES.filter((name) => /actual kernel EXDEV|UNIX domain socket/.test(name));
  assert.equal(linuxOnly.length, 2);
  for (const name of REQUIRED_LINUX_CASES) {
    const source = linuxOnly.includes(name) ? linuxSource : portableSource;
    assert.ok(source.includes(`test('${name}'`), `suite lacks test named ${name}`);
  }
});
