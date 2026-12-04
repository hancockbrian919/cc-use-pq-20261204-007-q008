import { ensure, indexed, own } from '../protocol/value.mjs';

// 物理载体（真实设备）登记。逻辑台位 station.id 按工作单编号保持不变，
// 每次台架更换都把当前载体登记为 retired，并接入一枚新的 active 载体。
export function carrierOf(state, id) {
  return indexed(state.carriers ?? {}, id, 'carrier', '物理载体');
}

export function carrierOfStation(state, station) {
  return carrierOf(state, station.carrier);
}

export function registerCarrier(state, record) {
  ensure(!own(state.carriers ?? {}, record.id), 'carrier_exists', '物理载体代号已登记');
  state.carriers[record.id] = record;
  return record;
}

// 台位当前指向的载体必须在位、活跃，并且与台位现行签名资格绑定一致。
export function ensureCarrierBinding(state, station) {
  const carrier = carrierOfStation(state, station);
  ensure(carrier.status === 'active', 'carrier_retired', '该物理载体已退出台位，不能再办理现行业务');
  ensure(carrier.station === station.id && carrier.key === station.key,
    'carrier_binding', '物理载体与台架签名资格的绑定不一致');
  return carrier;
}

export function replacementCasesForStation(state, stationId) {
  return Object.values(state.replacements ?? {}).filter((record) => record.station === stationId);
}

export function openReplacementForStation(state, stationId) {
  return replacementCasesForStation(state, stationId).find((record) => record.status === 'open') ?? null;
}

// 只有已经交割、且新载体正是台位当前载体的更换事项，其 rerun 许可才有效。
// 许可绑定到具体工作单与具体更换案例，不能跨载体借用。
export function rerunGrantFor(state, planId, station) {
  for (const record of replacementCasesForStation(state, station.id)) {
    if (record.status !== 'handed-over' || record.handover?.carrier !== station.carrier) continue;
    const adjudication = own(record.adjudications ?? {}, planId);
    if (adjudication?.decision === 'rerun') {
      return { caseId: record.id, ...adjudication };
    }
  }
  return null;
}
