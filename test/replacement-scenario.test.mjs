import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const scenario = fileURLToPath(new URL('../examples/replacement.mjs', import.meta.url));

test('the CLI replacement scenario performs replacement, re-trial and separate evidence verification', () => {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', scenario], {
    encoding: 'utf8', timeout: 120000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.scenario, 'station-replacement-q008');
  assert.equal(summary.carriedFloorAtHandover, 3);
  assert.equal(summary.floorAfterRerun, 8);
  assert.equal(summary.floorAfterNextHandling, 12);
  assert.equal(summary.oldEvidenceSigner, 'old-key');
  assert.equal(summary.newEvidenceSigner, 'new-key');
  assert.deepEqual(summary.oldEvidenceChannels, ['latency', 'profile']);
  assert.deepEqual(summary.newEvidenceChannels, ['latency', 'loss', 'profile']);
  assert.equal(summary.inspect, 'consistent');
  assert.equal(summary.auditSeq, 44);
});
