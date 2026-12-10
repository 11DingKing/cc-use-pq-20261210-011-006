import { anchor, box, button, field, h, number, status, submit, time } from './dom.js';
import { api, send } from './transport.js';

const store = {
  read(vehicle) {
    try { return JSON.parse(localStorage.getItem('ridge-proof-' + vehicle) ?? 'null'); }
    catch { return null; }
  },
  keep(vehicle, proof) {
    try {
      if (proof) localStorage.setItem('ridge-proof-' + vehicle, JSON.stringify(proof));
      else localStorage.removeItem('ridge-proof-' + vehicle);
    } catch { /* 本地存储不可用时仍保留在内存与待重交动作里 */ }
  },
};

function signedBox(proofs) {
  if (!proofs.length) return null;
  return h('div', {},
    h('p', { class: 'phase' }, '山边原签收'),
    h('dl', { class: 'inline' }, proofs.flatMap(proof => [
      h('div', {}, h('dt', {}, proof.slip + ' · ' + proof.label), h('dd', {},
        time(proof.at) + ' · ' + proof.actual + ' 升')),
      h('div', {}, h('dt', {}, '签收说明'), h('dd', {}, proof.note)),
    ])));
}

function heldBox(proof) {
  if (!proof) return null;
  return h('div', { class: 'box', 'data-held': proof.slip },
    h('h2', {}, '本机留存的未交签收'),
    h('p', { class: 'minor' }, '凭据 ' + proof.slip + ' · 地块 ' + proof.plot + ' · '
      + time(proof.at) + ' · ' + proof.actual + ' 升 · ' + proof.note),
    h('p', {}, '网络恢复后交井边核对。留档不改动任何实送、回井和损耗。'));
}

function actionForm(snapshot, step, submitAction) {
  const timeBox = number('at', step.from, step.from, step.to ?? 1440);
  const remark = h('input', { name: 'note', maxlength: 100, required: true });
  const amount = step.key ? number('liters', step.max, 0, step.max) : null;
  const go = button(step.name, 'submit');
  const form = h('form', {},
    field('现场分钟', timeBox),
    amount && field(step.key === 'actual' ? '实送升数' : '回井升数', amount),
    field('办理说明', remark), go);
  submit(form, go, data => submitAction({
    action: step.id, revision: snapshot.revision, id: snapshot.trip.id,
    at: Number(data.get('at')), note: data.get('note'),
    ...(step.key ? { [step.key]: Number(data.get('liters')) } : {}),
  }));
  return form;
}

function slopeForm(snapshot, held, saveSigned) {
  const draft = held ?? {};
  const trip = snapshot.trip;
  const slipInput = h('input', { name: 'slip', maxlength: 40, required: true, value: draft.slip ?? '' });
  const plot = h('input', { name: 'plot', maxlength: 4, required: true, value: draft.plot ?? trip.plot });
  const timeBox = number('at', draft.at ?? trip.drawnAt ?? 0, 0, 1440);
  const amount = number('actual', draft.actual ?? 0, 0, trip.liters);
  const remark = h('input', { name: 'note', maxlength: 100, required: true, value: draft.note ?? '' });
  const go = button('记录山边签收', 'submit');
  const form = h('form', {},
    field('山边凭据号', slipInput), field('地块', plot), field('山边签收分钟', timeBox),
    field('山边实收升数', amount), field('签收说明', remark), go);
  submit(form, go, data => saveSigned({
    slip: String(data.get('slip')).trim(), plot: String(data.get('plot')).trim().toUpperCase(),
    at: Number(data.get('at')), actual: Number(data.get('actual')), note: String(data.get('note')),
  }));
  return form;
}

function tripCard(snapshot, submitAction, held, saveSigned) {
  const trip = snapshot.trip;
  if (!trip) return box(h('h2', {}, '暂无待办'), h('p', {}, '井边完成预约后会在此显示。'));
  const proofs = trip.proofs ?? [];
  const waiting = proofs.some(row => row.status === 'pending');
  const accepted = !proofs.length && (trip.status === 'loaded'
    || (trip.status === 'pending' && trip.cargo > 0));
  return box(h('h2', {}, trip.plotName), h('p', { class: 'phase' }, trip.phase + ' · ' + trip.id),
    h('dl', { class: 'inline' }, [
      ['预约', trip.liters + ' 升'], ['车载', trip.cargo + ' 升'], ['实送', trip.actual + ' 升'], ['取水窗口', time(trip.slot)],
    ].map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
    h('p', { class: 'minor' }, trip.route.join(' → ')),
    signedBox(proofs),
    trip.status === 'pending' && h('p', { class: 'phase' }, '井边已清点回井 ' + trip.returned
      + ' 升，尚有 ' + trip.cargo + ' 升待山边补证核定。'),
    heldBox(held),
    accepted && !held && slopeForm(snapshot, null, saveSigned),
    trip.actions[0]?.to !== undefined && h('p', { class: 'minor' },
      '本趟可从 ' + time(trip.actions[0].from) + ' 取水，最迟 ' + time(trip.actions[0].to) + '。'),
    trip.actions.length ? actionForm(snapshot, trip.actions[0], submitAction)
      : status(waiting || held ? '山边签收已留档，交井边核定后才能结清。'
        : '取水窗口已过，请由井边撤回后另约。', true));
}

export async function mobile(main, vehicle, signal) {
  const region = h('div', { class: 'mobile' });
  const messages = h('div', { 'aria-live': 'polite' });
  const reload = button('读取最新任务');
  const work = h('div');
  const heading = h('h1', {}, '车辆任务');
  const connection = h('p', { class: 'minor' });
  let snapshot;
  let tag;
  let pending;
  let held = store.read(vehicle);
  let busy = false;

  function paint() {
    heading.textContent = snapshot?.vehicle ?? '车辆任务';
    work.replaceChildren(snapshot ? tripCard(snapshot, submitAction, held, saveSigned) : heldBox(held));
    region.dataset.revision = String(snapshot?.revision ?? '');
    region.dataset.held = held?.slip ?? '';
    connection.textContent = snapshot
      ? '井边记录至 ' + time(snapshot.minute) + ' · 本车预约 ' + snapshot.pending + ' 趟'
        + (snapshot.expired ? ' · 过期 ' + snapshot.expired + ' 趟' : '') : '';
  }

  async function refresh(force = false) {
    const result = await api('vehicle/' + encodeURIComponent(vehicle), {
      signal, headers: !force && tag ? { 'If-None-Match': tag } : {},
    });
    if (signal.aborted) return;
    if (result.body) {
      snapshot = result.body;
      tag = result.tag;
      paint();
    }
  }

  function retryControl(label = '重试刚才办理', run = retry) {
    const resend = button(label);
    resend.addEventListener('click', run);
    return resend;
  }

  function heldMessage(message) {
    messages.replaceChildren(status(message, true), retryControl('重交山边签收', resendHeld));
  }

  async function resendHeld() {
    if (pending) return retry();
    return flushHeld();
  }

  async function transmit() {
    const current = pending;
    const reply = await send(current.body, current.operation);
    pending = undefined;
    if (current.kind === 'proof') {
      held = null;
      store.keep(vehicle, null);
    }
    messages.replaceChildren(status('已登记 ' + reply.body.id + ' 第 ' + reply.body.revision + ' 版。'));
    await refresh(true);
  }

  async function retry() {
    if (busy || !pending) return;
    busy = true;
    try { await transmit(); }
    catch (err) { failed(err); }
    finally { busy = false; }
  }

  function acceptHeld(message) {
    held = null;
    store.keep(vehicle, null);
    messages.replaceChildren(status(message));
    paint();
  }

  function failed(err) {
    if (signal.aborted) return;
    if (pending?.kind === 'proof') {
      const current = pending;
      if (err instanceof TypeError) {
        heldMessage('本机已留下山边原签收 ' + held.slip + ' · ' + time(held.at) + ' · '
          + held.actual + ' 升，尚未交到井边。' + err.message);
        return;
      }
      if (err.code === 'stale' && !current.retried) {
        pending = undefined;
        flushHeld({ retried: true }).catch(() => {});
        return;
      }
      checkHeld(err);
      return;
    }
    const retryable = err instanceof TypeError && pending;
    if (!retryable) pending = undefined;
    messages.replaceChildren(status(retryable
      ? '连接中断，可能尚未收到回执。可重试同一笔办理。' : err.message, true),
    retryable ? retryControl() : null);
  }

  function checkHeld(err) {
    pending = undefined;
    messages.replaceChildren(status(err.message + ' 山边原签收 ' + held.slip + ' 仍留在本机。', true),
      retryControl('重交山边签收', resendHeld));
  }

  async function submitAction(body) {
    if (busy || pending) return;
    pending = { body, operation: crypto.randomUUID(), kind: body.action };
    await retry();
  }

  async function saveSigned(fields) {
    if (busy || pending) return;
    held = { ...fields, recordedAt: snapshot.minute };
    store.keep(vehicle, held);
    paint();
    heldMessage('山边原签收 ' + held.slip + ' · ' + time(held.at) + ' · ' + held.actual
      + ' 升已留在本机，联网后交井边核对。');
    await flushHeld();
  }

  async function flushHeld(extra = {}) {
    if (busy || pending || !held) return;
    if (!snapshot || extra.retried) {
      try {
        const result = await api('vehicle/' + encodeURIComponent(vehicle), { signal });
        if (!signal.aborted && result.body) { snapshot = result.body; tag = result.tag; paint(); }
      } catch (err) {
        if (!signal.aborted) heldMessage('尚无法读取本趟任务，原签收留在本机：' + err.message);
        return;
      }
    }
    if (!snapshot?.trip) {
      if (snapshot?.waiting?.slip === held.slip) {
        acceptHeld('山边原签收 ' + held.slip + ' 已在井边留档，等待回井清点后核定。');
        return;
      }
      heldMessage('尚无法读取本趟任务，原签收留在本机，稍后再交。');
      return;
    }
    pending = {
      body: { action: 'proof', revision: snapshot.revision, id: snapshot.trip.id,
        slip: held.slip, plot: held.plot, at: held.at, actual: held.actual,
        note: held.note, recordedAt: held.recordedAt ?? 0 },
      operation: crypto.randomUUID(), kind: 'proof', ...extra,
    };
    await retry();
  }

  async function resendHeld() {
    if (pending) return retry();
    return flushHeld();
  }

  async function reloadAndFlush() {
    if (busy) return;
    reload.disabled = true;
    busy = true;
    try {
      await refresh(true);
      if (held) {
        busy = false;
        await flushHeld();
        return;
      }
      messages.replaceChildren(status(pending
        ? '已核对最新井边任务，仍可重试先前的办理并查询原回执。' : '已核对井边任务。'));
    } catch (err) {
      if (!signal.aborted) {
        if (held) heldMessage('当前无法连接井边，原签收留在本机：' + err.message);
        else messages.replaceChildren(status('当前无法连接井边，请恢复网络后再读取。', true));
      }
    } finally {
      busy = false;
      reload.disabled = false;
    }
  }

  function autoFlush() {
    if (signal.aborted || !held || busy) return;
    resendHeld().catch(() => {});
  }
  window.addEventListener('online', autoFlush);
  reload.addEventListener('click', reloadAndFlush);
  main.replaceChildren(region);
  region.append(heading, connection, messages, work,
    h('div', { class: 'actions' }, reload, anchor('/', '井边调度')));
  try { await refresh(); }
  catch (err) {
    if (signal.aborted) return;
    if (held) heldMessage('当前无法连接井边，原签收留在本机：' + err.message);
    else messages.replaceChildren(status(err.message, true));
  }
  if (!signal.aborted) paint();
  if (held && snapshot) await flushHeld().catch(() => {});
}
