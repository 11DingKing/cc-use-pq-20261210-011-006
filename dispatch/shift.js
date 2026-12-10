import { areas, fleet, points, station } from '../watershed/terrain.js';
import { authorizeReservation } from './candidates.js';
import { actionNames, continuing, verifyAmounts } from './quantities.js';
import { ensure, integer, note, revision, slip } from './input.js';

export function freshDay() {
  return { revision: 0, now: 0, stock: station.water, next: 1, trips: {}, events: [] };
}

function runState(trip, needed) {
  ensure(trip.status === needed, 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
}
function atTime(day, raw) {
  return integer(raw.at, '现场分钟', day.now, 1440);
}
function proofAt(trip, raw) {
  const at = integer(raw.at, '山边签收分钟', 0, 1440);
  ensure(at >= trip.drawnAt + trip.route.out.minutes, 'early', '山边签收早于预计到场时间', 409,
    { earliest: trip.drawnAt + trip.route.out.minutes });
  return at;
}

const commands = {
  reserve(day, raw) {
    const options = authorizeReservation(day, raw);
    const id = 'T' + String(day.next++).padStart(4, '0');
    const trip = {
      id, plot: options.plot, vehicle: options.vehicle, liters: raw.liters,
      slot: options.at, until: options.end, route: options.route, loadMinutes: options.load,
      status: 'reserved', acceptedAt: day.now, at: day.now, drawnAt: null, deliveredAt: null,
      cargo: 0, actual: 0, returned: 0, loss: 0,
      proofs: [], pendingBack: null, pendingAt: null, countedAt: null, verifiedAt: null,
    };
    day.trips[id] = trip;
    return { trip, amount: trip.liters };
  },
  cancel(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    trip.status = 'cancelled';
    return { trip, amount: trip.liters };
  },
  draw(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    ensure(raw.at >= trip.slot && raw.at <= trip.slot + trip.loadMinutes,
      'slot', '未到取水窗口或预约已过时，需撤回再约', 409, { from: trip.slot, to: trip.slot + trip.loadMinutes });
    const busy = Object.values(day.trips).find(row => row.vehicle === trip.vehicle && row.id !== trip.id
      && continuing.has(row.status) && row.status !== 'reserved');
    ensure(!busy, 'occupied', '车辆仍承担上一趟补水', 409, { trip: busy?.id });
    ensure(day.stock >= trip.liters, 'stock', '井边实物不足', 409);
    trip.drawnAt = raw.at;
    trip.cargo = trip.liters;
    day.stock -= trip.liters;
    trip.status = 'loaded';
    return { trip, amount: trip.liters };
  },
  deliver(day, raw, trip) {
    runState(trip, 'loaded');
    ensure(!trip.proofs.length, 'phase', '已有山边签收待核，不能再按直接实送登记', 409);
    const at = atTime(day, raw);
    const actual = integer(raw.actual, '交收水量', 0, trip.cargo);
    ensure(at >= trip.drawnAt + trip.route.out.minutes, 'early', '预计尚未到达地块', 409,
      { earliest: trip.drawnAt + trip.route.out.minutes });
    trip.status = 'delivered';
    trip.actual = actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    return { trip, amount: actual };
  },
  proof(day, raw, trip) {
    ensure(trip.status !== 'reserved' && trip.status !== 'cancelled', 'phase',
      '本趟尚未取水或已撤回，不能再补山边签收', 409, { current: trip.status });
    const id = slip(raw.slip);
    const seen = trip.proofs.find(row => row.slip === id);
    if (seen) {
      ensure(seen.at === raw.at && seen.actual === raw.actual && seen.plot === raw.plot,
        'reuse', '同一张山边凭据不能改成另一组事实', 409, { slip: id });
      return { trip, amount: seen.actual, replay: true, receipt: proofReceipt(day, trip, seen) };
    }
    ensure(trip.deliveredAt === null, 'phase', '本趟实送已由井边直接登记，不能再追加山边凭据', 409);
    ensure(!trip.proofs.length, 'phase', '本趟已有山边原签收，不能重复登记', 409);
    ensure(raw.plot === trip.plot, 'plot', '山边签收地块与本趟不符', 409, { plot: trip.plot });
    const result = {
      slip: id, plot: trip.plot, at: proofAt(trip, raw),
      actual: integer(raw.actual, '山边签收水量', 0, trip.liters),
      note: note(raw.note), status: 'pending', verifiedAt: null, verifyNote: null,
    };
    trip.proofs.push(result);
    return { trip, amount: result.actual };
  },
  back(day, raw, trip) {
    runState(trip, 'loaded');
    const at = atTime(day, raw);
    const left = trip.proofs.length ? Math.max(...trip.proofs.map(row => row.at))
      : trip.drawnAt + trip.route.out.minutes + trip.route.watering;
    ensure(at >= left + trip.route.back.minutes, 'early', '预计尚未返回井口', 409,
      { earliest: left + trip.route.back.minutes });
    const back = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.pendingBack = back;
    trip.pendingAt = at;
    trip.countedAt = at;
    trip.returned = back;
    trip.cargo -= back;
    day.stock += back;
    trip.status = 'pending';
    return { trip, amount: back };
  },
  settle(day, raw, trip) {
    ensure(trip.status === 'delivered' || trip.status === 'pending', 'phase',
      '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
    if (trip.status === 'pending') {
      const at = atTime(day, raw);
      ensure(at >= trip.pendingAt, 'early', '结清时间早于井边回井清点', 409, { earliest: trip.pendingAt });
      ensure(!trip.proofs.some(row => row.status === 'pending'), 'phase',
        '仍有山边签收待核定，请先核定或标明冲突', 409);
      trip.loss = trip.cargo;
      trip.cargo = 0;
      trip.status = 'closed';
      return { trip, amount: trip.returned };
    }
    const at = atTime(day, raw);
    ensure(at >= trip.deliveredAt + trip.route.back.minutes, 'early', '预计尚未返回井口', 409,
      { earliest: trip.deliveredAt + trip.route.back.minutes });
    const back = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.returned = back;
    trip.loss = trip.cargo - back;
    trip.status = 'closed';
    trip.cargo = 0;
    day.stock += back;
    return { trip, amount: back };
  },
  verify(day, raw, trip) {
    ensure(trip.pendingBack !== null, 'phase', '井边还没有清点回井量，无法核定补证', 409);
    const id = slip(raw.slip);
    const proof = trip.proofs.find(row => row.slip === id);
    ensure(proof, 'slip', '找不到这张山边凭据', 404);
    const verdict = raw.verdict;
    ensure(verdict === 'match' || verdict === 'conflict', 'verdict', '核定结论只能是相符或冲突', 422);
    const wanted = verdict === 'match' ? 'matched' : 'conflicted';
    if (proof.status !== 'pending') {
      ensure(proof.status === wanted, 'reuse', '该补证已按另一结论核定', 409, { slip: id });
      return { trip, amount: 0, replay: true, receipt: verifyReceipt(day, trip, proof) };
    }
    const at = atTime(day, raw);
    ensure(at >= trip.pendingAt, 'early', '核定时间早于井边回井清点', 409, { earliest: trip.pendingAt });
    proof.verifiedAt = at;
    proof.verifyNote = note(raw.note);
    if (verdict === 'conflict') {
      proof.status = 'conflicted';
      return { trip, amount: 0 };
    }
    ensure(trip.verifiedAt === null, 'phase', '本趟已有核定相符的补证', 409);
    ensure(proof.actual <= trip.cargo, 'count', '山边签收与回井清点合计超出出井水量，不能按相符核定', 409,
      { actual: proof.actual, remaining: trip.cargo });
    proof.status = 'matched';
    trip.verifiedAt = at;
    trip.actual = proof.actual;
    trip.deliveredAt = proof.at;
    trip.loss = trip.cargo - proof.actual;
    trip.cargo = 0;
    trip.status = 'closed';
    return { trip, amount: proof.actual };
  },
};

function receiptOf(event, trip) {
  return { revision: event.seq, id: trip.id, plot: areas[trip.plot].id, status: event.status, event };
}
function proofReceipt(day, trip, proof) {
  const event = day.events.find(row => row.action === 'proof' && row.slip === proof.slip);
  return receiptOf(event, trip);
}
function verifyReceipt(day, trip, proof) {
  const event = day.events.find(row => row.action === 'verify' && row.slip === proof.slip);
  return receiptOf(event, trip);
}

export function record(input, raw) {
  revision(raw.revision, input.revision);
  ensure(Object.hasOwn(commands, raw.action), 'action', '不支持这项办理', 404);
  const reason = note(raw.note);
  const known = raw.action === 'reserve' ? undefined : Object.hasOwn(input.trips, raw.id) && input.trips[raw.id];
  const held = raw.action === 'verify' && !known && raw.slip !== undefined
    ? Object.values(input.trips).find(row => (row.proofs ?? []).some(proof => proof.slip === raw.slip))
    : undefined;
  const trip = known || held;
  ensure(raw.action === 'reserve' || trip, 'trip', '找不到该趟补水任务', 404);
  raw = { ...raw, id: trip?.id ?? raw.id };

  const day = structuredClone(input);
  const result = commands[raw.action](day, raw, trip ? day.trips[trip.id] : undefined);
  const changed = result.trip;
  if (result.replay) return { day, receipt: result.receipt, replay: true };
  day.revision++;
  if (raw.action === 'reserve') {
    // 预约以本班当时分钟落账；现场动作推进班次时钟，补证沿用山边实际签收时间。
  } else if (raw.action !== 'proof') {
    day.now = raw.at;
    changed.at = day.now;
  }
  const report = verifyAmounts(day);
  const entry = {
    seq: day.revision, trip: changed.id, action: raw.action, label: actionNames[raw.action],
    at: raw.action === 'proof' ? raw.at : day.now,
    plot: points[changed.plot].name, vehicle: fleet[changed.vehicle].name,
    amount: result.amount, status: changed.status, note: reason, available: report.usable,
    inTransit: report.onTruck, accounted: report.ledgerWater,
    ...(raw.action === 'proof' ? {
      slip: slip(raw.slip), proofStatus: changed.proofs.find(row => row.slip === raw.slip).status,
    } : {}),
    ...(raw.action === 'verify' ? {
      slip: slip(raw.slip),
      proofStatus: changed.proofs.find(row => row.slip === raw.slip).status,
    } : {}),
  };
  day.events.push(entry);
  return { day, receipt: { revision: day.revision, id: changed.id,
    plot: areas[changed.plot].id, status: changed.status, event: entry } };
}
