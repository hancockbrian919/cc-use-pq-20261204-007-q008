import { planLive, planOf, recordProgress } from '../campaign/plan.mjs';
import { ensure, fields, named, option, own, phrase, stamp } from '../protocol/value.mjs';
import { carrierOf, carrierOfStation } from '../stations/carriers.mjs';
import { factory, stationOf } from '../stations/slots.mjs';
import { keyOf, keyValid } from '../trust/keys.mjs';
import { permit } from '../trust/scope.mjs';
import { unwind } from './recovery.mjs';

const decisions = {
  rerun: 'rerun', redo: 'rerun', rerun_original: 'rerun', 're-run': 'rerun',
  allow: 'rerun', allowed: 'rerun', approve: 'rerun', approved: 'rerun', yes: 'rerun',
  continue: 'rerun', 'allow-rerun': 'rerun', 'rerun-allowed': 'rerun',
  're-review': 're-review', rereview: 're-review', reapprove: 're-review', 're-audit': 're-review',
  review: 're-review', reject: 're-review', denied: 're-review', 'new-plan': 're-review',
};

function caseIdOf(raw) {
  return raw.replacement ?? raw.case ?? raw.replacementId ?? raw.requestId ?? raw.request ?? raw.id;
}

function pickDigest(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[0-9a-f]{64}$/.test(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      const nested = candidate.proof ?? candidate.digest ?? candidate.material ?? candidate.sha256;
      if (typeof nested === 'string' && /^[0-9a-f]{64}$/.test(nested)) return nested;
    }
  }
  return undefined;
}

export function replacementOf(state, id) {
  return indexedReplacement(state, id);
}

function indexedReplacement(state, id) {
  const key = named(id, '更换事项');
  const record = own(state.replacements ?? {}, key);
  ensure(record, 'replacement_unknown', '台架更换事项不存在');
  return record;
}

function asDigest(value, code = 'digest', message = '需要小写 SHA-256 摘要') {
  ensure(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value), code, message);
  return value;
}

// 兼容不同办理文档的字段写法，归一化为规范材料。
function normalizeRequest(raw) {
  return {
    kind: 'replace-station',
    station: raw.station ?? raw.stationId ?? raw.bench ?? raw.benchId,
    reason: raw.reason ?? raw.note ?? raw.cause ?? raw.description,
  };
}

function normalizeClose(raw) {
  let decision = raw.decision;
  if (decision === undefined) {
    if (raw.allowRerun === true || raw.rerun === true || raw.canRerun === true || raw.allow === true) decision = 'rerun';
    else if (raw.rereview === true || raw.reReview === true || raw.reapprove === true || raw.rereviewRequired === true) {
      decision = 're-review';
    }
  }
  if (typeof decision === 'string') decision = decisions[decision.toLowerCase()] ?? decision;
  return {
    kind: 'close-replacement',
    replacement: caseIdOf(raw),
    plan: raw.plan ?? raw.planId ?? raw.work,
    decision,
    note: raw.note ?? raw.reason ?? raw.disposition ?? '主管收尾损坏载体上的未完事项',
  };
}

function normalizeHandover(raw) {
  const carrierObject = raw.carrier && typeof raw.carrier === 'object' ? raw.carrier : null;
  const credentialSource = raw.credential && typeof raw.credential === 'object' ? raw.credential : null;
  const factorySource = raw.factory && typeof raw.factory === 'object' ? raw.factory :
    raw.factoryRecovery && typeof raw.factoryRecovery === 'object' ? raw.factoryRecovery :
    raw.initialSlot && typeof raw.initialSlot === 'object' ? raw.initialSlot : null;
  const carrierId = carrierObject
    ? (carrierObject.id ?? carrierObject.carrierId ?? carrierObject.code)
    : (raw.carrierId ?? (typeof raw.carrier === 'string' ? raw.carrier : undefined) ??
      raw.deviceId ?? raw.physicalCarrier ?? raw.carrierCode);
  const carrier = {
    id: carrierId,
    proof: pickDigest(
      carrierObject?.proof, carrierObject?.material, carrierObject?.digest, carrierObject?.evidence,
      carrierObject?.materialProof, raw.carrierProof, raw.carrierMaterial, raw.carrierDigest, raw.carrierEvidence),
    label: carrierObject?.label ?? carrierObject?.title ?? carrierObject?.name ??
      raw.carrierLabel ?? raw.deviceLabel ?? raw.carrierTitle,
  };
  const factoryProof = pickDigest(
    raw.factoryProof, raw.factoryCredential, raw.factoryRecovery, raw.factoryMaterial,
    raw.slotProof, raw.initialProof, raw.restoreProof, raw.factory, raw.initialSlot,
    factorySource?.proof ?? factorySource?.digest);
  return {
    kind: 'handover-station',
    replacement: caseIdOf(raw),
    carrier,
    key: raw.key ?? raw.stationKey ?? raw.newKey ?? raw.keyId ?? raw.signingKey ??
      credentialSource?.id ?? credentialSource?.key,
    factoryProof,
    slot: raw.slot ?? raw.initialSlot ?? raw.bootSlot ?? raw.slotPosition ?? raw.boot,
    note: raw.note ?? raw.reason ?? raw.handoverNote ?? '独立人员核准载体、签名资格与初始槽位材料后交割',
  };
}

function planStatusLabel(state, plan, at) {
  if (plan.freeze) return 'frozen';
  if (at >= plan.ends) return 'elapsed';
  if (!plan.approval) return 'proposed';
  if (!planLive(state, plan, at)) return at < plan.starts ? 'scheduled' : 'unavailable';
  return plan.expansion ? 'expanded' : 'pilot';
}

// 明确原台位上每份工作单的处置类别：
// rerun-original-scope 可按原批准范围在新载体重办；
// rereview-required 必须重新提交并批准；其余为历史事实或无需动作。
export function replacementScope(state, station, at) {
  const caseRecord = station.replacement ? own(state.replacements, station.replacement) : null;
  const rows = [];
  for (const plan of Object.values(state.plans)) {
    if (!plan.cohort.includes(station.id)) continue;
    const progress = own(plan.progress, station.id);
    const adjudication = caseRecord ? own(caseRecord.adjudications, plan.id) : undefined;
    let classification;
    if (adjudication) {
      classification = adjudication.decision === 'rerun' ? 'rerun-original-scope' : 'rereview-required';
    } else if (progress && ['staged', 'trial'].includes(progress.status)) {
      classification = 'interrupted-open';
    } else if (progress?.status === 'confirmed') {
      classification = 'confirmed-history';
    } else if (plan.freeze || !plan.approval || !planLive(state, plan, at)) {
      classification = 'rereview-required';
    } else if (progress) {
      classification = 'closed-terminal';
    } else {
      classification = 'continuable-original-scope';
    }
    const release = own(state.releases, plan.release);
    rows.push({
      plan: plan.id, release: plan.release, version: release?.version ?? null,
      planState: planStatusLabel(state, plan, at), progress: progress?.status ?? null,
      classification,
      rerun: adjudication?.decision === 'rerun'
        ? { by: adjudication.by, at: adjudication.at, note: adjudication.note, case: caseRecord.id }
        : null,
    });
  }
  return rows.sort((left, right) => left.plan.localeCompare(right.plan, 'en'));
}

function openWork(state, station) {
  const rows = [];
  for (const plan of Object.values(state.plans)) {
    const progress = own(plan.progress, station.id);
    if (progress && ['staged', 'trial'].includes(progress.status)) {
      rows.push({ plan: plan.id, status: progress.status, stage: progress.stage,
        trial: progress.trial ?? null, carrier: station.carrier });
    }
  }
  return rows.sort((left, right) => left.plan.localeCompare(right.plan, 'en'));
}

// 1) 维护员发起台架更换：建立更换案例，冻结“请求—交割”两段式责任链。
export function requestReplacement(state, actor, raw) {
  const material = normalizeRequest(raw);
  fields(material, ['kind', 'station', 'reason']);
  const station = stationOf(state, material.station);
  permit(state, actor, 'maintainer', station.pool);
  ensure(!Object.values(state.replacements).some((record) =>
    record.station === station.id && record.status === 'open'),
  'replacement_open', '该台位已有未交割的更换事项');
  const reason = phrase(material.reason);
  const oldCarrier = carrierOfStation(state, station);
  const record = {
    id: undefined, // 由调用方上下文写入 request
    station: station.id, pool: station.pool, family: station.family,
    requestedBy: actor, requestedAt: undefined, reason,
    oldCarrier: oldCarrier.id, status: 'open', adjudications: {}, handover: null,
  };
  return { record, station, oldCarrier, reason };
}

// 由于 handler 签名统一为 (state, actor, raw, ctx)，这里包装为正式处理器。
export function replaceStation(state, actor, raw, ctx) {
  const { record, station, oldCarrier, reason } = requestReplacement(state, actor, raw);
  record.id = ctx.request;
  record.requestedAt = ctx.now;
  state.replacements[record.id] = record;
  station.replacement = record.id;
  station.replacementHistory = [...(station.replacementHistory ?? []), record.id];
  return {
    id: record.id, station: station.id, pool: station.pool, oldCarrier: oldCarrier.id,
    status: 'open', reason, openWork: openWork(state, station),
    scope: replacementScope(state, station, ctx.now),
  };
}

// 2) 主管把损坏载体上“已预装未确认”的试点正式收尾，并裁定能否在新载体重办。
export function closeReplacementWork(state, actor, raw, ctx) {
  const material = normalizeClose(raw);
  fields(material, ['kind', 'replacement', 'plan', 'decision', 'note']);
  const caseRecord = indexedReplacement(state, material.replacement);
  const station = stationOf(state, caseRecord.station);
  permit(state, actor, 'controller', station.pool);
  ensure(actor !== caseRecord.requestedBy, 'replacement_independent', '收尾裁定须由独立于发起人的人员办理');
  ensure(caseRecord.status === 'open', 'replacement_closed', '更换事项已完成交割，不能再收尾旧工作');
  const plan = planOf(state, named(material.plan, '工作单'));
  ensure(plan.pool === station.pool && plan.cohort.includes(station.id),
    'plan_scope', '工作单不属于该逻辑台位所在班组的批准范围');
  const decision = option(material.decision, ['rerun', 're-review']);
  ensure(!own(caseRecord.adjudications, plan.id), 'replacement_adjudicated', '该未完事项已经收尾裁定');
  const progress = own(plan.progress, station.id);
  const reservation = station.reservation;
  ensure(progress && ['staged', 'trial'].includes(progress.status) && reservation?.plan === plan.id,
    'replacement_work_state', '该工作单在此台位没有预装未确认的未完事项');

  const trial = station.trial;
  const samples = trial ? trial.samples : {};
  const archived = {
    plan: plan.id, release: plan.release, manifest: plan.manifest,
    carrier: caseRecord.oldCarrier, key: station.key,
    stage: reservation.stage, stagedAt: progress.staged, stagedBy: progress.stagedBy,
    slot: reservation.slot,
    trial: trial ? {
      id: trial.id, nonce: trial.nonce, activated: trial.activated, deadline: trial.deadline,
      slot: trial.slot, previous: trial.previous, samples, proof: stamp(samples),
    } : null,
  };
  const note = phrase(material.note);
  const outcome = unwind(state, station, { ...ctx, actor },
    { code: 'device-replaced', note: '损坏物理载体上的未完试点随台架更换正式收尾' });
  // 把裁定挂到进度记录上：重办许可只对本更换案例、本工作单生效。
  recordProgress(plan, station, {
    replacement: caseRecord.id, replacementDecision: decision,
    replacementClosedBy: actor, replacementClosedAt: ctx.now,
  });
  caseRecord.adjudications[plan.id] = {
    decision, by: actor, at: ctx.now, note, archived, outcome: outcome?.status ?? null,
  };
  return {
    replacement: caseRecord.id, station: station.id, plan: plan.id, decision,
    closed: outcome, archivedTrial: archived.trial?.id ?? null,
    archivedProof: archived.trial?.proof ?? null,
    carrier: archived.carrier,
    message: decision === 'rerun'
      ? '已收尾并允许按原批准范围在新载体上重办'
      : '已收尾；该工作单须重新审核后另行办理',
  };
}

// 3) 独立人员办理交割：核准真实载体、签名资格与初始实际槽位材料，完成载体切换。
export function handoverStation(state, actor, raw, ctx) {
  const material = normalizeHandover(raw);
  fields(material, ['kind', 'replacement', 'carrier', 'key', 'factoryProof', 'note'], ['slot']);
  const caseRecord = indexedReplacement(state, material.replacement);
  const station = stationOf(state, caseRecord.station);
  permit(state, actor, 'controller', station.pool);
  ensure(actor !== caseRecord.requestedBy, 'replacement_independent', '交割须由独立于发起人的人员办理');
  ensure(caseRecord.status === 'open', 'replacement_closed', '该更换事项已经交割');
  ensure(!station.reservation && !station.trial, 'replacement_work_open',
    '仍有未收尾的预装或试启，须先由主管正式收尾并裁定');

  // (a) 真实载体：代号与载体材料摘要都不得与既有载体重复。
  const carrierRaw = material.carrier;
  fields(carrierRaw, ['id', 'proof'], ['label']);
  const carrierId = named(carrierRaw.id, '载体代号');
  const carrierProof = asDigest(carrierRaw.proof, 'carrier_proof', '真实载体材料需要 SHA-256 摘要');
  ensure(carrierId !== caseRecord.oldCarrier && !own(state.carriers, carrierId),
    'carrier_exists', '物理载体代号已登记或与原载体相同');
  ensure(!Object.values(state.carriers).some((item) => item.proof === carrierProof),
    'carrier_proof_used', '真实载体材料摘要已属于另一物理载体');
  const carrierLabel = carrierRaw.label === undefined ? '更换合成载体' : phrase(carrierRaw.label);

  // (b) 签名资格：必须是本台架族、窗口内有效、未绑定其他台架/载体的新 station 钥。
  const keyId = named(material.key, '签名资格');
  const key = keyOf(state, keyId);
  ensure(key.purpose === 'station' && key.family === station.family && keyValid(key, ctx.now),
    'station_key', '新载体签名资格与台架族或当前有效窗口不匹配');
  ensure(key.id !== station.key, 'station_key', '更换载体必须启用新的签名资格，不能沿用原设备公钥');
  ensure(!Object.values(state.stations).some((item) => item.id !== station.id && item.key === key.id),
    'station_key_used', '台架签名资格已绑定至另一逻辑台位');
  ensure(!Object.values(state.carriers).some((item) => item.key === key.id),
    'carrier_key_used', '该签名资格已绑定至其他物理载体');

  // (c) 初始实际槽位材料：合格的工厂恢复材料凭据，全局一次性使用。
  const position = option(material.slot ?? 'a', ['a', 'b']);
  const factoryProof = asDigest(material.factoryProof, 'factory_proof', '工厂恢复材料需要 SHA-256 摘要');
  ensure(!own(state.factoryProofs, factoryProof), 'factory_proof_used', '工厂恢复材料凭据已使用过');
  const note = phrase(material.note);

  const now = ctx.now;
  const floorBefore = station.floor;
  const oldCarrier = carrierOf(state, caseRecord.oldCarrier);

  // 归档旧载体的真实槽位事实（含已确认槽位与原批准来路），旧载体随即退役。
  oldCarrier.status = 'retired';
  oldCarrier.retiredAt = now;
  oldCarrier.replacement = caseRecord.id;
  oldCarrier.slots = structuredClone(station.slots);
  oldCarrier.boot = station.boot;
  oldCarrier.floor = station.floor;
  oldCarrier.key = station.key;

  // 新载体初始槽位使用合格工厂恢复材料；版本为 0，但台位安全下限原样保留。
  state.factoryProofs[factoryProof] = { station: station.id, at: now, actor };
  const newCarrier = {
    id: carrierId, station: station.id, pool: station.pool, family: station.family,
    generation: (oldCarrier.generation ?? 1) + 1, kind: 'replacement', label: carrierLabel,
    proof: carrierProof, registeredAt: now, registeredBy: actor, key: key.id, factoryProof,
    status: 'active', retiredAt: null, replacement: caseRecord.id, caseId: caseRecord.id,
    slots: null, boot: position, floor: station.floor,
  };
  state.carriers[carrierId] = newCarrier;

  station.carrier = carrierId;
  station.key = key.id;
  station.slots = { a: null, b: null };
  station.slots[position] = factory(now, factoryProof);
  station.boot = position;
  station.reservation = null;
  station.trial = null;
  station.blocked = null;
  // station.floor 刻意不重置：新载体的版本下限不得低于原台位曾经确认的下限。
  station.lastMaintenance = {
    at: now, actor, request: ctx.request, kind: 'replacement', case: caseRecord.id,
    oldCarrier: oldCarrier.id, carrier: carrierId, priorKey: oldCarrier.key, nextKey: key.id,
    slot: position, factoryProof, floorBefore, floorAfter: station.floor, reason: note,
  };

  caseRecord.status = 'handed-over';
  caseRecord.handover = {
    by: actor, at: now, carrier: carrierId, key: key.id, slot: position,
    factoryProof, floorBefore, floorAfter: station.floor, note,
  };

  return {
    id: caseRecord.id, station: station.id, pool: station.pool,
    oldCarrier: oldCarrier.id, carrier: carrierId,
    verified: {
      carrier: { id: carrierId, proof: carrierProof, label: carrierLabel, status: 'active' },
      key: { id: key.id, fingerprint: key.fingerprint, purpose: key.purpose, family: key.family },
      slot: { position, basis: 'factory-restore', version: 0, proof: factoryProof },
    },
    boot: station.boot, floor: station.floor, floorCarried: station.floor === floorBefore,
    adjudications: Object.fromEntries(
      Object.entries(caseRecord.adjudications).map(([planId, adjudication]) => [planId, adjudication.decision])),
    scope: replacementScope(state, station, now),
  };
}

// 供查询层使用：更换案例详情 + 原台位审批/未完工作的处置清单。
export function replacementView(state, actor, raw, at) {
  fields(raw, [], ['station', 'replacement']);
  let caseRecord;
  let station;
  if (raw.replacement !== undefined) {
    caseRecord = indexedReplacement(state, raw.replacement);
    station = stationOf(state, caseRecord.station);
  } else {
    station = stationOf(state, named(raw.station, '台架'));
    caseRecord = station.replacement ? own(state.replacements, station.replacement) : null;
    ensure(caseRecord, 'replacement_unknown', '该台位尚无更换事项');
  }
  // 权限由调用方视图包装统一处理 mayInspect；这里只做数据投影。
  const carrierChain = [caseRecord.oldCarrier, caseRecord.handover?.carrier]
    .filter(Boolean)
    .map((id) => carrierOf(state, id))
    .map((carrier) => ({
      id: carrier.id, generation: carrier.generation, kind: carrier.kind, label: carrier.label,
      status: carrier.status, key: carrier.key, proof: carrier.proof, factoryProof: carrier.factoryProof,
      registeredAt: carrier.registeredAt, retiredAt: carrier.retiredAt, replacement: carrier.replacement,
    }));
  const adjudications = Object.fromEntries(Object.entries(caseRecord.adjudications).map(([planId, item]) => [
    planId, {
      decision: item.decision, by: item.by, at: item.at, note: item.note, outcome: item.outcome,
      archived: item.archived ? {
        plan: item.archived.plan, release: item.archived.release, carrier: item.archived.carrier,
        key: item.archived.key, stage: item.archived.stage, slot: item.archived.slot,
        trial: item.archived.trial ? item.archived.trial.id : null,
        trialProof: item.archived.trial?.proof ?? null,
        channels: item.archived.trial ? Object.keys(item.archived.trial.samples).sort() : [],
      } : null,
    },
  ]));
  return {
    id: caseRecord.id, station: station.id, pool: caseRecord.pool, family: caseRecord.family,
    status: caseRecord.status, requestedBy: caseRecord.requestedBy, requestedAt: caseRecord.requestedAt,
    reason: caseRecord.reason, oldCarrier: caseRecord.oldCarrier, currentCarrier: station.carrier,
    floor: station.floor, key: station.key, boot: station.boot,
    handover: caseRecord.handover, adjudications, carrierChain,
    scope: replacementScope(state, station, at),
  };
}
