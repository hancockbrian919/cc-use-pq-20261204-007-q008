import { planOf } from '../campaign/plan.mjs';
import { releaseOf } from '../catalog/releases.mjs';
import { ensure, fields, own, stamp } from '../protocol/value.mjs';
import { replacementOf } from '../maintenance/replacement.mjs';
import { stationOf } from '../stations/slots.mjs';
import { keyOf } from '../trust/keys.mjs';
import { familyOf, permit } from '../trust/scope.mjs';
import { checkSample, proofView } from './trial-proof.mjs';

// 核验更换案例中归档的、属于已退役物理载体的那次试启证据。
// 旧载体证据使用旧签名资格原样验签，绝不与新载体的当次试启拼接。
export function replacementProofView(state, actor, raw) {
  fields(raw, ['replacement', 'plan']);
  permit(state, actor, 'auditor');
  const record = replacementOf(state, raw.replacement);
  const adjudication = own(record.adjudications, raw.plan);
  ensure(adjudication, 'replacement_work', '该更换事项没有收尾此工作单');
  const archived = adjudication.archived;
  const station = stationOf(state, record.station);
  const key = keyOf(state, archived.key);
  const family = familyOf(state, station.family);
  const release = releaseOf(state, archived.release);

  if (!archived.trial) {
    return {
      replacement: record.id, plan: raw.plan, station: station.id,
      carrier: archived.carrier, decision: adjudication.decision,
      kind: 'prestage-only', verified: true,
      stage: archived.stage, slot: archived.slot, manifest: archived.manifest,
      archivedAt: adjudication.at, closedBy: adjudication.by, observed: [],
    };
  }

  const trial = archived.trial;
  ensure(stamp(trial.samples) === trial.proof, 'trial_archive_digest', '旧载体证据集与归档摘要不同');
  const workLike = {
    observationKey: archived.key, trial: trial.id, nonce: trial.nonce,
    activated: trial.activated, deadline: trial.deadline, staged: archived.stagedAt,
  };
  const checked = Object.entries(trial.samples)
    .sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([channel, sample]) =>
      checkSample(channel, sample, key, workLike, archived.stagedAt, station, family, release));

  return {
    replacement: record.id, plan: raw.plan, station: station.id,
    carrier: archived.carrier, decision: adjudication.decision,
    kind: 'interrupted-trial', status: 'closed-on-retired-carrier',
    trial: trial.id, proof: trial.proof,
    signer: key.id, keyFingerprint: key.fingerprint, keyWithdrawal: key.withdrawal,
    closedAt: adjudication.at, closedBy: adjudication.by,
    observed: checked, verified: true,
  };
}

// 同一逻辑台位、同一工作单下：分别核验旧载体归档尝试与新载体重办后的现行凭据。
export function carrierEvidenceView(state, actor, raw) {
  fields(raw, ['station', 'plan']);
  permit(state, actor, 'auditor');
  const station = stationOf(state, raw.station);
  const plan = planOf(state, raw.plan);
  const oldAttempts = [];
  for (const record of Object.values(state.replacements ?? {})) {
    if (record.station !== station.id) continue;
    if (!own(record.adjudications, plan.id)) continue;
    oldAttempts.push(replacementProofView(state, actor, { replacement: record.id, plan: plan.id }));
  }
  let currentTrial = null;
  const work = own(plan.progress, station.id);
  if (work?.trial && work.proof && !['staged', 'trial'].includes(work.status)) {
    currentTrial = proofView(state, actor, { plan: plan.id, station: station.id });
  }
  return {
    station: station.id, plan: plan.id, currentCarrier: station.carrier,
    oldCarrierAttempts: oldAttempts, currentTrial,
    separation: {
      oldCarriers: [...new Set(oldAttempts.map((item) => item.carrier))],
      currentSigner: currentTrial?.signer ?? station.key,
      mixedCarrierTrial: false,
    },
  };
}
