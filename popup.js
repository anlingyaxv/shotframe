// ShotFrame · 弹窗逻辑

const ACT = {
  full: 'CAPTURE_FULL',
  region: 'START_REGION',
  visible: 'CAPTURE_VISIBLE',
};

const noticeEl = document.getElementById('notice');
const cards = [...document.querySelectorAll('.card')];

let tab = null;
let busy = false;

init();

async function init() {
  try {
    document.getElementById('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  } catch (_) {}
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const problem = checkTab(tab);
  if (problem) {
    noticeEl.hidden = false;
    noticeEl.textContent = problem;
    cards.forEach((c) => { c.disabled = true; });
  }
}

function checkTab(t) {
  if (!t || !t.url) return '没有找到可截图的页面，先切回一个普通网页。';
  const u = t.url;
  if (/^(chrome|edge|about|devtools|view-source|chrome-extension|edge-extension):/i.test(u)) {
    return '浏览器内置页面（chrome:// 等）不允许扩展截屏，请切到普通网页再试。';
  }
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/i.test(u)) {
    return '应用商店页面禁止扩展运行，请换一个页面截图。';
  }
  if (/^file:/i.test(u)) {
    return '本地文件页面需要在「扩展程序 → 详细信息」里打开“允许访问文件网址”，否则无法截屏。';
  }
  if (!/^(https?|file|ftp):/i.test(u)) return '当前页面类型不支持截屏，请换普通网页再试。';
  return '';
}

cards.forEach((card) => {
  card.addEventListener('click', () => run(card.dataset.act));
});

async function run(action) {
  if (busy || !tab) return;
  const problem = checkTab(tab);
  if (problem) {
    noticeEl.hidden = false;
    noticeEl.textContent = problem;
    return;
  }
  busy = true;
  cards.forEach((c) => { c.disabled = true; });
  try {
    const res = await chrome.runtime.sendMessage({ type: ACT[action], tabId: tab.id });
    if (!res || !res.ok) throw new Error((res && res.error) || '启动失败');
    window.close();
  } catch (e) {
    showError(e && e.message ? e.message : String(e));
    busy = false;
    cards.forEach((c) => { c.disabled = false; });
  }
}

function showError(text) {
  noticeEl.hidden = false;
  noticeEl.textContent = '截图失败：' + text;
}

document.addEventListener('keydown', (e) => {
  if (e.key === '1') run('full');
  if (e.key === '2') run('region');
  if (e.key === '3') run('visible');
});
