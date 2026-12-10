import { fleet, locations, plots, points, roads, station, vehicles } from '../watershed/terrain.js';
import { integer, selected } from './input.js';
import { continuing, phaseNames, proofNames, shortfall, totals } from './quantities.js';

function proofView(proof) {
  return {
    slip: proof.slip, plot: proof.plot, plotName: points[proof.plot].name,
    at: proof.at, actual: proof.actual,
    note: proof.note, status: proof.status, label: proofNames[proof.status],
    verifiedAt: proof.verifiedAt, verifyNote: proof.verifyNote,
  };
}

function dispatchView(trip) {
  const proofs = (trip.proofs ?? []).map(proofView);
  return {
    id: trip.id, plot: trip.plot, plotName: points[trip.plot].name,
    vehicle: trip.vehicle, display: fleet[trip.vehicle].name, phase: phaseNames[trip.status],
    liters: trip.liters, status: trip.status, slot: trip.slot, until: trip.until,
    actual: trip.actual, returned: trip.returned, loss: trip.loss, cargo: trip.cargo,
    proofs, pendingBack: trip.pendingBack, countedAt: trip.countedAt, verifiedAt: trip.verifiedAt,
    firstProof: proofs.find(row => row.status === 'pending') ?? null,
  };
}

function actions(trip, minute) {
  if (trip.status === 'reserved') {
    const from = Math.max(trip.slot, minute);
    const to = trip.slot + trip.loadMinutes;
    return from <= to ? [{ id: 'draw', from, to, name: '井口取水' }] : [];
  }
  if (trip.status === 'loaded') {
    if (trip.proofs?.length) {
      return [{ id: 'back', from: Math.max(minute, trip.drawnAt + trip.route.out.minutes
        + trip.route.watering + trip.route.back.minutes), key: 'back', max: trip.cargo, name: '回井清点' }];
    }
    return [{ id: 'deliver', from: Math.max(minute, trip.drawnAt + trip.route.out.minutes),
      key: 'actual', max: trip.cargo, name: '确认实送' }];
  }
  if (trip.status === 'pending') {
    const blocked = trip.proofs.some(row => row.status === 'pending');
    return blocked ? [] : [{ id: 'settle', from: Math.max(minute, trip.pendingAt),
      name: '结清回井' }];
  }
  return [{ id: 'settle', from: Math.max(minute, trip.deliveredAt + trip.route.back.minutes),
    key: 'back', max: trip.cargo, name: '结清回井' }];
}

export function vehicleSnapshot(day, id) {
  const vehicle = selected(fleet, id, '车辆');
  const list = Object.values(day.trips).filter(row => row.vehicle === id && continuing.has(row.status));
  const active = list.find(row => row.status !== 'reserved');
  const queue = list.filter(row => row.status === 'reserved').sort((a,b) => a.slot - b.slot);
  const expired = queue.filter(row => row.slot + row.loadMinutes < day.now);
  const next = queue.find(row => row.slot + row.loadMinutes >= day.now) ?? expired[0];
  const trip = active ?? next;
  const waiting = Object.values(day.trips).filter(row => row.vehicle === id)
    .flatMap(row => (row.proofs ?? []).filter(proof => proof.status === 'pending')
      .map(proof => ({ ...proofView(proof), trip: row.id })))[0] ?? null;
  return {
    revision: day.revision, minute: day.now, id, vehicle: vehicle.name,
    pending: queue.length, expired: expired.length, title: station.title,
    waiting,
    trip: trip ? { ...dispatchView(trip), route: trip.route.names, actions: actions(trip, day.now) } : null,
  };
}

export function pendingProofs(day) {
  return Object.values(day.trips).flatMap(trip => (trip.proofs ?? [])
    .filter(proof => proof.status === 'pending')
    .map(proof => ({ ...proofView(proof), trip: trip.id, vehicle: trip.vehicle,
      display: fleet[trip.vehicle].name, plotName: points[trip.plot].name, back: trip.pendingBack })));
}

export function proofPage(day, options) {
  const take = integer(options.take, '凭据条数', 1, 20);
  if (options.trip) selected(day.trips, options.trip, '任务');
  if (options.vehicle) selected(fleet, options.vehicle, '车辆');
  const list = pendingProofs(day).filter(row =>
    (!options.trip || row.trip === options.trip) && (!options.vehicle || row.vehicle === options.vehicle));
  return {
    revision: day.revision, minute: day.now, pending: list.length, take,
    proofs: list.slice(0, take),
  };
}

export function deskSnapshot(day) {
  const summary = totals(day);
  const waiting = pendingProofs(day);
  return {
    revision: day.revision, minute: day.now, title: station.title, close: station.close,
    figures: {
      stock: summary.stock, usable: summary.usable, reserved: summary.reserved, cargo: summary.onTruck,
      delivered: summary.delivered, lost: summary.lost, starting: summary.ledgerWater,
    },
    pending: { awaiting: summary.awaiting, checked: summary.checked },
    vehicles: vehicles.map(row => ({ id: row.id, name: row.name, tank: row.tank })),
    plots: plots.map(row => ({ ...row, name: points[row.id].name, ...shortfall(row, summary) })),
    trips: Object.values(day.trips).map(dispatchView).reverse(),
    waiting: { count: waiting.length, first: waiting[0] ?? null },
  };
}

export function mapSnapshot(day, id) {
  const trip = id ? selected(day.trips, id, '任务') : null;
  return {
    revision: day.revision, locations, roads,
    trip: trip && { ...dispatchView(trip), out: trip.route.out, back: trip.route.back },
    plotWater: totals(day).byPlot,
  };
}

export function historyPage(day, options) {
  const version = integer(options.version, '证据版本', 0, day.revision);
  const cursor = integer(options.cursor, '证据起止版本', 0, version);
  const take = integer(options.take, '查询条数', 1, 50);
  if (options.trip) selected(day.trips, options.trip, '任务');
  const matches = row => row.seq <= version && row.seq > cursor &&
    (!options.trip || row.trip === options.trip);
  const selectedRows = [];
  let next = null;
  for (const row of day.events) {
    if (!matches(row)) continue;
    if (selectedRows.length === take) {
      next = selectedRows.at(-1).seq;
      break;
    }
    selectedRows.push(row);
  }
  return { version, trip: options.trip || null, cursor, next, events: selectedRows };
}

function cell(value) {
  const raw = String(value ?? '');
  const text = typeof value === 'string' && /^\s*[+@=\-]/.test(raw) ? "'" + raw : raw;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function evidenceCsv(day, options) {
  const version = integer(options.version, '证据版本', 0, day.revision);
  if (options.trip) selected(day.trips, options.trip, '任务');
  const fields = ['seq','trip','plot','vehicle','label','at','amount','available','inTransit','accounted','note'];
  const rows = [
    ['证据版本', version, '办理范围', options.trip || '全班'],
    ['版本','任务','地块','车辆','动作','现场分钟','水量（升）','可预约（升）','车载（升）','总量（升）','说明'],
    ...day.events.filter(row => row.seq <= version && (!options.trip || row.trip === options.trip))
      .map(row => fields.map(field => row[field])),
  ];
  return '﻿' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
