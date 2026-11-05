/* ============================================================
   Zoom viewer — shared by every page (no per-page copies)
   Loaded as: assets/js/zoom.js?v=20261027a (after main.js)
   Companion: assets/css/zoom.css?v=20261027a
   ============================================================ */
(function () {
  'use strict';

  var MIN_EDGE = 80;   // px: images narrower/shorter than this are skipped
  var MAX_SCALE = 4;   // zoom range 1x .. 4x
  var DBLTAP_MS = 350; // double-tap window
  var GESTURE_GUARD_MS = 350;

  var mqReduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function animMs() { return mqReduce && mqReduce.matches ? 0 : 180; }
  function applyMotionClass() {
    if (mqReduce && mqReduce.matches) document.documentElement.setAttribute('data-zoom-noanim', '');
    else document.documentElement.removeAttribute('data-zoom-noanim');
  }
  applyMotionClass();
  if (mqReduce && mqReduce.addEventListener) {
    mqReduce.addEventListener('change', applyMotionClass);
  }

  /* ---------------- eligibility ---------------- */

  function hiddenByCss(el) {
    var node = el;
    while (node && node.nodeType === 1) {
      var cs;
      try { cs = window.getComputedStyle(node); } catch (e) { return false; }
      if (cs.display === 'none' || cs.visibility === 'hidden') return true;
      if (parseFloat(cs.opacity) === 0) return true; // e.g. closed lightboxes (opacity-0 containers)
      node = node.parentElement;
    }
    return false;
  }

  function isZoomable(img) {
    if (!img || img.tagName !== 'IMG') return false;
    if (img.hasAttribute('data-no-zoom')) return false;
    if (img.closest('a')) return false;                    // links own their activation
    if (img.closest('nav, header, footer')) return false;  // logos / nav items
    if (img.closest('[class*="lightbox"], [id*="lightbox"]')) return false; // existing viewers
    var alt = (img.getAttribute('alt') || '').trim();
    if (!alt) return false;                                // no accessible name -> decorative frame
    var r = img.getBoundingClientRect();
    if (r.width < MIN_EDGE || r.height < MIN_EDGE) return false;
    if (hiddenByCss(img)) return false;
    return true;
  }

  /* ---------------- viewer (built once) ---------------- */

  var overlay, stage, canvas, vimg, caption, btnClose, btnMinus, btnPlus, btnReset;
  var lastTrigger = null;
  var lockY = 0, locked = false;
  var scale = 1, tx = 0, ty = 0, baseW = 0, baseH = 0;
  var wantedSrc = '';
  var usedFallback = false;
  var lastGestureAt = 0;
  var idle = null;

  function el(tag, cls) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    return n;
  }

  function svgIcon(paths, size, strokeW) {
    var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', size || 16);
    s.setAttribute('height', size || 16);
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('focusable', 'false');
    var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', paths);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', strokeW || 1.6);
    p.setAttribute('stroke-linecap', 'square');
    s.appendChild(p);
    return s;
  }

  var ICONS = {
    expand: 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5',
    close: 'M6 6l12 12M18 6L6 18',
    minus: 'M5 12h14',
    plus: 'M5 12h14M12 5v14'
  };

  function buildViewer() {
    overlay = el('div', 'zoom-overlay');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    stage = el('div', 'zoom-stage');
    canvas = el('div', 'zoom-canvas');
    vimg = el('img', '');
    vimg.setAttribute('draggable', 'false');
    vimg.setAttribute('alt', '');
    canvas.appendChild(vimg);
    stage.appendChild(canvas);

    caption = el('p', 'zoom-caption');
    btnClose = el('button', 'zoom-close');
    btnClose.type = 'button';
    btnClose.setAttribute('aria-label', 'Close image viewer');
    btnClose.appendChild(svgIcon(ICONS.close, 20, 2));

    var controls = el('div', 'zoom-controls');
    btnMinus = el('button', 'zoom-btn');
    btnMinus.type = 'button';
    btnMinus.setAttribute('aria-label', 'Zoom out');
    btnMinus.appendChild(svgIcon(ICONS.minus, 18, 2));
    btnPlus = el('button', 'zoom-btn');
    btnPlus.type = 'button';
    btnPlus.setAttribute('aria-label', 'Zoom in');
    btnPlus.appendChild(svgIcon(ICONS.plus, 18, 2));
    btnReset = el('button', 'zoom-btn zoom-btn--reset');
    btnReset.type = 'button';
    btnReset.textContent = 'RESET';
    btnReset.setAttribute('aria-label', 'Reset zoom');
    controls.appendChild(btnMinus);
    controls.appendChild(btnPlus);
    controls.appendChild(btnReset);

    overlay.appendChild(stage);
    overlay.appendChild(caption);
    overlay.appendChild(controls);
    overlay.appendChild(btnClose);
    document.body.appendChild(overlay);

    vimg.addEventListener('load', onViewerImgLoad);
    vimg.addEventListener('error', onViewerImgError);

    btnClose.addEventListener('click', function () { closeViewer(); });
    btnMinus.addEventListener('click', function () { zoomBy(1 / 1.6, true); });
    btnPlus.addEventListener('click', function () { zoomBy(1.6, true); });
    btnReset.addEventListener('click', function () { resetZoom(); });

    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('pointerdown', onPointerDown);
    stage.addEventListener('touchstart', onTouchStart, { passive: false });
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    stage.addEventListener('touchend', onTouchEnd);
    stage.addEventListener('click', onClick);
    stage.addEventListener('dblclick', onDblTapAction);
    stage.addEventListener('contextmenu', function (e) {
      /* long-press drag support: only suppress the menu while zoomed */
      if (scale > 1) e.preventDefault();
    });

    document.addEventListener('keydown', onViewerKeydown);
  }

  /* ---------------- transform helpers ---------------- */

  function vp() { return { w: window.innerWidth, h: window.innerHeight }; }

  function clampedScale(s) { return Math.min(MAX_SCALE, Math.max(1, s)); }

  function fitBase() {
    var nw = vimg.naturalWidth, nh = vimg.naturalHeight;
    var size = vp();
    if (!nw || !nh) { baseW = size.w * 0.94; baseH = baseW * (2 / 3); return; }
    var capW = size.w * 0.94, capH = size.h * 0.88;
    var f = Math.min(capW / nw, capH / nh, 1); // never upscale past natural size
    baseW = Math.round(nw * f);
    baseH = Math.round(nh * f);
  }

  function panBounds() {
    var size = vp();
    var hw = (baseW * scale) / 2, hh = (baseH * scale) / 2;
    var bx = hw - size.w / 2, by = hh - size.h / 2;
    if (bx > 0) bx = Math.min(bx + 24, hw); else bx = 0;
    if (by > 0) by = Math.min(by + 24, hh); else by = 0;
    return { x: bx, y: by };
  }

  function clampPan() {
    var b = panBounds();
    tx = Math.max(-b.x, Math.min(b.x, tx));
    ty = Math.max(-b.y, Math.min(b.y, ty));
    if (scale === 1) { tx = 0; ty = 0; }
  }

  function applyTransform() {
    clampPan();
    canvas.style.transform =
      'translate(-50%,-50%) translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }

  /* zoom keeping the canvas-local point u (from center) at screen point p */
  function zoomAtPoint(px, py, nextScale) {
    var size = vp();
    var s = clampedScale(nextScale);
    var ux = (px - size.w / 2 - tx) / scale;
    var uy = (py - size.h / 2 - ty) / scale;
    scale = s;
    tx = px - size.w / 2 - ux * s;
    ty = py - size.h / 2 - uy * s;
    applyTransform();
  }

  function zoomBy(f, fromCenter) {
    var size = vp();
    zoomAtPoint(fromCenter ? size.w / 2 : size.w / 2, fromCenter ? size.h / 2 : size.h / 2, scale * f);
    lastGestureAt = Date.now();
  }

  function resetZoom() {
    scale = 1; tx = 0; ty = 0;
    applyTransform();
    lastGestureAt = Date.now();
  }

  /* ---------------- open / close ---------------- */

  function lockScroll() {
    lockY = window.scrollY || window.pageYOffset || 0;
    var body = document.body;
    body.style.top = (-lockY) + 'px';
    document.documentElement.setAttribute('data-zoom-lock', '');
    locked = true;
  }

  function unlockScroll() {
    if (!locked) return;
    var body = document.body;
    document.documentElement.removeAttribute('data-zoom-lock');
    body.style.top = '';
    window.scrollTo({ top: lockY, behavior: 'instant' });
    locked = false;
  }

  function openViewer(trigger) {
    lastTrigger = trigger;
    var alt = (trigger.getAttribute('alt') || '').trim();
    caption.textContent = alt;
    overlay.setAttribute('aria-label', 'Image viewer: ' + alt);

    wantedSrc = trigger.getAttribute('data-full') || trigger.currentSrc || trigger.src;
    usedFallback = false;
    vimg.setAttribute('data-zoom-loading', '1');
    vimg.src = wantedSrc;

    scale = 1; tx = 0; ty = 0;
    if (vimg.complete && vimg.naturalWidth) finishLoad();

    lockScroll();
    overlay.classList.add('zoom-overlay--open');
    /* force a frame so the opacity transition runs */
    void overlay.offsetWidth;
    if (animMs() > 0) overlay.classList.add('zoom-overlay--shown');
    else overlay.classList.add('zoom-overlay--shown');
    btnClose.focus();
  }

  function closeViewer() {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    overlay.classList.remove('zoom-overlay--shown');
    var finish = function () {
      overlay.classList.remove('zoom-overlay--open');
      unlockScroll();
      if (lastTrigger) {
        try { lastTrigger.focus({ preventScroll: true }); } catch (e) { lastTrigger.focus(); }
      }
      lastTrigger = null;
    };
    if (animMs() > 0) setTimeout(finish, animMs());
    else finish();
  }

  function finishLoad() {
    fitBase();
    canvas.style.width = baseW + 'px';
    canvas.style.height = baseH + 'px';
    vimg.removeAttribute('data-zoom-loading');
    scale = 1; tx = 0; ty = 0;
    applyTransform();
  }

  function onViewerImgLoad() {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    finishLoad();
  }

  function onViewerImgError() {
    if (usedFallback || !lastTrigger) return;
    usedFallback = true;
    var fallback = lastTrigger.currentSrc || lastTrigger.src;
    if (fallback && vimg.src !== fallback) { vimg.src = fallback; return; }
    vimg.removeAttribute('data-zoom-loading');
  }

  /* ---------------- input: wheel ---------------- */

  function onWheel(e) {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    e.preventDefault();
    var factor = Math.exp(-(e.deltaY || (e.deltaX || 0)) * 0.0022);
    zoomAtPoint(e.clientX, e.clientY, scale * factor);
    lastGestureAt = Date.now();
  }

  /* ---------------- input: drag / pan (mouse + pen) ---------------- */

  var dragging = false, dragStart = null, dragMoved = false;

  function onPointerDown(e) {
    if (e.pointerType === 'touch') return; // touch handled by touch events
    if (scale <= 1) { dragStart = { x: e.clientX, y: e.clientY, moved: false }; return; }
    dragging = true; dragMoved = false;
    dragStart = { x: e.clientX, y: e.clientY, tx: tx, ty: ty };
    try { stage.setPointerCapture(e.pointerId); } catch (err) { }
    e.preventDefault();
  }

  document.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch') return;
    if (dragging && dragStart) {
      dragMoved = true;
      tx = dragStart.tx + (e.clientX - dragStart.x);
      ty = dragStart.ty + (e.clientY - dragStart.y);
      applyTransform();
      lastGestureAt = Date.now();
      e.preventDefault();
    } else if (dragStart && !dragging) {
      if (Math.abs(e.clientX - dragStart.x) > 6 || Math.abs(e.clientY - dragStart.y) > 6) dragStart.moved = true;
    }
  });

  document.addEventListener('pointerup', function (e) {
    if (e.pointerType === 'touch') return;
    if (dragging) {
      dragging = false;
      try { stage.releasePointerCapture(e.pointerId); } catch (err) { }
      if (dragMoved) lastGestureAt = Date.now();
    }
    dragStart = null;
  });

  /* ---------------- input: touch (pinch, pan, double-tap) ---------------- */

  var pinching = false, pinchStart = null, touchPanStart = null;
  var tapDown = null, lastTap = null;

  function onTouchStart(e) {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    lastGestureAt = Date.now();
    if (e.touches.length === 2) {
      pinching = true;
      touchPanStart = null;
      var dx = e.touches[0].clientX - e.touches[1].clientX;
      var dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStart = {
        dist: Math.sqrt(dx * dx + dy * dy) || 1,
        scale: scale,
        midX: (e.touches[0].clientX + e.touches[1].clientX) / 2,
        midY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
        tx: tx, ty: ty
      };
      e.preventDefault();
    } else if (e.touches.length === 1) {
      pinching = false;
      var t = e.touches[0];
      tapDown = { x: t.clientX, y: t.clientY, t: Date.now() };
      if (scale > 1) touchPanStart = { x: t.clientX, y: t.clientY, tx: tx, ty: ty };
    }
  }

  function onTouchMove(e) {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    e.preventDefault();
    if (e.touches.length === 2 && pinching && pinchStart) {
      var dx = e.touches[0].clientX - e.touches[1].clientX;
      var dy = e.touches[0].clientY - e.touches[1].clientY;
      var dist = Math.sqrt(dx * dx + dy * dy) || 1;
      var s = clampedScale(pinchStart.scale * (dist / pinchStart.dist));
      var midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      var midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      var size = vp();
      var ux = (midX - size.w / 2 - pinchStart.tx) / pinchStart.scale;
      var uy = (midY - size.h / 2 - pinchStart.ty) / pinchStart.scale;
      scale = s;
      tx = midX - size.w / 2 - ux * s;
      ty = midY - size.h / 2 - uy * s;
      applyTransform();
    } else if (e.touches.length === 1 && touchPanStart && scale > 1) {
      var t = e.touches[0];
      tx = touchPanStart.tx + (t.clientX - touchPanStart.x);
      ty = touchPanStart.ty + (t.clientY - touchPanStart.y);
      applyTransform();
      dragMoved = true;
    }
  }

  function onTouchEnd(e) {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    if (pinching && e.touches.length < 2) {
      pinching = false;
      pinchStart = null;
      touchPanStart = null;
      lastGestureAt = Date.now();
      return;
    }
    if (e.touches.length === 0 && tapDown) {
      var moved = Math.abs(tapDown.x - (e.changedTouches[0].clientX)) > 10 ||
        Math.abs(tapDown.y - (e.changedTouches[0].clientY)) > 10;
      var dur = Date.now() - tapDown.t;
      if (moved) {
        lastTap = null;
      } else if (dur < 300) {
        if (lastTap && (Date.now() - lastTap.t) < DBLTAP_MS &&
          Math.abs(lastTap.x - tapDown.x) < 60 && Math.abs(lastTap.y - tapDown.y) < 60) {
          /* double-tap: toggle 1x <-> 2.5x at tap point */
          if (scale > 1.25) resetZoom(); else zoomAtPoint(tapDown.x, tapDown.y, 2.5);
          lastTap = null;
          tapDown = null;
          lastGestureAt = Date.now();
          return;
        }
        lastTap = { x: tapDown.x, y: tapDown.y, t: Date.now() };
      } else {
        lastTap = null;
      }
      if (scale > 1) touchPanStart = null;
      /* a clean tap is not a gesture: zero the guard so the synthesized click
         reaches the backdrop-tap-to-close handler on touch devices */
      if (!moved && dur < 300) lastGestureAt = 0;
      tapDown = null;
    }
  }

  function onDblTapAction(e) {
    /* desktop double-click behaves like double-tap */
    if (Date.now() - lastGestureAt < GESTURE_GUARD_MS) return;
    if (scale > 1.25) resetZoom(); else zoomAtPoint(e.clientX, e.clientY, 2.5);
    lastGestureAt = Date.now();
  }

  /* ---------------- input: close by backdrop tap ---------------- */

  function onClick(e) {
    if (Date.now() - lastGestureAt < GESTURE_GUARD_MS) return; // ignore clicks right after a gesture
    var onImage = e.target === vimg || e.target === canvas;
    if (!onImage && e.target === stage && scale === 1 && !dragMoved && !(dragStart && dragStart.moved)) {
      closeViewer();
    }
    dragMoved = false;
  }

  /* ---------------- keyboard ---------------- */

  function focusables() { return [btnClose, btnMinus, btnPlus, btnReset]; }

  function onViewerKeydown(e) {
    if (!overlay.classList.contains('zoom-overlay--open')) return;
    if (e.key === 'Escape') { e.preventDefault(); closeViewer(); return; }
    if (e.key === 'Tab') {
      var list = focusables();
      var i = list.indexOf(document.activeElement);
      var next;
      if (e.shiftKey) next = (i <= 0) ? list[list.length - 1] : list[i - 1];
      else next = (i === -1 || i === list.length - 1) ? list[0] : list[i + 1];
      e.preventDefault();
      next.focus();
      return;
    }
    var step = 40;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (scale > 1) {
        e.preventDefault();
        if (e.key === 'ArrowLeft') tx += step;
        if (e.key === 'ArrowRight') tx -= step;
        if (e.key === 'ArrowUp') ty += step;
        if (e.key === 'ArrowDown') ty -= step;
        applyTransform();
      }
      return;
    }
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(1.6, true); }
    if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(1 / 1.6, true); }
    if (e.key === '0') { e.preventDefault(); resetZoom(); }
  }

  /* ---------------- trigger + hint wiring ---------------- */

  function positionHint(img, hint) {
    var op = hint.offsetParent;
    if (!op || !img.isConnected) return;
    var or = op.getBoundingClientRect();
    var ir = img.getBoundingClientRect();
    var left = ir.right - or.left - 30 - 8;
    var top = ir.bottom - or.top - 30 - 8;
    /* clamp inside the image box */
    left = Math.max(ir.left - or.left + 4, Math.min(left, ir.right - or.left - 34));
    top = Math.max(ir.top - or.top + 4, Math.min(top, ir.bottom - or.top - 34));
    hint.style.left = Math.round(left) + 'px';
    hint.style.top = Math.round(top) + 'px';
  }

  function positionAllHints() {
    var hints = document.querySelectorAll('img[data-zoomable] + .zoom-hint');
    for (var i = 0; i < hints.length; i++) positionHint(hints[i].previousSibling, hints[i]);
  }

  function attachTo(img) {
    if (img.hasAttribute('data-zoomable')) return;
    var alt = (img.getAttribute('alt') || '').trim();
    img.setAttribute('data-zoomable', '');
    img.setAttribute('tabindex', '0');
    img.setAttribute('role', 'button');
    img.setAttribute('aria-label', alt);
    img.setAttribute('aria-haspopup', 'dialog');

    var open = function (e) { e.preventDefault(); e.stopPropagation(); openViewer(img); };
    img.addEventListener('click', open);
    img.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); openViewer(img); }
    });

    var hint = el('button', 'zoom-hint');
    hint.type = 'button';
    hint.setAttribute('tabindex', '-1');
    hint.setAttribute('aria-hidden', 'true');
    hint.appendChild(svgIcon(ICONS.expand, 14, 1.8));
    hint.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); openViewer(img); });
    img.insertAdjacentElement('afterend', hint);

    if (img.complete) positionHint(img, hint);
    else img.addEventListener('load', function () { positionHint(img, hint); }, { once: true });
  }

  function scan() {
    var imgs = document.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      if (!imgs[i].hasAttribute('data-zoomable') && isZoomable(imgs[i])) attachTo(imgs[i]);
    }
    positionAllHints();
  }

  /* also morph the site's custom cursor ring over zoomable targets
     (each page defines its own inline cursor script; this only adjusts
     the existing #cursor-dot / #cursor-ring elements) */
  function bindCursorRing() {
    var dot = document.getElementById('cursor-dot');
    var ring = document.getElementById('cursor-ring');
    if (!dot || !ring) return;
    document.addEventListener('mouseover', function (e) {
      var t = e.target;
      if (t && t.nodeType === 1 && t.closest && t.closest('[data-zoomable]')) {
        ring.style.width = '44px';
        ring.style.height = '44px';
        ring.style.borderColor = 'rgba(0,229,255,0.65)';
      }
    });
  }

  function boot() {
    buildViewer();
    scan();
    bindCursorRing();
    /* the rate limiter for attach attempts: re-checks every not-yet-attached
       <img>; cheap (few images) and covers late loads, late reveals and
       reveal-container opacity transitions */
    function scanSoon(ms) {
      if (idle) clearTimeout(idle);
      idle = setTimeout(scan, ms);
    }
    document.addEventListener('load', function (e) {
      if (e.target && e.target.tagName === 'IMG') scanSoon(120);
    }, true);
    window.addEventListener('resize', function () { positionAllHints(); scanSoon(200); });
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function () { scanSoon(120); scanSoon(750); },
        { rootMargin: '200px', threshold: 0 });
      var all = document.querySelectorAll('img');
      for (var k = 0; k < all.length; k++) io.observe(all[k]);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  /* read-only state for diagnostics */
  window.__zoomViewer = {
    get state() {
      return {
        scale: scale, tx: tx, ty: ty,
        baseW: baseW, baseH: baseH,
        open: !!(overlay && overlay.classList.contains('zoom-overlay--open'))
      };
    },
    recheck: scan
  };
})();
