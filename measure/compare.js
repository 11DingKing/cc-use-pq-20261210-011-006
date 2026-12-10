import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { service } from '../dispatch/server.js';
import { browserWindow } from './window.js';

async function call(origin, body, operation) {
  const request = body && {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Water-Operation': operation ?? randomUUID() },
    body: JSON.stringify(body),
  };
  const response = await fetch(origin + (body ? '/api/actions' : '/api/desk'), request);
  return { code: response.status, body: await response.json() };
}

async function booking(page, origin) {
  await page.goto(origin);
  await page.getByRole('heading', { name: '北梁养护站' }).waitFor();
  await page.getByText('比较各车和地块').click();
  const summary = page.getByRole('table', { name: '当前可办条件' });
  await summary.waitFor();
  assert.match(await summary.getByRole('row').filter({ hasText: '南沟幼苗区' }).filter({ hasText: '补水大车' }).innerText(), /不通行/);
  await page.getByLabel('目标地块').selectOption('N1');
  await page.getByLabel('调度车辆').selectOption('V1');
  await page.getByLabel('预约水量（升）').fill('200');
  await page.getByLabel('预约说明').fill('北坡幼苗补水');
  await page.getByRole('button', { name: '确认预约' }).click();
  await page.getByText('已创建预约 T0001').waitFor();
}
async function perform(page, label, at, memo, version, water) {
  await page.getByLabel('现场分钟').fill(String(at));
  if (water) await page.getByLabel(water.label).fill(String(water.liters));
  await page.getByLabel('办理说明').fill(memo);
  await page.getByRole('button', { name: label }).click();
  await page.locator('.mobile[data-revision="' + version + '"]').waitFor();
}
async function download(page) {
  const waiting = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载补水 CSV' }).click();
  const file = await waiting;
  assert.equal(file.suggestedFilename(), 'watering-register.csv');
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function signSlope(page, slip, at, liters) {
  await page.getByLabel('山边凭据号').fill(slip);
  await page.getByLabel('山边签收分钟').fill(String(at));
  await page.getByLabel('山边实收升数').fill(String(liters));
  await page.getByLabel('签收说明').fill('坡上无网先签实收');
  await page.getByRole('button', { name: '记录山边签收' }).click();
  await page.locator('.mobile[data-held="' + slip + '"]').waitFor();
}

async function shellReady(page) {
  await page.evaluate(() => navigator.serviceWorker.ready.then(registration => {
    if (registration.active?.state !== 'activated') {
      return new Promise(done => navigator.serviceWorker.addEventListener('controllerchange', done, { once: true }));
    }
  }));
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}

async function signAndCount(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const desk = await browserWindow(browser, false);
  const truck = await browserWindow(browser, true);
  const operator = await browserWindow(browser, false);
  try {
    await desk.phase('井边预约', () => booking(desk.page, origin), true);
    await truck.phase('车辆冷开', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '北梁幼苗区' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
      await shellReady(truck.page);
    }, true);
    await truck.phase('井口取水', async () => {
      await perform(truck.page, '井口取水', 3, '井口装水', 2);
      await truck.page.getByRole('button', { name: '确认实送' }).waitFor();
    });
    await truck.phase('坡上无网签实收', async () => {
      await truck.offline(true);
      await signSlope(truck.page, 'SLIP-R1', 45, 160);
      assert.match(await truck.page.locator('main').innerText(), /本机留存的未交签收/);
    });
    await truck.phase('关掉值勤页面再回来', async () => {
      await truck.page.reload({ waitUntil: 'domcontentloaded' });
      await truck.page.locator('.mobile[data-held="SLIP-R1"]').waitFor();
      await truck.page.getByText('本机留存的未交签收').waitFor();
      const stored = await truck.page.evaluate(() => localStorage.getItem('ridge-proof-V1'));
      assert.match(stored, /SLIP-R1/);
    });
    const offlineState = (await call(origin)).body;
    assert.equal(offlineState.figures.cargo, 200);
    assert.equal(offlineState.figures.delivered, 0);
    await truck.phase('恢复网络交回山边原签收', async () => {
      await truck.offline(false);
      await truck.page.locator('.mobile[data-held=""]').waitFor();
      await truck.page.getByText('山边原签收', { exact: true }).waitFor();
      // 自动重交，或保留手动重交按钮时必须能补交同一张凭据
      if (await truck.page.getByRole('button', { name: '重交山边签收' }).count()) {
        await truck.page.getByRole('button', { name: '重交山边签收' }).click();
        await truck.page.getByText('山边原签收', { exact: true }).waitFor();
      }
      assert.equal(await truck.page.evaluate(() => localStorage.getItem('ridge-proof-V1')), null);
    });
    const signed = (await call(origin)).body;
    assert.equal(signed.trips[0].proofs[0].slip, 'SLIP-R1');
    assert.equal(signed.trips[0].proofs[0].status, 'pending');
    assert.equal(signed.figures.delivered, 0);
    assert.equal(signed.figures.cargo, 200);
    const queue = await (await fetch(origin + '/api/proofs?vehicle=V1')).json();
    assert.equal(queue.pending, 1);
    assert.equal(queue.proofs[0].slip, 'SLIP-R1');
    assert.equal(queue.proofs[0].back, null);
    assert.equal((await truck.page.getByRole('heading', { name: '北梁幼苗区' }).count()), 1,
      '重连后仍显示本车当前任务');
    await desk.phase('井边先清点带回余水', async () => {
      await desk.page.getByRole('button', { name: '刷新井边账' }).click();
      await desk.page.getByLabel('清点分钟').fill('75');
      await desk.page.getByLabel('实带回井升数').fill('35');
      await desk.page.getByLabel('清点说明').fill('井边按实物先清点余水');
      await desk.page.getByRole('button', { name: '登记回井清点' }).click();
      await desk.page.getByText('已清点回井 35 升，未到的山边签收仍可后补核对。').waitFor();
      await desk.page.getByText(/山边原签收 160 升 尚待核定/).waitFor();
    });
    const counted = (await call(origin)).body;
    assert.equal(counted.figures.stock, 1155);
    assert.equal(counted.figures.delivered, 0);
    assert.equal(counted.figures.lost, 0);
    assert.equal(counted.trips[0].status, 'pending');
    assert.equal(counted.trips[0].cargo, 165);
    await screen(truck.page, origin + '/settlement?trip=T0001', '井边回井清点');
    await operator.phase('井边核定补证', async () => {
      await operator.page.goto(origin);
      await operator.page.getByRole('heading', { name: '北梁养护站' }).waitFor();
      await operator.page.getByLabel('核定结论').selectOption('match');
      await operator.page.getByLabel('核定分钟').fill('78');
      await operator.page.getByLabel('核定说明').fill('与原趟和回井数相符');
      await operator.page.getByRole('button', { name: '核定补证' }).click();
      await operator.page.getByText('补证已核定，实送和损耗按核定结果更新。').waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1155, usable: 1155, reserved: 0, cargo: 0,
      delivered: 160, lost: 5, starting: 1320 });
    await truck.phase('重连后回查本车与待核凭据', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const evidence = await (await fetch(origin + '/api/history?trip=T0001&take=20')).json();
    assert.ok(evidence.events.some(row => row.action === 'proof' && row.slip === 'SLIP-R1'));
    assert.ok(evidence.events.some(row => row.action === 'verify' && row.proofStatus === 'matched'));
    await screen(truck.page, origin + '/settlement?trip=T0001', '山边原签收');
    const small = await truck.report();
    assert.deepEqual(small.error, []);
    const phases = Object.fromEntries(small.phases.map(row => [row.name, row]));
    return { small, origin, phases, totals };
  } finally {
    await Promise.all([truck.close(), desk.close(), operator.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

async function screen(page, address, table) {
  await page.goto(address);
  await page.getByRole('table', { name: table }).waitFor();
}

async function showcase(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const desk = await browserWindow(browser, false);
  const truck = await browserWindow(browser, true);
  try {
    await desk.phase('井边预约', () => booking(desk.page, origin), true);
    await truck.phase('车辆冷开', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '北梁幼苗区' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
    }, true);
    await truck.phase('取水与陈旧动作', async () => {
      await perform(truck.page, '井口取水', 3, '井口装水', 2);
      const stale = await call(origin, { action: 'cancel', id: 'T0001', revision: 1, at: 3, note: '旧端拟撤回' });
      assert.equal(stale.code, 409);
      assert.equal(stale.body.code, 'stale');
      await truck.page.getByRole('button', { name: '确认实送' }).waitFor();
    });
    await truck.phase('断线确认和重试同一个回执', async () => {
      await truck.offline(true);
      await truck.page.getByLabel('现场分钟').fill('45');
      await truck.page.getByLabel('实送升数').fill('160');
      await truck.page.getByLabel('办理说明').fill('石阶上只送到一部分');
      await truck.page.getByRole('button', { name: '确认实送' }).click();
      await truck.page.getByRole('button', { name: '重试刚才办理' }).waitFor();
      assert.equal((await call(origin)).body.figures.cargo, 200);
      await truck.offline(false);
      await truck.page.getByRole('button', { name: '重试刚才办理' }).click();
      await truck.page.locator('.mobile[data-revision="3"]').waitFor();
      await truck.page.getByRole('button', { name: '结清回井' }).waitFor();
    });
    await truck.phase('回井计量', async () => {
      await perform(truck.page, '结清回井', 75, '其余有 5 升途中损耗', 4, { label: '回井升数', liters: 35 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1155, usable: 1155, reserved: 0, cargo: 0, delivered: 160, lost: 5, starting: 1320 });

    await desk.phase('打开路线详情', async () => {
      await desk.page.goto(origin + '/map?trip=T0001');
      await desk.page.getByRole('table', { name: '推荐路线' }).waitFor();
    }, true);
    await desk.phase('按需展开山路图', async () => {
      await desk.page.getByRole('button', { name: '展开山路图' }).click();
      await desk.page.getByRole('img', { name: '补水路线示意图' }).waitFor();
      await desk.page.getByLabel('图示方向').selectOption('all');
    });
    await desk.phase('从账房查该趟结算', async () => {
      await desk.page.goto(origin + '/settlement?trip=T0001');
      await desk.page.getByRole('table', { name: '预约与实际办理' }).waitFor();
      await desk.page.getByText('出井水量中有 5 升按回井清点归为损耗。').waitFor();
    }, true);
    const csv = await desk.phase('按任务读取原据', async () => {
      await desk.page.getByRole('link', { name: '查看同版本原据' }).click();
      const evidence = desk.page.getByRole('table', { name: '现场水量原据' });
      await evidence.getByText('地块实送').waitFor();
      assert.equal(await evidence.getByRole('row').count(), 5);
      assert.equal(await evidence.getByRole('columnheader', { name: '凭据' }).count(), 1);
      const text = await download(desk.page);
      assert.match(text, /车辆回井/);
      assert.doesNotMatch(text, /旧端拟撤回/);
      return text;
    }, true);
    const small = await truck.report();
    const operator = await desk.report();
    assert.deepEqual(small.error, []);
    assert.deepEqual(operator.error, []);
    assert.ok(small.phases.every(row => !row.overflow));
    const step = small.phases.find(row => row.name === '断线确认和重试同一个回执');
    assert.equal(step.scripts.runs.length, 0, '断线重试不重复载入脚本');
    assert.ok(step.data.body < 24 * 1024, '断线重连只取本车任务与同一笔办理');
    assert.ok(step.data.runs.every(row => row.body < 24 * 1024));
    assert.ok(step.data.runs.some(row => row.path === '/api/vehicle/V1'), '重连先取本车任务');
    return { small, operator, totals, csv };
  } finally {
    await Promise.all([truck.close(), desk.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const split = await showcase(browser, 'split');
  const single = await showcase(browser, 'single');
  const slipSplit = await signAndCount(browser, 'split');
  const slipSingle = await signAndCount(browser, 'single');
  assert.deepEqual(split.totals, single.totals);
  assert.deepEqual(slipSplit.totals, slipSingle.totals);
  assert.equal(split.csv, single.csv);
  const cold = split.small.phases[0];
  const all = single.small.phases[0];
  assert.deepEqual(cold.scripts.runs.map(row => row.path), [manifest.entry]);
  assert.deepEqual(cold.data.runs.map(row => row.path), ['/api/vehicle/V1']);
  assert.ok(cold.scripts.body < all.scripts.body * .65);
  const offline = slipSplit.phases['坡上无网签实收'];
  assert.equal(offline.data.body, 0, '脱网期间没有接口数据落地');
  assert.ok(offline.data.runs.every(row => row.body === 0), '脱网请求只留下失败的尝试');
  for (const name of ['关掉值勤页面再回来', '恢复网络交回山边原签收']) {
    const phase = slipSplit.phases[name];
    assert.ok(phase.scripts.body < 24 * 1024, name + ' 的新增脚本低于 24 KiB');
    assert.ok(phase.data.body < 24 * 1024, name + ' 的接口传输低于 24 KiB');
  }
  assert.equal(slipSplit.phases['恢复网络交回山边原签收'].scripts.runs.length, 0,
    '恢复网络只补交凭据，不重新载入脚本');
  assert.equal(slipSplit.phases['关掉值勤页面再回来'].scripts.runs.length, 1,
    '脱网重开只从缓存取回一份入口脚本');
  const reconnect = slipSplit.phases['恢复网络交回山边原签收'];
  const paths = new Set(reconnect.data.runs.map(row => row.path));
  assert.deepEqual([...paths].sort(), ['/api/actions', '/api/vehicle/V1']);
  assert.ok(reconnect.data.runs.every(row => row.body < 24 * 1024), '重连只取本车任务和首笔待核凭据');
  assert.ok(!reconnect.data.runs.some(row => row.path.startsWith('/api/history')), '不载入全班证据');
  const busy = slipSplit.phases['重连后回查本车与待核凭据'];
  assert.equal(busy.scripts.transfer, 0, '回查本车任务从离线壳取脚本，不重新下载');
  assert.ok(busy.data.body < 24 * 1024, '回查本车任务低于 24 KiB');
  assert.ok(!busy.data.runs.some(row => row.path.startsWith('/api/history')));
  const map = manifest.files.find(row => row.source.includes('handheld/map-paint.js'));
  assert.equal(split.operator.phases.find(p => p.name === '打开路线详情').scripts.runs.some(row => row.path === map.href), false);
  assert.equal(split.operator.phases.find(p => p.name === '按需展开山路图').scripts.runs.some(row => row.path === map.href), true);
  console.log(JSON.stringify({ chromium: browser.version(),
    cold: { split: cold.scripts.body, single: all.scripts.body,
      splitWire: cold.scripts.transfer, singleWire: all.scripts.transfer },
    slip: { totals: slipSplit.totals,
      reconnect: slipSplit.phases['恢复网络交回山边原签收'],
      cold: slipSplit.phases['车辆冷开'] },
    results: [split, single, slipSplit.small],
  }, null, 2));
} finally { await browser.close(); }
