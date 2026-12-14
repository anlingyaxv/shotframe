// ShotFrame · 后台服务（MV3 service worker）
// 负责：整页滚动拼接、区域裁切、把结果写入 IndexedDB 并打开标注编辑器。
// 全部本地完成，不请求任何服务器。

import { putShot, pruneShots } from './db.js';

const MAX_TILES = 60;          // 单页最多拼接屏数，防止内存爆炸
const MAX_CANVAS_H = 30000;    // 拼接画布最大高度
const CAPTURE_GAP = 520;       // captureVisibleTab 每秒最多 2 次，留足间隔
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let lastCaptureAt = 0;

/* ---------------------------------- 消息入口 --------------------------------- */

chrome.runtime.onInstalled.addListener(() => {
  pruneShots().catch(() => {});
});

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'capture-full') return;
  const tab = await activeTab();
  if (!tab) return;
  runFull(tab.id).catch((e) => toastTab(tab.id, '整页截图失败：' + e.message));
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 区域截屏是内容脚本主动上报的
  if (msg && msg.type === 'REGION_CAPTURE') {
    regionCapture(sender.tab, msg)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  handle(msg, sender).then(sendResponse).catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

async function handle(msg, sender) {
  const tabId = msg.tabId || (sender && sender.tab && sender.tab.id);
  try {
    switch (msg.type) {
      case 'PING':
        return { ok: true };

      case 'CAPTURE_FULL':
        runFull(tabId).catch((e) => toastTab(tabId, '整页截图失败：' + e.message));
        return { ok: true, started: true };

      case 'CAPTURE_VISIBLE':
        runVisible(tabId).catch((e) => toastTab(tabId, '截图失败：' + e.message));
        return { ok: true, started: true };

      case 'START_REGION':
        await startRegion(tabId);
        return { ok: true };

      default:
        return { ok: false, error: '未知指令' };
    }
  } catch (e) {
    await toastTab(tabId, e.message);
    return { ok: false, error: e.message };
  }
}

/* ---------------------------------- 三种截屏 --------------------------------- */

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function runVisible(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const url = await captureWithRetry(tab.windowId);
  const blob = await dataUrlToBlob(url);
  const id = newId();
  await putShot(id, blob, { mode: 'visible' });
  await openEditor(id);
}

async function startRegion(tabId) {
  const tab = await chrome.tabs.get(tabId);
  await ensureContent(tabId);
  const res = await sendTab(tabId, { type: 'SF_REGION_START' });
  if (!res || !res.ok) throw new Error(res && res.error ? res.error : '无法在该页面启动选区，请刷新页面后重试');
  // 保持 tabId 供后续上报使用
  void tab;
}

async function regionCapture(tab, msg) {
  const tabId = tab.id;
  try {
    await sleep(90); // 等遮罩消失、页面重绘
    const dataUrl = await captureWithRetry(tab.windowId);
    const src = await createImageBitmap(await dataUrlToBlob(dataUrl));
    const vw = msg.viewport.w || src.width;
    const vh = msg.viewport.h || src.height;
    const sx = src.width / vw;
    const sy = src.height / vh;
    const r = msg.rect;
    const x = Math.max(0, Math.round(r.x * sx));
    const y = Math.max(0, Math.round(r.y * sy));
    const w = Math.max(1, Math.min(Math.round(r.w * sx), src.width - x));
    const h = Math.max(1, Math.min(Math.round(r.h * sy), src.height - y));

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(src, x, y, w, h, 0, 0, w, h);
    src.close && src.close();

    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const id = newId();
    await putShot(id, blob, { mode: 'region' });
    await openEditor(id);
  } catch (e) {
    await toastTab(tabId, '画框截图失败：' + e.message);
  }
}

async function runFull(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.active) throw new Error('请先切回要截图的标签页');

  await pruneShots().catch(() => {});
  await ensureContent(tabId);

  let prep;
  try {
    prep = await sendTab(tabId, { type: 'SF_PREP_FULL' });
  } catch (e) {
    try { await sendTab(tabId, { type: 'SF_RESTORE_FULL' }); } catch (_) {}
    throw e;
  }
  if (!prep || !prep.ok) {
    try { await sendTab(tabId, { type: 'SF_RESTORE_FULL' }); } catch (_) {}
    throw new Error(prep && prep.error ? prep.error : '页面准备失败，请刷新后重试');
  }

  const shots = [];
  const settle = prep.mode === 'element' ? 340 : 130; // 容器模式留更多时间给懒渲染
  setBadge('0/' + Math.max(1, prep.tiles));

  // 第一屏前先赶走悬浮气泡 / 底部横条，顶部导航留到第一屏里出现一次
  if (prep.tiles > 1) {
    try { await sendTab(tabId, { type: 'SF_HIDE_PINNED', phase: 1 }); } catch (_) {}
  }

  let pos = 0;
  try {
    for (let i = 0; i < MAX_TILES; i++) {
      const t = await chrome.tabs.get(tabId);
      if (!t.active) throw new Error('截图被中断：标签页被切换了');

      // 每屏都重新问一次"滚到哪儿、还剩多少"，
      // 这样懒加载让文档变长时也能继续往下接，不会截半截。
      const r = await sendTab(tabId, { type: 'SF_SCROLL_TO', y: pos });
      if (!r || !r.ok) throw new Error(r && r.error ? r.error : '页面滚动失败');
      await sleep(settle);

      // 第二屏起，每屏拍之前都重扫一次悬浮层：
      // 很多站点是"滚动到一定位置才出现"的固定横幅，只扫一次会漏掉。
      if (i > 0) {
        try { await sendTab(tabId, { type: 'SF_HIDE_PINNED', phase: 2 }); } catch (_) {}
        await sleep(100);
      }

      const dataUrl = await captureWithRetry(t.windowId);
      shots.push({ y: Number(r.scrollY) || 0, url: dataUrl });
      setBadge(shots.length + '/' + Math.max(prep.tiles, shots.length));

      if (r.scrollY >= r.maxScroll - 1) break;                       // 到底了
      const next = Math.min(r.scrollY + r.viewportH, r.maxScroll);
      if (next <= r.scrollY + 1) break;                              // 滚不动了
      pos = next;
    }
  } finally {
    setBadge('');
    try { await sendTab(tabId, { type: 'SF_RESTORE_FULL' }); } catch (_) {}
  }

  if (shots.length === 1 && prep.maxScroll > 60) {
    // 页面明显比一屏长，却只截到一屏 —— 说明它用了识别不到的滚动方式
    await toastTab(tabId, '这个页面没能滚动起来（可能用了特殊滚动方式），可先用「画框截屏」分段截取');
  }

  const blob = await stitch(shots, prep);
  const id = newId();
  await putShot(id, blob, { mode: 'full' });
  await openEditor(id);
}

/* ---------------------------------- 拼接引擎 --------------------------------- */

async function stitch(shots, prep) {
  const tiles = [];
  for (const s of shots) {
    const bmp = await createImageBitmap(await dataUrlToBlob(s.url));
    tiles.push({ y: s.y, bmp });
  }
  const first = tiles[0].bmp;
  // 注意：这里必须用「窗口」尺寸换算像素比，而不是滚动步长。
  // 容器模式下滚动步长是容器高度（比如 746），截到的却是整个窗口（802），
  // 用错会把裁切区放大到整屏、每屏错位一条页头。
  const winW = prep.winW || prep.viewportW;
  const winH = prep.winH || prep.viewportH;
  const scaleX = first.width / Math.max(1, winW);
  const scaleY = first.height / Math.max(1, winH);

  // 容器模式：每屏只取"滚动容器"那一块，顺便把固定页头/侧栏排除在外
  const crop = prep.crop;
  const sx = crop ? Math.max(0, Math.round(crop.x * scaleX)) : 0;
  const sy = crop ? Math.max(0, Math.round(crop.y * scaleY)) : 0;
  const sw = crop ? Math.max(1, Math.min(Math.round(crop.w * scaleX), first.width - sx)) : first.width;
  const sh = crop ? Math.max(1, Math.min(Math.round(crop.h * scaleY), first.height - sy)) : first.height;

  const lastY = shots.reduce((m, s) => Math.max(m, s.y), 0);
  const fullW = sw;
  const fullH = Math.round((lastY + prep.viewportH) * scaleY);
  const k = Math.min(1, MAX_CANVAS_H / Math.max(1, fullH), 16000 / Math.max(1, fullW));
  const cw = Math.max(1, Math.round(fullW * k));
  const ch = Math.max(1, Math.round(fullH * k));

  const canvas = new OffscreenCanvas(cw, ch);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.imageSmoothingQuality = 'high';

  for (const t of tiles) {
    const dy = Math.round(t.y * scaleY * k);
    const dh = Math.min(ch - dy, Math.round(sh * k) + 1); // +1 消除 1px 接缝
    if (dh <= 0) continue;
    const shh = Math.min(sh, Math.round(dh / k));
    ctx.drawImage(t.bmp, sx, sy, sw, shh, 0, dy, cw, dh);
    t.bmp.close && t.bmp.close();
  }

  return canvas.convertToBlob({ type: 'image/png' });
}

/* ---------------------------------- 工具函数 --------------------------------- */

async function ensureContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (e) {
    throw new Error('该页面不允许注入脚本（浏览器内置页 / 应用商店页 / PDF 阅读器），换普通网页试试');
  }
}

async function sendTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch (e) {
    // 有些页面注入成功但监听器还在初始化，重试一次
    await sleep(120);
    try {
      return await chrome.tabs.sendMessage(tabId, msg);
    } catch (e2) {
      throw new Error('页面通信失败，请刷新页面后重试');
    }
  }
}

async function captureWithRetry(windowId, attempt = 0) {
  const gap = CAPTURE_GAP - (Date.now() - lastCaptureAt);
  if (gap > 0) await sleep(gap);
  try {
    lastCaptureAt = Date.now();
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  } catch (e) {
    const m = String(e && e.message ? e.message : e);
    if (attempt < 4 && /quota|MAX_CAPTURE|rate|too many/i.test(m)) {
      await sleep(400 * (attempt + 1));
      return captureWithRetry(windowId, attempt + 1);
    }
    throw new Error('浏览器拒绝截屏：' + m);
  }
}

async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}

async function openEditor(id) {
  await chrome.tabs.create({ url: chrome.runtime.getURL('editor.html') + '?id=' + encodeURIComponent(id) });
}

async function toastTab(tabId, text) {
  if (!tabId || !text) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'SF_TOAST', text });
  } catch (_) {
    try {
      await chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
      await chrome.action.setBadgeText({ tabId, text: '!' });
      setTimeout(() => { try { chrome.action.setBadgeText({ tabId, text: '' }); } catch (_) {} }, 4000);
    } catch (__) {}
  }
}

function setBadge(text) {
  try {
    chrome.action.setBadgeBackgroundColor({ color: '#4c8dff' });
    chrome.action.setBadgeText({ text });
  } catch (_) {}
}

function newId() {
  return crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2);
}
