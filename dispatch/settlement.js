import { fleet, points } from '../watershed/terrain.js';
import { selected } from './input.js';
import { phaseNames, proofNames } from './quantities.js';

function checkpoints(trip, events) {
  const expected = [
    ['reserve', '预约', trip.acceptedAt],
    ['draw', '取水', trip.slot + trip.loadMinutes],
    ['deliver', '送达', trip.slot + trip.loadMinutes + trip.route.out.minutes + trip.route.watering],
    ['settle', '回井', trip.until],
  ];
  const rows = new Map(events.filter(row => !row.slip).map(row => [row.action, row]));
  const list = expected.map(([action, label, target]) => {
    const actual = rows.get(action);
    return {
      action, label, target, actual: actual?.at ?? null, seq: actual?.seq ?? null,
      amount: actual?.amount ?? null, note: actual?.note ?? null,
      delay: actual ? actual.at - target : null,
    };
  });
  for (const proof of trip.proofs ?? []) {
    const signed = events.find(row => row.action === 'proof' && row.slip === proof.slip);
    const verdict = events.find(row => row.action === 'verify' && row.slip === proof.slip);
    list.push({
      action: 'proof', label: '山边签收 ' + proof.slip, target: proof.at, actual: proof.at,
      seq: signed?.seq ?? null, amount: proof.actual, note: proof.note, delay: null,
    });
    if (proof.verifiedAt !== null) {
      list.push({
        action: 'verify', label: '核定 ' + proof.slip, target: proof.at, actual: proof.verifiedAt,
        seq: verdict?.seq ?? null, amount: proof.status === 'matched' ? proof.actual : 0,
        note: proof.verifyNote, delay: proof.verifiedAt - proof.at,
      });
    }
  }
  return list;
}

function measures(trip) {
  const counted = trip.pendingBack !== null;
  const received = trip.deliveredAt === null ? null : trip.actual;
  return {
    requested: trip.liters,
    loaded: trip.drawnAt === null ? null : trip.liters,
    received,
    returned: counted || trip.status === 'closed' ? trip.returned : null,
    counted: counted ? trip.pendingBack : null,
    lost: trip.status === 'closed' ? trip.loss : null,
    onTruck: trip.cargo,
    awaiting: counted && trip.status !== 'closed' ? trip.cargo : null,
    deficit: received === null ? null : trip.liters - received,
  };
}

function findings(trip, day) {
  if (trip.status === 'cancelled') return [{ kind: 'released', text: '预约已撤回，未扣井水。' }];
  if (trip.status === 'reserved' && day.now > trip.slot + trip.loadMinutes) {
    return [{ kind: 'window', text: '该预约取水窗口已过，井水仍为此趟保留。' }];
  }
  const result = [];
  const pending = (trip.proofs ?? []).filter(row => row.status === 'pending');
  const conflict = (trip.proofs ?? []).filter(row => row.status === 'conflicted');
  if (pending.length) {
    result.push({ kind: 'await', text: '山边原签收已备查，但尚未核定，暂不影响损耗和实送。' });
  }
  for (const proof of conflict) {
    result.push({ kind: 'conflict', text: '补证 ' + proof.slip + ' 与原趟或回井数冲突，不改动损耗和实送。' });
  }
  const matched = (trip.proofs ?? []).find(row => row.status === 'matched');
  if (matched) {
    result.push({ kind: 'match', text: '补证 ' + matched.slip + ' 经核定与原趟和回井数相符，已计入实送和损耗。' });
  }
  if (trip.pendingBack !== null && trip.status === 'pending') {
    result.push({ kind: 'checked', text: '井边已清点回井 ' + trip.pendingBack + ' 升，尚有 '
      + trip.cargo + ' 升待山边补证核定。' });
  }
  if (trip.deliveredAt !== null && trip.actual < trip.liters) {
    result.push({ kind: 'short', text: '该地块的实际收水低于预约，未送足部分已恢复可承诺。' });
  }
  if (trip.status === 'closed' && trip.loss) {
    result.push({ kind: 'loss', text: '出井水量中有 ' + trip.loss + ' 升按回井清点归为损耗。' });
  }
  if ((trip.status === 'delivered' || trip.status === 'pending')
    && (trip.deliveredAt ?? trip.pendingAt) + trip.route.back.minutes > trip.until) {
    result.push({ kind: 'returning', text: '按推荐返程预计晚于预约时段，车辆仍在外。' });
  }
  if (trip.status === 'closed' && trip.at > trip.until) {
    result.push({ kind: 'delay', text: '车辆的实际回井晚于预约时段。' });
  }
  return result;
}

function evidence(trip) {
  return {
    slope: (trip.proofs ?? []).map(row => ({
      slip: row.slip, at: row.at, plot: row.plot, plotName: points[row.plot].name,
      actual: row.actual, note: row.note, status: row.status, label: proofNames[row.status],
      verifiedAt: row.verifiedAt, verifyNote: row.verifyNote,
    })),
    well: trip.pendingAt === null ? null : {
      at: trip.pendingAt, back: trip.pendingBack, counted: trip.countedAt !== null,
      remaining: trip.cargo,
    },
  };
}

export function settlement(day, id) {
  const trip = selected(day.trips, id, '趟次');
  const events = day.events.filter(row => row.trip === id);
  return {
    id,
    revision: day.revision,
    actualPhase: phaseNames[trip.status],
    vehicle: fleet[trip.vehicle].name,
    plot: points[trip.plot].name,
    route: trip.route.names,
    checkpoints: checkpoints(trip, events),
    amounts: measures(trip),
    evidence: evidence(trip),
    findings: findings(trip, day),
    cancelled: events.find(row => row.action === 'cancel') ?? null,
    closedAt: trip.status === 'closed' ? trip.at : null,
  };
}
