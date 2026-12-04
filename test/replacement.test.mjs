import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, keyPair, keyReceipt, observation } from '../examples/fixture.mjs';
import { inspectState } from '../inspection/invariants.mjs';
import { stamp } from '../protocol/value.mjs';
import { setup } from './support.mjs';

function registerStationKey(f, id, seconds) {
  const key = keyPair(id);
  f.put(key.id, 'admin', seconds, { ...keyReceipt('station', key), starts: at(seconds), ends: at(3600) });
  return key;
}

function handoverMaterial(caseId, keyId, carrierId, carrierProof, factoryProof, extra = {}) {
  return {
    kind: 'handover-station', replacement: caseId,
    carrier: { id: carrierId, proof: carrierProof, label: '更换合成载体' },
    key: keyId, factoryProof, slot: 'a', note: '核准真实载体、签名资格与初始槽位材料', ...extra,
  };
}

test('full replacement story carries the confirmed floor and keeps old/new carrier evidence separately verifiable', (t) => {
  const f = setup();
  t.after(() => f.db.close());

  // 旧载体先完成一次确认试启，确立原台位已确认的版本下限 3。
  const floorPkg = f.accept('rel-floor', 3);
  const floorPlan = f.propose('work-floor', floorPkg.id, 10);
  f.approve(floorPlan, 11);
  f.stage(floorPlan, 'bench-a', floorPkg, 20);
  const floorTrial = f.activate(floorPlan, 'bench-a', 21);
  f.sample(floorTrial, floorPkg, 22);
  const floorConfirm = f.confirm(floorTrial, 25);
  assert.equal(floorConfirm.floor, 3);

  // 损坏发生在另一个已批准试点“已预装、部分回证、尚未确认”的时期。
  const nextPkg = f.accept('rel-next', 8, 27);
  const nextPlan = f.propose('work-next', nextPkg.id, 28, { starts: at(28), ends: at(600) });
  f.approve(nextPlan, 29);
  f.stage(nextPlan, 'bench-a', nextPkg, 30);
  const oldTrial = f.activate(nextPlan, 'bench-a', 31);
  assert.equal(oldTrial.slot, 'a');
  f.observe(oldTrial, nextPkg.id, 'profile', 32, { manifest: nextPkg.manifest, isolated: true }, 32);
  f.observe(oldTrial, nextPkg.id, 'latency', 33, { value: 18 }, 33);

  // 维护员发起台架更换。
  const request = f.put('replace-a', 'planner', 34, {
    kind: 'replace-station', station: 'bench-a', reason: '模拟载体损坏，台位编号与柜位记录一致',
  });
  const caseId = request.id;
  assert.equal(request.oldCarrier, 'carrier-bench-a');
  assert.equal(request.status, 'open');
  assert.equal(request.scope.find((row) => row.plan === nextPlan.id).classification, 'interrupted-open');
  assert.throws(() => f.put('replace-again', 'planner', 35,
    { kind: 'replace-station', station: 'bench-a', reason: '重复发起' }), { code: 'replacement_open' });

  // 新载体的签名资格先由管理员登记（独立凭据窗口）。
  const newKey = registerStationKey(f, 'bench-a-new', 36);

  // 更换办理中不能用单独换钥绕过载体交割。
  assert.throws(() => f.put('rebind-during', 'controller', 37, {
    kind: 'rebind-station', station: 'bench-a', key: newKey.id, reason: '试图只换公钥', proof: stamp('shortcut'),
  }), { code: 'replacement_open' });

  const carrierProof = stamp('carrier-bench-a-new');
  const factoryProof = stamp('factory-bench-a-new');
  const material = handoverMaterial(caseId, newKey.id, 'carrier-bench-a-new', carrierProof, factoryProof);

  // 未完事项未收尾前，交割被拒绝。
  assert.throws(() => f.put('handover-early', 'controller', 38, material), { code: 'replacement_work_open' });

  // 主管正式收尾未完试点，并允许按原批准范围在新载体重办。
  const closed = f.put('close-next', 'controller', 39, {
    kind: 'close-replacement', replacement: caseId, plan: nextPlan.id, decision: 'rerun',
    note: '损坏时已预装并收录两条回证，准在新载体按原范围重办',
  });
  assert.equal(closed.decision, 'rerun');
  assert.equal(closed.closed.status, 'rolled-back');
  assert.equal(closed.archivedTrial, oldTrial.trial);
  const oldProof = closed.archivedProof;
  assert.ok(oldProof);
  assert.throws(() => f.put('close-again', 'controller', 40, {
    kind: 'close-replacement', replacement: caseId, plan: nextPlan.id, decision: 'rerun', note: '重复收尾',
  }), { code: 'replacement_adjudicated' });

  // 独立人员办理交割（controller 与发起人 planner 是不同人员）。
  const handed = f.put('handover-a', 'controller', 41, material);
  assert.equal(handed.id, caseId);
  assert.equal(handed.oldCarrier, 'carrier-bench-a');
  assert.equal(handed.carrier, 'carrier-bench-a-new');
  assert.equal(handed.floor, 3);
  assert.equal(handed.floorCarried, true);
  assert.equal(handed.boot, 'a');
  assert.deepEqual(handed.verified.carrier, { id: 'carrier-bench-a-new', proof: carrierProof, label: '更换合成载体', status: 'active' });
  assert.equal(handed.verified.key.id, newKey.id);
  assert.match(handed.verified.key.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(handed.verified.key.purpose, 'station');
  assert.deepEqual(handed.verified.slot, { position: 'a', basis: 'factory-restore', version: 0, proof: factoryProof });
  assert.deepEqual(handed.adjudications, { [nextPlan.id]: 'rerun' });

  const after = f.view('station', { station: 'bench-a' }, 41);
  assert.equal(after.carrier, 'carrier-bench-a-new');
  assert.equal(after.carrierStatus, 'active');
  assert.equal(after.carrierGeneration, 2);
  assert.equal(after.key, newKey.id);
  assert.equal(after.floor, 3);
  assert.equal(after.boot, 'a');
  assert.equal(after.slots.a.version, 0);
  assert.equal(after.slots.a.manifest, null);
  assert.equal(after.slots.a.proof, factoryProof);
  assert.equal(after.slots.b, null);
  assert.equal(after.reservation, null);
  assert.equal(after.trial, null);

  // 新载体初始槽位的工厂恢复材料可经 slot-custody 核验，且下限仍为 3。
  const factoryCustody = f.view('slot-custody', { station: 'bench-a', slot: 'a' }, 41);
  assert.equal(factoryCustody.basis, 'recovered-factory');
  assert.equal(factoryCustody.floor, 3);
  assert.equal(factoryCustody.version, 0);
  assert.equal(factoryCustody.recovery.proof, factoryProof);

  // 旧载体归档槽位仍可核验原确认试启与原批准来路。
  const oldCustody = f.view('slot-custody', { station: 'bench-a', slot: 'b', carrier: 'carrier-bench-a' }, 41);
  assert.equal(oldCustody.carrier, 'carrier-bench-a');
  assert.equal(oldCustody.version, 3);
  assert.equal(oldCustody.plan, floorPlan.id);
  assert.equal(oldCustody.active, false);
  assert.equal(oldCustody.proof.proof, floorConfirm.proof);

  // 旧载体上那次中断试启的证据用旧钥独立验签。
  const oldEvidence = f.view('replacement-proof', { replacement: caseId, plan: nextPlan.id }, 42);
  assert.equal(oldEvidence.verified, true);
  assert.equal(oldEvidence.carrier, 'carrier-bench-a');
  assert.equal(oldEvidence.signer, 'bench-a-key');
  assert.equal(oldEvidence.trial, oldTrial.trial);
  assert.equal(oldEvidence.proof, oldProof);
  assert.deepEqual(oldEvidence.observed.map((row) => row.channel).sort(), ['latency', 'profile']);
  assert.ok(oldEvidence.observed.every((row) => row.confirmed === true));

  // 旧设备迟来的回证不能写到新台位：旧试启已不存在。
  const lateOld = observation(f.known['bench-a'], oldTrial, nextPkg.id, 'loss', 42, { value: 3 }, 42);
  assert.throws(() => f.submit('late-old-loss', 'operator', 42, lateOld), { code: 'trial_binding' });
  // 新钥签给旧试启同样无法绑定。
  const newOnOld = observation(newKey, { station: 'bench-a', trial: oldTrial.trial, nonce: oldTrial.nonce },
    nextPkg.id, 'loss', 43, { value: 3 }, 43);
  assert.throws(() => f.submit('new-key-on-old', 'operator', 43, newOnOld), { code: 'trial_binding' });

  // 凭 rerun 许可，同一已批准工作单在新载体按原范围重新预装、试启。
  const rerunStage = f.put('stage-next-rerun', 'operator', 44, {
    kind: 'stage', plan: nextPlan.id, station: 'bench-a', files: nextPkg.files,
  });
  assert.equal(rerunStage.slot, 'b');
  const rerunTrial = f.put('trial-next-rerun', 'operator', 45, {
    kind: 'activate', plan: nextPlan.id, station: 'bench-a', stage: 'stage-next-rerun',
  });
  assert.notEqual(rerunTrial.nonce, oldTrial.nonce);
  assert.equal(rerunTrial.previous, 'a');
  // 不同物理载体的材料不能拼成同一次试启：旧钥签新试启被拒。
  const oldOnNew = observation(f.known['bench-a'], rerunTrial, nextPkg.id, 'profile', 46,
    { manifest: nextPkg.manifest, isolated: true }, 46);
  assert.throws(() => f.submit('old-key-on-new', 'operator', 46, oldOnNew), { code: 'key_scope' });
  // 引用旧载体的预装请求号不能激活新试启。
  assert.throws(() => f.put('bad-activate', 'operator', 46, {
    kind: 'activate', plan: nextPlan.id, station: 'bench-a', stage: 'stage-work-next-bench-a',
  }), { code: 'activation_stage' });

  // 新载体用新签名资格提交三种回证并由独立人员确认。
  f.observe(rerunTrial, nextPkg.id, 'loss', 47, { value: 2 }, 47, newKey);
  f.observe(rerunTrial, nextPkg.id, 'profile', 48, { manifest: nextPkg.manifest, isolated: true }, 48, newKey);
  f.observe(rerunTrial, nextPkg.id, 'latency', 48, { value: 19 }, 48, newKey);
  const rerunConfirm = f.confirm(rerunTrial, 50);
  assert.equal(rerunConfirm.floor, 8);
  assert.ok(rerunConfirm.floor >= 3, '新下限不得低于原台位已确认下限');

  const newProof = f.view('trial-proof', { plan: nextPlan.id, station: 'bench-a' }, 51);
  assert.equal(newProof.verified, true);
  assert.equal(newProof.status, 'confirmed');
  assert.equal(newProof.signer, newKey.id);
  assert.equal(newProof.proof, rerunConfirm.proof);
  assert.deepEqual(newProof.observed.map((row) => row.channel).sort(), ['latency', 'loss', 'profile']);

  // 新旧证据在同一聚合视图中分别核验、互不混入。
  const both = f.view('carrier-evidence', { station: 'bench-a', plan: nextPlan.id }, 51);
  assert.equal(both.oldCarrierAttempts.length, 1);
  assert.equal(both.oldCarrierAttempts[0].signer, 'bench-a-key');
  assert.equal(both.oldCarrierAttempts[0].verified, true);
  assert.equal(both.currentTrial.signer, newKey.id);
  assert.equal(both.currentTrial.proof, rerunConfirm.proof);
  assert.deepEqual(both.separation.oldCarriers, ['carrier-bench-a']);

  // 更早的已确认试启证据仍按原钥可审计。
  const floorProof = f.view('trial-proof', { plan: floorPlan.id, station: 'bench-a' }, 51);
  assert.equal(floorProof.verified, true);
  assert.equal(floorProof.signer, 'bench-a-key');
  assert.equal(floorProof.status, 'confirmed');

  // 更换查询给出原台位审批处置结论。
  const detail = f.view('replacement', { station: 'bench-a' }, 51);
  assert.equal(detail.status, 'handed-over');
  assert.equal(detail.currentCarrier, 'carrier-bench-a-new');
  const byCase = f.view('replacement', { replacement: caseId }, 51);
  assert.equal(byCase.id, caseId);
  const aliasProof = f.view('replacement-evidence', { replacement: caseId, plan: nextPlan.id }, 51);
  assert.equal(aliasProof.verified, true);
  assert.equal(aliasProof.signer, 'bench-a-key');
  const nextRow = detail.scope.find((row) => row.plan === nextPlan.id);
  assert.equal(nextRow.classification, 'rerun-original-scope');
  assert.equal(nextRow.progress, 'confirmed');
  const floorRow = detail.scope.find((row) => row.plan === floorPlan.id);
  assert.equal(floorRow.classification, 'confirmed-history');

  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('a re-review decision terminates reuse of the original plan and a new approved plan runs on the new carrier', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-a', 3);
  const work = f.propose('work', pkg.id);
  f.approve(work);
  f.stage(work, 'bench-a', pkg, 20);
  const trial = f.activate(work, 'bench-a', 21);
  f.observe(trial, pkg.id, 'loss', 22, { value: 1 }, 22);

  f.put('replace', 'planner', 30, { kind: 'replace-station', station: 'bench-a', reason: '损坏' });
  const newKey = registerStationKey(f, 'bench-a-new2', 31);
  f.put('close', 'controller', 32, {
    kind: 'close-replacement', replacement: 'replace', plan: work.id, decision: 're-review',
    note: '试点范围与载体绑定存疑，须重新审核',
  });
  f.put('handover', 'controller', 33, handoverMaterial('replace', newKey.id, 'carrier-bench-a-new2',
    stamp('carrier-2'), stamp('factory-2')));

  const blocked = f.view('eligibility', { plan: work.id, station: 'bench-a' }, 34);
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, 'plan_rereview_required');

  // 原工作单不能在新载体上按原范围继续；重新提交并独立批准的新工作单可以。
  const work2 = f.propose('work-new', pkg.id, 35, { starts: at(35), ends: at(500) });
  f.approve(work2, 36);
  const staged = f.put('stage-work2', 'operator', 37, {
    kind: 'stage', plan: work2.id, station: 'bench-a', files: pkg.files,
  });
  assert.equal(staged.slot, 'b');
  assert.equal(f.view('station', { station: 'bench-a' }, 37).floor, 0);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('a staged-only damaged pilot is formally closed and the rerun grant permits re-staging on the new carrier', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const pkg = f.accept('rel-staged', 4);
  const plan = f.propose('work-staged', pkg.id, 10, { starts: at(20), ends: at(500) });
  f.approve(plan, 11);
  f.stage(plan, 'bench-a', pkg, 20);

  f.put('replace-staged', 'planner', 30, { kind: 'replace-station', station: 'bench-a', reason: '预装后设备损坏' });
  const key = registerStationKey(f, 'staged-new-key', 31);
  const closed = f.put('close-staged', 'controller', 32, {
    kind: 'close-replacement', replacement: 'replace-staged', plan: plan.id, decision: 'rerun', note: '仅预装未试启',
  });
  assert.equal(closed.closed.status, 'cancelled');
  assert.equal(closed.archivedTrial, null);

  const archive = f.view('replacement-proof', { replacement: 'replace-staged', plan: plan.id }, 33);
  assert.equal(archive.kind, 'prestage-only');
  assert.equal(archive.verified, true);
  assert.equal(archive.manifest, pkg.manifest);
  assert.equal(archive.stage, 'stage-work-staged-bench-a');

  f.put('handover-staged', 'controller', 34, handoverMaterial('replace-staged', key.id,
    'carrier-bench-a-staged', stamp('carrier-staged'), stamp('factory-staged')));
  const restaged = f.put('stage-staged-rerun', 'operator', 35, {
    kind: 'stage', plan: plan.id, station: 'bench-a', files: pkg.files,
  });
  assert.equal(restaged.slot, 'b');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('idle replacement validates the three materials and supports a second generation chain', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { pkg, work } = f.basic();
  f.stage(work, 'bench-a', pkg);
  const floorTrial = f.activate(work, 'bench-a');
  f.sample(floorTrial, pkg);
  const floorConfirm = f.confirm(floorTrial);
  assert.equal(floorConfirm.floor, 3);

  const req = f.put('req1', 'planner', 30, { kind: 'request-replacement', station: 'bench-a', reason: '计划内更换' });
  assert.equal(req.id, 'req1');
  const key1 = registerStationKey(f, 'carrier-key-1', 31);
  const material = handoverMaterial('req1', key1.id, 'carrier-x1', stamp('carrier-x1'), stamp('factory-x1'));

  // 职责分离：维护员不能办理交割。
  assert.throws(() => f.put('ho-bad-actor', 'planner', 32, { kind: 'handover-station', ...material }), { code: 'scope' });
  // 不能沿用原台位签名公钥。
  assert.throws(() => f.put('ho-same-key', 'controller', 32, {
    kind: 'handover-station', ...material, key: f.known['bench-a'].id,
  }), { code: 'station_key' });

  const ho1 = f.put('ho1', 'controller', 33, { kind: 'handover-station', ...material });
  assert.equal(ho1.floor, 3);
  assert.equal(ho1.carrier, 'carrier-x1');

  // 第二代更换：各类重复材料必须被拒。
  const key2 = registerStationKey(f, 'carrier-key-2', 34);
  f.put('req2', 'planner', 35, { kind: 'replace-station', station: 'bench-a', reason: '再次更换载体' });
  assert.throws(() => f.put('ho2-dup-factory', 'controller', 36, handoverMaterial('req2', key2.id, 'carrier-x2',
    stamp('carrier-x2'), stamp('factory-x1'))), { code: 'factory_proof_used' });
  assert.throws(() => f.put('ho2-dup-id', 'controller', 36, handoverMaterial('req2', key2.id, 'carrier-x1',
    stamp('carrier-x2'), stamp('factory-x2'))), { code: 'carrier_exists' });
  assert.throws(() => f.put('ho2-dup-proof', 'controller', 37, handoverMaterial('req2', key2.id, 'carrier-x2',
    stamp('carrier-x1'), stamp('factory-x2'))), { code: 'carrier_proof_used' });

  const ho2 = f.put('ho2', 'controller', 38, handoverMaterial('req2', key2.id, 'carrier-x2',
    stamp('carrier-x2'), stamp('factory-x2'), { carrier: { id: 'carrier-x2', proof: stamp('carrier-x2'), label: '第二代载体' } }));
  assert.equal(ho2.carrier, 'carrier-x2');
  assert.equal(ho2.floor, 3);

  const list = f.view('replacements', { pool: 'east' }, 39);
  assert.equal(list.total, 2);
  assert.deepEqual(list.items.map((row) => row.id), ['req1', 'req2']);
  const detail = f.view('replacement', { station: 'bench-a' }, 39);
  assert.equal(detail.id, 'req2');
  assert.deepEqual(detail.carrierChain.map((row) => row.id), ['carrier-x1', 'carrier-x2']);
  assert.equal(detail.carrierChain[0].status, 'retired');
  assert.equal(detail.carrierChain[1].status, 'active');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('variant document field shapes and alias kinds normalize to the same workflow', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const key = registerStationKey(f, 'variant-key', 10);
  const request = f.submit('v-req', 'planner', 11, {
    kind: 'station-replace', stationId: 'bench-c', description: '变体字段发起更换',
  });
  assert.equal(request.answer.id, 'v-req');

  const carrierProof = stamp('variant-carrier-material');
  const factoryProof = stamp('variant-factory-material');
  const handover = f.submit('v-ho', 'controller', 12, {
    kind: 'station-handover',
    id: 'v-req',
    carrier: { code: 'carrier-bench-c-v', material: carrierProof, title: '变体载体' },
    credential: { id: key.id },
    factory: { proof: factoryProof },
    slot: 'b',
    note: '变体字段交割',
  });
  assert.equal(handover.answer.carrier, 'carrier-bench-c-v');
  assert.equal(handover.answer.boot, 'b');
  assert.equal(handover.answer.verified.carrier.proof, carrierProof);
  assert.equal(handover.answer.verified.key.id, key.id);
  assert.equal(handover.answer.verified.slot.proof, factoryProof);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('alias operation kinds and exact-request retry preserve the original result', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const key = registerStationKey(f, 'alias-key', 10);
  const requestMaterial = { kind: 'station-replacement', station: 'bench-b', reason: '别名发起更换' };
  const first = f.submit('alias-req', 'planner', 11, requestMaterial);
  assert.equal(first.duplicate, false);
  assert.equal(first.answer.id, 'alias-req');
  const retry = f.submit('alias-req', 'planner', 12, requestMaterial);
  assert.equal(retry.duplicate, true);
  assert.deepEqual(retry.answer, first.answer);

  const hoMaterial = {
    kind: 'complete-replacement', replacement: 'alias-req',
    carrier: { id: 'carrier-bench-b-new', proof: stamp('alias-carrier'), label: '别名交割载体' },
    key: key.id, factoryProof: stamp('alias-factory'), slot: 'b', note: '别名交割',
  };
  const ho = f.put('alias-ho', 'controller', 13, hoMaterial);
  assert.equal(ho.carrier, 'carrier-bench-b-new');
  assert.equal(ho.boot, 'b');
  const hoRetry = f.submit('alias-ho', 'controller', 14, hoMaterial);
  assert.equal(hoRetry.duplicate, true);
  assert.equal(hoRetry.answer.carrier, 'carrier-bench-b-new');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});
