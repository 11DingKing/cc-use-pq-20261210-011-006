import { anchor, box, h, status, table, text, time } from './dom.js';
import { load } from './transport.js';

const asTime = value => value === null ? '—' : time(value);
const liters = value => value === null ? '—' : value + ' 升';
function deviation(value) {
  if (value === null) return '—';
  if (value === 0) return '如期';
  return (value < 0 ? '提早 ' : '推迟 ') + Math.abs(value) + ' 分钟';
}
function checkpointTable(data) {
  return table('预约与实际办理', ['动作', '承诺时间', '实际时间', '差值', '办理量', '说明'],
    data.checkpoints.map(step => [
      step.label, asTime(step.target), asTime(step.actual), deviation(step.delay),
      liters(step.amount), step.note ?? '—',
    ]));
}
function waterRows(data) {
  const labels = [
    ['requested','预约水量'], ['loaded','实取'], ['received','实送'], ['counted','井边清点'],
    ['returned','回井'], ['awaiting','待查余量'], ['lost','损耗'], ['onTruck','尚在车载'],
    ['deficit','未达到预约'],
  ];
  return h('dl', { class: 'totals' }, labels.map(([id,name]) =>
    h('div', {}, h('dt', {}, name), h('dd', {}, liters(data.amounts[id])))));
}

function evidenceSets(data) {
  const slope = data.evidence.slope;
  const well = data.evidence.well;
  return box(h('h2', {}, '井边原清点与山边原签收'),
    well ? table('井边回井清点', ['清点时间', '回井水量', '已核对物量', '待查余量'],
      [[asTime(well.at), liters(well.back), well.counted ? '已核对' : '未核对', liters(well.remaining)]])
      : text('井边尚未清点本趟回井量。'),
    slope.length ? table('山边原签收', ['凭据', '签收时间', '地块', '实收', '状态', '说明'],
      slope.map(row => [row.slip, asTime(row.at), row.plotName, liters(row.actual), row.label, row.note]))
      : text('本趟没有山边原签收。'));
}

export async function show(main, signal) {
  const id = new URLSearchParams(location.search).get('trip') ?? '';
  const data = await load('settlement?trip=' + encodeURIComponent(id), signal);
  if (signal.aborted) return;
  const params = new URLSearchParams({ trip: data.id, version: data.revision });
  const findings = data.findings.map(row => status(row.text, row.kind !== 'released'));
  main.replaceChildren(h('h1', {}, '趟次结算 ' + data.id),
    box(h('p', {}, data.plot + ' · ' + data.vehicle + ' · ' + data.actualPhase),
      text(data.route.join(' → ')), waterRows(data), findings),
    box(checkpointTable(data), data.cancelled ? text('撤回于 ' + time(data.cancelled.at)
      + ' · ' + data.cancelled.note) : null),
    evidenceSets(data),
    h('div', { class: 'actions' }, anchor('/history?' + params, '查看同版本原据'),
      anchor('/api/water.csv?' + params, '下载同版本 CSV'), anchor('/', '返回井边调度')));
}
