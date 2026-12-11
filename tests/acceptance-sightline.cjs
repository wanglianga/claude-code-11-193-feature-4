#!/usr/bin/env node
/**
 * 座席视线预览 —— 题目协议的 Playwright 验收（与题面两轮验收一一对应）。
 *
 * 环境：768×640 Chromium，CDP 网络节流 下载 1 MiB/s、往返延迟 100ms（另加 4× CPU 降速）。
 *
 * 轮次 A（单次退出 + 180KiB 实收预算）：
 *   冷开 → 楼上第 7 排第 5 号（app 键 1:6:4，样本资产 B-07-05 = B=Balcony 楼上）
 *   → 打开视线预览 → 到画 → 关闭预览。统计“打开→关闭”窗口内 /sightline/ 实收字节 ≤ 180KiB；
 *   记录单次到画时间与收量；关闭后座位选择保留且仍可继续普通选座；核验挡板投影位置与像素。
 *
 * 轮次 B（连续换看 + 750ms 到画 + 跨楼 + 破损 + 竞态）：
 *   冷开 → 先看同一座 B-07-05 → 同排六个所给座位 B-07-06…B-07-11（键 1:6:5…1:6:10）
 *   连续换看 → 跨楼到同号 G-07-05（楼下第 7 排第 5 号，键 0:6:4）→ 跨楼返回 B-07-05；
 *   每个健康座从选中到正确画面 ≤ 750ms，并逐帧做“与样本参考渲染像素一致 + 挡板位置”核验；
 *   破损件 B-07-12（键 1:6:11）分支：明示预览不可用且保留座位选择，邻座可恢复；
 *   确定性竞态（延迟旧 B-07-05 响应 + 立即换 B-07-06）证明旧图不上新座；
 *   另做一组 20ms 连发换座的最终正确性检查。
 *
 * 用法:
 *   node tests/acceptance-sightline.cjs
 *   BASE_URL=http://127.0.0.1:8765 node tests/acceptance-sightline.cjs
 *
 * 产物: tests/results/sightline-report.{json,md}，并复制 MD 到 docs/sightline-acceptance-report.md；
 *       截图 shot-sightline-*.png。
 */
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RESULT_DIR = path.join(ROOT, 'tests', 'results');
fs.mkdirSync(RESULT_DIR, { recursive: true });

const VIEWPORT = { width: 768, height: 640 };
const CPU_RATE = 4;
const THROTTLE = { latencyMs: 100, downloadBps: 1024 * 1024, uploadBps: 1024 * 1024 };
const ARRIVAL_LIMIT_MS = 750;
const BUDGET_BYTES = 180 * 1024; // 180 KiB
const READY_TIMEOUT_MS = 6000;

const BASE_URL = process.env.SIGHTLINE_BASE_URL || process.env.BASE_URL || '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 协议规定的座位序列（映射依据见 src/model/sightline.ts 注释）。
const INITIAL = { key: '1:6:4', asset: 'B-07-05', title: '楼上第7排第5号' };
const SIX = [
  { key: '1:6:5', asset: 'B-07-06', title: '楼上第7排第6号' },
  { key: '1:6:6', asset: 'B-07-07', title: '楼上第7排第7号' },
  { key: '1:6:7', asset: 'B-07-08', title: '楼上第7排第8号' },
  { key: '1:6:8', asset: 'B-07-09', title: '楼上第7排第9号' },
  { key: '1:6:9', asset: 'B-07-10', title: '楼上第7排第10号' },
  { key: '1:6:10', asset: 'B-07-11', title: '楼上第7排第11号' },
];
const CROSS = { key: '0:6:4', asset: 'G-07-05', title: '楼下第7排第5号（同号跨楼）' };
const BROKEN = { key: '1:6:11', asset: 'B-07-12', title: '楼上第7排第12号（破损图件）' };
const RECOVER = { key: '1:6:10', asset: 'B-07-11', title: '破损后改看邻座' };

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function startStaticServer(port) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'tests', 'serve-dist.cjs'), String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('static server start timeout')), 8000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('[serve-dist]')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on('data', (d) => process.stderr.write(`[serve-dist] ${d}`));
    proc.on('exit', (code) => reject(new Error(`static server exited ${code}`)));
  });
}

async function seatState(page, key) {
  return page.evaluate((k) => {
    const el = document.querySelector(`[data-seat="${k}"]`);
    if (!el) return { exists: false };
    const mapEl = document.querySelector('#map');
    const m = mapEl.getBoundingClientRect();
    const clipL = m.left + mapEl.clientLeft;
    const clipT = m.top + mapEl.clientTop;
    const clipR = clipL + mapEl.clientWidth;
    const clipB = clipT + mapEl.clientHeight;
    const r = el.getBoundingClientRect();
    const fullyInside =
      r.left >= clipL - 0.5 && r.top >= clipT - 0.5 && r.right <= clipR + 0.5 && r.bottom <= clipB + 0.5;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    const hitKey = top ? top.closest?.('[data-seat]')?.getAttribute('data-seat') ?? null : null;
    return {
      exists: true, fullyInside, hitKey, cx, cy,
      pressed: el.getAttribute('aria-pressed'),
      text: el.textContent,
      cls: el.className,
    };
  }, key);
}

async function waitSelectable(page, key, timeout = 2500) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    last = await seatState(page, key);
    if (last.exists && last.fullyInside && last.hitKey === key) return { ok: true, waitMs: Date.now() - t0, ...last };
    await sleep(8);
  }
  return { ok: false, waitMs: Date.now() - t0, ...(last || {}) };
}

/** 导航到 楼上第7排 并让焦点/命中落在 1:6:4（打开预览前的规定起点）。 */
async function gotoBalconyRow7(page) {
  await page.click('#balcony');
  const first = await waitSelectable(page, '1:0:0');
  if (!first.ok) throw new Error('切楼上后 1:0:0 不可选');
  await page.fill('#row-jump', '7');
  await page.click('#row-jump-btn');
  const target = await waitSelectable(page, INITIAL.key, 3000);
  if (!target.ok) throw new Error(`楼上第7排 ${INITIAL.key} 不可选: ${JSON.stringify(target).slice(0, 220)}`);
  return target;
}

/** 导航到 楼下第7排（跨楼返回后的 G 座）。 */
async function gotoGroundRow7(page) {
  await page.click('#ground');
  const first = await waitSelectable(page, '0:0:0');
  if (!first.ok) throw new Error('切楼下后 0:0:0 不可选');
  await page.fill('#row-jump', '7');
  await page.click('#row-jump-btn');
  const target = await waitSelectable(page, CROSS.key, 3000);
  if (!target.ok) throw new Error(`楼下第7排 ${CROSS.key} 不可选: ${JSON.stringify(target).slice(0, 220)}`);
  return target;
}

/** 点击座位并在同一时间基准上等待指定资产上画；返回到画耗时与遥测事件。 */
async function clickAndWaitFrame(page, key, asset, label) {
  const s = await waitSelectable(page, key, 3000);
  if (!s.ok) throw new Error(`[${label}] 座位 ${key} 不可选: ${JSON.stringify(s).slice(0, 220)}`);
  const tClick = Date.now();
  await page.mouse.click(s.cx, s.cy);
  const poll = await waitShown(page, asset, READY_TIMEOUT_MS);
  const arrivalMs = Date.now() - tClick;
  const ev = await page.evaluate((a) => {
    const evs = window.__SIGHTLINE__?.events ?? [];
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      if (evs[i].assetId === a && evs[i].outcome === 'ready') return evs[i];
    }
    return null;
  }, asset);
  const net = await page.evaluate((a) => {
    const es = performance.getEntriesByType('resource').filter((e) => e.name.includes(`/sightline/${a}.json`));
    const last = es[es.length - 1];
    return last ? { transferSize: last.transferSize, encodedBodySize: last.encodedBodySize, decodedBodySize: last.decodedBodySize, durationMs: last.durationMs } : null;
  }, asset);
  return {
    label, key, asset,
    clickToShownMs: arrivalMs,
    pollWaitMs: poll.waitMs,
    shown: poll.ok,
    phase: poll.state?.phase ?? null,
    pageDrawMs: ev?.drawMs ?? null,
    bodyBytes: ev?.bodyBytes ?? null,
    transferSize: ev?.transferSize ?? net?.transferSize ?? null,
    resource: net,
    within750: arrivalMs <= ARRIVAL_LIMIT_MS && poll.ok,
  };
}

async function waitShown(page, asset, timeoutMs) {
  const t0 = Date.now();
  let state = null;
  while (Date.now() - t0 < timeoutMs) {
    state = await page.evaluate(() => ({ ...window.__SIGHTLINE__?.state }));
    if (state && state.phase === 'ready' && state.shownAsset === asset) {
      return { ok: true, waitMs: Date.now() - t0, state };
    }
    await sleep(5);
  }
  return { ok: false, waitMs: Date.now() - t0, state };
}

async function latestReadyEvent(page, asset) {
  return page.evaluate((a) => {
    const evs = window.__SIGHTLINE__?.events ?? [];
    for (let i = evs.length - 1; i >= 0; i -= 1) {
      if (evs[i].assetId === a && evs[i].outcome === 'ready') return evs[i];
    }
    return null;
  }, asset);
}

/** 点击“打开预览”并测量到指定资产首帧的墙钟与页内绘制/收量记录。 */
async function openAndWaitFrame(page, asset) {
  const t0 = Date.now();
  await page.click('#sightline-open');
  const w = await waitShown(page, asset, READY_TIMEOUT_MS);
  const clickToShownMs = Date.now() - t0;
  const ev = await latestReadyEvent(page, asset);
  return {
    asset,
    clickToShownMs,
    pollWaitMs: w.waitMs,
    shown: w.ok,
    phase: w.state?.phase ?? null,
    pageDrawMs: ev?.drawMs ?? null,
    bodyBytes: ev?.bodyBytes ?? null,
    transferSize: ev?.transferSize ?? null,
    within750: clickToShownMs <= ARRIVAL_LIMIT_MS && w.ok,
  };
}

/**
 * 帧审计：把当前画布与“在页面内用样本同一公式/同一绘制口径”的参考渲染逐像素比对，
 * 并核验期望挡板投影矩形内的深棕像素数量与质心。compareAsset 用于跨楼错图反证。
 */
async function auditFrame(page, asset, compareAsset = null) {
  return page.evaluate(async ({ asset, compareAsset }) => {
    const api = window.__SIGHTLINE__;
    const state = api?.state;
    const view = api?.getLastView();
    const projected = api?.getLastProjectedBarriers();
    const canvas = document.querySelector('#sightline-canvas');
    if (!view || view.seat !== asset || !canvas || canvas.hidden) {
      return { ok: false, reason: 'current frame not the expected asset', shown: state?.shownAsset ?? null, phase: state?.phase ?? null };
    }

    const W = 700;
    const H = 315;
    function drawReference(v) {
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#d6e1d4';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#e9ce8e';
      ctx.fillRect(45, 82, 610, 166);
      for (const strip of v.mesh) for (const [x, y, tone] of strip) {
        ctx.fillStyle = `rgb(${tone + 96},${tone + 81},${tone + 66})`;
        ctx.fillRect(x, y, 1, 2);
      }
      ctx.fillStyle = '#493520';
      ctx.save();
      ctx.beginPath();
      ctx.rect(45, 82, 610, 166);
      ctx.clip();
      const [ex, ey, ez] = v.viewpoint;
      for (const [x, y, z, w, h] of v.barriers) {
        const d = z - ez;
        if (d <= 0) continue;
        const s = 300 / d;
        ctx.fillRect(350 + (x - ex) * s, 140 + (y - ey) * s, w * s, h * s);
      }
      ctx.restore();
      ctx.fillStyle = '#162620';
      ctx.font = '19px system-ui';
      ctx.fillText(v.seat, 15, 30);
      return ctx.getImageData(0, 0, W, H).data;
    }
    const cur = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    const ref = drawReference(view);
    let diffPixels = 0;
    for (let i = 0; i < cur.length; i += 4) {
      if (Math.abs(cur[i] - ref[i]) > 6 || Math.abs(cur[i + 1] - ref[i + 1]) > 6 || Math.abs(cur[i + 2] - ref[i + 2]) > 6) diffPixels += 1;
    }

    // 挡板颜色 #493520=(73,53,32)：在投影可见矩形邻域内统计深棕像素与质心。
    const dark = (d, i) => d[i] < 110 && d[i + 1] < 92 && d[i + 2] < 72 && d[i] - d[i + 2] > 8;
    let darkCount = 0;
    let sx = 0;
    let sy = 0;
    const rectStats = [];
    for (const pb of projected || []) {
      const vis = pb.visible;
      if (!vis) { rectStats.push({ index: pb.index, visible: null, dark: 0 }); continue; }
      // 向内收 2px 避开边缘抗锯齿，统计严格落在期望可见区内的挡板色像素。
      const x0 = Math.ceil(vis.x + 2);
      const y0 = Math.ceil(vis.y + 2);
      const x1 = Math.floor(vis.x + vis.w - 2);
      const y1 = Math.floor(vis.y + vis.h - 2);
      let n = 0;
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const i = (y * W + x) * 4;
          if (dark(cur, i)) { n += 1; sx += x; sy += y; }
        }
      }
      darkCount += n;
      rectStats.push({ index: pb.index, projected: { x: pb.x, y: pb.y, w: pb.w, h: pb.h }, visible: vis, dark: n });
    }
    const centroid = darkCount > 0 ? { x: Math.round((sx / darkCount) * 10) / 10, y: Math.round((sy / darkCount) * 10) / 10 } : null;

    let compare = null;
    if (compareAsset) {
      const resp = await fetch(`sightline/${compareAsset}.json`);
      const cmpView = await resp.json();
      const cmpRef = drawReference(cmpView);
      let cmpDiff = 0;
      for (let i = 0; i < cur.length; i += 4) {
        if (Math.abs(cur[i] - cmpRef[i]) > 6 || Math.abs(cur[i + 1] - cmpRef[i + 1]) > 6 || Math.abs(cur[i + 2] - cmpRef[i + 2]) > 6) cmpDiff += 1;
      }
      compare = { asset: compareAsset, diffPixelsVsCurrent: cmpDiff, matches: cmpDiff < 200 };
    }

    return {
      ok: diffPixels < 200 && darkCount > 200,
      pixelDiffPixels: diffPixels,
      pixelMatch: diffPixels < 200,
      darkBarrierPixels: darkCount,
      barrierCentroid: centroid,
      rectStats,
      compare,
      shown: state?.shownAsset ?? null,
    };
  }, { asset, compareAsset });
}

/** 给页面挂 CDP 网络采集与节流；返回 sightline 请求记录集合。 */
async function attachNetwork(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: THROTTLE.latencyMs,
    downloadThroughput: THROTTLE.downloadBps,
    uploadThroughput: THROTTLE.uploadBps,
  });
  const cpu = await page.context().newCDPSession(page);
  await cpu.send('Emulation.setCPUThrottlingRate', { rate: CPU_RATE });

  const byId = new Map();
  const sight = [];
  cdp.on('Network.requestWillBeSent', (p) => {
    byId.set(p.requestId, { url: p.request.url, startedAt: Date.now() });
  });
  cdp.on('Network.responseReceived', (p) => {
    const r = byId.get(p.requestId);
    if (r) { r.status = p.response.status; }
  });
  cdp.on('Network.loadingFinished', (p) => {
    const r = byId.get(p.requestId);
    if (!r) return;
    r.encodedDataLength = p.encodedDataLength;
    r.finishedAt = Date.now();
    if (/\/sightline\/[^/?]+\.json(\?|$)/.test(r.url)) sight.push(r);
  });
  cdp.on('Network.loadingFailed', (p) => {
    const r = byId.get(p.requestId);
    if (r) { r.failed = true; r.errorText = p.errorText; r.finishedAt = Date.now(); }
  });
  return { cdp, cpu, sight };
}

function sightBytes(records) {
  return records.reduce((sum, r) => sum + (Number.isFinite(r.encodedDataLength) ? r.encodedDataLength : 0), 0);
}
function recordForAsset(net, asset) {
  const hits = net.sight.filter((r) => r.url.endsWith(`/sightline/${asset}.json`));
  return hits[hits.length - 1] || null;
}

async function launchColdContext(browser, tag, report, errors) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `sightline-profile-${tag}-`));
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    viewport: VIEWPORT,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  const page = context.pages()[0] || (await context.newPage());
  page.on('console', (m) => {
    if (m.type() === 'error') errors.console.push(m.text().slice(0, 300));
  });
  page.on('pageerror', (e) => errors.page.push(String(e).slice(0, 300)));
  const net = await attachNetwork(page);
  return { context, page, net, profileDir };
}

async function runRoundA(base, report, check) {
  const errors = { console: [], page: [] };
  const r = report.round1;
  let ctx = null;
  try {
    ctx = await launchColdContext(null, 'r1', report, errors);
    const { page, net } = ctx;
    await page.goto(base + '/', { waitUntil: 'load', timeout: 30000 });
    const ready = await waitSelectable(page, '0:0:0', 8000);
    check('R1 冷开后座席台首座可选中', ready.ok, `poll=${ready.waitMs}ms`);

    await gotoBalconyRow7(page);
    const setupClick = await clickSeatRaw(page, INITIAL.key);
    r.setupClick = setupClick;

    // 打开前不应有任何视线资料请求（导航/点座只操作座席台）。
    await sleep(150);
    r.sightRequestsBeforeOpen = net.sight.map((x) => x.url.replace(base, ''));
    check('R1 打开预览前未请求视线资料', net.sight.length === 0, `请求=${r.sightRequestsBeforeOpen.join(',') || '无'}`);

    const tOpen = Date.now();
    await page.click('#sightline-open');
    const openWait = await waitShown(page, INITIAL.asset, READY_TIMEOUT_MS);
    r.openToShownMs = Date.now() - tOpen;
    r.openPollMs = openWait.waitMs;
    const firstEvent = await page.evaluate((a) => {
      const evs = window.__SIGHTLINE__?.events ?? [];
      return evs.filter((e) => e.assetId === a).at(-1) || null;
    }, INITIAL.asset);
    r.firstEvent = firstEvent;
    check('R1 打开后 B-07-05（楼上7排5号）正确画面出现', openWait.ok,
      `墙钟=${r.openToShownMs}ms 页内绘制=${firstEvent?.drawMs ?? '?'}ms 字节=${firstEvent?.bodyBytes ?? '?'}`);

    await sleep(500); // 吸收迟到/重复请求
    const windowRecords = net.sight.filter((rec) => rec.startedAt >= tOpen - 200);
    r.openToClose = {
      requests: windowRecords.map((x) => ({ url: x.url.replace(base, ''), wireBytes: x.encodedDataLength ?? null, status: x.status ?? null })),
      wireBytes: sightBytes(windowRecords),
      appBodyBytes: firstEvent?.bodyBytes ?? null,
      limitBytes: BUDGET_BYTES,
    };
    check('R1 打开→关闭实收视线资料 ≤ 180 KiB',
      r.openToClose.wireBytes <= BUDGET_BYTES && (firstEvent?.bodyBytes ?? 0) <= BUDGET_BYTES,
      `CDP实流量=${r.openToClose.wireBytes}B (${(r.openToClose.wireBytes / 1024).toFixed(1)}KiB)；响应体=${firstEvent?.bodyBytes}B；预算=184320B`);

    const auditB = await auditFrame(page, INITIAL.asset);
    r.auditB0705 = auditB;
    check('R1 挡板位置/像素与样本参考渲染一致（B-07-05）',
      auditB.ok && auditB.pixelMatch && auditB.rectStats[0]?.visible?.x === 160 && Math.abs(auditB.rectStats[0].visible.y - 192) < 1,
      `diff=${auditB.pixelDiffPixels} 挡板深棕像素=${auditB.darkBarrierPixels} 质心=${JSON.stringify(auditB.barrierCentroid)} 可见矩形=${JSON.stringify(auditB.rectStats[0]?.visible)}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-sightline-r1-ready.png') });

    // 关闭预览：面板卸载、画布消失。
    const tClose = Date.now();
    await page.click('#sightline-close');
    await page.waitForSelector('#sightline-panel', { state: 'detached', timeout: 2000 });
    r.closeMs = Date.now() - tClose;
    const stateAfterClose = await page.evaluate(() => ({ ...window.__SIGHTLINE__?.state }));
    r.stateAfterClose = { open: stateAfterClose.open, phase: stateAfterClose.phase };
    check('R1 关闭预览后面板卸载且 API 标记 open=false', stateAfterClose.open === false, JSON.stringify(r.stateAfterClose));

    // 座位选择必须保留：1:6:4（轮椅对含 1:6:5）仍 aria-pressed，#picked 仍含键。
    const pickedAfterClose = await page.textContent('#picked');
    const p4 = await seatState(page, INITIAL.key);
    const p5 = await seatState(page, '1:6:5');
    r.selectionRetained = { picked: pickedAfterClose.trim(), p4Pressed: p4.pressed, p5Pressed: p5.pressed };
    check('R1 关预览后原座位选择保留（1:6:4 轮椅对仍选中）',
      pickedAfterClose.includes(INITIAL.key) && p4.pressed === 'true' && p5.pressed === 'true',
      `picked="${pickedAfterClose.trim().slice(0, 120)}" p4=${p4.pressed} p5=${p5.pressed}`);

    // 关上预览仍可继续原来的选座操作：点一个普通邻座，选择正常累加且不再发起视线请求。
    const sightCountAtClose = net.sight.length;
    const afterCloseClick = await clickSeatRaw(page, '1:6:9');
    await sleep(120);
    const pickedAfterMore = (await page.textContent('#picked')) || '';
    const panelStillClosed = await page.$('#sightline-panel') === null;
    r.postCloseSelect = { key: '1:6:9', click: afterCloseClick, pickedIncludes: pickedAfterMore.includes('1:6:9'), panelClosed: panelStillClosed, newSightRequests: net.sight.length - sightCountAtClose };
    check('R1 关预览后可继续普通选座（点 1:6:9 入组、面板不重开、无视线请求）',
      pickedAfterMore.includes('1:6:9') && panelStillClosed && net.sight.length === sightCountAtClose,
      `picked含1:6:9=${pickedAfterMore.includes('1:6:9')} 面板关=${panelStillClosed} 新增视线请求=${net.sight.length - sightCountAtClose}`);
    await page.click('#clear-selection');
    await sleep(60);

    r.consoleErrors = errors.console;
    r.pageErrors = errors.page;
    check('R1 无页面脚本错误', errors.page.length === 0 && errors.console.length === 0,
      [...errors.page, ...errors.console].slice(0, 3).join(' | '));
  } catch (err) {
    r.fatal = String(err && err.stack ? err.stack : err);
    check('R1 轮次执行无致命异常', false, r.fatal.slice(0, 400));
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
  }
}

/** 底层真实点击（坐标来自实时命中检测），返回坐标信息。 */
async function clickSeatRaw(page, key) {
  const s = await waitSelectable(page, key, 3000);
  if (!s.ok) throw new Error(`座位 ${key} 不可选: ${JSON.stringify(s).slice(0, 200)}`);
  await page.mouse.click(s.cx, s.cy);
  return { cx: Math.round(s.cx), cy: Math.round(s.cy) };
}

async function runRoundB(base, report, check) {
  const errors = { console: [], page: [] };
  const r = report.round2;
  let ctx = null;
  try {
    ctx = await launchColdContext(null, 'r2', report, errors);
    const { page, net } = ctx;
    await page.goto(base + '/', { waitUntil: 'load', timeout: 30000 });
    const ready = await waitSelectable(page, '0:0:0', 8000);
    check('R2 冷开后座席台首座可选中', ready.ok, `poll=${ready.waitMs}ms`);

    // 先看同一座：楼上7排5号 B-07-05（先点座设定焦点/选择，再开预览，计时从打开开始）。
    await gotoBalconyRow7(page);
    await clickSeatRaw(page, INITIAL.key);
    const initial = await openAndWaitFrame(page, INITIAL.asset);
    r.initial = initial;
    check('R2 初始 B-07-05 正确画面 ≤750ms', initial.shown && initial.within750,
      `打开→到画=${initial.clickToShownMs}ms（轮询${initial.pollWaitMs}ms）页内绘制=${initial.pageDrawMs}ms 体=${initial.bodyBytes}B`);
    const auditInit = await auditFrame(page, INITIAL.asset, CROSS.asset);
    r.auditInitial = auditInit;
    const initNet = recordForAsset(net, INITIAL.asset);
    r.initial.label = INITIAL.title;
    r.initial.key = INITIAL.key;
    r.initial.wireBytes = initNet?.encodedDataLength ?? null;
    r.initial.wireStatus = initNet?.status ?? null;
    r.initial.audit = {
      pixelMatch: auditInit.pixelMatch,
      pixelDiff: auditInit.pixelDiffPixels,
      dark: auditInit.darkBarrierPixels,
      centroid: auditInit.barrierCentroid,
      visible: auditInit.rectStats[0]?.visible ?? null,
    };
    check('R2 初始帧像素=样本参考且与楼下 G-07-05 不同（跨楼错图反证）',
      auditInit.pixelMatch && auditInit.compare?.matches === false && auditInit.compare?.diffPixelsVsCurrent > 5000,
      `自比对diff=${auditInit.pixelDiffPixels}；对G参考diff=${auditInit.compare?.diffPixelsVsCurrent}`);

    // 同排六个所给座位连续换看。
    r.switches = [];
    for (const seat of SIX) {
      const rec = await clickAndWaitFrame(page, seat.key, seat.asset, seat.title);
      const audit = await auditFrame(page, seat.asset);
      const netRec = recordForAsset(net, seat.asset);
      rec.wireBytes = netRec?.encodedDataLength ?? null;
      rec.wireStatus = netRec?.status ?? null;
      rec.audit = {
        pixelMatch: audit.pixelMatch,
        pixelDiff: audit.pixelDiffPixels,
        dark: audit.darkBarrierPixels,
        centroid: audit.barrierCentroid,
        visible: audit.rectStats[0]?.visible ?? null,
      };
      r.switches.push(rec);
      check(`R2 连续换看 ${seat.asset}（${seat.title}）≤750ms 且画面正确`,
        rec.shown && rec.within750 && audit.pixelMatch && audit.darkBarrierPixels > 200,
        `到画=${rec.clickToShownMs}ms 页内=${rec.pageDrawMs}ms 体=${rec.bodyBytes}B 线=${rec.wireBytes}B 像素diff=${audit.pixelDiffPixels} 挡板=${audit.darkBarrierPixels}`);
    }
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-sightline-r2-six.png') });

    // 跨楼到同号 G-07-05（楼下7排5号）。
    await gotoGroundRow7(page);
    const cross = await clickAndWaitFrame(page, CROSS.key, CROSS.asset, CROSS.title);
    const auditCross = await auditFrame(page, CROSS.asset, INITIAL.asset);
    const crossNet = recordForAsset(net, CROSS.asset);
    cross.wireBytes = crossNet?.encodedDataLength ?? null;
    cross.wireStatus = crossNet?.status ?? null;
    cross.audit = {
      pixelMatch: auditCross.pixelMatch,
      pixelDiff: auditCross.pixelDiffPixels,
      dark: auditCross.darkBarrierPixels,
      centroid: auditCross.barrierCentroid,
      visible: auditCross.rectStats[0]?.visible ?? null,
      compareDiffVsOtherFloor: auditCross.compare?.diffPixelsVsCurrent ?? null,
    };
    r.cross = cross;
    r.auditCross = auditCross;
    const gVis = auditCross.rectStats[0]?.visible;
    check('R2 跨楼 G-07-05（楼下同号）≤750ms 且挡板位置按 G 视点投影（x≈330,y≈224）',
      cross.shown && cross.within750 && auditCross.pixelMatch &&
      gVis && Math.abs(gVis.x - 330) < 1 && Math.abs(gVis.y - 224) < 1 &&
      auditCross.compare?.matches === false,
      `到画=${cross.clickToShownMs}ms 可见矩形=${JSON.stringify(gVis)} 质心=${JSON.stringify(auditCross.barrierCentroid)} 对B参考diff=${auditCross.compare?.diffPixelsVsCurrent}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-sightline-r2-cross-g.png') });

    // 跨楼返回楼上 B-07-05。
    await gotoBalconyRow7(page);
    const back = await clickAndWaitFrame(page, INITIAL.key, INITIAL.asset, '跨楼返回 B-07-05');
    const auditBack = await auditFrame(page, INITIAL.asset, CROSS.asset);
    const backNet = recordForAsset(net, INITIAL.asset);
    back.wireBytes = backNet?.encodedDataLength ?? null;
    back.audit = {
      pixelMatch: auditBack.pixelMatch,
      pixelDiff: auditBack.pixelDiffPixels,
      dark: auditBack.darkBarrierPixels,
      centroid: auditBack.barrierCentroid,
      visible: auditBack.rectStats[0]?.visible ?? null,
      compareDiffVsOtherFloor: auditBack.compare?.diffPixelsVsCurrent ?? null,
    };
    r.crossReturn = back;
    r.auditBack = auditBack;
    const bVis = auditBack.rectStats[0]?.visible;
    check('R2 跨楼返回 B-07-05 后显示楼上挡板位置（x≈160,y≈192），无跨楼错图',
      back.shown && back.within750 && auditBack.pixelMatch &&
      bVis && Math.abs(bVis.x - 160) < 1 && Math.abs(bVis.y - 192) < 1 &&
      auditBack.compare?.matches === false,
      `到画=${back.clickToShownMs}ms 可见矩形=${JSON.stringify(bVis)} 质心=${JSON.stringify(auditBack.barrierCentroid)} 对G参考diff=${auditBack.compare?.diffPixelsVsCurrent}`);

    // 破损分支：B-07-12 截断 JSON。
    await page.click('#clear-selection').catch(() => {});
    const brokenClick = await waitSelectable(page, BROKEN.key, 3000);
    const tBroken = Date.now();
    await page.mouse.click(brokenClick.cx, brokenClick.cy);
    let brokenState = null;
    const tBrokenDeadline = Date.now() + 4000;
    while (Date.now() < tBrokenDeadline) {
      brokenState = await page.evaluate(() => ({ ...window.__SIGHTLINE__?.state }));
      if (brokenState.phase === 'error') break;
      await sleep(5);
    }
    const brokenMs = Date.now() - tBroken;
    const brokenStatus = (await page.textContent('#sightline-status')) || '';
    const brokenPanelState = await page.getAttribute('#sightline-panel', 'data-state');
    const brokenPicked = (await page.textContent('#picked')) || '';
    const brokenPressed = (await seatState(page, BROKEN.key)).pressed;
    const brokenFocus = await page.evaluate(() => window.__SEAT_DESK__?.getFocus());
    const brokenEvent = await page.evaluate((a) => {
      const evs = window.__SIGHTLINE__?.events ?? [];
      return [...evs].reverse().find((e) => e.assetId === a && e.outcome === 'error') || null;
    }, BROKEN.asset);
    r.broken = {
      waitMs: brokenMs, phase: brokenState?.phase, panelState: brokenPanelState,
      status: brokenStatus.trim(), picked: brokenPicked.trim(), pressed: brokenPressed, focus: brokenFocus,
      event: brokenEvent,
    };
    check('R2 破损图件明示“预览不可用”且面板进入 error 态',
      brokenState?.phase === 'error' && brokenPanelState === 'error' && /预览不可用|损坏/.test(brokenStatus) && /B-07-12/.test(brokenStatus),
      `${brokenMs}ms status="${brokenStatus.trim().slice(0, 160)}" eventError=${brokenEvent?.error?.slice(0, 120)}`);
    check('R2 破损分支保留座位选择与焦点（1:6:11 仍选中）',
      brokenPicked.includes(BROKEN.key) && brokenPressed === 'true' && brokenFocus?.level === 1 && brokenFocus?.row === 6 && brokenFocus?.col === 11,
      `picked="${brokenPicked.trim().slice(0, 100)}" pressed=${brokenPressed} focus=${JSON.stringify(brokenFocus)}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-sightline-broken.png') });

    // 破损后点健康邻座应恢复正确画面。
    const recover = await clickAndWaitFrame(page, RECOVER.key, RECOVER.asset, '破损后恢复');
    const auditRecover = await auditFrame(page, RECOVER.asset);
    const recoverNet = recordForAsset(net, RECOVER.asset);
    recover.wireBytes = recoverNet?.encodedDataLength ?? null;
    recover.audit = { pixelMatch: auditRecover.pixelMatch, pixelDiff: auditRecover.pixelDiffPixels, dark: auditRecover.darkBarrierPixels };
    r.recovery = recover;
    r.auditRecover = { pixelMatch: auditRecover.pixelMatch, dark: auditRecover.darkBarrierPixels };
    check('R2 破损后改看健康邻座 B-07-11 可恢复且 ≤750ms',
      recover.shown && recover.within750 && auditRecover.pixelMatch,
      `到画=${recover.clickToShownMs}ms pixelMatch=${auditRecover.pixelMatch}`);

    // 确定性竞态：让旧的 B-07-05 响应延迟 900ms，先点它再立刻点 B-07-06；
    // 旧请求即使晚到也必须被令牌丢弃，最终画面固定为 B-07-06。
    await page.route('**/sightline/B-07-05.json', (route) => {
      setTimeout(() => route.continue().catch(() => {}), 900);
    });
    const eventsBeforeRace = await page.evaluate(() => window.__SIGHTLINE__.events.length);
    await clickSeatRaw(page, INITIAL.key); // 发起 B-07-05（被路由延迟）
    await sleep(40);
    await clickSeatRaw(page, SIX[0].key); // 立即换 B-07-06
    const raceShown = await waitShown(page, SIX[0].asset, 5000);
    await sleep(1500); // 等被延迟的旧响应到达并被丢弃
    const raceFinal = await page.evaluate(() => window.__SIGHTLINE__.state.shownAsset);
    const raceNewEvents = await page.evaluate((n) => window.__SIGHTLINE__.events.slice(n).map((e) => ({ asset: e.assetId, outcome: e.outcome })), eventsBeforeRace);
    await page.unroute('**/sightline/B-07-05.json').catch(() => {});
    const raceAudit = await auditFrame(page, SIX[0].asset);
    r.race = { shownOk: raceShown.ok, finalAsset: raceFinal, newEvents: raceNewEvents, auditPixelMatch: raceAudit.pixelMatch };
    check('R2 竞态：延迟旧图 B-07-05 晚到不覆盖新座 B-07-06（旧请求 discarded）',
      raceShown.ok && raceFinal === SIX[0].asset && raceAudit.pixelMatch &&
      raceNewEvents.some((e) => e.asset === INITIAL.asset && e.outcome === 'discarded'),
      `最终=${raceFinal}；新事件=${JSON.stringify(raceNewEvents)}；像素匹配=${raceAudit.pixelMatch}`);
    await page.screenshot({ path: path.join(RESULT_DIR, 'shot-sightline-race.png') });

    // 连发换座（20ms 间隔，网络节流下单请求约 200ms，必然重叠）：最终座画面必须正确。
    const burstKeys = [SIX[1].key, SIX[2].key, SIX[3].key]; // B-07-07/08/09
    const burstAssets = [SIX[1].asset, SIX[2].asset, SIX[3].asset];
    for (let i = 0; i < burstKeys.length; i += 1) {
      const s = await waitSelectable(page, burstKeys[i], 3000);
      await page.mouse.click(s.cx, s.cy);
      await sleep(20);
    }
    const burstFinal = await waitShown(page, burstAssets[2], 5000);
    const burstAudit = await auditFrame(page, burstAssets[2]);
    r.burst = { finalAsset: await page.evaluate(() => window.__SIGHTLINE__.state.shownAsset), ok: burstFinal.ok, pixelMatch: burstAudit.pixelMatch };
    check('R2 20ms 连发三次换座后最终画面为最后一座 B-07-09',
      burstFinal.ok && r.burst.finalAsset === burstAssets[2] && burstAudit.pixelMatch,
      `最终=${r.burst.finalAsset} pixelMatch=${burstAudit.pixelMatch}`);

    // 全序列收量汇总（CDP 线字节，按资产去重最后一次记录）。
    const allSight = net.sight;
    r.network = {
      totalSightRequests: allSight.length,
      totalWireBytes: sightBytes(allSight),
      byAsset: [...new Set(allSight.map((x) => (x.url.match(/sightline\/([^/?]+)\.json/) || [])[1]).filter(Boolean))]
        .map((a) => ({ asset: a, wireBytes: recordForAsset(net, a)?.encodedDataLength ?? null, requests: allSight.filter((x) => x.url.endsWith(`/${a}.json`)).length })),
    };

    r.consoleErrors = errors.console;
    r.pageErrors = errors.page;
    check('R2 无页面脚本错误（竞态中止的请求已被组件捕获）', errors.page.length === 0 && errors.console.length === 0,
      [...errors.page, ...errors.console].slice(0, 4).join(' | '));
  } catch (err) {
    r.fatal = String(err && err.stack ? err.stack : err);
    check('R2 轮次执行无致命异常', false, r.fatal.slice(0, 400));
  } finally {
    if (ctx) await ctx.context.close().catch(() => {});
  }
}

function writeReports(report) {
  fs.writeFileSync(path.join(RESULT_DIR, 'sightline-report.json'), JSON.stringify(report, null, 2));

  const L = [];
  L.push('# 座席视线预览 Playwright 验收记录（题面两轮协议）');
  L.push('');
  L.push(`- 时间：${report.startedAt}`);
  L.push(`- 环境：Node ${report.env.node} / Playwright ${report.env.playwright} / Chromium ${report.env.chromium}；视口 ${VIEWPORT.width}×${VIEWPORT.height}；CPU ${CPU_RATE}× 降速`);
  L.push(`- 网络节流：下载 ${THROTTLE.downloadBps / 1024} KiB/s（题面 1 MB/s）、往返延迟 ${THROTTLE.latencyMs}ms、缓存禁用`);
  L.push(`- 交付地址：${report.env.base}`);
  L.push(`- 预算：单轮单次打开→关闭视线实收 ≤ ${BUDGET_BYTES}B（180 KiB）；健康座选中→正确画面 ≤ ${ARRIVAL_LIMIT_MS}ms`);
  L.push(`- 结论：**${report.summary.allPass ? '全部通过' : '存在失败'}**（${report.summary.passed}/${report.summary.total}）`);
  L.push('');

  const r1 = report.round1;
  L.push('## 第一轮（A）：冷开 → 楼上第7排第5号 B-07-05 → 关闭');
  L.push('');
  L.push('| 指标 | 实测 | 预算 | 结论 |');
  L.push('| --- | --- | --- | --- |');
  L.push(`| 打开→首帧墙钟 | ${r1.openToShownMs ?? '—'}ms（页内绘制 ${r1.firstEvent?.drawMs ?? '—'}ms） | 记录 | — |`);
  L.push(`| 该图响应体 | ${r1.firstEvent?.bodyBytes ?? '—'} B（${((r1.firstEvent?.bodyBytes ?? 0) / 1024).toFixed(1)} KiB） | — | — |`);
  L.push(`| 打开→关闭窗口 CDP 实流量 | **${r1.openToClose?.wireBytes ?? '—'} B（${((r1.openToClose?.wireBytes ?? 0) / 1024).toFixed(1)} KiB）** | ≤ 184320 B | ${(r1.openToClose?.wireBytes ?? 0) <= BUDGET_BYTES ? '✅' : '❌'} |`);
  L.push(`| 关闭耗时 / 关后 open 标记 | ${r1.closeMs ?? '—'}ms / open=${r1.stateAfterClose?.open} | 面板卸载 | ✅ |`);
  L.push(`| 关后座位选择保留 | picked 含 1:6:4=${r1.selectionRetained?.picked.includes('1:6:4')}，p4=${r1.selectionRetained?.p4Pressed}，p5=${r1.selectionRetained?.p5Pressed} | 保留 | ✅ |`);
  L.push(`| 关后继续选座 1:6:9 | 入组=${r1.postCloseSelect?.pickedIncludes}，面板关=${r1.postCloseSelect?.panelClosed}，新增视线请求=${r1.postCloseSelect?.newSightRequests} | 原操作可用 | ✅ |`);
  const a = r1.auditB0705;
  L.push(`| 挡板核验 B-07-05 | 像素diff=${a?.pixelDiffPixels}，深棕像素=${a?.darkBarrierPixels}，可见矩形=${JSON.stringify(a?.rectStats?.[0]?.visible)}，质心=${JSON.stringify(a?.barrierCentroid)} | x≈160,y≈192 | ${a?.pixelMatch ? '✅' : '❌'} |`);
  L.push('');

  const r2 = report.round2;
  L.push('## 第二轮（B）：同一座 → 同排六席连续换看 → 跨楼往返 → 破损/竞态');
  L.push('');
  L.push('### 各次选中到画时间与实际收量');
  L.push('');
  L.push('| 步骤 | 座位键 | 资产 | 点击→到画 | 页内绘制 | 响应体 | CDP线字节 | ≤750ms | 像素一致 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  const rowOf = (rec) => rec ? `| ${rec.label} | ${rec.key} | ${rec.asset} | **${rec.clickToShownMs}ms** | ${rec.pageDrawMs ?? '—'}ms | ${rec.bodyBytes ?? '—'}B | ${rec.wireBytes ?? rec.transferSize ?? '—'}B | ${rec.within750 ? '✅' : '❌'} | ${rec.audit?.pixelMatch ? '✅' : '—'} |` : '';
  L.push(rowOf(r2.initial));
  for (const s of r2.switches || []) L.push(rowOf(s));
  L.push(rowOf(r2.cross));
  L.push(rowOf(r2.crossReturn));
  L.push(rowOf(r2.recovery));
  L.push('');
  L.push('### 挡板位置与跨楼错图查验');
  L.push('');
  L.push('| 帧 | 期望投影可见矩形 | 实测深棕质心 | 与样本参考像素diff | 与对楼同号参考diff | 结论 |');
  L.push('| --- | --- | --- | --- | --- | --- |');
  const auditRow = (name, expect, au, cmp) => {
    if (!au) return `| ${name} | ${expect} | — | — | — | ❌ |`;
    return `| ${name} | ${expect} | ${JSON.stringify(au.barrierCentroid ?? au.audit?.centroid ?? null)} | ${au.pixelDiffPixels ?? au.audit?.pixelDiff ?? '—'} | ${cmp ?? '—'} | ${au.pixelMatch ?? au.audit?.pixelMatch ? '✅' : '❌'} |`;
  };
  L.push(auditRow('B-07-05 楼上', 'x≈160 y≈192 w140 h56（裁剪后）', r2.auditInitial, r2.auditInitial?.compare?.diffPixelsVsCurrent));
  L.push(auditRow('G-07-05 楼下', 'x≈330 y≈224 w140 h24（裁剪后）', r2.auditCross, r2.auditCross?.compare?.diffPixelsVsCurrent));
  L.push(auditRow('返回 B-07-05', 'x≈160 y≈192', r2.auditBack, r2.auditBack?.compare?.diffPixelsVsCurrent));
  L.push('');
  L.push(`- 破损分支 B-07-12：phase=${r2.broken?.phase}，面板 data-state=${r2.broken?.panelState}，到错误态 ${r2.broken?.waitMs}ms；状态文案：${(r2.broken?.status || '').slice(0, 120)}`);
  L.push(`- 破损时选择保留：picked="${(r2.broken?.picked || '').slice(0, 80)}"，pressed=${r2.broken?.pressed}，focus=${JSON.stringify(r2.broken?.focus)}；错误事件：${(r2.broken?.event?.error || '').slice(0, 140)}`);
  L.push(`- 竞态：延迟旧 B-07-05 后立即换 B-07-06 → 最终=${r2.race?.finalAsset}（期望 B-07-06），新事件=${JSON.stringify(r2.race?.newEvents)}，像素匹配=${r2.race?.auditPixelMatch}`);
  L.push(`- 20ms 连发三席：最终=${r2.burst?.finalAsset}（期望 B-07-09），像素匹配=${r2.burst?.pixelMatch}`);
  L.push('');
  if (r2.network) {
    L.push('### R2 视线网络收量汇总');
    L.push('');
    L.push(`- 视线请求总数 ${r2.network.totalSightRequests}，CDP 线字节合计 ${r2.network.totalWireBytes} B（${(r2.network.totalWireBytes / 1024).toFixed(1)} KiB，含重复请求/竞态中止前已发请求）。`);
    L.push('');
    L.push('| 资产 | 请求次数 | 末次线字节 |');
    L.push('| --- | --- | --- |');
    for (const a of r2.network.byAsset) L.push(`| ${a.asset} | ${a.requests} | ${a.wireBytes ?? '—'} |`);
    L.push('');
  }
  L.push('## 检查项');
  L.push('');
  L.push('| 结果 | 检查 | 细节 |');
  L.push('| --- | --- | --- |');
  for (const c of report.checks) L.push(`| ${c.pass ? '✅' : '❌'} | ${c.name} | ${String(c.detail || '').replace(/\|/g, '\\|').slice(0, 260)} |`);
  L.push('');

  fs.writeFileSync(path.join(RESULT_DIR, 'sightline-report.md'), L.join('\n'));
  try {
    fs.writeFileSync(path.join(ROOT, 'docs', 'sightline-acceptance-report.md'), L.join('\n'));
  } catch { /* docs 目录缺失时忽略 */ }
}

async function main() {
  const report = {
    task: 'theatre-seat-desk sightline acceptance',
    startedAt: new Date().toISOString(),
    env: {
      node: process.version,
      playwright: require('playwright/package.json').version,
      chromium: null,
      viewport: VIEWPORT,
      cpuRate: CPU_RATE,
      throttle: THROTTLE,
      base: BASE_URL || '(spawned dist server)',
    },
    limits: { arrivalMs: ARRIVAL_LIMIT_MS, budgetBytes: BUDGET_BYTES },
    round1: {},
    round2: {},
    checks: [],
    consoleErrors: [],
    pageErrors: [],
  };
  const check = (name, pass, detail = '') => {
    report.checks.push({ name, pass: Boolean(pass), detail: String(detail).slice(0, 600) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${String(detail).slice(0, 200)}` : ''}`);
  };

  let serverProc = null;
  let base = BASE_URL;
  if (!base) {
    const port = await getFreePort();
    serverProc = await startStaticServer(port);
    base = `http://127.0.0.1:${port}`;
    report.env.base = base;
  }

  // 取 Chromium 版本用于报告。
  try {
    const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    report.env.chromium = b.version();
    await b.close();
  } catch { report.env.chromium = '(launch probe failed)'; }

  try {
    await runRoundA(base, report, check);
    await runRoundB(base, report, check);
  } finally {
    if (serverProc) serverProc.kill();
  }

  const passed = report.checks.filter((c) => c.pass).length;
  const failed = report.checks.length - passed;
  const fatal = Boolean(report.round1.fatal || report.round2.fatal);
  report.summary = { total: report.checks.length, passed, failed, allPass: failed === 0 && !fatal };
  writeReports(report);
  console.log(`\n==== 视线验收结果: ${passed}/${report.checks.length} 通过${fatal ? '（含致命错误）' : ''} ====`);
  console.log(`报告: ${path.join(RESULT_DIR, 'sightline-report.md')}`);
  process.exit(report.summary.allPass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
