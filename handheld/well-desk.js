import { anchor, box, button, field, h, number, select, status, submit, table, text, time } from './dom.js';
import { alternativesBox } from './alternatives-view.js';
import { load, send } from './transport.js';

const reasons = {
  route: '本车无法安全往返', water: '剩余水量达不到本地块起送量',
  out: '车辆当前未结清回井', met: '本地块实送和预约已覆盖需水',
  late: '超过到场时限或井口收班', occupied: '车辆有重叠预约',
};

const liters = value => value + ' 升';
const rowLink = id => anchor('/settlement?trip=' + encodeURIComponent(id), id);
const action = (fields, defaults = {}) => Object.assign(defaults, Object.fromEntries(fields));

function figures(info) {
  const headings = { stock: '井内实量', usable: '可预约', reserved: '待取水', cargo: '当前车载',
    delivered: '合计实送', lost: '损耗' };
  const pending = info.pending ?? { awaiting: 0, checked: 0 };
  return h('dl', { class: 'totals' }, Object.entries(headings).map(([name, label]) =>
    h('div', {}, h('dt', {}, label), h('dd', {}, liters(info.figures[name])))), [
      ['待查余量', liters(pending.awaiting)], ['已核补证', pending.checked + ' 笔'],
    ].map(([label, value]) => h('div', {}, h('dt', {}, label), h('dd', {}, value))));
}

function need(info) {
  return table('地块需水与办理进度', ['地块', '阶段', '旱情', '本日需求', '已承诺', '实送', '尚可预约'],
    info.plots.map(plot => [plot.name, plot.phase, plot.dryness, liters(plot.target), liters(plot.promised),
      liters(plot.delivered), liters(plot.open)]));
}

function trips(info) {
  if (!info.trips.length) return text('本班还没有已登记任务。');
  return table('本班任务', ['任务', '车辆', '地块', '状态', '计划', '约定', '实送', '回井', '损耗', '路线'],
    info.trips.map(trip => [rowLink(trip.id), trip.display, trip.plotName, trip.phase,
      time(trip.slot) + '—' + time(trip.until), liters(trip.liters), liters(trip.actual),
      liters(trip.returned), liters(trip.loss), anchor('/map?trip=' + trip.id, '查看')]));
}

function evaluateLine(view, plot, vehicle) {
  return view.choices.find(row => row.plot === plot.value && row.vehicle === vehicle.value);
}

function editor(info, first, reload, signal) {
  const pick = select('plot', info.plots.map(row => [row.id, row.name]), first.recommendation?.plot);
  const truck = select('vehicle', info.vehicles.map(row => [row.id, row.name]), first.recommendation?.vehicle);
  const from = number('from', first.from, info.minute, 1440);
  const amount = number('liters', first.recommendation?.capacity ?? 0, 0, 0);
  const explanation = h('div', { 'aria-live': 'polite' });
  const feedback = h('div');
  const reason = h('input', { name: 'note', required: true, maxlength: 100 });
  const confirm = button('确认预约', 'submit');
  const check = button('查询建议');
  let current = first;
  let serial = 0;

  function render() {
    const choice = evaluateLine(current, pick, truck);
    const live = choice && !choice.reason;
    amount.min = live ? choice.minimum : 0;
    amount.max = live ? choice.capacity : 0;
    amount.value = live ? choice.capacity : 0;
    confirm.disabled = !live || current.from !== Number(from.value) || current.revision !== info.revision;
    explanation.replaceChildren(choice?.reason
      ? status(reasons[choice.reason], true)
      : h('p', {}, '取水 ' + time(choice.at) + ' · 预计回井 ' + time(choice.end)
        + ' · 可约 ' + liters(choice.minimum) + ' 至 ' + liters(choice.capacity)),
    choice?.conflict && text('与 ' + choice.conflict + ' 让开车辆占用后，建议取水时间已顺延。'),
    choice?.route && text('推荐路线：' + choice.route.names.join(' → ')));
  }
  render();

  for (const input of [pick, truck, from]) input.addEventListener('change', render);
  check.addEventListener('click', async () => {
    const sequence = ++serial;
    check.disabled = true;
    try {
      current = await load('options?from=' + encodeURIComponent(from.value), signal);
      if (signal.aborted || sequence !== serial) return;
      render();
      feedback.replaceChildren(current.revision !== info.revision ? status('账面已改变，请刷新调度台。', true) : null);
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    } finally { check.disabled = false; }
  });
  const form = h('form', {},
    h('div', { class: 'field-grid' }, field('目标地块', pick), field('调度车辆', truck), field('起始分钟', from),
      field('预约水量（升）', amount), field('预约说明', reason)),
    explanation, h('div', { class: 'actions' }, check, confirm), feedback);
  submit(form, confirm, async data => {
    const choice = evaluateLine(current, pick, truck);
    const values = action(data, { revision: current.revision, action: 'reserve', slot: choice.at });
    values.liters = Number(values.liters);
    delete values.from;
    try {
      const result = await send(values);
      if (!signal.aborted) await reload('已创建预约 ' + result.body.id);
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '预约补水'), form);
}

function cancellations(info, reload, signal) {
  const live = info.trips.filter(row => row.status === 'reserved');
  if (!live.length) return null;
  const go = button('撤回预约', 'submit');
  const ask = h('input', { name: 'note', maxlength: 100, required: true });
  const list = select('id', live.map(row => [row.id, row.id + ' · ' + row.plotName]));
  const warning = h('div');
  const form = h('form', {}, field('待撤回任务', list), field('撤回原因', ask), go, warning);
  submit(form, go, async data => {
    try {
      await send(action(data, { action: 'cancel', at: info.minute, revision: info.revision }));
      if (!signal.aborted) await reload('预约已撤回，未取的水量重新可用。');
    } catch (err) {
      if (!signal.aborted) warning.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '释放预约'), form);
}

function returns(info, reload, signal) {
  const live = info.trips.filter(row => row.status === 'loaded');
  if (!live.length) return null;
  const list = select('id', live.map(row => [row.id, row.id + ' · ' + row.plotName]));
  const at = number('at', info.minute, info.minute, 1440);
  const back = number('back', 0, 0, live[0].cargo);
  const remark = h('input', { name: 'note', maxlength: 100, required: true });
  const go = button('登记回井清点', 'submit');
  const feedback = h('div', { 'aria-live': 'polite' });
  const form = h('form', {}, field('车辆任务', list), field('清点分钟', at),
    field('实带回井升数', back), field('清点说明', remark), go, feedback);
  submit(form, go, async data => {
    const values = action(data, { action: 'back', revision: info.revision });
    values.at = Number(values.at);
    values.back = Number(values.back);
    try {
      await send(values);
      if (!signal.aborted) await reload('已清点回井 ' + liters(values.back)
        + '，未到的山边签收仍可后补核对。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  list.addEventListener('change', () => {
    const picked = live.find(row => row.id === list.value);
    if (picked) back.max = picked.cargo;
  });
  return box(h('h2', {}, '回井清点'),
    text('山边原签收可能尚未到达。可先按车辆带回的实物登记已清点回井量，余量随后按补证核定。'), form);
}

function proofs(info, reload, signal) {
  const first = info.waiting.first;
  if (!first) return null;
  const list = select('slip', [[first.slip, first.slip + ' · ' + first.plotName + ' · '
    + liters(first.actual) + (first.back === null ? ' · 未清点回井' : ' · 回井 ' + liters(first.back))]]);
  const verdict = select('verdict', [['match', '与原趟和回井数相符'], ['conflict', '与原趟或回井数冲突']]);
  const remark = h('input', { name: 'note', maxlength: 100, required: true });
  const at = number('at', info.minute, info.minute, 1440);
  const go = button('核定补证', 'submit');
  go.disabled = first.back === null;
  const feedback = h('div', { 'aria-live': 'polite' });
  const form = h('form', {}, field('待核山边签收', list), field('核定结论', verdict),
    field('核定分钟', at), field('核定说明', remark), go, feedback);
  submit(form, go, async data => {
    try {
      const result = await send({
        action: 'verify', revision: info.revision, slip: String(data.get('slip')),
        verdict: data.get('verdict'), at: Number(data.get('at')), note: data.get('note'),
      });
      if (!signal.aborted) await reload(result.body.status === 'closed'
        ? '补证已核定，实送和损耗按核定结果更新。' : '补证已记为冲突，损耗和实送暂不变动。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '待核山边签收'),
    text(first.back === null
      ? '山边原签收 ' + first.slip + ' 已到井边，但尚未清点回井量。先登记回井清点，再核定补证。'
      : '井边已清点回井 ' + liters(first.back) + '，山边原签收 ' + liters(first.actual)
        + ' 尚待核定。只有与原趟和回井数相符的补证才计入实送与损耗。'), form);
}

export async function show(main, signal) {
  async function refresh(message) {
    const info = await load('desk', signal);
    const choices = await load('options', signal);
    if (signal.aborted) return;
    const station = h('div', { 'data-desk-revision': info.revision });
    const manual = button('刷新井边账');
    manual.addEventListener('click', () => refresh().catch(error => station.append(status(error.message, true))));
    station.append(...[h('h1', {}, info.title), text('班次至第 ' + info.minute + ' 分钟 · 原有 ' + liters(info.figures.starting)),
      message ? status(message) : null, figures(info), box(need(info)), alternativesBox(info, choices), editor(info, choices, refresh, signal),
      returns(info, refresh, signal), proofs(info, refresh, signal),
      box(h('h2', {}, '值勤入口'),
        h('div', { class: 'actions' }, info.vehicles.map(row => anchor('/mobile/' + row.id, row.name)), manual)),
      box(trips(info)), cancellations(info, refresh, signal)].filter(Boolean));
    main.replaceChildren(station);
  }
  await refresh();
}
