// ShotFrame · 标注编辑器
// 所有绘制都在本地 <canvas> 上完成，导出走 blob URL + 下载接口，不经过任何服务器。

import { getShot, getKV, setKV } from './db.js';

const stage = document.getElementById('stage');
const canvas = document.getElementById('cv');
const ctx = canvas.getContext('2d');
const textLayer = document.getElementById('textLayer');
const toastEl = document.getElementById('toast');
const dimsEl = document.getElementById('dims');
const base = document.createElement('canvas');

const shotId = new URLSearchParams(location.search).get('id');

const COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#2f6bff', '#af52de', '#111111', '#ffffff'];
const WIDTHS = [2, 4, 6, 10];
const TOOL_ORDER = ['rect', 'ellipse', 'arrow', 'pen', 'text', 'num', 'mosaic', 'highlight'];

const st = {
  tool: 'rect',
  color: COLORS[0],
  width: 4,
  ops: [],       // 已提交的标注
  redo: [],      // 撤销栈
  drawing: null, // 正在拖拽中的图形
  drag: null,
  ready: false,
};

// 启动放到文件末尾：模块里用了 const 常量，提前调用会踩 TDZ

async function init() {
  buildPalette();
  buildWidths();
  bindTools();
  bindActions();
  bindKeys();
  showVersion();
  restoreSaveDir();
  window.addEventListener('resize', () => { if (st.ready) fit(); });
  await load();
}

// 顶栏显示版本号：如果这里显示的不是 v1.1，说明浏览器还在跑旧代码（去扩展页点刷新）
function showVersion() {
  try {
    const el = document.getElementById('ver');
    if (el) el.textContent = 'v' + chrome.runtime.getManifest().version;
  } catch (_) {}
}

/* --------------------------------- 载入 --------------------------------- */

async function load() {
  try {
    if (!shotId) throw new Error('缺少截图数据');
    const rec = await getShot(shotId);
    if (!rec || !rec.blob) throw new Error('截图数据已过期，请重新截图');
    const bmp = await createImageBitmap(rec.blob);
    base.width = bmp.width;
    base.height = bmp.height;
    base.getContext('2d').drawImage(bmp, 0, 0);
    if (bmp.close) bmp.close();

    canvas.width = base.width;
    canvas.height = base.height;
    dimsEl.textContent = base.width + ' × ' + base.height;
    document.title = base.width + '×' + base.height + ' · ShotFrame';

    st.ready = true;
    fit();
    render();
    updateUndo();
    const l = document.getElementById('loading');
    if (l) l.remove();
  } catch (e) {
    const l = document.getElementById('loading');
    if (l) l.textContent = e.message + '，请关闭本页后重新截图。';
  }
}

function fit() {
  const availW = stage.clientWidth - 46;
  const s = Math.min(1, Math.max(0.04, availW / canvas.width));
  canvas.style.width = Math.round(canvas.width * s) + 'px';
  canvas.style.height = 'auto';
}

const scale = () => {
  const r = canvas.getBoundingClientRect().width || 1;
  return canvas.width / r;
};

/* --------------------------------- 渲染 --------------------------------- */

function render() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(base, 0, 0);
  for (const op of st.ops) drawOp(ctx, op);
  if (st.drawing) drawOp(ctx, st.drawing);
}

function drawOp(c, op) {
  c.save();
  c.lineCap = 'round';
  c.lineJoin = 'round';
  if (op.color) { c.strokeStyle = op.color; c.fillStyle = op.color; }
  c.lineWidth = op.w || 2;

  switch (op.type) {
    case 'clear':
      c.clearRect(0, 0, canvas.width, canvas.height);
      c.drawImage(base, 0, 0);
      break;

    case 'rect':
      c.strokeRect(op.x, op.y, op.wd, op.ht);
      break;

    case 'ellipse':
      c.beginPath();
      c.ellipse(op.x + op.wd / 2, op.y + op.ht / 2, Math.abs(op.wd / 2), Math.abs(op.ht / 2), 0, 0, Math.PI * 2);
      c.stroke();
      break;

    case 'highlight':
      c.globalAlpha = 0.34;
      c.fillRect(op.x, op.y, op.wd, op.ht);
      break;

    case 'arrow': {
      const { x1, y1, x2, y2 } = op;
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max((op.w || 2) * 3.6, 12);
      c.beginPath();
      c.moveTo(x1, y1);
      c.lineTo(x2 - Math.cos(ang) * head * 0.7, y2 - Math.sin(ang) * head * 0.7);
      c.stroke();
      c.beginPath();
      c.moveTo(x2, y2);
      c.lineTo(x2 - head * Math.cos(ang - 0.4), y2 - head * Math.sin(ang - 0.4));
      c.lineTo(x2 - head * Math.cos(ang + 0.4), y2 - head * Math.sin(ang + 0.4));
      c.closePath();
      c.fill();
      break;
    }

    case 'pen': {
      const p = op.points || [];
      if (p.length < 2) break;
      c.beginPath();
      c.moveTo(p[0].x, p[0].y);
      for (let i = 1; i < p.length; i++) c.lineTo(p[i].x, p[i].y);
      c.stroke();
      break;
    }

    case 'text':
      c.font = '600 ' + op.size + 'px -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif';
      c.textBaseline = 'top';
      c.shadowColor = 'rgba(0,0,0,.35)';
      c.shadowBlur = op.size * 0.18;
      c.fillText(op.text, op.x, op.y);
      c.shadowBlur = 0;
      c.shadowColor = 'transparent';
      break;

    case 'num': {
      c.beginPath();
      c.arc(op.x, op.y, op.r, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#fff';
      c.font = '700 ' + Math.round(op.r * 1.16) + 'px -apple-system, "Segoe UI", sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(op.n), op.x, op.y + op.r * 0.04);
      break;
    }

    case 'mosaic':
      if (op.patch) c.drawImage(op.patch, op.x, op.y);
      break;
  }
  c.restore();
}

/* ------------------------------ 指针交互 ------------------------------ */

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !st.ready) return;
  const p = pos(e);

  if (st.tool === 'text') { openTextInput(p, e); return; }
  if (st.tool === 'num') { addNum(p); return; }

  e.preventDefault();
  st.drag = p;
  try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  st.drawing = seed(p);
  render();
});

canvas.addEventListener('pointermove', (e) => {
  if (!st.drag) return;
  updateDrawing(pos(e));
  render();
});

canvas.addEventListener('pointerup', (e) => {
  if (!st.drag) return;
  updateDrawing(pos(e));
  try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
  commit();
});

canvas.addEventListener('pointercancel', () => {
  st.drawing = null;
  st.drag = null;
  render();
});

function pos(e) {
  const r = canvas.getBoundingClientRect();
  return {
    x: (e.clientX - r.left) * canvas.width / r.width,
    y: (e.clientY - r.top) * canvas.height / r.height,
  };
}

function seed(p) {
  const w = Math.max(1, st.width * scale());
  switch (st.tool) {
    case 'rect':
    case 'ellipse':
    case 'highlight':
    case 'mosaic':
      return { type: st.tool, color: st.color, w, x: p.x, y: p.y, wd: 0, ht: 0 };
    case 'arrow':
      return { type: 'arrow', color: st.color, w, x1: p.x, y1: p.y, x2: p.x, y2: p.y };
    case 'pen':
      return { type: 'pen', color: st.color, w, points: [p] };
  }
  return null;
}

function updateDrawing(p) {
  const d = st.drawing;
  if (!d) return;
  if (d.type === 'pen') { d.points.push(p); return; }
  if (d.type === 'arrow') { d.x2 = p.x; d.y2 = p.y; return; }
  d.wd = p.x - d.x;
  d.ht = p.y - d.y;
}

function commit() {
  const d = st.drawing;
  st.drawing = null;
  st.drag = null;
  if (!d) { render(); return; }

  let ok = true;
  if (d.type === 'arrow') {
    if (Math.hypot(d.x2 - d.x1, d.y2 - d.y1) < 6) ok = false;
  } else if (d.type === 'pen') {
    if (d.points.length < 2) ok = false;
  } else {
    const x = Math.min(d.x, d.x + d.wd);
    const y = Math.min(d.y, d.y + d.ht);
    d.wd = Math.abs(d.wd);
    d.ht = Math.abs(d.ht);
    d.x = x;
    d.y = y;
    if (d.wd < 3 || d.ht < 3) ok = false;
    if (d.type === 'mosaic' && ok) {
      render(); // 去掉预览虚线，保证取样是干净像素
      d.patch = mosaicPatch(x, y, d.wd, d.ht);
      delete d.color;
      delete d.w;
    }
  }

  if (!ok) { render(); return; }
  push(d);
}

function addNum(p) {
  const n = st.ops.filter((o) => o.type === 'num').length + 1;
  push({ type: 'num', color: st.color, x: p.x, y: p.y, r: Math.max(11, 15 * scale()), n });
}

/* ------------------------------- 文字输入 ------------------------------- */

function openTextInput(p, e) {
  const r = canvas.getBoundingClientRect();
  const k = canvas.width / r.width;
  const size = Math.max(16, Math.round(22 * k));

  const input = document.createElement('input');
  input.className = 'txt-input';
  input.type = 'text';
  input.placeholder = '输入文字，回车确认';
  input.style.left = Math.max(0, e.clientX - r.left) + 'px';
  input.style.top = Math.max(0, e.clientY - r.top - 15) + 'px';
  input.style.fontSize = '22px';
  input.style.color = st.color;
  textLayer.appendChild(input);

  let done = false;
  const finish = (keep) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    input.remove();
    if (keep && v) push({ type: 'text', color: st.color, text: v, x: p.x, y: p.y, size });
    canvas.focus();
  };

  input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  setTimeout(() => input.focus(), 0);
}

/* -------------------------------- 马赛克 -------------------------------- */

function mosaicPatch(x, y, w, h) {
  x = Math.max(0, Math.round(x));
  y = Math.max(0, Math.round(y));
  w = Math.max(1, Math.min(Math.round(w), canvas.width - x));
  h = Math.max(1, Math.min(Math.round(h), canvas.height - y));

  const cell = Math.max(8, Math.round(Math.min(w, h) / 14));
  const sw = Math.max(1, Math.round(w / cell));
  const sh = Math.max(1, Math.round(h / cell));

  const tmp = document.createElement('canvas');
  tmp.width = sw;
  tmp.height = sh;
  const tctx = tmp.getContext('2d');
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(canvas, x, y, w, h, 0, 0, sw, sh);

  const patch = document.createElement('canvas');
  patch.width = w;
  patch.height = h;
  const pctx = patch.getContext('2d');
  pctx.imageSmoothingEnabled = false;
  pctx.drawImage(tmp, 0, 0, sw, sh, 0, 0, w, h);
  return patch;
}

/* ------------------------------ 操作栈/撤销 ------------------------------ */

function push(op) {
  st.ops.push(op);
  st.redo.length = 0;
  render();
  updateUndo();
}

function undo() {
  if (!st.ops.length) return;
  st.redo.push(st.ops.pop());
  render();
  updateUndo();
}

function redo() {
  if (!st.redo.length) return;
  st.ops.push(st.redo.pop());
  render();
  updateUndo();
}

function updateUndo() {
  document.getElementById('undo').disabled = !st.ops.length;
  document.getElementById('redo').disabled = !st.redo.length;
}

/* -------------------------------- 导出 -------------------------------- */

function toBlob(type = 'image/png', quality) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

// 导出不再走"浏览器下载"这条路。
// 原因：下载目标确定阶段只有一个扩展能说话（Chrome 硬性规定），
// 装了 IDM / 迅雷这类下载扩展时，谁先命名谁赢，输的一方会弹"无法命名"的错误；
// 同时 Chrome 还会按系统 MIME 把 image/jpeg 改写成 .jfif。
// 改用文件系统直写：第一次选一个文件夹，之后每次静默按时间戳命名写入，
// 既没有 MIME 改写，也没有下载扩展能插手。
const DIR_KEY = 'saveDir';
let dirHandle = null;

async function restoreSaveDir() {
  try {
    const h = await getKV(DIR_KEY);
    if (h) {
      // 有权限接口就问一下；没有的（如 OPFS 句柄）直接当作已授权
      if (typeof h.queryPermission === 'function') {
        const p = await h.queryPermission({ mode: 'readwrite' });
        if (p === 'granted') dirHandle = h;
      } else {
        dirHandle = h;
      }
    }
  } catch (_) {}
  renderSaveDir();
}

function dirLabel() {
  return (dirHandle && dirHandle.name) || '所选文件夹';
}

function renderSaveDir() {
  const el = document.getElementById('savePathName');
  if (el) el.textContent = dirHandle ? dirLabel() : '浏览器下载目录';
}

async function writeFile(dir, name, blob) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}

// 弹一次文件夹选择器（用户挑一次，之后都存这儿）
async function pickSaveDir(name, blob) {
  const dir = await showDirectoryPicker({ id: 'shotframe-save', mode: 'readwrite', startIn: 'downloads' });
  dirHandle = dir;
  await setKV(DIR_KEY, dir).catch(() => {});
  renderSaveDir();
  await writeFile(dir, name, blob);
  return dirLabel();
}

async function changeSaveDir() {
  if (typeof showDirectoryPicker !== 'function') {
    return toast('当前浏览器不支持选择文件夹，将使用浏览器默认下载目录');
  }
  try {
    const dir = await showDirectoryPicker({ id: 'shotframe-save', mode: 'readwrite', startIn: 'downloads' });
    dirHandle = dir;
    await setKV(DIR_KEY, dir).catch(() => {});
    renderSaveDir();
    toast('保存位置已改为「' + (dir.name || '所选文件夹') + '」');
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('选择文件夹失败：' + (e.message || e));
  }
}

// 兜底：浏览器下载接口。
// 这里刻意不注册 onDeterminingFilename，就是为了不和 IDM 之类的下载扩展抢命名；
// MIME 用 octet-stream，避免 Chrome 按系统关联把 .jpg 改写成 .jfif。
async function fallbackDownload(blob, name) {
  const plain = new Blob([await blob.arrayBuffer()], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(plain);

  let dlId = null;
  try {
    dlId = await chrome.downloads.download({ url, filename: name, saveAs: false });
  } catch (_) { dlId = null; }

  if (dlId) {
    const it = await waitSaved(dlId);
    const real = it && it.filename ? it.filename.split(/[\\/]/).pop() : name;
    if (it && it.state === 'complete' && real === name) toast('已保存 ' + real);
    else toast('已交给浏览器下载：' + real + '（若文件名被下载工具改写，请点左侧"保存位置"改用文件夹）', 5600);
  } else {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('已保存 ' + name);
  }
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function waitSaved(id, timeout = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const [it] = await chrome.downloads.search({ id });
      if (!it) return null;
      if (it.state !== 'in_progress') return it;
    } catch (_) { return null; }
  }
  return null;
}

async function download(kind) {
  if (!st.ready) return;
  const jpg = kind === 'jpg';
  const blob = await toBlob(jpg ? 'image/jpeg' : 'image/png', jpg ? 0.92 : undefined);
  if (!blob) return toast('导出失败，请重试');

  const name = stamp() + (jpg ? '.jpg' : '.png');

  // 1) 已有授权文件夹：静默写入
  if (dirHandle) {
    try {
      let p = 'granted';
      if (typeof dirHandle.queryPermission === 'function') {
        p = await dirHandle.queryPermission({ mode: 'readwrite' });
        if (p === 'prompt' && typeof dirHandle.requestPermission === 'function') {
          p = await dirHandle.requestPermission({ mode: 'readwrite' });
        }
      }
      if (p === 'granted') {
        await writeFile(dirHandle, name, blob);
        toast('已保存到「' + dirLabel() + '」 ' + name);
        return;
      }
    } catch (_) {
      dirHandle = null;
      renderSaveDir();
    }
  }

  // 2) 首次导出：选一次文件夹，之后都静默
  if (typeof showDirectoryPicker === 'function') {
    try {
      toast('第一次保存：选一个文件夹，以后每次都会直接存进去', 4000);
      const folder = await pickSaveDir(name, blob);
      toast('已保存到「' + folder + '」 ' + name + '（以后都存这里）', 4200);
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return; // 用户取消
      toast('文件夹方式不可用，改用浏览器下载：' + (e.message || e), 4200);
      // 其他异常（权限策略等）落到兜底
    }
  }

  // 3) 兜底
  await fallbackDownload(blob, name);
}

async function copy() {
  if (!st.ready) return;
  try {
    const blob = await toBlob('image/png');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('已复制到剪贴板，可直接粘贴');
  } catch (e) {
    toast('复制失败：' + (e.message || e) + '，请改用下载');
  }
}

// 文件名用生成时刻的年月日时分秒：2026-12-04_14-22-49.png（不含冒号，Windows 安全）
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
}

/* -------------------------------- UI 绑定 -------------------------------- */

function buildPalette() {
  const box = document.getElementById('colors');
  COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'sw' + (i === 0 ? ' active' : '');
    b.style.background = c;
    b.title = c;
    b.dataset.color = c;
    b.addEventListener('click', () => {
      st.color = c;
      box.querySelectorAll('.sw').forEach((x) => x.classList.toggle('active', x.dataset.color === c));
    });
    box.appendChild(b);
  });
}

function buildWidths() {
  const box = document.getElementById('widths');
  WIDTHS.forEach((w, i) => {
    const b = document.createElement('button');
    b.className = 'wd' + (i === 1 ? ' active' : '');
    b.dataset.w = String(w);
    b.title = w + 'px';
    const dot = document.createElement('i');
    const size = 4 + i * 3.2;
    dot.style.width = size + 'px';
    dot.style.height = size + 'px';
    b.appendChild(dot);
    b.addEventListener('click', () => {
      st.width = w;
      box.querySelectorAll('.wd').forEach((x) => x.classList.toggle('active', x.dataset.w === String(w)));
    });
    box.appendChild(b);
  });
}

function bindTools() {
  document.querySelectorAll('.tool').forEach((btn) => {
    btn.addEventListener('click', () => selectTool(btn.dataset.tool));
  });
  selectTool('rect');
}

function selectTool(t) {
  st.tool = t;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  canvas.style.cursor = t === 'text' ? 'text' : t === 'num' ? 'copy' : 'crosshair';
}

function bindActions() {
  document.getElementById('undo').addEventListener('click', undo);
  document.getElementById('redo').addEventListener('click', redo);
  document.getElementById('saveBtn').addEventListener('click', () => download('png'));
  document.getElementById('jpgBtn').addEventListener('click', () => download('jpg'));
  document.getElementById('copyBtn').addEventListener('click', copy);
  document.getElementById('savePath').addEventListener('click', changeSaveDir);
  document.getElementById('clearBtn').addEventListener('click', () => {
    if (!st.ops.length) return;
    push({ type: 'clear' });
    toast('已清空标注，可撤销');
  });
}

function bindKeys() {
  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); redo(); return; }
    if (mod && k === 's') { e.preventDefault(); download('png'); return; }
    if (mod && k === 'c') { e.preventDefault(); copy(); return; }
    if (!mod && /^[1-8]$/.test(e.key)) { selectTool(TOOL_ORDER[Number(e.key) - 1]); }
  });
}

/* -------------------------------- Toast -------------------------------- */

let toastTimer = 0;
function toast(text, ms = 2600) {
  toastEl.textContent = text;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

/* 所有常量与函数都就绪后再启动 */
init();
