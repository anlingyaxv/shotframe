// ShotFrame · 页面内脚本
// 1) 整页截图：隐藏滚动条 / 固定悬浮元素，逐屏滚动
// 2) 画框截图：全屏遮罩 + 拖拽选区
// 3) 轻提示 toast
(() => {
  if (window.__shotFrameInjected) return;
  window.__shotFrameInjected = true;

  const MAX_TILES = 60;
  const state = {
    saved: null,     // 整页截图前的现场快照
    scroller: null,  // 真正的滚动容器（null 表示滚动 window）
    overlay: null,   // 选区遮罩
    toastEl: null,
    toastTimer: 0,
  };

  /* ------------------------------- 消息分发 ------------------------------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    (async () => {
      try {
        switch (msg.type) {
          case 'SF_PING':
            sendResponse({ ok: true });
            break;

          case 'SF_PREP_FULL': {
            const prep = await prepareFull();
            sendResponse({ ok: true, ...prep });
            break;
          }

          case 'SF_SCROLL_TO':
            sendResponse({ ok: true, ...(await scrollToY(msg.y)) });
            break;

          case 'SF_RESTORE_FULL':
            restoreFull();
            sendResponse({ ok: true });
            break;

          case 'SF_HIDE_PINNED':
            sendResponse({ ok: true, hidden: hidePinned(msg.phase || 2) });
            break;

          case 'SF_REGION_START':
            startRegion();
            sendResponse({ ok: true });
            break;

          case 'SF_TOAST':
            toast(msg.text);
            sendResponse({ ok: true });
            break;

          default:
            sendResponse({ ok: false, error: 'unknown' });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true; // 异步回复
  });

  /* ------------------------------- 整页截图 ------------------------------- */

  async function prepareFull() {
    if (state.saved) restoreFull();

    const de = document.documentElement;

    // 有些页面的内容由第三方脚本晚一步插入（广告位、推荐流），高度会跳变。
    // 先等它稳住，避免拍到一半页面变长/变短，导致拼接错位。
    let prevH = -1;
    let stable = 0;
    for (let i = 0; i < 10 && stable < 3; i++) {
      const h = measure().scrollHeight;
      if (h === prevH) stable++;
      else { prevH = h; stable = 0; }
      if (stable >= 3) break;
      await sleep(120);
    }

    // 很多站点（飞书文档、Notion、语雀…）内容并不在 window 上滚，
    // 而是塞在一个自定义滚动容器里。这时 window.scrollTo 完全无效，
    // 只截一屏就结束了 —— 必须先把真正的滚动容器找出来。
    const docScrollable = de.scrollHeight - window.innerHeight > 80;
    const target = docScrollable ? null : pickScroller();
    state.scroller = target;

    if (target) {
      // 容器模式下裁切用的是容器在视口里的坐标，先把页面滚回顶部，避免坐标越界
      window.scrollTo(0, 0);
      await nextFrame();
      await nextFrame();
      await sleep(60);
    }

    const probe = measure();

    // 太长先拒绝，避免留下"隐藏滚动条"的副作用
    if (Math.ceil(probe.scrollHeight / Math.max(200, probe.viewportH)) > MAX_TILES) {
      throw new Error('页面太长（超过 ' + MAX_TILES + ' 屏），建议用「画框截屏」分段保存');
    }

    state.saved = {
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      elTop: target ? target.scrollTop : 0,
      elLeft: target ? target.scrollLeft : 0,
    };

    // 只在"整页滚动"时隐藏页面滚动条；容器模式靠裁切，不需要动它
    if (!target) {
      const style = document.createElement('style');
      style.id = '__sf_capture_style';
      style.textContent =
        'html.__sf_cap{scrollbar-width:none!important;}' +
        'html.__sf_cap::-webkit-scrollbar{width:0!important;height:0!important;display:none!important;}' +
        '#__sf_toast{display:none!important;}';
      de.appendChild(style);
      de.classList.add('__sf_cap');
    }

    const m = measure();
    return {
      mode: target ? 'element' : 'window',
      scrollHeight: m.scrollHeight,
      viewportH: m.viewportH,
      viewportW: m.viewportW,
      maxScroll: Math.max(0, m.scrollHeight - m.viewportH),
      crop: m.crop,
      winW: window.innerWidth,
      winH: window.innerHeight,
      tiles: Math.max(1, Math.ceil(m.scrollHeight / Math.max(50, m.viewportH))),
      dpr: window.devicePixelRatio || 1,
    };
  }

  // 量出当前滚动目标的尺寸；容器模式下顺带给出裁切矩形（视口坐标）
  function measure() {
    const el = state.scroller;
    if (el && el.isConnected) {
      const r = el.getBoundingClientRect();
      const x = r.left + el.clientLeft;
      const y = r.top + el.clientTop;
      return {
        scrollHeight: el.scrollHeight,
        viewportH: Math.max(50, el.clientHeight),
        viewportW: Math.max(50, el.clientWidth),
        crop: { x, y, w: el.clientWidth, h: el.clientHeight },
      };
    }
    const de = document.documentElement;
    const body = document.body;
    return {
      scrollHeight: Math.max(
        de.scrollHeight, de.offsetHeight,
        body ? body.scrollHeight : 0, body ? body.offsetHeight : 0
      ),
      viewportH: window.innerHeight,
      viewportW: de.clientWidth || window.innerWidth,
      crop: null,
    };
  }

  // 找出真正的滚动容器：滚动量大、可见面积大，且确实能滚动
  function pickScroller() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let best = null;
    let bestScore = 0;
    for (const el of document.documentElement.querySelectorAll('*')) {
      if (SKIP_TAGS.has(el.tagName)) continue;
      let cs;
      try { cs = getComputedStyle(el); } catch (_) { continue; }
      const oy = cs.overflowY;
      if (oy === 'visible') continue;
      const over = el.scrollHeight - el.clientHeight;
      if (over < 120) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 240) continue;
      if (r.bottom <= 40 || r.top >= vh - 40) continue;
      const visW = Math.min(r.right, vw) - Math.max(r.left, 0);
      const visH = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (visW <= 0 || visH <= 0) continue;
      const visible = Math.min(1, (visW * visH) / (vw * vh));
      const weight = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') ? 1 : 0.55;
      const score = over * visible * weight;
      if (score > bestScore) { bestScore = score; best = el; }
    }
    return best;
  }

  // 固定 / 悬浮元素在逐屏拼接时会重复出现，必须逐屏处理。
  // phase=1：第一屏拍摄前，只赶走客服气泡、悬浮按钮、底部 cookie 条，顶部导航留在第一屏里；
  // phase=2：第二屏起，每次拍摄前都重新扫一遍（有些站点是滚动后才懒加载出固定横幅的，
  //          只扫一次会漏掉），把固定层和吸顶/吸底横条藏掉。
  const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'LINK', 'META', 'TITLE', 'HEAD', 'BASE', 'NOSCRIPT', 'TEMPLATE']);

  function hidePinned(phase = 2) {
    if (!document.body) return 0;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let n = 0;
    // 从 <html> 开始扫：有些弹层是直接挂在 html 下的，挂在 body 下会漏
    const nodes = document.documentElement.querySelectorAll('*');
    for (const el of nodes) {
      if (n > 800) break;
      if (SKIP_TAGS.has(el.tagName)) continue;
      const id = el.id;
      if (id === '__sf_toast' || id === '__sf_overlay') continue;
      if (el.hasAttribute('data-sf-hidden')) continue;

      let cs;
      try { cs = getComputedStyle(el); } catch (_) { continue; }
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
      const pos = cs.position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;

      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;

      let hide = false;
      if (phase === 1) {
        // 第一屏：只赶走"不像顶部通栏"的固定浮层，以及吸底横条
        const isTopBar = r.top <= 8 && r.width > vw * 0.5;
        if (pos === 'fixed') hide = !isTopBar;
        else hide = !isTopBar && r.bottom >= vh - 4;
      } else {
        // 之后：固定层一律藏；吸顶元素只藏"横条形态"的（限高 220px），
        // 避免把吸顶的窄侧栏整块弄没、留下空白
        if (pos === 'fixed') hide = true;
        else hide = r.height <= 220 && (r.top <= 8 || r.bottom >= vh - 4);
      }

      if (hide) {
        el.setAttribute('data-sf-hidden', '1');
        el.style.setProperty('visibility', 'hidden', 'important');
        n++;
      }
    }
    return n;
  }

  async function scrollToY(y) {
    const el = state.scroller;
    const useEl = el && el.isConnected;
    if (useEl) {
      el.scrollTop = y;
    } else {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    }
    await nextFrame();
    await nextFrame();
    await sleep(70);
    const m = measure();
    return {
      scrollY: useEl ? el.scrollTop : window.scrollY,
      scrollX: useEl ? el.scrollLeft : window.scrollX,
      maxScroll: Math.max(0, m.scrollHeight - m.viewportH),
      scrollHeight: m.scrollHeight,
      viewportH: m.viewportH,
      viewportW: m.viewportW,
      crop: m.crop,
    };
  }

  function restoreFull() {
    const s = state.saved;
    document.querySelectorAll('[data-sf-hidden]').forEach((el) => {
      el.style.removeProperty('visibility');
      el.removeAttribute('data-sf-hidden');
    });
    const st = document.getElementById('__sf_capture_style');
    if (st) st.remove();
    document.documentElement.classList.remove('__sf_cap');
    if (s) {
      if (state.scroller && state.scroller.isConnected) state.scroller.scrollTop = s.elTop || 0;
      window.scrollTo(s.scrollX || 0, s.scrollY || 0);
    }
    state.saved = null;
    state.scroller = null;
  }

  /* ------------------------------- 画框选区 ------------------------------- */

  function startRegion() {
    if (state.overlay) return;
    if (state.saved) restoreFull(); // 上一次整页截图残留

    const overlay = document.createElement('div');
    overlay.id = '__sf_overlay';
    overlay.innerHTML =
      '<div class="__sf-sel"><div class="__sf-size"></div>' +
      '<i class="__sf-h tl"></i><i class="__sf-h tr"></i><i class="__sf-h bl"></i><i class="__sf-h br"></i></div>' +
      '<div class="__sf-tip"><b>拖动鼠标框选要截取的区域</b><span>松开即完成 · Esc 取消</span></div>';
    document.documentElement.appendChild(overlay);
    state.overlay = overlay;

    const sel = overlay.querySelector('.__sf-sel');
    const sizeLabel = overlay.querySelector('.__sf-size');
    const tip = overlay.querySelector('.__sf-tip');

    let start = null;
    let rect = null;

    const onDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      start = { x: e.clientX, y: e.clientY };
      tip.style.display = 'none';
      sel.style.display = 'block';
      update(start.x, start.y, 0, 0);
    };

    const onMove = (e) => {
      if (!start) return;
      e.preventDefault();
      e.stopPropagation();
      const x = Math.min(start.x, e.clientX);
      const y = Math.min(start.y, e.clientY);
      const w = Math.abs(e.clientX - start.x);
      const h = Math.abs(e.clientY - start.y);
      update(x, y, w, h);
    };

    const onUp = async (e) => {
      if (!start) return;
      e.preventDefault();
      e.stopPropagation();
      const r = rect;
      cleanup();
      if (!r || r.w < 4 || r.h < 4) return; // 只是点了一下，取消
      await nextFrame();
      await sleep(70); // 等遮罩移除后重绘完成再截屏
      chrome.runtime.sendMessage({
        type: 'REGION_CAPTURE',
        rect: r,
        viewport: { w: window.innerWidth, h: window.innerHeight },
        dpr: window.devicePixelRatio || 1,
      });
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup();
      }
    };

    function update(x, y, w, h) {
      rect = { x, y, w, h };
      sel.style.left = x + 'px';
      sel.style.top = y + 'px';
      sel.style.width = w + 'px';
      sel.style.height = h + 'px';
      sizeLabel.textContent = Math.round(w) + ' × ' + Math.round(h);
      sizeLabel.style.display = w > 60 ? 'block' : 'none';
      sizeLabel.style.left = x + 'px';
      sizeLabel.style.top = Math.max(2, y - 24) + 'px';
    }

    function cleanup() {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      window.removeEventListener('keydown', onKey, true);
      const el = document.getElementById('__sf_overlay');
      if (el) el.remove();
      state.overlay = null;
      start = null;
    }

    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mouseup', onUp, true);
    window.addEventListener('keydown', onKey, true);
  }

  /* -------------------------------- 小工具 -------------------------------- */

  function toast(text, ms = 3200) {
    if (!text) return;
    let el = state.toastEl;
    if (!el || !el.isConnected) {
      el = document.createElement('div');
      el.id = '__sf_toast';
      el.className = '__sf-toast';
      document.documentElement.appendChild(el);
      state.toastEl = el;
    }
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 240);
    }, ms);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  /* --------------------------- 全局样式（只插一次） --------------------------- */

  const css = `
  #__sf_overlay, #__sf_overlay * { all: initial; box-sizing: border-box; }
  #__sf_overlay {
    position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
    cursor: crosshair !important; margin: 0 !important; overflow: hidden !important;
    font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif !important;
  }
  #__sf_overlay .__sf-sel {
    position: absolute; display: none; border: 1.5px solid #4c8dff;
    box-shadow: 0 0 0 100vmax rgba(14, 19, 30, .42); background: transparent;
  }
  #__sf_overlay .__sf-h {
    position: absolute; width: 6px; height: 6px; background: #4c8dff;
    border: 1.5px solid #fff; border-radius: 2px;
  }
  #__sf_overlay .__sf-h.tl { left: -4px; top: -4px; }
  #__sf_overlay .__sf-h.tr { right: -4px; top: -4px; }
  #__sf_overlay .__sf-h.bl { left: -4px; bottom: -4px; }
  #__sf_overlay .__sf-h.br { right: -4px; bottom: -4px; }
  #__sf_overlay .__sf-size {
    position: absolute; display: none; padding: 2px 6px; border-radius: 4px;
    background: #4c8dff; color: #fff; font-size: 12px; line-height: 18px;
    font-weight: 600; white-space: nowrap; font-family: ui-monospace, Menlo, monospace;
    transform: translateY(-2px);
  }
  #__sf_overlay .__sf-tip {
    position: absolute; left: 50%; top: 24px; transform: translateX(-50%);
    display: flex; flex-direction: column; align-items: center; gap: 2px;
    padding: 10px 18px; border-radius: 10px; background: rgba(16, 21, 32, .92);
    color: #fff; box-shadow: 0 8px 24px rgba(0, 0, 0, .28); pointer-events: none;
  }
  #__sf_overlay .__sf-tip b { color: #fff; font-size: 13px; font-weight: 600; }
  #__sf_overlay .__sf-tip span { color: rgba(255,255,255,.62); font-size: 11px; }
  #__sf_toast {
    position: fixed !important; left: 50% !important; bottom: 28px !important;
    transform: translate(-50%, 12px) !important; z-index: 2147483647 !important;
    max-width: 70vw !important; padding: 10px 16px !important; border-radius: 10px !important;
    background: rgba(16, 21, 32, .94) !important; color: #fff !important;
    font: 500 13px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif !important;
    box-shadow: 0 10px 30px rgba(0,0,0,.3) !important; opacity: 0 !important;
    transition: opacity .18s ease, transform .18s ease !important; pointer-events: none !important;
  }
  #__sf_toast.show { opacity: 1 !important; transform: translate(-50%, 0) !important; }
  `;

  try {
    const s = document.createElement('style');
    s.id = '__sf_base_style';
    s.textContent = css;
    (document.head || document.documentElement).appendChild(s);
  } catch (_) {}
})();
