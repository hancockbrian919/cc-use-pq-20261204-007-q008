// 台架更换全流程实办演练（通过 CLI 操作本地 SQLite 台账）：
//   维护员发起更换 -> 主管收尾损坏载体上的未完试点并裁定重办 ->
//   独立人员交割新载体（真实载体 / 签名资格 / 初始槽位材料）->
//   新载体按原批准范围重新试启 -> 新旧证据分别核验 ->
//   原批准与携带的安全下限继续参与下一次办理。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stamp } from '../protocol/value.mjs';
import { at, directory, keyPair, keyReceipt, observation, packageDocuments } from './fixture.mjs';

const entry = fileURLToPath(new URL('../cli/bench.mjs', import.meta.url));

const roster = {
  site: '合成通信台架更换演练',
  families: [{ id: 'link-bench', title: '合成通信族', latency: 25, loss: 10, sampleTimeout: 120, stationLimit: 14 }],
  pools: [{ id: 'east', title: '东台区', family: 'link-bench', trialLimit: 2 }],
  people: [
    { id: 'admin', roles: ['admin'], pools: [] },
    { id: 'audit', roles: ['auditor'], pools: [] },
    { id: 'planner', roles: ['maintainer'], pools: ['east'] },
    { id: 'supervisor', roles: ['controller'], pools: ['east'] },
    { id: 'handover', roles: ['controller'], pools: ['east'] },
    { id: 'operator', roles: ['operator'], pools: ['east'] },
  ],
};

directory((location) => {
  const file = join(location, 'replacement.sqlite');
  const run = (action, actor, args, data, exit = 0) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry, file, action, actor, ...args], {
      input: data === undefined ? '' : JSON.stringify(data), encoding: 'utf8',
    });
    assert.equal(result.status, exit, `CLI ${action} ${actor} 意外退出: ${result.stderr || result.stdout}`);
    return JSON.parse(exit === 0 ? result.stdout : result.stderr);
  };
  const put = (id, actor, seconds, action) => {
    const result = run('submit', actor, [at(seconds), id, '-'], action);
    return result.answer;
  };
  const putFail = (id, actor, seconds, action, code) => {
    const error = run('submit', actor, [at(seconds), id, '-'], action, 1);
    assert.equal(error.code, code, `期望拒绝码 ${code}，实际 ${error.code}: ${error.message}`);
    return error;
  };
  const view = (actor, seconds, name, args) => run('query', actor, [at(seconds), '-'], { view: name, args });
  const approve = (id, prepared, seconds = 11, by = 'supervisor') =>
    put('approve-' + id, by, seconds, { kind: 'approve-plan', plan: prepared.id, fingerprint: prepared.fingerprint, note: '独立核准确定范围指纹' });
  const samples = (trial, releaseId, key, channels) => {
    for (const [channel, seconds, body] of channels) {
      put('ev-' + trial.trial + '-' + channel, 'operator', seconds,
        observation(key, trial, releaseId, channel, seconds, body));
    }
  };

  // 0) 建立名册与凭据。
  run('init', 'admin', [at(0), 'init', '-'], roster);
  const keys = Object.fromEntries(['supplier', 'inspector', 'old', 'backup'].map((name) => {
    const key = keyPair(name + '-key');
    return [name, key];
  }));
  for (const [name, key] of Object.entries(keys)) {
    put(key.id, 'admin', 1, keyReceipt(name.startsWith('old') || name === 'backup' ? 'station' : name, key));
  }
  put('bench-a', 'planner', 2, { kind: 'enroll-station', pool: 'east', label: '合成通信台架 bench-a（旧载体）', key: keys.old.id });
  put('bench-b', 'planner', 2, { kind: 'enroll-station', pool: 'east', label: '合成通信台架 bench-b（同班组队列成员）', key: keys.backup.id });

  // 工作单按逻辑台位编号排定；队列含两名台位，试点仅 bench-a（符合队列与试点分离规则）。
  const planDoc = (id, release, start, end, note = '按逻辑台位编号安排的合成试启') => ({
    kind: 'submit-plan', pool: 'east', release, stations: ['bench-a', 'bench-b'], pilots: ['bench-a'],
    minimum: 1, concurrent: 1, starts: at(start), ends: at(end), note,
  });

  // 1) 旧载体上完成一次确认试启，确立原台位版本下限 3。
  const floorPkg = packageDocuments('rel-floor', 3, keys.supplier, keys.inspector);
  const floorRelease = put('rel-floor', 'admin', 8, floorPkg.action);
  const floorPlan = put('work-floor', 'planner', 10, planDoc('work-floor', 'rel-floor', 10, 700));
  approve('work-floor', floorPlan, 11);
  put('stage-floor', 'operator', 20, { kind: 'stage', plan: 'work-floor', station: 'bench-a', files: floorPkg.files });
  const floorTrial = put('trial-floor', 'operator', 21,
    { kind: 'activate', plan: 'work-floor', station: 'bench-a', stage: 'stage-floor' });
  samples(floorTrial, 'rel-floor', keys.old, [
    ['loss', 23, { value: 2 }],
    ['profile', 24, { manifest: floorRelease.manifest, isolated: true }],
    ['latency', 24, { value: 19 }],
  ]);
  const floorConfirm = put('confirm-floor', 'supervisor', 26,
    { kind: 'confirm', station: 'bench-a', trial: floorTrial.trial, nonce: floorTrial.nonce, note: '旧载体独立确认' });
  assert.equal(floorConfirm.floor, 3, '原台位已确认下限应为 3');

  // 2) 损坏发生在新工作单试点“已预装、部分回证、未确认”期间。
  const nextPkg = packageDocuments('rel-next', 8, keys.supplier, keys.inspector);
  const nextRelease = put('rel-next', 'admin', 28, nextPkg.action);
  const nextPlan = put('work-next', 'planner', 30, planDoc('work-next', 'rel-next', 30, 700, '损坏时在办的试点工作单'));
  approve('work-next', nextPlan, 31);
  put('stage-next-old', 'operator', 32, { kind: 'stage', plan: 'work-next', station: 'bench-a', files: nextPkg.files });
  const oldTrial = put('trial-next-old', 'operator', 33,
    { kind: 'activate', plan: 'work-next', station: 'bench-a', stage: 'stage-next-old' });
  samples(oldTrial, 'rel-next', keys.old, [
    ['profile', 34, { manifest: nextRelease.manifest, isolated: true }],
    ['latency', 35, { value: 18 }],
  ]);

  // 3) 维护员发起台架更换（同一逻辑台位编号 bench-a）。
  const request = put('replace-a', 'planner', 37, {
    kind: 'replace-station', station: 'bench-a', reason: '模拟设备损坏，按逻辑台位 bench-a 更换合成设备',
  });
  const caseId = request.id;
  assert.equal(request.oldCarrier, 'carrier-bench-a');
  assert.equal(request.scope.find((row) => row.plan === 'work-next').classification, 'interrupted-open');

  // 新设备的签名资格由管理员先行登记（独立凭据、独立公钥）。
  const newKey = keyPair('new-key');
  put(newKey.id, 'admin', 38, { ...keyReceipt('station', newKey), starts: at(38), ends: at(3600) });

  // 4) 反例：更换办理中不能只换签名公钥；维护员不能自办交割；未完事项未收尾不能交割。
  putFail('rebind-shortcut', 'supervisor', 39, {
    kind: 'rebind-station', station: 'bench-a', key: newKey.id, reason: '试图借换钥继承槽位事实', proof: 'a'.repeat(64),
  }, 'replacement_open');
  putFail('handover-by-maintainer', 'planner', 40, {
    kind: 'handover-station', replacement: caseId,
    carrier: { id: 'carrier-bench-a-new', proof: 'b'.repeat(64) }, key: newKey.id,
    factoryProof: 'c'.repeat(64), note: '维护员自办交割',
  }, 'scope');
  putFail('handover-before-close', 'handover', 41, {
    kind: 'handover-station', replacement: caseId,
    carrier: { id: 'carrier-bench-a-new', proof: 'b'.repeat(64), label: '新合成载体' },
    key: newKey.id, factoryProof: 'c'.repeat(64), slot: 'a', note: '未收尾即交割',
  }, 'replacement_work_open');

  // 5) 主管把损坏载体上的未完试点正式收尾，并裁定允许在新设备上按原范围重办。
  const closed = put('close-next', 'supervisor', 42, {
    kind: 'close-replacement', replacement: caseId, plan: 'work-next', decision: 'rerun',
    note: '旧载体仅预装并回证两条，正式收尾；准在新载体按原批准范围重办',
  });
  assert.equal(closed.decision, 'rerun');
  assert.equal(closed.closed.status, 'rolled-back');
  const oldProof = closed.archivedProof;
  putFail('close-twice', 'supervisor', 43, {
    kind: 'close-replacement', replacement: caseId, plan: 'work-next', decision: 'rerun', note: '重复收尾',
  }, 'replacement_adjudicated');

  // 6) 独立人员办理交割：逐项核准真实载体、签名资格、初始实际槽位材料。
  const carrierDigest = stamp('carrier-bench-a-new-real-material');
  const factoryDigest = stamp('factory-restore-bench-a-new-qualified');
  const handed = put('handover-a', 'handover', 44, {
    kind: 'handover-station', replacement: caseId,
    carrier: { id: 'carrier-bench-a-new', proof: carrierDigest, label: '合成新载体 02（真实载体材料已核）' },
    key: newKey.id, factoryProof: factoryDigest, slot: 'a',
    note: '独立核准载体来历、新站签资格窗口与合格工厂恢复初始槽位后交割',
  });
  assert.equal(handed.carrier, 'carrier-bench-a-new');
  assert.equal(handed.floor, 3, '交割后版本下限必须沿用原台位已确认下限');
  assert.equal(handed.floorCarried, true);
  assert.equal(handed.verified.key.id, newKey.id);
  assert.equal(handed.verified.slot.basis, 'factory-restore');
  putFail('handover-repeat', 'handover', 45, {
    kind: 'handover-station', replacement: caseId,
    carrier: { id: 'carrier-bench-a-new', proof: carrierDigest }, key: newKey.id,
    factoryProof: factoryDigest, note: '重复交割',
  }, 'replacement_closed');

  const stationAfter = view('audit', 45, 'station', { station: 'bench-a' });
  assert.equal(stationAfter.carrier, 'carrier-bench-a-new');
  assert.equal(stationAfter.key, newKey.id);
  assert.equal(stationAfter.floor, 3);
  assert.equal(stationAfter.boot, 'a');
  assert.equal(stationAfter.slots.a.version, 0);
  assert.equal(stationAfter.slots.a.proof, factoryDigest);
  assert.equal(stationAfter.slots.b, null);

  // 7) 旧载体的迟来回证与跨载体签名一律不能写入新台位/新试启。
  const lateReceipt = observation(keys.old, oldTrial, 'rel-next', 'loss', 46, { value: 3 });
  putFail('late-old-receipt', 'operator', 46, lateReceipt, 'trial_binding');
  const newKeyToOldTrial = observation(newKey, { station: 'bench-a', trial: oldTrial.trial, nonce: oldTrial.nonce },
    'rel-next', 'loss', 47, { value: 3 });
  putFail('new-key-to-old-trial', 'operator', 47, newKeyToOldTrial, 'trial_binding');

  // 8) 班组用同一原批准工作单在新载体上重新预装、重新试启（不同 nonce、不同钥）。
  const rerunStage = put('stage-next-new', 'operator', 49,
    { kind: 'stage', plan: 'work-next', station: 'bench-a', files: nextPkg.files });
  assert.equal(rerunStage.slot, 'b');
  const newTrial = put('trial-next-new', 'operator', 50,
    { kind: 'activate', plan: 'work-next', station: 'bench-a', stage: 'stage-next-new' });
  assert.notEqual(newTrial.nonce, oldTrial.nonce, '新旧试启必须是不同启动绑定');
  assert.equal(newTrial.previous, 'a');
  const oldKeyToNewTrial = observation(keys.old, newTrial, 'rel-next', 'profile', 51,
    { manifest: nextRelease.manifest, isolated: true });
  putFail('old-key-to-new-trial', 'operator', 51, oldKeyToNewTrial, 'key_scope');
  putFail('activate-with-old-stage', 'operator', 51, {
    kind: 'activate', plan: 'work-next', station: 'bench-a', stage: 'stage-next-old',
  }, 'activation_stage');

  samples(newTrial, 'rel-next', newKey, [
    ['loss', 52, { value: 2 }],
    ['profile', 53, { manifest: nextRelease.manifest, isolated: true }],
    ['latency', 53, { value: 19 }],
  ]);
  const rerunConfirm = put('confirm-next-new', 'supervisor', 55,
    { kind: 'confirm', station: 'bench-a', trial: newTrial.trial, nonce: newTrial.nonce, note: '独立确认新载体试启' });
  assert.equal(rerunConfirm.floor, 8, '新载体确认后下限抬到 8，且从未低于携带的 3');

  // 9) 新旧证据分别核验。
  const newProof = view('audit', 56, 'trial-proof', { plan: 'work-next', station: 'bench-a' });
  assert.equal(newProof.verified, true);
  assert.equal(newProof.status, 'confirmed');
  assert.equal(newProof.signer, newKey.id);
  assert.equal(newProof.proof, rerunConfirm.proof);
  const oldProofView = view('audit', 57, 'replacement-proof', { replacement: caseId, plan: 'work-next' });
  assert.equal(oldProofView.verified, true);
  assert.equal(oldProofView.carrier, 'carrier-bench-a');
  assert.equal(oldProofView.signer, keys.old.id);
  assert.equal(oldProofView.trial, oldTrial.trial);
  assert.equal(oldProofView.proof, oldProof);
  assert.deepEqual(oldProofView.observed.map((row) => row.channel).sort(), ['latency', 'profile']);
  const separated = view('audit', 58, 'carrier-evidence', { station: 'bench-a', plan: 'work-next' });
  assert.equal(separated.oldCarrierAttempts[0].signer, keys.old.id);
  assert.equal(separated.currentTrial.signer, newKey.id);
  assert.deepEqual(separated.separation.oldCarriers, ['carrier-bench-a']);
  const oldFloorCustody = view('audit', 59, 'slot-custody', { station: 'bench-a', slot: 'b', carrier: 'carrier-bench-a' });
  assert.equal(oldFloorCustody.plan, 'work-floor');
  assert.equal(oldFloorCustody.version, 3);
  assert.equal(oldFloorCustody.proof.proof, floorConfirm.proof);
  const newSlotCustody = view('audit', 59, 'slot-custody', { station: 'bench-a', slot: 'b' });
  assert.equal(newSlotCustody.plan, 'work-next');
  assert.equal(newSlotCustody.version, 8);
  assert.equal(newSlotCustody.proof.proof, rerunConfirm.proof);
  const floorHistoryProof = view('audit', 60, 'trial-proof', { plan: 'work-floor', station: 'bench-a' });
  assert.equal(floorHistoryProof.verified, true);
  assert.equal(floorHistoryProof.signer, keys.old.id);
  const replacementView = view('audit', 61, 'replacement', { station: 'bench-a' });
  assert.equal(replacementView.status, 'handed-over');
  assert.equal(replacementView.floor, 8);
  assert.equal(replacementView.scope.find((row) => row.plan === 'work-next').classification, 'rerun-original-scope');

  // 10) 更换并恢复通信后，原批准与安全下限继续参与下一次办理：
  //     低于现下限的旧版本被拒，更高版本的新工作单可正常办理到底。
  const followPkg = packageDocuments('rel-follow', 12, keys.supplier, keys.inspector);
  const followRelease = put('rel-follow', 'admin', 62, followPkg.action);
  const followPlan = put('work-follow', 'planner', 64, planDoc('work-follow', 'rel-follow', 64, 900, '更换后的下一次办理'));
  approve('work-follow', followPlan, 65);
  const eligibility = view('audit', 66, 'eligibility', { plan: 'work-follow', station: 'bench-a' });
  assert.equal(eligibility.eligible, true);
  assert.equal(eligibility.floor, 8);

  const oldVerPlan = put('work-oldver', 'planner', 67, planDoc('work-oldver', 'rel-floor', 67, 900, '试图用低于下限的旧版本'));
  approve('work-oldver', oldVerPlan, 68);
  putFail('stage-old-version', 'operator', 69, {
    kind: 'stage', plan: 'work-oldver', station: 'bench-a', files: floorPkg.files,
  }, 'rollback_floor');

  put('stage-follow', 'operator', 70, { kind: 'stage', plan: 'work-follow', station: 'bench-a', files: followPkg.files });
  const followTrial = put('trial-follow', 'operator', 71,
    { kind: 'activate', plan: 'work-follow', station: 'bench-a', stage: 'stage-follow' });
  samples(followTrial, 'rel-follow', newKey, [
    ['loss', 72, { value: 1 }],
    ['profile', 73, { manifest: followRelease.manifest, isolated: true }],
    ['latency', 73, { value: 20 }],
  ]);
  const followConfirm = put('confirm-follow', 'supervisor', 75,
    { kind: 'confirm', station: 'bench-a', trial: followTrial.trial, nonce: followTrial.nonce, note: '更换后下次办理独立确认' });
  assert.equal(followConfirm.floor, 12);

  // 11) 独立检查与审计。
  const inspect = run('inspect', 'audit', []);
  assert.equal(inspect.status, 'consistent', JSON.stringify(inspect.issues));
  const audit = run('audit', 'audit', []);
  assert.equal(audit.status, 'verified');
  const finalStation = view('audit', 76, 'station', { station: 'bench-a' });
  assert.equal(finalStation.floor, 12);
  assert.equal(finalStation.carrier, 'carrier-bench-a-new');
  assert.equal(finalStation.key, newKey.id);

  console.log(JSON.stringify({
    scenario: 'station-replacement-q008',
    floorBeforeReplacement: 3,
    carriedFloorAtHandover: handed.floor,
    oldCase: caseId,
    oldTrial: oldTrial.trial,
    newTrial: newTrial.trial,
    floorAfterRerun: rerunConfirm.floor,
    floorAfterNextHandling: followConfirm.floor,
    oldEvidenceSigner: oldProofView.signer,
    newEvidenceSigner: newProof.signer,
    oldEvidenceChannels: oldProofView.observed.map((row) => row.channel).sort(),
    newEvidenceChannels: newProof.observed.map((row) => row.channel).sort(),
    inspect: inspect.status,
    auditSeq: audit.seq,
    auditHash: audit.hash,
  }, null, 2));
});
