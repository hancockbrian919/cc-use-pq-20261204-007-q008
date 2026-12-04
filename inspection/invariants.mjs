import { releaseAvailable } from '../catalog/releases.mjs';
import { availableSlot } from '../stations/slots.mjs';
import { own, stamp } from '../protocol/value.mjs';
import { permit } from '../trust/scope.mjs';
import { floorHistory } from './custody.mjs';

function stationIssues(state, station, expectedFloor, issue) {
  if (station.floor !== expectedFloor) issue('floor_history');
  const key = own(state.keys, station.key);
  if (key?.purpose !== 'station' || key.family !== station.family) issue('station_key');
  if (Boolean(station.boot) === Boolean(station.blocked)) issue('boot_block');
  if (station.isolation) {
    const isolation = own(state.isolations, station.isolation);
    if (!isolation || isolation.station !== station.id || isolation.cleared || station.reservation || station.trial) {
      issue('station_isolation');
    }
  }
  const entries = Object.entries(station.slots);
  for (const [position, slot] of entries) {
    if (!slot) continue;
    const release = slot.release === null ? null : own(state.releases, slot.release);
    if (slot.release === null ? slot.version !== 0 || slot.manifest !== null :
      !release || release.version !== slot.version || release.digest !== slot.manifest || release.family !== station.family) {
      issue('slot_release');
    }
    if (slot.confirmedAt !== null && (slot.version > station.floor || slot.confirmedAt < slot.installedAt)) {
      issue('slot_floor');
    }
    if (slot.confirmedAt === null && position !== station.reservation?.slot) issue('slot_reservation');
    if (slot.confirmedAt !== null && release) {
      const record = own(state.plans, slot.confirmation?.plan)?.progress[station.id];
      if (!record || record.confirmed !== slot.confirmedAt || record.proof !== slot.confirmation.proof) {
        issue('slot_custody');
      }
    }
  }
  const boot = station.boot && station.slots[station.boot];
  if (station.reservation) {
    const plan = own(state.plans, station.reservation.plan);
    const progress = plan?.progress[station.id];
    const candidate = station.slots[station.reservation.slot];
    if (station.blocked || !candidate || candidate.confirmedAt !== null || candidate.release !== plan?.release ||
      progress?.stage !== station.reservation.stage ||
      progress?.status !== (station.trial ? 'trial' : 'staged')) issue('reservation');
  } else if (station.trial) {
    issue('reservation');
  }
  if (station.trial) {
    const trial = station.trial;
    if (station.boot !== trial.slot || station.reservation?.plan !== trial.plan ||
      !availableSlot(state, station.slots[trial.previous]) || trial.deadline <= trial.activated) issue('trial');
  } else if (station.boot && !availableSlot(state, boot)) {
    issue('untrusted_active');
  }
}

function planIssues(state, plan, issue) {
  const { pool, release, manifest, cohort, pilots, minimum, concurrent, starts, ends } = plan;
  if (stamp({ pool, release, manifest, cohort, pilots, minimum, concurrent, starts, ends }) !== plan.fingerprint) {
    issue('plan_fingerprint');
  }
  const entry = own(state.releases, plan.release);
  if (!entry || entry.digest !== manifest) issue('plan_manifest');
  if (!plan.freeze && !releaseAvailable(state, entry)) issue('plan_freeze');
  for (const [id, work] of Object.entries(plan.progress)) {
    const station = own(state.stations, id);
    if (!station || !cohort.includes(id) || station.pool !== plan.pool) {
      issue('plan_membership');
      continue;
    }
    if (['staged', 'trial'].includes(work.status) && station.reservation?.plan !== plan.id) issue('plan_reservation');
    if (work.status === 'confirmed' && (station.floor < entry?.version || stamp(work.samples) !== work.proof)) {
      issue('plan_confirmation');
    }
  }
}

function replacementIssues(state, issue) {
  const carriers = state.carriers ?? {};
  const replacements = state.replacements ?? {};
  const activeCount = new Map();
  for (const carrier of Object.values(carriers)) {
    const station = own(state.stations, carrier.station);
    if (!station) {
      issue(carrier.id)('carrier_station');
      continue;
    }
    if (carrier.status === 'active') {
      activeCount.set(station.id, (activeCount.get(station.id) ?? 0) + 1);
      if (station.carrier !== carrier.id) issue(carrier.id)('carrier_link');
      if (station.key !== carrier.key) issue(carrier.id)('carrier_key');
      const key = own(state.keys, carrier.key);
      if (!key || key.purpose !== 'station' || key.family !== carrier.family) issue(carrier.id)('carrier_key_scope');
    } else if (carrier.status === 'retired') {
      const record = own(replacements, carrier.replacement);
      if (!record || record.status !== 'handed-over' || !carrier.slots || !carrier.boot) {
        issue(carrier.id)('carrier_archive');
      }
    } else {
      issue(carrier.id)('carrier_status');
    }
    if (carrier.proof && Object.values(carriers).filter((item) => item.proof === carrier.proof).length > 1) {
      issue(carrier.id)('carrier_proof');
    }
  }
  for (const station of Object.values(state.stations)) {
    if (!own(carriers, station.carrier)) {
      issue(station.id)('carrier_link');
    } else if (activeCount.get(station.id) !== 1) {
      issue(station.id)('carrier_active');
    }
    for (const id of station.replacementHistory ?? []) {
      if (!own(replacements, id)) issue(station.id)('replacement_history');
    }
    if (station.replacement && !own(replacements, station.replacement)) issue(station.id)('replacement_pointer');
  }
  for (const record of Object.values(replacements)) {
    const station = own(state.stations, record.station);
    if (!station) {
      issue(record.id)('replacement_station');
      continue;
    }
    const oldCarrier = own(carriers, record.oldCarrier);
    if (!oldCarrier || oldCarrier.station !== station.id) issue(record.id)('replacement_old_carrier');
    if (record.status === 'handed-over') {
      const handover = record.handover ?? {};
      const carrier = own(carriers, handover.carrier);
      // 交割引入的载体必须归属该台位且由本案例登记；它可能已被更晚的更换退役。
      if (!carrier || carrier.station !== station.id || carrier.caseId !== record.id) {
        issue(record.id)('handover_carrier');
      }
      if (carrier?.status === 'active' && station.carrier !== handover.carrier) {
        issue(record.id)('handover_current');
      }
      if (station.floor < handover.floorBefore) issue(record.id)('floor_carry');
      if (!oldCarrier || oldCarrier.status !== 'retired' || oldCarrier.replacement !== record.id) {
        issue(record.id)('old_carrier_retire');
      }
    }
    for (const [planId, adjudication] of Object.entries(record.adjudications ?? {})) {
      const plan = own(state.plans, planId);
      const progress = plan?.progress?.[station.id];
      if (!plan || !progress || progress.replacement !== record.id ||
        progress.replacementDecision !== adjudication.decision) {
        issue(record.id)('rerun_link');
      }
      const archivedTrial = adjudication.archived?.trial;
      if (archivedTrial && stamp(archivedTrial.samples) !== archivedTrial.proof) {
        issue(record.id)('archive_proof');
      }
    }
  }
}

export function inspectState(state, actor) {
  permit(state, actor, 'auditor');
  const issues = [];
  const collect = (id) => (code) => issues.push({ id, code });
  const highest = floorHistory(state);
  for (const station of Object.values(state.stations)) {
    stationIssues(state, station, highest.get(station.id) ?? 0, collect(station.id));
  }
  for (const plan of Object.values(state.plans)) planIssues(state, plan, collect(plan.id));
  replacementIssues(state, collect);
  for (const isolation of Object.values(state.isolations)) {
    const station = own(state.stations, isolation.station);
    const current = station?.isolation === isolation.id;
    if (!station || current === Boolean(isolation.cleared) ||
      (isolation.cleared && state.clearanceProofs[isolation.cleared.proof] !== isolation.id)) {
      collect(isolation.id)('clearance');
    }
  }
  return { status: issues.length ? 'inconsistent' : 'consistent', issues,
    stations: Object.keys(state.stations).length, plans: Object.keys(state.plans).length };
}
