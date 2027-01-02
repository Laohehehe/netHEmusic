// app.js — YesPlayMusic-style full player
// 下面的代码仍是同一个 IIFE 闭包（见本文件末尾的 })(); ）。
// 原本位于此处的两段「闭包外」代码已原样迁出：
//   js/core/boot.js  ← 异常上报（原 2-8 行）+ rAF 60fps 限帧（原 13-27 行）
//   js/core/dom.js   ← 滑块填充进度（原 29-62 行）+ 音量气泡（原 64-87 行）
// 它们必须在 app.js 之前加载（index.html 里已按顺序排好）。


// ---------------------------------------------------------------------------
// 已拆到同目录模块文件（按 index.html 的加载顺序，均在 app.js 之前）：
//   core/boot.js core/dom.js core/settings-live.js core/cache.js
//   ui/toast.js ui/icons.js ui/theme-accent.js ui/list.js ui/theme-ripple.js
//   player/hotkeys.js player/dock.js media/audio.js
//   lyrics/nowplaying.js lyrics/render.js pages/settings.js pages/downloads.js
// 留在本文件的仍是同一个主闭包：它引用的状态（queue/appSettings/view/NE/…）无法在不改行为的前提下提升为全局。
// ---------------------------------------------------------------------------
(function () {
  const NE = window.NE; const $ = s => document.querySelector(s);
  const view = $('#view');
  let queue = []; let playingIndex = -1; let currentList = []; let nowPlaying = null; let appSettings = {};

  // ================= 多语言（前端 i18n） =================
  // 词典由 C# 推来（lang/*.lang）：键 = 中文原文，值 = 译文；键里带 {0}{1} 的是动态模板，正则匹配后替换。
  // 覆盖三层：文本节点 / title·placeholder·aria-label 属性 / 代码里显式调 T() 的拼接串。
  // 漏译的保持中文原文并上报日志（[i18n] missing:），方便照单补齐词典。
  var LANG = { code: 'zh_cn', map: {}, pats: [] };
  var i18nReported = {}, i18nSweep = null;
  var curView = 'home', curViewData = null;
  var DATA_ZONES = '.song-row,#plpanel,.pl-card,.dl-row,#np,#qual-menu,.np-lyric,.cust-opts';   // 数据区（歌名/歌手/歌词/字体名）

  function setLangTable(code, table) {
    var before = LANG.code;
    LANG.code = code || 'zh_cn';
    LANG.map = {}; LANG.pats = [];
    if (LANG.code !== 'zh_cn' && table) {
      Object.keys(table).forEach(function (k) {
        var v = table[k];
        if (!k || v === undefined || v === null) return;
        if (k.indexOf('{') >= 0) LANG.pats.push({ k: k, v: String(v) });
        else LANG.map[k] = String(v);
      });
      LANG.pats.sort(function (a, b) { return b.k.length - a.k.length; });   // 长模板先试，免得被短模板抢走
      LANG.pats.forEach(function (p) {
        // 先转义正则元字符（含 {}），再把 \{0\} 换成捕获组
        var re = p.k.replace(/[.*+?^${}()|[\]\\{}]/g, '\\$&').replace(/\\\{(\d+)\\\}/g, '(.+?)');
        try { p.re = new RegExp('^' + re + '$'); } catch (e) { p.re = null; }
      });
    }
    return before !== LANG.code;
  }

  function reportMissing(s) {
    if (LANG.code === 'zh_cn' || i18nReported[s]) return;
    if (/[\u3040-\u30ff]/.test(s)) return;   // 含日文假名的多半是歌名/歌手，别当漏译报
    if (Object.keys(i18nReported).length >= 200) return;   // 别刷屏
    i18nReported[s] = 1;
    try { NE.post({ type: 'log', msg: '[i18n] missing: ' + s }); } catch (e) { }
  }

  // 取译文：精确表 → 动态模板 → 原样返回（没译的保持中文，不会变空）
  // 多行文案（原生 confirm 那种）在词典里写作 \n，所以查表前先把真实换行归一化
  // quiet=true 表示这块是数据区（歌名/歌手/歌词），翻译但不报漏译
  function T(s, quiet) {
    if (!s || LANG.code === 'zh_cn' || !/[\u4e00-\u9fff]/.test(s)) return s;
    // 词典是「键=值」行文本，键里不能出现 = 和真实换行：查询前统一转义成 \e / \n
    var key = s.replace(/\r?\n/g, '\\n').split('=').join('\\e');
    var unesc = function (v) { return v.replace(/\\n/g, '\n').split('\\e').join('='); };
    var hit = LANG.map[key];
    if (hit !== undefined) return unesc(hit);
    for (var i = 0; i < LANG.pats.length; i++) {
      var p = LANG.pats[i]; if (!p.re) continue;
      var m = p.re.exec(key);
      if (m) {
        var out = p.v;
        for (var j = 1; j < m.length; j++) {
          var arg = m[j];
          if (LANG.map[arg] !== undefined) arg = LANG.map[arg];   // 模板参数本身也可能是词条（如「随机播放」）
          out = out.split('{' + (j - 1) + '}').join(arg);
        }
        return unesc(out);
      }
    }
    // 「中文标签 (数值)」「中文标签 #十六进制」这类拼出来的文案：只翻标签部分
    var lv = /^(.+?)(\s*\([^()]*\))$/.exec(key);
    if (lv && LANG.map[lv[1]] !== undefined) return LANG.map[lv[1]] + lv[2];
    var hx = /^(.+?)(\s*#[0-9A-Fa-f]{3,8})$/.exec(key);
    if (hx && LANG.map[hx[1]] !== undefined) return LANG.map[hx[1]] + hx[2];
    if (!quiet) reportMissing(key);
    return s;
  }

  // 供 plugins.js 等外部脚本用：先按 {0}{1} 填空，再查词典（{0} 位置对应中文原文，不翻译参数）
  window.I18N = function (zh) {
    var s = zh;
    for (var i = 1; i < arguments.length; i++) s = s.split('{' + (i - 1) + '}').join(arguments[i]);
    return T(s);
  };

  // 扫一遍 DOM，把含中文的文本 / 属性换掉（歌名、歌手这些不在词典里，原样保留）
  function applyI18n(root) {
    if (LANG.code === 'zh_cn') return;
    var scope = root || document.body;
    if (!scope || !scope.querySelectorAll) return;
    var attrs = ['title', 'placeholder', 'aria-label'];
    var els = scope.querySelectorAll('[title],[placeholder],[aria-label]');
    for (var i = 0; i < els.length; i++) {
      for (var a = 0; a < attrs.length; a++) {
        var v = els[i].getAttribute(attrs[a]);
        if (v && /[\u4e00-\u9fff]/.test(v)) { var t = T(v); if (t !== v) els[i].setAttribute(attrs[a], t); }
      }
    }
    var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null), nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (var n = 0; n < nodes.length; n++) {
      var raw = nodes[n].nodeValue;
      if (!raw || !/[\u4e00-\u9fff]/.test(raw)) continue;
      var core = raw.trim();
      // 歌名/歌手/歌词这些数据区：照译不误，但不计入漏译上报（否则会把上报额度吃光）
      var pe = nodes[n].parentElement;
      var quiet = !!(pe && pe.closest && pe.closest(DATA_ZONES));
      var tr = T(core, quiet);
      if (tr !== core) nodes[n].nodeValue = raw.replace(core, tr);   // 首尾空白保留
    }
  }

  // index.html 里的静态文案（侧栏/顶栏/播放条/弹窗）被译成英文后就丢掉原文了，
  // 所以启动时先快照一份，切回中文时照它还原（动态区域每次都是重画的，不用管）
  var i18nSrcText = [], i18nSrcAttr = [];
  function snapshotI18n(root) {
    var scope = root || document.body;
    if (!scope || !scope.querySelectorAll) return;
    var walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, null);
    while (walker.nextNode()) {
      var n = walker.currentNode;
      if (n.nodeValue && /[\u4e00-\u9fff]/.test(n.nodeValue)) i18nSrcText.push({ n: n, v: n.nodeValue });
    }
    var attrs = ['title', 'placeholder', 'aria-label'];
    var els = scope.querySelectorAll('[title],[placeholder],[aria-label]');
    for (var i = 0; i < els.length; i++) {
      for (var a = 0; a < attrs.length; a++) {
        var v = els[i].getAttribute(attrs[a]);
        if (v && /[\u4e00-\u9fff]/.test(v)) i18nSrcAttr.push({ e: els[i], a: attrs[a], v: v });
      }
    }
  }
  function restoreI18n() {
    i18nSrcText.forEach(function (it) { try { if (it.n.nodeValue !== it.v) it.n.nodeValue = it.v; } catch (e) { } });
    i18nSrcAttr.forEach(function (it) { try { if (it.e.getAttribute(it.a) !== it.v) it.e.setAttribute(it.a, it.v); } catch (e) { } });
  }
  snapshotI18n();

  // 切语言时把不走整页重画的动态文案一起刷新（播放条 / 队列 / 音量 / 播放模式）
  function refreshDynamicTexts() {
    try { if (nowPlaying) showSongMeta(nowPlaying); else { var t = $('#pl-title'); if (t) t.textContent = T('未在播放'); } } catch (e) { }
    try { renderQueue(); } catch (e) { }
    try { applyMode(curMode, true); } catch (e) { }
    try { updateVolUI(Number($('#pl-volume').value) || 0); } catch (e) { }
  }

  // 语言表到了：切了语言就重画当前页（页面文案是渲染时写死的），没切就只扫一遍
  NE.on('lang', function (d) {
    var changed = setLangTable(d && d.code, d && d.table);
    if (LANG.code === 'zh_cn') restoreI18n(); else applyI18n(document.body);
    refreshDynamicTexts();
    if (changed) { try { go(curView, curViewData); } catch (e) { } }
    // en 模式下加个兜底轮询：播放条/进度/toast 这类动态文案不走整页重渲染也能跟上
    if (LANG.code !== 'zh_cn') {
      if (!i18nSweep) i18nSweep = setInterval(function () { if (!document.hidden) applyI18n(document.body); }, 1000);
    } else if (i18nSweep) { clearInterval(i18nSweep); i18nSweep = null; }
  });

  // ================= 快捷键 =================
  var HK_DEFAULTS = {
    hk_play:  'Space',                 // 播放 / 暂停
    hk_next:  'Ctrl+Alt+ArrowRight',   // 下一首
    hk_prev:  'Ctrl+Alt+ArrowLeft',    // 上一首
    hk_volup: 'Ctrl+Alt+ArrowUp',      // 音量 +
    hk_voldn: 'Ctrl+Alt+ArrowDown',    // 音量 -
    hk_mute:  'M',                     // 静音
    hk_lyric: 'F',                     // 全窗口歌词页
    hk_close: 'Escape'                 // 收起歌词页
  };
  var HK_LABELS = {
    hk_play: '播放 / 暂停', hk_next: '下一首', hk_prev: '上一首',
    hk_volup: '音量 +', hk_voldn: '音量 -', hk_mute: '静音开关',
    hk_lyric: '打开/收起歌词页', hk_close: '关闭歌词页'
  };
  var hotkeys = {};
  var HK_OFF = 'none';                     // 存进 config 的“已关闭”标记
  function hotkeysFromSettings(s) {
    hotkeys = {};
    for (var k in HK_DEFAULTS) {
      var v = String(cfgGet(s, k, HK_DEFAULTS[k]) || HK_DEFAULTS[k]);
      hotkeys[k] = (v === HK_OFF) ? '' : v;   // 空串 = 不绑定
    }
  }
  // ================= 背景音乐律动（Phase B，用真实频谱）=================
  var VZ = {
    on: false, style: 'bars', strength: 60, sens: 100,
    canvas: null, c2d: null, raf: 0, w: 0, h: 0, dpr: 1, peak: 0
  };
  function vzSetup() {
    var c = document.getElementById('np-bgfx');
    if (!c) return;
    VZ.canvas = c;
    VZ.c2d = c.getContext('2d');
    vzResize();
  }
  function vzResize() {
    var c = VZ.canvas; if (!c) return;
    if (!c.clientWidth || !c.clientHeight) return;      // 还没显示出来就别量，避免量成 0 后画到可视区外
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = c.clientWidth, h = c.clientHeight;
    c.width = Math.max(1, Math.round(w * dpr));
    c.height = Math.max(1, Math.round(h * dpr));
    VZ.w = c.width; VZ.h = c.height; VZ.dpr = dpr;
  }
  function vzAccent(alpha) {
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue('--md-accent-color').trim() || '#8ab4f8';
      return 'rgba(' + hexToRgb(v).join(',') + ',' + alpha + ')';
    } catch (e) { return 'rgba(255,255,255,' + alpha + ')'; }
  }
  function hexToRgb(hex) {
    var m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec((hex || '').trim());
    if (!m) return [200, 210, 255];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  }
  var VZ_FRAME_MS = 30;               // 频谱帧率（可在设置里改，默认 33fps）
  var __vzLast = 0;
  function vzFrame(ts) {
    if (!VZ.on || !npOpen) { VZ.raf = 0; return; }
    VZ.raf = requestAnimationFrame(vzFrame);
    if (ts && ts - __vzLast < VZ_FRAME_MS) return;
    __vzLast = ts || 0;
    var c = VZ.c2d; if (!c) return;
    var el = VZ.canvas;
    if (el && el.clientWidth && Math.abs(el.clientWidth * VZ.dpr - VZ.w) > 1) vzResize();   // 尺寸变了（或首次量到 0）就重算
    var fft = (window.AUFft && VZ.on && npOpen) ? window.AUFft() : null;
    c.clearRect(0, 0, VZ.w, VZ.h);
    if (!fft) return;
    var mx0 = 0; for (var z = 0; z < fft.length; z++) { if (fft[z] > mx0) mx0 = fft[z]; }
    if (mx0 < 3) { VZ._silent = true; return; }     // 静音：清屏后直接返回，不画
    VZ._silent = false;
    var k = (VZ.strength / 100) * (VZ.sens / 100) * 2.2;
    var n = fft.length;
    if (VZ.style === 'ring') {
      // 环形：绕封面一圈
      var cover = document.querySelector('#np .np-cover-wrap');
      var cx = VZ.w * 0.5, cy = VZ.h * 0.5, R = Math.min(VZ.w, VZ.h) * 0.22;
      if (cover) {
        var r = cover.getBoundingClientRect();
        cx = (r.left + r.width / 2) * VZ.dpr;
        cy = (r.top + r.height / 2) * VZ.dpr;
        R = (r.width / 2 + 10) * VZ.dpr;
      }
      c.save();
      c.translate(cx, cy);
      for (var i = 0; i < n; i++) {
        var v = fft[i] / 255 * k;
        if (v <= 0.01) continue;
        var a = (i / n) * Math.PI * 2 - Math.PI / 2;
        var len = 6 * VZ.dpr + v * 46 * VZ.dpr;
        c.save();
        c.rotate(a);
        c.beginPath();
        c.lineWidth = Math.max(2, VZ.dpr * 3);
        c.lineCap = 'round';
        c.strokeStyle = vzAccent(0.10 + 0.42 * Math.min(1, v));
        c.moveTo(R, 0); c.lineTo(R + len, 0);
        c.stroke();
        c.restore();
      }
      c.restore();
    } else if (VZ.style === 'wave') {
      // 波形：一条横向波形带
      var mid = VZ.h * 0.72, amp = VZ.h * 0.12 * (VZ.strength / 100) * (VZ.sens / 100);
      c.beginPath();
      for (var i2 = 0; i2 < n; i2++) {
        var x = VZ.w * (i2 / (n - 1));
        var y = mid - (fft[i2] / 255 - 0.35) * amp * 2;
        if (i2 === 0) c.moveTo(x, y); else c.lineTo(x, y);
      }
      c.lineWidth = Math.max(2, VZ.dpr * 2.5);
      c.strokeStyle = vzAccent(0.5);
      c.shadowColor = vzAccent(0.45); c.shadowBlur = 18 * VZ.dpr;
      c.stroke();
      c.shadowBlur = 0;
    } else {
      // 柱状：底部一排（渐变整帧只建一次，之前每根柱子建一次 gradient 非常费）
      var bars = 40, gap = VZ.dpr * 4;
      var bw = (VZ.w - gap * (bars + 1)) / bars;
      var base = VZ.h - VZ.dpr * 6;
      var gr = c.createLinearGradient(0, base - VZ.h * 0.34, 0, base);
      gr.addColorStop(0, vzAccent(0.95));
      gr.addColorStop(0.55, vzAccent(0.62));
      gr.addColorStop(1, vzAccent(0.22));
      c.fillStyle = gr;
      for (var b = 0; b < bars; b++) {
        var idx = Math.floor(Math.pow(b / bars, 1.5) * (n - 1));
        var val = fft[idx] / 255 * k;
        var bh = Math.max(2 * VZ.dpr, val * VZ.h * 0.34);
        var x2 = gap + b * (bw + gap);
        var rr = Math.min(bw / 2, 4 * VZ.dpr);
        c.beginPath();
        c.moveTo(x2, base);
        c.lineTo(x2, base - bh + rr);
        c.quadraticCurveTo(x2, base - bh, x2 + rr, base - bh);
        c.lineTo(x2 + bw - rr, base - bh);
        c.quadraticCurveTo(x2 + bw, base - bh, x2 + bw, base - bh + rr);
        c.lineTo(x2 + bw, base);
        c.closePath();
        c.fill();
      }
    }
  }
  function vzApply() {
    var on = !!lyStyles.vz;
    VZ.style = lyStyles.vzStyle || 'bars';
    VZ.strength = (lyStyles.vzStrength == null) ? 60 : lyStyles.vzStrength;
    VZ.sens = (lyStyles.vzSens == null) ? 100 : lyStyles.vzSens;
    VZ.on = on;
    var c = document.getElementById('np-bgfx');
    if (c) c.style.display = (on && npOpen) ? 'block' : 'none';   // 先显示，再量尺寸
    if (on) { try { if (!VZ.c2d) vzSetup(); vzResize(); if (!VZ.raf) vzFrame(); } catch (e8) { try { NE.post({ type: 'log', msg: '[vz] start ERROR ' + e8.message }); } catch (e7) { } } }
    else if (VZ.raf) { cancelAnimationFrame(VZ.raf); VZ.raf = 0; if (VZ.c2d) VZ.c2d.clearRect(0, 0, VZ.w, VZ.h); }
  }
  window.addEventListener('resize', function () { if (VZ.on) vzResize(); });

  // ================= 前端播放内核（Phase A）=================
  // 音频由本页的 <audio> 播放，接 Web Audio 的 Analyser 拿真实频谱（背景律动用）。
  // C# 侧只负责解析直链 / 队列与模式 / 持久化 / SMTC。
  // 双播放器：交叉淡化时两个 <audio> 各自接一个 GainNode，混流后进 Analyser
  var AU = {
    ps: [null, null], cur: 0,
    ctx: null, analyser: null, freq: null,
    playing: false, durMs: 0, posMs: 0, lastPost: 0, curIndex: -1,
    xfade: 0, vol: 70, fading: 0
  };
  function auCtx() {
    if (AU.ctx) return AU.ctx;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      AU.ctx = new AC();
      AU.analyser = AU.ctx.createAnalyser();
      AU.analyser.fftSize = 256;
      AU.analyser.smoothingTimeConstant = 0.8;
      AU.freq = new Uint8Array(AU.analyser.frequencyBinCount);
      AU.analyser.connect(AU.ctx.destination);
      NE.post({ type: 'log', msg: '[au] AudioContext ready, bins=' + AU.analyser.frequencyBinCount });
    } catch (e) { NE.post({ type: 'log', msg: '[au] AudioContext FAILED: ' + e.message }); }
    return AU.ctx;
  }
  function auMaster() { return AU.vol / 100; }
  function auMake(i) {
    if (AU.ps[i]) return AU.ps[i];
    var el = document.createElement('audio');
    el.crossOrigin = 'anonymous';        // 必须：否则 createMediaElementSource 后频谱被跨域污染
    el.preload = 'auto';
    el.style.display = 'none';
    document.body.appendChild(el);
    var p = { el: el, src: null, gain: null, idx: i };
    AU.ps[i] = p;
    el.addEventListener('loadedmetadata', function () { if (p !== AU.ps[AU.cur]) return; AU.durMs = (el.duration || 0) * 1000; auPushUI(0); auPostState(true); });
    el.addEventListener('durationchange', function () { if (p !== AU.ps[AU.cur]) return; AU.durMs = (el.duration || 0) * 1000; auPushUI(AU.posMs); });
    el.addEventListener('timeupdate', function () { if (p !== AU.ps[AU.cur]) return; AU.posMs = (el.currentTime || 0) * 1000; pcBuffer(el); auPushUI(AU.posMs); auPostState(false); scrobTick(AU.posMs, AU.playing); });
    el.addEventListener('progress', function () { if (p !== AU.ps[AU.cur]) return; pcBuffer(el); });
    el.addEventListener('play', function () { if (p !== AU.ps[AU.cur]) return; AU.playing = true; PC.playing = true; PC.t0 = performance.now(); pcKick(); setPlaying(true); auPostState(true); });
    el.addEventListener('pause', function () { if (p !== AU.ps[AU.cur]) return; AU.playing = false; PC.playing = false; pcPaint(); setPlaying(false); auPostState(true); });
    el.addEventListener('ended', function () { if (p !== AU.ps[AU.cur]) return; AU.playing = false; auPostState(true); NE.post({ type: 'audio_ended' }); });
    el.addEventListener('error', function () {
      if (p !== AU.ps[AU.cur]) return;
      var code = (el.error && el.error.code) || 0;          // 4 = MEDIA_ERR_SRC_NOT_SUPPORTED（直链失效/拿到的不是音频）
      var msg = (el.error && el.error.message) || 'unknown';
      try { NE.post({ type: 'log', msg: '[au] error ' + code + ' ' + msg }); } catch (e) { }
      NE.post({ type: 'audio_error', code: code, message: msg });
    });
    return p;
  }
  function auWire(p) {
    auCtx();
    if (!AU.ctx || p.src) return;
    try {
      p.src = AU.ctx.createMediaElementSource(p.el);
      p.gain = AU.ctx.createGain();
      p.gain.gain.value = 1;
      p.src.connect(p.gain);
      p.gain.connect(AU.analyser);
    } catch (e) { try { NE.post({ type: 'log', msg: '[au] wire failed: ' + e.message }); } catch (e2) { } }
  }
  function auCur() {
    if (!AU.ps[AU.cur]) auMake(AU.cur);
    return AU.ps[AU.cur];
  }
  function auFft() {
    if (!AU.analyser || !AU.freq) return null;
    try { AU.analyser.getByteFrequencyData(AU.freq); return AU.freq; } catch (e) { return null; }
  }
  // ---- 进度条平滑推进（参考 BetterNCM/FluentProgessBar：用本地时钟插值，而不是每次上报就跳一格）----
  var PC = { pos: 0, t0: 0, playing: false, dur: 0, drag: false, raf: 0 };
  function pcSet(pos, playing, dur) {
    var now = performance.now();
    var next = Number(pos) || 0;
    var est = PC.pos + ((PC.playing && PC.t0) ? (now - PC.t0) : 0);   // 本地估算到的位置
    var delta = next - est;
    if (Math.abs(delta) > 1200 || !PC.t0) { PC.pos = next; }            // 跳转/换歌/首次：直接对齐
    else { PC.pos = est + delta * 0.12; }                               // 正常播放：只向目标靠 12%，抹掉量化回跳
    PC.t0 = now;
    if (typeof playing === "boolean") PC.playing = playing;
    if (dur) PC.dur = dur;
    pcPaint(); pcKick();
  }
  function pcNow() {
    if (PC.drag) return PC.pos;
    return PC.pos + (PC.playing ? (performance.now() - PC.t0) : 0);
  }
  var pcLastSec = -1;
  function pcPaint() {
    var d = PC.dur || AU.durMs || npDurMs || 0;
    var p = pcNow();
    var ratio = d > 0 ? Math.min(1, Math.max(0, p / d)) : 0;
    var pct = (ratio * 100).toFixed(4);
    var tf = "inset(0 " + (100 - ratio * 100).toFixed(4) + "% 0 0 round 4px)";
    var f = $("#pl-fill"), nf = $("#np-fill");
    if (f) f.style.clipPath = tf;
    if (nf) nf.style.clipPath = tf;
    var sec = Math.floor(p / 1000);
    if (sec !== pcLastSec) {                 // 时间文字每秒才写一次
      pcLastSec = sec;
      var c1 = $("#pl-cur"), c2 = $("#np-cur");
      if (c1) c1.textContent = fmt(p);
      if (c2) c2.textContent = fmt(p);
      if (d) { var u = $("#pl-dur"), nu = $("#np-dur"); if (u) u.textContent = fmt(d); if (nu) nu.textContent = fmt(d); }
    }
    try { npCharFill(); } catch (e15) { }
  }
  function pcKick() { if (!PC.raf && (PC.playing || PC.drag)) PC.raf = requestAnimationFrame(pcLoop); }
  function pcLoop(ts) {
    PC.raf = 0;
    if (!PC.lastPaint || !ts || ts - PC.lastPaint >= 15) { PC.lastPaint = ts || performance.now(); pcPaint(); }
    if (PC.playing || PC.drag) PC.raf = requestAnimationFrame(pcLoop);
  }
  function pcBuffer(el) {
    try {
      var d = el.duration || 0, n = el.buffered.length;
      if (!d || !n) return;
      var end = el.buffered.end(n - 1);
      var pct = Math.min(100, end / d * 100).toFixed(2) + "%";
      var b1 = $("#pl-buf"), b2 = $("#np-buf");
      if (b1) b1.style.width = pct;
      if (b2) b2.style.width = pct;
    } catch (e) { }
  }
  // ---- 听歌打卡：**切歌就上报一次**，报的是刚刚切走的那一首 ----
  // 以前的规则是「累计播放到一半或 4 分钟（取小）才上报」，歌没听完就切走的话永远打不上卡。
  // 现在改成：切歌时把上一首结掉，报它实际听了多少秒；同一首歌只报一次（重播不重复报）。
  var scrob = { id: 0, acc: 0, last: -1, sent: false, song: null };

  // 切到新歌：先把上一首结掉，再开新账
  function scrobSwitchTo(cur) {
    var sid = (cur && cur.Id) || 0;
    if (sid && sid === scrob.id) return;          // 同一首歌（重播 / 刷新）不重复打卡
    scrobFlush();
    scrob = { id: sid, acc: 0, last: -1, sent: false, song: cur || null };
  }

  // 累计「真正播放」的秒数（拖动进度条造成的大跳跃不算）
  function scrobTick(pos, playing) {
    try {
      if (!scrob.song) return;
      if (!playing) { scrob.last = pos; return; }
      if (scrob.last >= 0 && pos > scrob.last && (pos - scrob.last) < 5000) scrob.acc += (pos - scrob.last) / 1000;
      scrob.last = pos;
    } catch (e) { }
  }

  // 把当前这一首结掉（切歌时调用）
  function scrobFlush() {
    try {
      var cur = scrob.song;
      if (!cur || scrob.sent) return;
      if (!cfgBool(appSettings, "ui_scrobble", false)) return;
      var sid = cur.Id || 0;
      if (!sid || scrob.acc <= 0) return;         // 一秒都没放（纯跳过）就不报，免得刷屏
      scrob.sent = true;
      var total = Math.round((AU.durMs || 0) / 1000);
      var secs = Math.round(Math.min(scrob.acc, total > 0 ? total : scrob.acc));
      var p = { id: sid, time: secs, name: cur.Title || "", artist: cur.Artist || "" };
      if (total > 0) p.total = total;
      if (cur.AlbumId) p.sourceid = cur.AlbumId;
      var lv = (appSettings && appSettings.quality) || "";
      if (lv) p.level = lv;
      if (!NE.scrobbleV1) return;
      try { NE.post({ type: 'log', msg: '[scrob] 切歌上报 ' + JSON.stringify(p) }); } catch (e) { }
      NE.scrobbleV1(p).then(function (res) {
        try { NE.post({ type: 'log', msg: '[scrob] 成功 ' + JSON.stringify(res).slice(0, 220) }); } catch (e) { }
        try { toast("已听歌打卡：" + (cur.Title || "")); } catch (e) { }
      }).catch(function (err) {
        scrob.sent = false;                        // 失败了留着，下次切歌再补报
        try { NE.post({ type: 'log', msg: '[scrob] 失败 ' + (err && err.message) }); } catch (e) { }
      });
    } catch (e) { }
  }
  function auPushUI(pos) {
    var d = AU.durMs || npDurMs || 0;
    npPosMs = pos; if (d) npDurMs = d;
    PC.dur = d;
    pcSet(pos, AU.playing, d);        // 交给本地时钟做平滑推进
    npSync(pos);
  }
  function auPostState(force) {
    var now = Date.now();
    if (!force && now - AU.lastPost < 900) return;      // 限流：约 1 次/秒
    AU.lastPost = now;
    NE.post({ type: 'audio_state', playing: AU.playing, pos: Math.round(AU.posMs), dur: Math.round(AU.durMs) });
    // 6K Labs Amuse：歌词行同步。前端音频模式下 C# 的 MediaPlayer 没有音源、不会发 position 消息，
    // 所以这里跟着「音频状态上报」（约 1 次/秒）按本地进度推进。
    try {
      var curA = nowPlaying || queue[playingIndex];
      if (curA && curA.Id && AU.playing) { ensureAmbientLyric(curA.Id); ambientLyricTick(AU.posMs || 0); }
    } catch (eAmb) { }
  }
  // 交叉淡化：新曲从 0 淡入、旧曲同步淡出，xfade 秒后关掉旧曲
  function auCrossfadeTo(url, startMs) {
    var old = auCur();
    var ni = 1 - AU.cur;
    var np2 = auMake(ni);
    var el = np2.el;
    el.src = url;
    el.volume = auMaster();
    auWire(np2);
    try { el.load(); } catch (e) { }
    auSeekTo(np2, startMs);
    if (AU.ctx && AU.ctx.state === 'suspended') { try { AU.ctx.resume(); } catch (e) { } }
    if (np2.gain) { np2.gain.gain.cancelScheduledValues(AU.ctx ? AU.ctx.currentTime : 0); np2.gain.gain.value = 0; }
    var pr = el.play();
    if (pr && pr.catch) pr.catch(function (e) { });
    var t = AU.ctx ? AU.ctx.currentTime : 0;
    var dur = AU.xfade;
    if (np2.gain) { np2.gain.gain.setValueAtTime(0, t); np2.gain.gain.linearRampToValueAtTime(1, t + dur); }
    if (old && old.gain) {
      old.gain.gain.cancelScheduledValues(t);
      old.gain.gain.setValueAtTime(old.gain.gain.value, t);
      old.gain.gain.linearRampToValueAtTime(0, t + dur);
    }
    AU.cur = ni;
    AU.fading = old ? 1 : 0;
    var oldP = old;
    setTimeout(function () {
      try { if (oldP && oldP !== AU.ps[AU.cur]) { oldP.el.pause(); oldP.el.removeAttribute('src'); } } catch (e) { }
      AU.fading = 0;
    }, Math.round(dur * 1000) + 150);
  }
  function auLoad(url, song, index, autoplay, startMs) {
    auCtx();
    AU.curIndex = (typeof index === 'number') ? index : -1;
    AU.posMs = startMs || 0;
    AU.playing = false;
    var canFade = AU.xfade > 0 && AU.ctx && AU.ps[AU.cur] && AU.ps[AU.cur].el.src && !AU.ps[AU.cur].el.paused;
    if (canFade) { auCrossfadeTo(url, startMs); return; }
    // 硬切：必要时先停掉另一个
    var other = AU.ps[1 - AU.cur];
    if (other) { try { other.el.pause(); other.el.removeAttribute('src'); if (other.gain) other.gain.gain.value = 1; } catch (e) { } }
    var p = auCur();
    try { p.el.pause(); } catch (e) { }
    p.el.src = url;
    p.el.volume = auMaster();
    try { if (p.gain && AU.ctx && !pausing) { p.gain.gain.cancelScheduledValues(AU.ctx.currentTime); p.gain.gain.setValueAtTime(1, AU.ctx.currentTime); } } catch (e) { }
    auWire(p);
    if (p.gain) p.gain.gain.value = 1;
    try { p.el.load(); } catch (e) { }
    auSeekTo(p, startMs);
    if (autoplay) auPlay();
  }
  // ---- 启停淡化：播放时淡入、暂停时淡出（秒数来自设置）----
  function fadeNow() { return cfgBool(appSettings, 'ui_fade_on', true) ? 0.5 : 0; }   // 开关控制，固定 0.5 秒
  var fadeTimer = null;
  function fadeIn() {
    try {
      var dur = fadeNow(); if (dur <= 0) return;
      var p = auCur(); if (!p || !p.gain || !p.el.src) return;
      var g = p.gain.gain, target = auMaster() * (AU.xf < 1 ? 1 : 1);
      g.cancelScheduledValues(AU.ctx.currentTime);
      g.setValueAtTime(0.0001, AU.ctx.currentTime);
      g.linearRampToValueAtTime(1, AU.ctx.currentTime + dur);
    } catch (e) { }
  }
  function auPlay() {
    auCtx();
    if (AU.ctx && AU.ctx.state === 'suspended') { try { AU.ctx.resume(); } catch (e) { } }
    var p = auCur(); if (!p.el.src) return;
    try {   // 无条件把增益恢复到主音量：任何情况下都不允许声音卡在 0（暂停后播不出就是这里）
      if (p.gain && AU.ctx) { p.gain.gain.cancelScheduledValues(AU.ctx.currentTime); p.gain.gain.setValueAtTime(1, AU.ctx.currentTime); }
    } catch (e0) { }
    fadeIn();
    var pr = p.el.play();
    if (pr && pr.catch) pr.catch(function (e) { try { NE.post({ type: 'log', msg: '[au] play rejected: ' + e.message }); } catch (e2) { } });
  }
  function auPauseNow() {
    for (var i = 0; i < 2; i++) { if (AU.ps[i]) { try { AU.ps[i].el.pause(); } catch (e) { } } }
  }
  var pausing = false;
  function auPause() {   // 暂停：先淡出 → 停止 → 再恢复增益；防重入，避免多次调度把增益搅乱
    if (pausing) return;
    clearTimeout(fadeTimer);
    var dur = fadeNow(); var p = auCur();
    if (dur <= 0 || !p || !p.gain || !AU.ctx) { auPauseNow(); return; }
    pausing = true;
    var g = p.gain.gain;
    try {
      var t0 = AU.ctx.currentTime;
      g.cancelScheduledValues(t0);
      g.setValueAtTime(Math.max(0.0001, g.value), t0);
      g.linearRampToValueAtTime(0.0001, t0 + dur);    // 0.0001 = -80dB，等同静音
    } catch (e) { }
    fadeTimer = setTimeout(function () {
      // 顺序很关键：此时增益已经淡到 0.0001。若先把增益设回 1 再 pause，
      // 元素还在放音 → 满音量的一瞬间 → 爆音。必须先停、后恢复增益。
      var atStop = -1;
      try { atStop = g.value; } catch (e2) { }
      var st = [];
      for (var i = 0; i < 2; i++) { try { st.push(AU.ps[i] && AU.ps[i].el.src ? (AU.ps[i].el.paused ? 'paused' : 'playing') : '-'); } catch (e3) { } }
      auPauseNow();
      try { g.cancelScheduledValues(AU.ctx.currentTime); g.setValueAtTime(1, AU.ctx.currentTime); } catch (e4) { }
      pausing = false;
      try { NE.post({ type: 'log', msg: '[au] pause fade: gain@stop=' + atStop + ' els=' + st.join('/') + ' dur=' + dur }); } catch (e5) { }
    }, dur * 1000 + 40);
  }
  function auSeek(ms) {
    var p = auCur(); if (!p.el.src) return;
    try { p.el.currentTime = ms / 1000; AU.posMs = ms; auPushUI(ms); } catch (e) { }
  }
  function auSetVolume(v) {
    AU.vol = v;
    for (var i = 0; i < 2; i++) { if (AU.ps[i]) { try { AU.ps[i].el.volume = auMaster(); } catch (e) { } } }
  }

  NE.on('audio_load', function (d) { auLoad(d.url, d.song, d.index, d.autoplay !== false, d.startMs || 0); });
  NE.on('audio_cmd', function (d) {
    if (!d || !d.cmd) return;
    if (d.cmd === 'play') auPlay();
    else if (d.cmd === 'pause') auPause();
    else if (d.cmd === 'seek') auSeek(Number(d.value) || 0);
    else if (d.cmd === 'stop') { auPause(); auSeek(0); }
    else if (d.cmd === 'volume') auSetVolume(Number(d.value) || 0);
  });
  window.AU = AU;                    // 供频谱/交叉淡化使用
  window.AUFft = auFft;
  window.AU = AU;                    // 供频谱/交叉淡化使用
  window.AUFft = auFft;

  function runHotkey(action) {
    switch (action) {
      case 'hk_play':  NE.post({ type: 'toggle' }); break;
      case 'hk_next':  NE.post({ type: 'next' }); break;
      case 'hk_prev':  NE.post({ type: 'prev' }); break;
      case 'hk_volup': applyVolume((Number($('#pl-volume') && $('#pl-volume').value) || 0) + 5, true); break;
      case 'hk_voldn': applyVolume((Number($('#pl-volume') && $('#pl-volume').value) || 0) - 5, true); break;
      case 'hk_mute': { var cur = Number($('#pl-volume') && $('#pl-volume').value) || 0; applyVolume(cur > 0 ? 0 : (lastVol || 60), true); break; }
      case 'hk_lyric': if (npOpen) closeNowPlaying(); else openNowPlaying(); break;
      case 'hk_close': if (npOpen) closeNowPlaying(); break;
    }
  }

  // 读取 [App] 段设置（s.app.*）：设置页与歌词页共用
  // 设置页改动后立刻在页内生效（否则要重开界面/重启才看得到）
function applyLiveSetting(key, val) {
  try {
    if (!appSettings) appSettings = {};
    if (!appSettings.app) appSettings.app = {};
    appSettings.app[key] = String(val);
    if (key === 'perf_gpu') { toast('GPU 加速将在重启软件后生效'); }
    if (key === 'scheme' || key === 'custom_accent') { try { if (key === 'scheme') appSettings.scheme = String(val); appSettings.app = appSettings.app || {}; if (key === 'custom_accent') appSettings.app.custom_accent = val; applyAccentOverrides(); } catch (e) { } }
    if (/^(perf_anim|perf_bg_blur|perf_play_anim|perf_vz_fps)/.test(key)) applyPerfAnim(appSettings);
    if (/^(perf_|lyric_|vz_)/.test(key)) npApplyLyricSettings(appSettings);
    else if (key === 'crossfade') AU.xfade = Math.max(0, Math.min(12, Number(val) || 0));
    else if (key === 'volume') applyVolume(Number(val) || 0, false);
    else if (key === 'playMode') applyMode(String(val), true);
    else if (key.indexOf('hk_') === 0) hotkeysFromSettings(appSettings);
    if (key === 'ui_fps') applyFps(String(val) === 'true');
    if (key === 'ui_sidebar_hover') applySidebarMode(appSettings);
    if (key === 'ui_material' || key === 'ui_liquid_power' || key === 'ui_liquid_ca' || key === 'ui_liquid_thick' || key === 'ui_liquid_para' || key === 'ui_liquid_fluid') applyGlassUI();
  } catch (e) { }
}

  // ---- 侧边栏展开方式（设置→主题/外观→侧边栏悬停展开）----
  // 开(默认/原版)：悬停展开+收回，带 .18s 动画，侧栏里没有按钮（body.sb-hover）
  // 关：不响应悬停，改用侧栏顶部 #sbToggle 按钮单击展开/再单击收回，无动画（body.sb-nohover）
  function sidebarHoverOn(s) { return cfgBool(s, 'ui_sidebar_hover', true); }
  function setSbToggleLabel() {
    var sb = document.getElementById('sidebar'), b = document.getElementById('sbToggle');
    if (!sb || !b) return;
    var open = sb.classList.contains('sb-open');
    var lb = b.querySelector('.label');
    if (lb) lb.textContent = open ? '关闭导航' : '展开导航';
    b.title = open ? '关闭导航' : '展开导航';
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function applySidebarMode(s) {
    try {
      s = s || appSettings || {};
      var on = sidebarHoverOn(s);
      var sb = document.getElementById('sidebar'), b = document.getElementById('sbToggle');
      document.body.classList.toggle('sb-hover', on);
      document.body.classList.toggle('sb-nohover', !on);
      // 切回悬停模式时收起"按钮展开"留下的展开态，避免侧栏一直撑着
      if (on && sb) sb.classList.remove('sb-open');
      if (b && !b._wired) {
        b._wired = true;
        b.onclick = function () {
          var s2 = document.getElementById('sidebar');
          if (!s2) return;
          var open = !s2.classList.contains('sb-open');
          s2.classList.toggle('sb-open', open);
          setSbToggleLabel();
          sbAnim(open);
        };
      }
      setSbToggleLabel();
    } catch (e) {
      // 渲染/交互路径不许静默吞异常（工作表单 §11）
      try { if (window.NE_showErr) NE_showErr('侧边栏', 'applySidebarMode 失败: ' + (e && e.message ? e.message : e), '', (e && e.stack) || ''); } catch (x) { }
      try { console.error('[NE-sidebar] applySidebarMode failed', e); } catch (x) { }
    }
  }
  // 点“展开/关闭导航”时给窗口变化配一个短动画：方向跟这次是展开还是收起一致
  // （CSS 侧见 main.css 的 body.sb-anim-open / body.sb-anim-close -> #view 的 keyframes）
  function sbAnim(open) {
    try {
      var bd = document.body;
      bd.classList.remove('sb-anim-open', 'sb-anim-close');
      void bd.offsetWidth;                     // 重置动画，连点也能重新触发
      bd.classList.add(open ? 'sb-anim-open' : 'sb-anim-close');
      clearTimeout(sbAnim._t);
      sbAnim._t = setTimeout(function () { bd.classList.remove('sb-anim-open', 'sb-anim-close'); }, 340);
    } catch (e) { }
  }
  window.neSbAnim = sbAnim;                  // 调试钩子
  window.neSidebarMode = applySidebarMode;   // 调试钩子

  // ---- liquidGL 试用过、已撤掉（保留结论，别再踩）----
  // 试过把开源库 liquidGL（MIT，WebGPU 快照式玻璃）接成第三种材质，用户实测三个问题：
  //   ① dock 里的按钮全部点不动 —— 库会把目标元素和它的所有子元素设成 pointer-events:none
  //   ② 看着不透明 —— 库把 #player 自己的背景色清成透明，你看到的其实是它那张"页面快照"画布（两张 canvas）
  //   ③ 重载后画面就冻结 —— 它是"抓一张页面快照再折射"的架构：我们的歌单是 #main 这个内层 div 在滚、
  //      还有 CSS 过渡动画，它既不会跟着内层滚动重拍快照，也不支持 CSS 动画
  // 结论：快照式实现不适合"内容一直在动的桌面 UI"；我们自己的 backdrop-filter 折射的是**实时合成结果**，
  // 所以不会冻结、也不影响交互。要它的观感应该移植它的数学（SDF + liquidRel 透镜剖面 + 斜面 + 渐进模糊 +
  // 由光位算出的窄边高光），而不是搬它的架构。

  function applyGlassUI() {
    try {
      var s = appSettings || {};
      var root = document.documentElement;
      root.classList.toggle('liquid', String(cfgGet(s, 'ui_material', 'acrylic')) === 'liquid');
      if (window.neGlassSet) window.neGlassSet({ power: glassPowerValue(s), ca: glassCaValue(s), thickness: glassThickValue(s), parallax: glassParaValue(s), fluid: glassFluidValue(s) });
      else if (window.neGlassRefresh) window.neGlassRefresh();
    } catch (e) {
      // 渲染路径不许静默吞异常（工作表单 §11）：这里出错会直接弹出错误框
      try { if (window.NE_showErr) NE_showErr('液态玻璃', 'applyGlassUI 失败: ' + (e && e.message ? e.message : e), '', (e && e.stack) || ''); } catch (x) { }
      try { console.error('[NE-glass] applyGlassUI failed', e); } catch (x) { }
    }
  }
  window.neApplyGlassUI = applyGlassUI;

  // ---- 帧率显示（设置 → 高级）：右上角/右下角一个小方块，每 0.5s 刷一次 ----
  // 用 rAF 计数：它跟的是"页面实际出帧"，所以掉帧能直接看出来（不是估算值）。
  var fpsRaf = 0, fpsN = 0, fpsT = 0;
  function applyFps(on) {
    try {
      var box = document.getElementById('fps-box');
      if (!on) {
        if (fpsRaf) { cancelAnimationFrame(fpsRaf); fpsRaf = 0; }
        if (box) box.remove();
        return;
      }
      if (!box) { box = document.createElement('div'); box.id = 'fps-box'; box.textContent = '-- FPS'; document.body.appendChild(box); }
      if (fpsRaf) return;
      fpsN = 0; fpsT = performance.now();
      var tick = function () {
        fpsRaf = requestAnimationFrame(tick);
        fpsN++;
        var now = performance.now();
        if (now - fpsT >= 500) {
          var fps = Math.round(fpsN * 1000 / (now - fpsT));
          box.textContent = fps + ' FPS · ' + (1000 / Math.max(1, fps)).toFixed(1) + ' ms';
          fpsN = 0; fpsT = now;
        }
      };
      fpsRaf = requestAnimationFrame(tick);
    } catch (e) {
      try { if (window.NE_showErr) NE_showErr('帧率显示', String(e && e.message || e), '', ''); } catch (x) { }
    }
  }
  window.neApplyFps = applyFps;
  window.neFpsDebug = function () { var b = document.getElementById('fps-box'); return { on: !!fpsRaf, text: b ? b.textContent : null }; };

// ---- 性能：动画总开关 / 分组开关 / 预设与自定义速率 ----
var ANIM_PRESETS = {
  smooth:  { ease: "cubic-bezier(.18,.77,.58,.99)", k: 1.00, name: "平滑" },
  sharp:   { ease: "cubic-bezier(.45,0,.07,1)",     k: 0.70, name: "急促" },
  gentle:  { ease: "cubic-bezier(.25,.46,.45,.94)", k: 1.35, name: "温和" },
  easeout: { ease: "cubic-bezier(.15,.6,.35,1)",    k: 0.85, name: "缓出" }
};
function applyPerfAnim(s) {
  try {
    var on = cfgBool(s, "perf_anim", true);
    var page = cfgBool(s, "perf_anim_page", true);
    var np = cfgBool(s, "perf_anim_np", true);
    var rip = cfgBool(s, "perf_anim_ripple", true);
    var pre = String(cfgGet(s, "perf_anim_ease", "smooth"));
    var isCustom = (pre === "custom");
    var base = ANIM_PRESETS[pre] || ANIM_PRESETS.smooth;
    var k = isCustom ? Math.max(0.3, Math.min(2.5, (Number(cfgGet(s, "perf_anim_speed", 100)) || 100) / 100)) : base.k;
    var ease = isCustom ? String(cfgGet(s, "perf_anim_curve", ANIM_PRESETS.smooth.ease)) : base.ease;
    var h = document.documentElement;
    h.classList.toggle("anim-off", !on);
    h.classList.toggle("no-anim-page", !on || !page);
    h.classList.toggle("no-anim-np", !on || !np);
    h.classList.toggle("no-anim-ripple", !on || !rip);
    h.classList.toggle("anim-tuned", on && (isCustom || pre !== "smooth"));
    h.style.setProperty("--anim-k", String(k));
    h.style.setProperty("--anim-ease", ease);
    h.style.setProperty("--nm-ripple-dur", Math.max(0.3, Math.min(1.0, 0.62 * k)).toFixed(2) + "s");
  } catch (e) { }
}
  var toastTimer = 0, toastOutTimer = 0;
  function toast(t) {
    const el = $('#toast'); if (!el) return;
    el.textContent = T(t);
    el.classList.remove('toast-out');
    el.style.display = 'block';
    void el.offsetWidth;                        // 重排一次，让进场动画在连点时也能重播
    clearTimeout(toastTimer); clearTimeout(toastOutTimer);
    toastTimer = setTimeout(function () {
      el.classList.add('toast-out');            // 退场动画（淡出 + 下沉）
      toastOutTimer = setTimeout(function () { el.style.display = 'none'; el.classList.remove('toast-out'); }, 240);
    }, 2000);
  }
  // 测试入口：控制台/CDP 里调 window.neToast('文本') 就能弹一条，方便自测（不改变任何动画逻辑）
  window.neToast = function (msg) { toast(msg || '测试提示'); return 'shown'; };
  function loading() { view.innerHTML = spinHTML(''); }

  function play(ns) { NE.post({ type:'play', song: ns }); setPlayer(ns); }
  function setPlaying(on) {
    var p = $('#player'); if(p) p.classList.toggle('playing', !!on);
    var pb = $('#pb-play'); if(pb) pb.innerHTML = on ? SVG.pause : SVG.play;
    npSetPlaying(on);   // 歌词页的播放/暂停按钮同步
    plugEmit(on ? 'play' : 'pause', { playing: !!on });
  }
  // 「播放全部 + 下载全部」按钮组：下载全部需再点一次确认，避免误触批量下载
  // ---- 音质切换（dock 与歌词页共用一套逻辑）----
  var QUAL_LABELS = { standard: "标准", higher: "较高", high: "较高", exhigh: "极高", lossless: "无损", hires: "Hi-Res" };
  var QUAL_ORDER = ["standard", "exhigh", "lossless"];
  var qualCur = "exhigh";
  function qualSvg(v) {
    var t = QUAL_LABELS[v] || "标准";
    var w = t.length > 2 ? 42 : 27;
    return '<svg viewBox="0 0 ' + w + ' 18" width="' + w + '" height="18" aria-hidden="true">' +
      '<rect x="1" y="1" width="' + (w - 2) + '" height="16" rx="4.5" fill="none" stroke="currentColor" stroke-width="1.4" opacity=".85"/>' +
      '<text x="' + (w / 2) + '" y="13" text-anchor="middle" font-size="11" fill="currentColor">' + esc(t) + '</text></svg>';
  }
  function qualPaint() {
    var svg = qualSvg(qualCur);
    ["pl-qual", "np-qual"].forEach(function (id) { var b = document.getElementById(id); if (b) { b.innerHTML = svg; b.title = "音质：" + (QUAL_LABELS[qualCur] || qualCur); } });
  }
  function qualOpen(anchor) {
    var m = document.getElementById("qual-menu"); if (!m) return;
    m.innerHTML = "";
    QUAL_ORDER.forEach(function (v) {
      var it = el("div", "qual-item" + (v === qualCur ? " sel" : ""), "<span>" + esc(QUAL_LABELS[v] || v) + "</span>");
      it.onclick = function (e) {
        e.stopPropagation();
        NE.setSetting("quality", v);
        qualCur = v; qualPaint(); qualClose();
        toast("音质已切换：" + (QUAL_LABELS[v] || v) + "（下一首生效）");
      };
      m.appendChild(it);
    });
    m.classList.add("show");
    var r = anchor.getBoundingClientRect();
    var mw = m.offsetWidth, mh = m.offsetHeight;
    var left = Math.min(Math.max(8, r.left + r.width / 2 - mw / 2), Math.max(8, window.innerWidth - mw - 8));
    var top = r.top - mh - 10;
    if (top < 8) top = Math.min(r.bottom + 10, window.innerHeight - mh - 8);
    m.style.left = Math.round(left) + "px";
    m.style.top = Math.round(top) + "px";
  }
  function qualBind() {
    ["pl-qual", "np-qual"].forEach(function (id) {
      var b = document.getElementById(id); if (!b || b._qb) return;
      b._qb = 1;
      b.onclick = function (e) {
        e.stopPropagation();
        var m = document.getElementById("qual-menu");
        if (m && m.classList.contains("show")) { qualClose(); return; }
        qualOpen(b);
      };
    });
    qualPaint();
  }
  document.addEventListener("click", function () { qualClose(); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") qualClose(); });
  window.addEventListener("resize", function () { qualClose(); });

  // ---- 设置项的中文名（内部键名 → 显示名）----
  var ZH_NAMES = {
    scheme: {
      "dark-blue": "深蓝", "dark-gray": "深灰", "dark-green": "深绿", "dark-orange": "深橙",
      "dark-purple": "深紫", "dark-red": "深红", "dark-pink": "深粉", "dark-rose-pine": "暗夜玫瑰松",
      "light-blue": "浅蓝", "light-gray": "浅灰", "light-green": "浅绿", "light-orange": "浅橙",
      "light-purple": "浅紫", "light-red": "浅红", "light-pink": "浅粉", "light-rose-pine": "浅色玫瑰松",
      "tokyo-night": "东京夜", "one-dark-blue": "One Dark 蓝", "one-dark-green": "One Dark 绿",
      "one-dark-cyan": "One Dark 青", "one-dark-red": "One Dark 红", "one-dark-pink": "One Dark 粉",
      "one-dark-yellow": "One Dark 黄", "one-dark-purple": "One Dark 紫",
      "osu-pink": "osu! 粉", "osu-purple": "osu! 紫", "osu-blue": "osu! 蓝", "osu-green": "osu! 绿",
      "osu-orange": "osu! 橙", "osu-yellow": "osu! 黄",
      "cyberpunk": "赛博朋克", "matrix": "黑客帝国", "dracula-mint": "德古拉薄荷", "cerulean": "天青",
      "discord": "Discord", "wechat": "微信", "tim": "TIM", "pure-black": "纯黑",
      "netease-default": "网易云默认", "dynamic-auto": "跟随封面（自动）"
    },
    language: { "zh_cn": "简体中文", "en_US": "English" },
    quality: { "standard": "标准", "higher": "较高", "high": "较高", "exhigh": "极高", "lossless": "无损", "hires": "Hi-Res" },
    playMode: { "order": "顺序播放", "list": "列表循环", "single": "单曲循环", "random": "随机播放" }
  };
  function zhOpt(key, v) { return (ZH_NAMES[key] && ZH_NAMES[key][v]) || v; }
  function zhOpts(key, arr) { return (arr || []).map(function (v) { return { v: v, t: zhOpt(key, v) }; }); }

  // ---- 自定义强调色（配色方案选「自定义」时叠加在主题变量之上）----
  function hexToRgbStr(h) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(h || "").trim());
    if (!m) return null;
    var v = m[1];
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }
  function applyAccentOverrides() {
    try {
      var sch = String((appSettings && appSettings.scheme) || "");
    var onCustom = sch === "custom";
    var onDynamic = sch === "dynamic-auto";
    var on = onCustom || (onDynamic && !!dynamicAccent);
      var st = document.documentElement.style;
      var keys = ["--md-accent-color", "--md-accent-color-rgb", "--md-accent-color-secondary", "--md-accent-color-secondary-rgb",
                  "--md-accent-color-bg", "--md-accent-color-bg-rgb", "--md-accent-color-bg-darken", "--md-accent-color-bg-darken-rgb"];
      if (!on) {
        // 关键：不能 removeProperty —— 那会把主题刚写入的变量一起删掉，导致所有配色失效
        String(window._themeVars || "").split(";").forEach(function (pair) {
          var i = pair.indexOf(":"); if (i <= 0) return;
          var n = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
          if (n && v) st.setProperty(n, v);
        });
        return;
      }
      var hex = onCustom ? String((appSettings && appSettings.custom_accent) || "#b5b9d6") : dynamicAccent;
      var rgb = hexToRgbStr(hex); if (!rgb) return;
      st.setProperty("--md-accent-color", hex);
      st.setProperty("--md-accent-color-rgb", rgb.join(","));
      st.setProperty("--md-accent-color-secondary", hex);
      st.setProperty("--md-accent-color-secondary-rgb", rgb.join(","));
      st.setProperty("--md-accent-color-bg", shade(rgb, 0.20));
      st.setProperty("--md-accent-color-bg-rgb", rgb.map(function (n) { return Math.round(n * 0.20); }).join(","));
      st.setProperty("--md-accent-color-bg-darken", shade(rgb, 0.13));
      st.setProperty("--md-accent-color-bg-darken-rgb", rgb.map(function (n) { return Math.round(n * 0.13); }).join(","));
    } catch (e) { }
  }
  // ---- 「跟随封面（自动）」：从当前封面采样主色，推导整套强调色 ----
  var coverColorCache = {};
  var dynamicAccent = null;
  function pickCoverColor(pic) {
    if (!pic) return;
    var url = pic.replace(/^d+^/, "");
    var key = url.split("?")[0];
    if (coverColorCache[key]) { dynamicAccent = coverColorCache[key]; applyAccentOverrides(); return; }
    var img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = function () {
      try {
        var n = 24, cv = document.createElement("canvas"); cv.width = n; cv.height = n;
        var g2 = cv.getContext("2d");
        g2.drawImage(img, 0, 0, n, n);
        var d = g2.getImageData(0, 0, n, n).data;
        var R = 0, G = 0, B = 0, W = 0;
        for (var i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 200) continue;
          var r = d[i], gg = d[i + 1], b = d[i + 2];
          var lum = r * .299 + gg * .587 + b * .114;
          if (lum < 26 || lum > 238) continue;                 // 丢开纯黑纯白（通常是边框/文字）
          var mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
          var sat = mx === 0 ? 0 : (mx - mn) / mx;
          var w = .3 + sat * sat * 2.2 + (1 - Math.abs(lum - 128) / 128) * .4;
          R += r * w; G += gg * w; B += b * w; W += w;
        }
        if (!W) { R = d[0]; G = d[1]; B = d[2]; W = 1; }
        dynamicAccent = boostColor(R / W, G / W, B / W);
        coverColorCache[key] = dynamicAccent;
        applyAccentOverrides();
      } catch (e) { }
    };
    img.onerror = function () { };
    img.src = url + (url.indexOf("?") >= 0 ? "&" : "?") + "param=48y48";
  }
  function allBtns(songs, extra) {
    var wrap = el("div", "action-row");
    var b1 = el("button", "action-btn", "播放全部");
    b1.onclick = function () { addQueue(songs.map(normSong), 0); };
    var b2 = el("button", "action-btn ghost", "下载全部");
    var armed = false, timer = null;
    b2.onclick = function () {
      var list = songs.map(normSong).filter(function (s) { return s && s.Id; });
      if (!list.length) { toast("没有可下载的歌曲"); return; }
      if (!armed) {
        armed = true; b2.classList.add("armed");
        b2.textContent = "确认下载 " + list.length + " 首？";
        clearTimeout(timer);
        timer = setTimeout(function () { armed = false; b2.classList.remove("armed"); b2.textContent = "下载全部"; }, 4000);
        return;
      }
      clearTimeout(timer); armed = false; b2.classList.remove("armed"); b2.textContent = "下载全部";
      list.forEach(function (s, i) { setTimeout(function () { NE.post({ type: "download", song: s }); }, i * 40); });
      toast("已加入下载队列：" + list.length + " 首");
    };
    wrap.appendChild(b1); wrap.appendChild(b2);
    if (extra) wrap.appendChild(extra);   // 额外按钮（如每日推荐刷新）靠右放同一行
    return wrap;
  }
  /** 每日推荐刷新按钮：清缓存 + 强制重取，转圈由 .busy 控制。 */
  function refreshBtn(reload) {
    var rb = el('button','icon-btn'); rb.innerHTML = SVG.refresh || '⟳'; rb.title = '刷新每日推荐';
    rb.onclick = function () {
      if (rb.classList.contains('busy')) return;
      rb.classList.add('busy');
      try { NE.post({ type: 'cache_remove', key: 'recommend' }); } catch (e) { }
      toast('正在刷新每日推荐…');
      setTimeout(reload, 250);
    };
    return rb;
  }
  // 只更新歌名/歌手/封面（恢复播放列表时用，不改播放状态）
  function showSongMeta(ns) {
    if(!ns) return;
    try { mqStop(document.querySelector('.pl-meta')); } catch (eM3) { }   // 换歌前先还原走马灯，免得残留旧内容
    $('#pl-title').textContent = ns.Title;
    $('#pl-artist').textContent = ns.Artist;
    var c = $('#pl-cover'), wrap = $('#pl-cover-wrap');
    if(ns.Pic){ c.src = ns.Pic.replace(/\^\d+\^/,'') + '?param=200y200'; if(wrap) wrap.classList.add('has-cover'); try { if (String((appSettings && appSettings.scheme) || '') === 'dynamic-auto') pickCoverColor(ns.Pic); } catch (e7) { } }
    else { c.removeAttribute('src'); if(wrap) wrap.classList.remove('has-cover'); }
    kickLikes();          // 切歌后同步爱心状态（首次会自动拉一次「我喜欢的音乐」）
  }
  function setPlayer(ns) { if(!ns) return; scrobSwitchTo(ns); showSongMeta(ns); setPlaying(true); pop($('#pb-play')); plugEmit('track', ns); }

  var SVG = {
    play:    ico('<path d="M8 5v14l11-7z"/>'),
    pause:   ico('<rect x="7" y="4.5" width="3.6" height="15" rx="1.5"/><rect x="13.4" y="4.5" width="3.6" height="15" rx="1.5"/>'),
    prev:    ico('<polyline points="19 20 9 12 19 4"/><line x1="5" x2="5" y1="19" y2="5"/>'),
    next:    ico('<polyline points="5 4 15 12 5 20"/><line x1="19" x2="19" y1="5" y2="19"/>'),
    // 列表基础图形（用户提供）→ 派生出“添加到列表”和“播放列表”
    list:    ico('<line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/>'),
    add:     ico('<line x1="3" x2="14" y1="6" y2="6"/><line x1="3" x2="14" y1="12" y2="12"/><line x1="3" x2="9" y1="18" y2="18"/><line x1="18" x2="18" y1="13.5" y2="22.5"/><line x1="13.5" x2="22.5" y1="18" y2="18"/>'),
    playlist:ico('<line x1="3" x2="14" y1="6" y2="6"/><line x1="3" x2="14" y1="12" y2="12"/><line x1="3" x2="9" y1="18" y2="18"/><path d="M16.5 14.4l6 3.6-6 3.6z"/>'),
    dl:      ico('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>'),
    star:    ico('<path d="M12 3.6l2.7 5.4 6 .9-4.3 4.2 1 6-5.4-2.8-5.4 2.8 1-6L3.3 9.9l6-.9z"/>'),
    // 喜欢：空心爱心（未喜欢）/ 实心爱心（已喜欢）
    heart:     ico('<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1.1L12 21.2l7.7-7.7 1.1-1.1a5.5 5.5 0 0 0 0-7.8z"/>'),
    heartFill: icoFill('<path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>'),
    playNext:ico('<line x1="3" x2="13" y1="6" y2="6"/><line x1="3" x2="11" y1="12" y2="12"/><line x1="3" x2="11" y1="18" y2="18"/><path d="M15 11l6 4-6 4z"/>'),
    trash:   ico('<polyline points="3 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>'),
    folder:  ico('<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.1a2 2 0 0 1 1.6.8l1 1.4h7.3A2.5 2.5 0 0 1 21 9.7v8.8A2.5 2.5 0 0 1 18.5 21h-13A2.5 2.5 0 0 1 3 18.5z"/>'),
    x:       ico('<line x1="6" x2="18" y1="6" y2="18"/><line x1="18" x2="6" y1="6" y2="18"/>'),
    // 刷新：箭头弯成一个圆圈、箭头指向尾部
    refresh: ico('<path d="M20.5 12a8.5 8.5 0 1 1-2.6-6.1"/><polyline points="20.8 3.4 20.8 7.4 16.8 7.4"/>'),
    // 开源仓库品牌标（simple-icons 官方路径）
    github:  icoFill('<path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>'),
    gitee:   icoFill('<path d="M11.984 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.016 0zm6.09 5.333c.328 0 .593.266.592.593v1.482a.594.594 0 0 1-.593.592H9.777c-.982 0-1.778.796-1.778 1.778v5.63c0 .327.266.592.593.592h5.63c.982 0 1.778-.796 1.778-1.778v-.296a.593.593 0 0 0-.592-.593h-4.15a.592.592 0 0 1-.592-.592v-1.482a.593.593 0 0 1 .593-.592h6.815c.327 0 .593.265.593.592v3.408a4 4 0 0 1-4 4H5.926a.593.593 0 0 1-.593-.593V9.778a4.444 4.444 0 0 1 4.445-4.444h8.296Z"/>'),
    share:   ico('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.6" x2="15.4" y1="10.5" y2="6.5"/><line x1="8.6" x2="15.4" y1="13.5" y2="17.5"/>'),
    volOn:   ico('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.6 8.6a5 5 0 0 1 0 6.8"/><path d="M18.6 5.6a9 9 0 0 1 0 12.8"/>'),
    volMute: ico('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="17" y1="9" x2="23" y2="15"/><line x1="23" y1="9" x2="17" y2="15"/>'),
    // 播放模式四态
    modeOrder:  ico('<line x1="4" x2="19" y1="12" y2="12"/><polyline points="14 6 20 12 14 18"/>'),
    modeList:   ico('<polyline points="17 2 21 6 17 10"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 22 3 18 7 14"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>'),
    modeSingle: ico('<polyline points="17 2 21 6 17 10"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 22 3 18 7 14"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><text x="12" y="16" text-anchor="middle" font-size="9" font-weight="700" fill="currentColor" stroke="none">1</text>'),
    modeRandom: ico('<polyline points="16 3 21 3 21 8"/><line x1="4" x2="21" y1="20" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" x2="21" y1="15" y2="21"/><line x1="4" x2="9" y1="4" y2="9"/>'),
    // 多选：勾
    check:      ico('<polyline points="20 6 9 17 4 12"/>')
  };

  // ================= 歌曲多选 =================
  // 进入方式：① 列表右上角「多选」按钮切状态 ② 任意时刻 Ctrl+左键点行。
  // 多选态下左键点行 = 勾选/取消（不再播放），dock 上方浮出胶囊仓做批量操作。
  var multiOn = false;
  var multiSel = new Set();          // 选中歌曲的 id（字符串）
  var MD_ACTS = [
    { k: 'next',  ic: 'playNext', t: '下一首播放' },
    { k: 'queue', ic: 'add',      t: '添加到播放列表' },
    { k: 'pl',    ic: 'playlist', t: '添加到歌单' },
    { k: 'dl',    ic: 'dl',       t: '下载' },
    { k: 'like',  ic: 'heart',    t: '喜欢' }
  ];
  function multiSongs() {
    var src = (currentList && currentList.length) ? currentList : [];
    var out = [];
    for (var i = 0; i < src.length; i++) {
      var s = src[i];
      if (s && multiSel.has(String(s.Id))) out.push(s);
    }
    return out;
  }
  function syncMulti() {
    try {
      document.body.classList.toggle('multi-open', !!multiOn);
      var host = $('#view') || document;
      host.querySelectorAll('.song-list').forEach(function (l) { l.classList.toggle('multi', !!multiOn); });
      host.querySelectorAll('.song-row').forEach(function (r) {
        r.classList.toggle('sel', !!multiOn && multiSel.has(r.getAttribute('data-sid') || ''));
      });
      host.querySelectorAll('.multi-btn').forEach(function (b) {
        b.classList.toggle('on', !!multiOn);   // 只靠主题色表示多选态，文字始终保持「多选」
        b.title = multiOn ? '退出多选' : '多选（Ctrl+左键也可以）';
      });
      renderMultiDock();
    } catch (e) { }
  }
  function enterMulti() { multiOn = true; syncMulti(); }
  function exitMulti() {
    if (!multiOn && !multiSel.size) return;
    multiOn = false; multiSel.clear(); syncMulti();
  }
  function toggleMulti() { if (multiOn) exitMulti(); else enterMulti(); }

  // 列表右上角的「多选」按钮（每个歌曲列表一份）
  function multiBtn() {
    var b = el('button', 'multi-btn');
    b.innerHTML = SVG.check + '<span class="mb-tx">多选</span>';
    b.title = '多选（Ctrl+左键也可以）';
    b.onclick = function (e) { e.stopPropagation(); toggleMulti(); };
    return b;
  }
  // 列表 + 多选按钮：页面有「播放全部 / 下载全部」那一行时并进同一行靠右，否则退回列表右上角工具条
  function songBlock(songs) {
    var box = el('div', 'list-block');
    var bar = el('div', 'list-bar');
    var btn = multiBtn();
    bar.appendChild(btn);
    box.appendChild(bar);
    var dl = el('div');
    renderSongs(songs, dl);
    box.appendChild(dl);
    // 调用时页面还没挂到 #view 上，等挂载后一帧再把按钮搬进 .action-row（取最后一个，避开切页残影）
    requestAnimationFrame(function () {
      if (!btn.isConnected) return;
      var rows = view.querySelectorAll('.action-row');
      var row = rows.length ? rows[rows.length - 1] : null;
      if (!row) return;
      row.appendChild(btn);
      bar.remove();
    });
    return box;
  }

  function placeMultiDock() {
    var md = $('#multi-dock'), dock = $('#player');
    if (md && dock) md.style.bottom = (dock.offsetHeight + 14 + 10) + 'px';
  }
  // 当前列表是否已经全选（多选计数 == 列表长度）
  function multiAllOn() {
    var n = (currentList && currentList.length) || 0;
    return n > 0 && multiSel.size >= n;
  }
  function renderMultiDock() {
    var md = $('#multi-dock'); if (!md) return;
    if (!multiOn) { md.classList.remove('show'); md.setAttribute('aria-hidden', 'true'); return; }
    var cnt = $('#multi-count');
    if (cnt) cnt.textContent = '已选 ' + multiSongs().length + ' 首';
    var box = $('#multi-btns');
    if (box) {
      // 全选按钮固定在最前；其余动作随后
      var acts = [{ k: 'all', ic: 'check', t: '全选' }].concat(MD_ACTS);
      // 歌单列表里多给一个「移除歌单」
      if (curView === 'playlist' && curViewData && curViewData.id) acts.push({ k: 'rm', ic: 'trash', t: '移除歌单' });
      var key = acts.map(function (a) { return a.k; }).join('|');
      if (box.dataset.key !== key) {
        box.dataset.key = key;
        box.innerHTML = '';
        acts.forEach(function (a, i) {
          if (i) box.appendChild(el('span', 'md-sep', '|'));
          var b = el('button', 'md-btn');
          b.setAttribute('data-k', a.k);
          b.innerHTML = '<span class="md-ic">' + (SVG[a.ic] || '') + '</span><span class="md-tx">' + esc(a.t) + '</span>';
          b.onclick = function (e) { e.stopPropagation(); multiRun(a.k); };
          box.appendChild(b);
        });
      }
      // 全选 / 取消全选：文字随状态切换，动画曲线与时长走软件动画预设
      var allBtn = box.querySelector('[data-k=all]');
      if (allBtn) {
        var on = multiAllOn();
        var tx = allBtn.querySelector('.md-tx');
        var want = on ? '取消全选' : '全选';
        allBtn.classList.toggle('on', on);
        if (tx && tx.textContent !== want) {
          tx.textContent = want;
          allBtn.classList.remove('swap');
          void allBtn.offsetWidth;    // 强制重排，让动画每次切换都重放
          allBtn.classList.add('swap');
        }
      }
    }
    md.classList.add('show');
    md.setAttribute('aria-hidden', 'false');
    placeMultiDock();
  }

  async function multiRun(k) {
    // 全选 / 取消全选：不受「必须有已选」的限制
    if (k === 'all') {
      if (multiAllOn()) multiSel.clear();
      else multiSel = new Set(((currentList && currentList.length) ? currentList : []).map(function (s) { return String(s.Id); }));
      syncMulti();
      return;
    }
    var songs = multiSongs();
    if (!songs.length) { toast('还没有选中歌曲'); return; }
    if (k === 'next') {
      // 宿主每次把歌插到「当前之后」，所以倒序发送才能让最终顺序跟列表一致
      for (var i = songs.length - 1; i >= 0; i--) NE.post({ type: 'playnext', song: songs[i] });
      toast('已加入下一首播放：' + songs.length + ' 首');
      return;
    }
    if (k === 'queue') { NE.post({ type: 'queue_append', songs: songs }); return; }   // 宿主自己会 toast
    if (k === 'dl') {
      songs.forEach(function (s, i) { setTimeout(function () { NE.post({ type: 'download', song: s }); }, i * 40); });
      toast('已加入下载队列：' + songs.length + ' 首');
      return;
    }
    if (k === 'like') {
      var ids = await ensureLikes();
      if (!ids) { toast('请先在「账号」页扫码登录'); go('account'); return; }
      var ok = 0;
      for (var j = 0; j < songs.length; j++) {
        try {
          var r = await likeApi(songs[j].Id, true);
          var code = r && (r.code || (r.data && r.data.code));
          if (code === 200) { ids[String(songs[j].Id)] = 1; ok++; }
        } catch (e) { }
      }
      syncLikeBtn();
      toast('已喜欢 ' + ok + ' 首');
      return;
    }
    if (k === 'pl') { openPickPlaylist(songs); return; }
    if (k === 'rm') { removeFromCurPlaylist(songs); return; }
  }

  // 「添加到歌单」：列出自己创建的歌单，点一个就批量加进去
  async function openPickPlaylist(songs) {
    toast('正在读取歌单…');
    var st = await NE.loginStatus().catch(function () { return {}; });
    var uid = (st && st.data && st.data.profile && st.data.profile.userId) || (st && st.profile && st.profile.userId) || 0;
    if (!uid) { toast('请先在「账号」页扫码登录'); return; }
    var r = await NE.userPlaylist(uid, 200).catch(function () { return {}; });
    var mine = ((r && r.playlist) || []).filter(function (p) { return p && p.userId === uid; });
    if (!mine.length) { toast('没有可添加的歌单'); return; }
    var mask = el('div', 'modal-mask show');
    mask.innerHTML = '<div class="modal-card pick-card" role="dialog" aria-modal="true">'
      + '<div class="modal-head"><span class="modal-dot"></span><h3>添加到歌单</h3></div>'
      + '<div class="modal-body"><p class="pick-hint">已选 ' + songs.length + ' 首，点歌单即刻加入</p><div class="pick-list"></div></div>'
      + '<div class="modal-foot"><button class="action-btn ghost" data-x="cancel">取消</button></div></div>';
    var listEl = mask.querySelector('.pick-list');
    mine.forEach(function (p) {
      var it = el('button', 'pick-item');
      it.innerHTML = '<span class="pick-name">' + esc(p.name || '') + '</span><span class="pick-num">' + (p.trackCount || 0) + ' 首</span>';
      it.onclick = function () { addToPlaylist(p, songs, mask); };
      listEl.appendChild(it);
    });
    mask.querySelector('[data-x=cancel]').onclick = function () { mask.remove(); };
    mask.onclick = function (e) { if (e.target === mask) mask.remove(); };
    document.body.appendChild(mask);
  }
  async function addToPlaylist(p, songs, mask) {
    try {
      var tracks = songs.map(function (s) { return s.Id; }).join(',');
      var res = await NE.api('playlist/manipulate/tracks', { op: 'add', pid: p.id, tracks: tracks }, true);
      var code = res && (res.code || (res.data && res.data.code));
      if (code !== 200) throw new Error((res && (res.message || res.msg)) || ('code ' + code));
      toast('已添加到歌单《' + (p.name || '') + '》：' + songs.length + ' 首');
      if (mask) mask.remove();
      if (curView === 'playlist' && curViewData && curViewData.id === p.id) go('playlist', curViewData);
    } catch (e) { toast('添加失败: ' + (e && e.message ? e.message : e)); }
  }

  // 歌单列表里的「移除歌单」：批量从当前歌单删掉（「我喜欢的音乐」退化成取消喜欢）
  function removeFromCurPlaylist(songs) {
    var pid = curViewData && curViewData.id;
    if (!pid) { toast('当前页面不是歌单'); return; }
    var ids = songs.map(function (s) { return s.Id; });
    confirmDialog('移除歌曲', '确定把选中的 ' + ids.length + ' 首从当前歌单移除吗？', '移除', async function () {
      try {
        var res = await NE.api('playlist/manipulate/tracks', { op: 'del', pid: pid, tracks: ids.join(',') }, true);
        var code = res && (res.code || (res.data && res.data.code));
        if (code !== 200) throw new Error((res && (res.message || res.msg)) || ('code ' + code));
        finishRemove(ids);
        toast('已从歌单移除 ' + ids.length + ' 首');
      } catch (e) {
        // 「我喜欢的音乐」这类歌单不认 manipulate，退化成逐首取消喜欢
        try {
          for (var i = 0; i < ids.length; i++) await likeApi(ids[i], false);
          finishRemove(ids);
          toast('已从「我喜欢的音乐」移除 ' + ids.length + ' 首');
        } catch (e2) { toast('移除失败: ' + (e2 && e2.message ? e2.message : e2)); }
      }
    });
  }
  function finishRemove(ids) {
    var set = new Set(ids.map(String));
    currentList = (currentList || []).filter(function (s) { return !set.has(String(s.Id)); });
    for (var i = 0; i < ids.length; i++) multiSel.delete(String(ids[i]));
    var host = document.querySelector('.list-block');
    if (host) { var fresh = songBlock(currentList); host.parentNode.replaceChild(fresh, host); }
    syncMulti();
  }

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && multiOn) exitMulti(); });
  window.addEventListener('resize', function () { if (multiOn) placeMultiDock(); });

  // ================= 框选多选（左键拖拽） =================
  // 在列表页按住左键拖出一个主题色方框：框到的行选中，移出框的取消选中；
  // 位移小于阈值时不算框选，交给原来的点击逻辑（播放 / 多选勾选）。
  var SEL_DRAG_MIN = 5;
  var selDrag = null;              // { x0,y0,x,y,moved,base }
  var selBoxEl = null;
  var suppressClickUntil = 0;      // 框选结束后短暂屏蔽行的 click，避免误播放
  function selRect() {
    return {
      left: Math.min(selDrag.x0, selDrag.x), top: Math.min(selDrag.y0, selDrag.y),
      right: Math.max(selDrag.x0, selDrag.x), bottom: Math.max(selDrag.y0, selDrag.y)
    };
  }
  function selBoxShow(rect) {
    if (!selBoxEl) { selBoxEl = el('div', 'sel-box'); document.body.appendChild(selBoxEl); }
    selBoxEl.style.left = rect.left + 'px';
    selBoxEl.style.top = rect.top + 'px';
    selBoxEl.style.width = (rect.right - rect.left) + 'px';
    selBoxEl.style.height = (rect.bottom - rect.top) + 'px';
    selBoxEl.classList.add('on');
  }
  function selBoxHide() {
    if (selBoxEl) { selBoxEl.classList.remove('on'); selBoxEl.style.width = '0px'; selBoxEl.style.height = '0px'; }
  }
  function selHits(rect) {
    var rows = view.querySelectorAll('.song-row');
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var sid = rows[i].getAttribute('data-sid');
      if (!sid) continue;
      var b = rows[i].getBoundingClientRect();
      if (b.width === 0 && b.height === 0) continue;
      if (b.left < rect.right && b.right > rect.left && b.top < rect.bottom && b.bottom > rect.top) out.push(sid);
    }
    return out;
  }
  function selMove(e) {
    if (!selDrag) return;
    selDrag.x = e.clientX; selDrag.y = e.clientY;
    if (!selDrag.moved) {
      if (Math.abs(selDrag.x - selDrag.x0) < SEL_DRAG_MIN && Math.abs(selDrag.y - selDrag.y0) < SEL_DRAG_MIN) return;
      selDrag.moved = true;
      document.body.classList.add('seling');
    }
    var rect = selRect();
    selBoxShow(rect);
    var hits = selHits(rect);
    var next = new Set(selDrag.base);
    for (var i = 0; i < hits.length; i++) next.add(hits[i]);
    if (hits.length && !multiOn) multiOn = true;
    multiSel = next;
    syncMulti();
  }
  function selEnd() {
    document.removeEventListener('mousemove', selMove, true);
    document.removeEventListener('mouseup', selEnd, true);
    if (!selDrag) return;
    var moved = selDrag.moved;
    selDrag = null;
    selBoxHide();
    document.body.classList.remove('seling');
    if (moved) {
      suppressClickUntil = Date.now() + 400;
      if (!multiSel.size && multiOn) exitMulti();   // 框了个空，退回非多选态
    }
  }
  function selBegin(e) {
    if (e.button !== 0 || e.ctrlKey) return;
    var t = e.target;
    if (t && t.closest && t.closest('button, input, textarea, select, a, label, .md-btn, .multi-btn, .vol-pop, .modal-mask, .np')) return;
    if (!view.querySelector('.song-row')) return;
    selDrag = { x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, moved: false, base: new Set(multiSel) };
    document.addEventListener('mousemove', selMove, true);
    document.addEventListener('mouseup', selEnd, true);
  }
  document.addEventListener('mousedown', function (e) {
    if (!view || !view.contains(e.target)) return;
    selBegin(e);
  });
  // 框选结束后吞掉紧随的 click（捕获阶段拦，避免行点击触发播放/勾选）
  document.addEventListener('click', function (e) {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  function songRow(ns, i) {
    const r = el('div','song-row');
    try { r.setAttribute('data-sid', String(ns.Id || '')); } catch (eSid) { }   // 离线置灰要按 id 判断
    if (multiOn && multiSel.has(String(ns.Id || ''))) r.classList.add('sel');    // 多选态：重建出来的行也要带选中态
    var blocked = function () {
      if (!isOffline()) return false;
      if (audioCached.has(String(ns.Id))) return false;
      toast('无网络无法播放：' + ns.Title);
      return true;
    };
    r.innerHTML = '<div class="sr-idx">'+String(i+1).padStart(2,'0')+'</div>'+
      '<img class="sr-cover" loading="lazy" decoding="async"'+imgSrc(ns.Pic,'?param=48y48')+'>'+
      '<div class="sr-title">'+esc(ns.Title)+'</div><div class="sr-artist">'+esc(ns.Artist)+'</div>'+
      '<div class="sr-album">'+esc(ns.Album)+'</div><div class="sr-dur">'+fmt(ns.Duration)+'</div>'+
      '<button class="row-btn primary" data-do="play" title="播放">'+SVG.play+'</button>'+
      '<button class="row-btn" data-do="add" title="添加到播放列表">'+SVG.add+'</button>'+
      '<button class="row-btn" data-do="dl" title="下载">'+SVG.dl+'</button>';
    r.querySelector('[data-do=play]').onclick = e => { e.stopPropagation(); if (!blocked()) play(ns); };
    r.querySelector('[data-do=add]').onclick = e => { e.stopPropagation(); addPlaylist(ns); };
    r.querySelector('[data-do=dl]').onclick = e => { e.stopPropagation(); NE.post({type:'download', song:ns}); };
    r.onclick = function (e) {
      if (Date.now() < suppressClickUntil) { if (e) { e.preventDefault(); e.stopPropagation(); } return; }   // 框选刚结束
      // 多选态（或 Ctrl+左键）下左键只用来勾选，不再直接播放
      if (multiOn || (e && e.ctrlKey)) {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        multiOn = true;
        var sid = String(ns.Id || '');
        if (multiSel.has(sid)) multiSel.delete(sid); else multiSel.add(sid);
        syncMulti();
        return;
      }
      if (!blocked()) play(ns);
    };
    return r;
  }
  function addPlaylist(ns) { NE.post({ type:'queue_add', song: ns }); toast('已添加到播放列表: ' + ns.Title); }
  // 播放全部：把整个列表作为播放队列，并从第 start 首开始
  // 播放全部：把列表【追加】到现有播放队列后面（不替换），并从新加入的第一首开始播放
  function addQueue(list, start) {
    if (!list || !list.length) return;
    var add = list.map(normSong).filter(function (s) { return s && s.Id; });
    if (!add.length) return;
    var base = (queue && queue.length) ? queue.slice() : [];
    var merged = base.concat(add);
    NE.post({ type: 'play_list', songs: merged, index: base.length });
    toast('已添加到播放列表 +' + add.length + ' 首（共 ' + merged.length + ' 首）');
  }
  function playlistCard(p, mine) {
    const c = el('div','pl-card');
    c.innerHTML = '<img loading="lazy"'+imgSrc(p.coverImgUrl||p.picUrl,'?param=200y200')+'><div class="plc-name">'+esc(p.name||'')+'</div><div class="plc-count">'+(p.trackCount||'')+' 首</div>';
    c.onclick = () => go('playlist', { id:p.id, name:p.name });
    c.oncontextmenu = function (e) { e.preventDefault(); e.stopPropagation(); showPlCardMenu(e.clientX, e.clientY, p, !!mine); };
    return c;
  }

  // ---- 歌单卡片右键菜单：分享歌单 / 添加至播放列表 / 删除歌单（只有自己的歌单才给删）----
  var PLCARD_MENU = [
    { a: 'share', ic: 'share', t: '分享歌单' },
    { a: 'add',   ic: 'add',   t: '添加至播放列表' },
    { a: 'del',   ic: 'trash', t: '删除歌单' }
  ];
  var plCardTarget = null;
  function ensurePlCardMenu() {
    var m = $('#plcard-ctx'); if (!m || m.dataset.ready) return m;
    m.innerHTML = '';
    PLCARD_MENU.forEach(function (it) {
      var d = el('div', 'ctx-item');
      d.setAttribute('data-a', it.a);
      d.innerHTML = '<span class="ctx-ic">' + SVG[it.ic] + '</span><span>' + it.t + '</span>';
      d.onclick = function (e) { e.stopPropagation(); var p = plCardTarget, a = it.a; hidePlCardMenu(); if (p) onPlCardAction(a, p); };
      m.appendChild(d);
    });
    m.dataset.ready = '1';
    return m;
  }
  function showPlCardMenu(x, y, p, mine) {
    hideAllCtxMenus();
    var m = ensurePlCardMenu(); if (!m) return;
    Array.prototype.forEach.call(m.children, function (c) {
      var isDel = c.getAttribute('data-a') === 'del';
      c.style.display = (isDel && !mine) ? 'none' : '';     // 别人的歌单不给「删除」
    });
    plCardTarget = p;
    m.style.display = 'block';
    m.style.left = Math.min(x, window.innerWidth - 190) + 'px';
    m.style.top = Math.min(y, window.innerHeight - 160) + 'px';
  }
  function hidePlCardMenu() { var m = $('#plcard-ctx'); if (m) m.style.display = 'none'; }
  async function onPlCardAction(a, p) {
    if (a === 'share') {
      NE.post({ type: 'copy_text', text: '分享歌单《' + (p.name || '') + '》：https://music.163.com/#/playlist?id=' + p.id + ' (@网易云音乐)' });
      return;
    }
    if (a === 'add') {
      toast('正在读取歌单…');
      try {
        var r = await NE.playlistTracks(p.id, 1000, 0);
        var songs = ((r && r.songs) || []).map(normSong).filter(function (s) { return s && s.Id; });
        if (!songs.length) { toast('这个歌单是空的'); return; }
        NE.post({ type: 'queue_append', songs: songs });
        setTimeout(function () { NE.post({ type: 'queue_get' }); }, 500);   // 让本地的播放列表跟着刷新
      } catch (e) { toast('读取歌单失败: ' + (e && e.message ? e.message : e)); }
      return;
    }
    if (a === 'del') {
      confirmDialog('删除歌单', '确定删除歌单《' + (p.name || '') + '》吗？会在网易云上真正删除，无法恢复。', '删除', async function () {
        try {
          var r2 = await deletePlaylistApi(p.id);
          var code = r2 && (r2.code || (r2.data && r2.data.code));
          if (code !== 200) throw new Error((r2 && (r2.message || r2.msg)) || ('code ' + code));
          toast('歌单已删除');
          if (curView === 'liked') go('liked');
        } catch (e) { toast('删除失败: ' + (e && e.message ? e.message : e)); }
      });
    }
  }
  document.addEventListener('click', hidePlCardMenu);
  document.addEventListener('contextmenu', function (e) {
    if (!(e.target.closest && e.target.closest('.pl-card'))) hidePlCardMenu();
  });
  // 通用确认弹窗（复用公告弹窗的样式）
  function confirmDialog(title, message, okText, onOk) {
    var mask = el('div', 'modal-mask show');
    mask.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true">'
      + '<div class="modal-head"><span class="modal-dot"></span><h3>' + esc(title) + '</h3></div>'
      + '<div class="modal-body"><p>' + esc(message) + '</p></div>'
      + '<div class="modal-foot"><button class="action-btn ghost" data-x="cancel">' + T('取消') + '</button>'
      + '<button class="action-btn danger" data-x="ok">' + esc(okText || T('确定')) + '</button></div></div>';
    document.body.appendChild(mask);
    function close() { try { document.body.removeChild(mask); } catch (e) { } }
    mask.querySelector('[data-x=cancel]').onclick = close;
    mask.querySelector('[data-x=ok]').onclick = function () { close(); try { if (onOk) onOk(); } catch (e) { } };
    mask.onclick = function (e) { if (e.target === mask) close(); };
    return mask;
  }
  // 长列表渲染：
  //   · 短列表（<= LIST_VIRT_MIN 条）：先渲 LIST_CHUNK 条，底部哨兵进视口再追加一批
  //   · 长列表：走虚拟列表 —— DOM 里只保留「视口 + 上下缓冲」那一段行，其余用上下占位块撑出滚动高度。
  //     以前整页铺满（400 首 ≈ 1.2 万节点）时，每进出一次页面渲染进程就涨 ~10MB 且不回收；
  //     虚拟列表后 DOM 恒定在 ~120 行内，300+ 的歌单反复进出、滑到底也不再累积。
  var LIST_CHUNK = 50;
  var LIST_VIRT_MIN = 120, VIRT_BUFFER = 55;
  var virtStop = null;                                  // 上一份虚拟列表的清理函数（换页时要摘掉监听）
  function renderSongs(arr, container) {
    currentList = arr.map(normSong);
    if (virtStop) { try { virtStop(); } catch (eV) { } virtStop = null; }
    container.innerHTML = '';
    container.classList.add('song-list');
    if (currentList.length > LIST_VIRT_MIN) { renderSongsVirt(container); return currentList; }
    var sentinel = el('div', 'list-more');
    container.appendChild(sentinel);
    var shown = 0, io = null;
    function more() {
      var end = Math.min(shown + LIST_CHUNK, currentList.length);
      for (var i = shown; i < end; i++) container.insertBefore(songRow(currentList[i], i), sentinel);
      shown = end;
      try { markOfflineRows(); } catch (eMO) { }   // 新渲染出来的行也要按离线状态置灰
      if (shown >= currentList.length) {
        if (io) { try { io.disconnect(); } catch (e) { } io = null; }
        try { sentinel.parentNode.removeChild(sentinel); } catch (e2) { }
      }
    }
    more();
    if (shown < currentList.length) {
      if (window.IntersectionObserver) {
        io = new IntersectionObserver(function (es) {
          for (var k = 0; k < es.length; k++) if (es[k].isIntersecting) { more(); break; }
        }, { rootMargin: '800px 0px' });
        try { io.observe(sentinel); } catch (e3) { }
      } else {
        while (shown < currentList.length) more();      // 老引擎不支持就直接全渲
      }
    }
    return currentList;
  }
  // 虚拟列表：按滚动位置只铺出可见区 + 上下 VIRT_BUFFER 行，其余用占位块撑高
  function renderSongsVirt(container) {
    var list = currentList;                        // 捕获本次列表：paint 是异步的，currentList 可能已被别的页面换掉
    var n = list.length;
    var topPad = el('div', 'list-pad'), botPad = el('div', 'list-pad'), win = el('div', 'list-win');
    container.appendChild(topPad); container.appendChild(win); container.appendChild(botPad);
    var rowH = 0, winA = -1, winB = -1, raf = 0, dead = false;
    function listTop() {
      var vr = view.getBoundingClientRect();
      return container.getBoundingClientRect().top - vr.top + view.scrollTop;
    }
    function paint() {
      raf = 0;
      if (dead || !win.isConnected) { dead = true; return; }
      if (!rowH) {                                     // 先量一行的高度（行高固定，量一次就够）
        var probe = songRow(list[0] || {}, 0);
        win.appendChild(probe);
        // 兜底值必须等于 .song-row 的真实高度：38(封面)+8*2(padding)+1(border)=55，
        // 与 main.css 里 contain-intrinsic-size 的 38px 内容盒配套（52 是旧行高的遗留值，
        // 一旦量不到真实高度就会按 52 撑占位，整窗漂移十几行）
        rowH = probe.offsetHeight || 55;
        win.innerHTML = '';
      }
      if (!rowH) return;
      var rel = Math.max(0, view.scrollTop - listTop());
      var start = Math.floor(rel / rowH);
      var visible = Math.ceil((view.clientHeight || 600) / rowH) + 2;
      var a = Math.max(0, start - VIRT_BUFFER);
      var b = Math.min(n, start + visible + VIRT_BUFFER);
      if (a === winA && b === winB) return;
      winA = a; winB = b;
      var frag = document.createDocumentFragment();
      for (var i = a; i < b; i++) { var sx = list[i]; if (!sx) continue; frag.appendChild(songRow(sx, i)); }
      win.textContent = '';
      win.appendChild(frag);
      topPad.style.height = (a * rowH) + 'px';
      botPad.style.height = Math.max(0, (n - b) * rowH) + 'px';
      try { markOfflineRows(); } catch (eM) { }
    }
    function onScroll() { if (!raf && !dead) raf = requestAnimationFrame(paint); }
    try { view.addEventListener('scroll', onScroll, { passive: true }); } catch (e1) { }
    try { window.addEventListener('resize', onScroll); } catch (e2) { }
    virtStop = function () {
      dead = true;
      if (raf) { try { cancelAnimationFrame(raf); } catch (e3) { } raf = 0; }
      try { view.removeEventListener('scroll', onScroll); } catch (e4) { }
      try { window.removeEventListener('resize', onScroll); } catch (e5) { }
    };
    raf = requestAnimationFrame(paint);
  }

  // ---- 长名称走马灯：鼠标悬停到某一行时，把放不下的歌名/歌手/专辑滚动显示完整 ----
  //   · 只有真的溢出（scrollWidth > clientWidth）才动手，短名字保持静止
  //   · 单向循环：把内容复制一份拼成 track，动画走 -50% 正好是一份的宽度 → 无缝
  //   · 系统开了「减少动态效果」就直接不滚（保持省略号）
  var MQ_GAP = 48;                                   // 两份之间留出的间隔(px)
  function mqEnabled() {
    try { if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false; } catch (e) { }
    return cfgBool(appSettings, 'ui_marquee', true);
  }
  function mqSpeed() {
    var v = Number(cfgGet(appSettings, 'ui_marquee_speed', 40));
    if (!(v >= 10)) v = 40;
    return Math.max(10, Math.min(200, v));
  }
  function mqStart(row) {
    if (!row || row.dataset.mqOn === '1' || !mqEnabled()) return;
    row.dataset.mqOn = '1';
    var speed = mqSpeed();
    Array.prototype.forEach.call(mqCells(row), function (c) {
      if (c.querySelector('.mq-track')) return;
      var txt = c.textContent || '';
      c.dataset.mqText = txt;
      var tw = txt ? mqTextWidth(c, txt) : 0;
      var cw = c.getBoundingClientRect().width;                    // 精确宽度（clientWidth 会被取整）
      if (!txt || tw <= cw + 0.1) return;                          // 放得下就不滚
      var w = tw;                                                  // 单份文字的宽度
      var track = document.createElement('span');
      track.className = 'mq-track';
      for (var k = 0; k < 2; k++) {
        var one = document.createElement('span');
        one.className = 'mq-one';
        one.textContent = txt;
        one.style.paddingRight = MQ_GAP + 'px';
        if (k === 1) one.setAttribute('aria-hidden', 'true');      // 复制的那份不给读屏念
        track.appendChild(one);
      }
      c.textContent = '';
      c.appendChild(track);
      c.classList.add('sr-mq');
      track.style.animationDuration = Math.max(1.2, (w + MQ_GAP) / speed).toFixed(2) + 's';
    });
  }
  view.addEventListener('mouseover', function (e) {
    var row = e.target.closest && e.target.closest('.song-row');
    if (row) mqStart(row);
  });
  view.addEventListener('mouseout', function (e) {
    var row = e.target.closest && e.target.closest('.song-row');
    if (row && !(e.relatedTarget && row.contains(e.relatedTarget))) mqStop(row);
  });
  // dock 底部信息区（歌名/歌手）同样悬停走马灯
  (function initDockMarquee() {
    var dock = $('#player'); if (!dock) return;
    dock.addEventListener('mouseover', function (e) {
      var box = e.target.closest && e.target.closest('.pl-meta');
      if (box) mqStart(box);
    });
    dock.addEventListener('mouseout', function (e) {
      var box = e.target.closest && e.target.closest('.pl-meta');
      if (box && !(e.relatedTarget && box.contains(e.relatedTarget))) mqStop(box);
    });
  })();

  // 选项卡切换动画：新内容渲染完后播一次入场（从屏幕下方滑入 + 淡入）
  function animateView() {
    var el = view.firstElementChild; if (!el) return;
    el.classList.remove('view-in'); void el.offsetWidth; el.classList.add('view-in');
    applyI18n(view); applyI18n($('#topbar'));   // 页面渲染完顺手把中文换掉（en 模式）
  }
  // 选项卡切换：旧页面不再瞬间消失。渲染是 view.innerHTML='' + appendChild，旧节点会被丢掉，
  // 这里用 MutationObserver 把它接住做成一层次残影（.view-ghost），等新页面挂上来时两层同时播：
  // 新页面从屏幕下方滑入并淡入、旧页面向上滑出屏幕并淡出（各约 0.125s，见 effects.css）。
  var viewGhost = null, lastViewScrollTop = 0, ghostTimer = 0;
  function viewAnimOff() {
    var c = document.documentElement.classList;
    return c.contains('no-anim-page') || c.contains('anim-off');
  }
  // --view-h：滑入/滑出的距离 = #view 可视高度（正好一屏）
  function setViewH() {
    try { document.documentElement.style.setProperty('--view-h', (view.clientHeight || 0) + 'px'); } catch (e) {}
  }
  setViewH();
  try { view.addEventListener('scroll', function () { lastViewScrollTop = view.scrollTop; }, { passive: true }); } catch (e) {}
  try { window.addEventListener('resize', setViewH); } catch (e) {}
  function dropViewGhost() {
    if (ghostTimer) { clearTimeout(ghostTimer); ghostTimer = 0; }
    if (viewGhost) {
      // 残影里的封面图先摘掉 src 再销毁：解码后的位图不再被引用，渲染进程能尽快回收
      try { var gim = viewGhost.getElementsByTagName('img'); for (var gi = 0; gi < gim.length; gi++) gim[gi].removeAttribute('src'); } catch (egi) { }
      if (viewGhost.parentNode) viewGhost.parentNode.removeChild(viewGhost); viewGhost = null;
    }
    var mh = view.parentNode; if (mh && mh.classList) mh.classList.remove('ghost-on');
  }
  // 新页面挂上来了 → 残影开始向上滑出（和入场同时播）
  function ghostSlideOut() {
    if (!viewGhost || viewGhost.classList.contains('view-ghost-go')) return;
    var g = viewGhost; setViewH();
    g.classList.add('view-ghost-go');
    g.addEventListener('animationend', function () { if (viewGhost === g) dropViewGhost(); });
  }
  function pageGhostHold(node, scrollTop) {
    if (!node || !node.firstChild) return;
    var host = view.parentNode; if (!host) return;
    dropViewGhost();
    // 残影里的 id 要清掉：旧节点上还挂着 set-nav 之类被 getElementById 找的 id，
    // 残影存活期间会跟新页面抢同一个 id
    if (node.id) node.removeAttribute('id');
    var stale = node.querySelectorAll('[id]');
    for (var i = 0; i < stale.length; i++) stale[i].removeAttribute('id');
    var g = el('div', 'view-ghost');
    var inner = el('div', 'view-ghost-inner');
    setViewH();
    g.style.top = view.offsetTop + 'px';
    g.style.left = view.offsetLeft + 'px';
    g.style.width = view.offsetWidth + 'px';
    g.style.height = view.offsetHeight + 'px';
    g.style.padding = getComputedStyle(view).padding;
    inner.style.marginTop = (-(scrollTop || 0)) + 'px';   // 把旧页面原来的滚动位置补回去
    inner.appendChild(node);
    g.appendChild(inner);
    host.appendChild(g);
    viewGhost = g;
    host.classList.add('ghost-on');                // 残影在时先把 loading 转圈藏掉（见 effects.css）
    ghostTimer = setTimeout(ghostSlideOut, 150);   // 新页面迟迟不来（>150ms）也让旧页面先滑走
    setTimeout(function () { if (viewGhost === g) dropViewGhost(); }, 1200);
  }
  new MutationObserver(function (muts) {
    if (viewAnimOff()) return;
    var removed = null, added = null;
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i]; if (m.target !== view) continue;
      var k, n;
      for (k = 0; k < m.removedNodes.length; k++) {
        n = m.removedNodes[k];
        if (n.nodeType === 1 && (n.classList.contains('page') || n.classList.contains('big-load'))) { if (!removed) removed = n; }
      }
      for (k = 0; k < m.addedNodes.length; k++) {
        n = m.addedNodes[k];
        if (n.nodeType === 1 && (n.classList.contains('page') || n.classList.contains('big-load'))) { if (!added) added = n; }
      }
    }
    if (removed) {
      pageGhostHold(removed, lastViewScrollTop);   // 旧页面先被摘掉（同一批里可能只有一个 loading 转圈）
      // 「即用即丢」：通知宿主让 WebView2 渲染进程收缩内部缓存（布局/绘制/解码图），见 WebViewHost.TrimRendererMemory
      try { NE.post({ type: 'page_leave' }); } catch (ePL) { }
    }
    if (added) {
      setViewH();
      ghostSlideOut();                                        // 新页面到位 → 旧页面向上滑出，两层交叉
      if (!added.classList.contains('view-in')) { added.classList.add('view-in'); applyI18n(added); }
    }
  }).observe(view, { childList: true });
  window.neGhostVer = 5;   // 自测标记：确认这一版 app.js 已在页面里生效
  // ---- 页面数据缓存：数据落到 %APPDATA%\netHEmusic\temp，打开页面时读回内存，离开页面就把内存副本丢掉 ----
  var PC_TTL = 10 * 60 * 1000;        // 同一页 10 分钟内直接用缓存，避免数据太旧
  var pcWaiters = {};
  NE.on('cache_data', function (d) {
    var w = pcWaiters[d && d.key];
    if (w) { delete pcWaiters[d.key]; w(d.json); }
  });
  function pcGet(key) {
    return new Promise(function (res) {
      var done = false;
      function finish(v) { if (done) return; done = true; res(v); }
      pcWaiters[key] = function (json) {
        if (done) return;
        try {
          if (!json) return finish(null);
          var o = JSON.parse(json);
          if (!o || !o.t || (Date.now() - o.t) > PC_TTL) return finish(null);
          finish(o.v || null);
        } catch (e) { finish(null); }
      };
      NE.post({ type: 'cache_get', key: key });
      setTimeout(function () { if (!done) { delete pcWaiters[key]; finish(null); } }, 4000);
    });
  }
  function pcPut(key, v) {
    try { NE.post({ type: 'cache_put', key: key, json: JSON.stringify({ t: Date.now(), v: v }) }); } catch (e) { }
  }
  /** 取缓存原始条目（带写入时间 t），由调用方自己判断新鲜度。 */
  function pcGetEntry(key) {
    return new Promise(function (res) {
      var done = false;
      function finish(v) { if (done) return; done = true; res(v); }
      pcWaiters[key] = function (json) {
        if (done) return;
        try { finish(json ? JSON.parse(json) : null); } catch (e) { finish(null); }
      };
      NE.post({ type: 'cache_get', key: key });
      setTimeout(function () { if (!done) { delete pcWaiters[key]; finish(null); } }, 4000);
    });
  }
  /** 指定有效期的缓存（歌词这类可以放很久）。 */
  async function pcGetTtl(key, ttlMs) {
    var e = await pcGetEntry(key);
    if (!e || !e.t || (Date.now() - e.t) > ttlMs) return null;
    return e.v || null;
  }
  var LYRIC_TTL = 7 * 24 * 60 * 60 * 1000;   // 歌词基本不变，存 7 天
  window.neDailyBoundary = dailyBoundary;   // 便于自测/排查：传入时间戳可验证 6:00 边界

  // ================= 离线播放 / 接口可用性判定 =================
  // 进入离线的判据是「网易接口是否可用」，不再以 navigator.onLine 为主：
  // 后者只反映链路层，有网但接口不通（DNS / 代理 / 接口故障）时它照样是 true，
  // 于是旧逻辑永远进不去离线模式。现在用最轻的 login/status 周期探测：
  //   在线每 60s 一次；一旦失败 2.5s 后快重试；连续 2 次失败 → 离线；
  //   离线每 8s 探测，探通一次立即恢复在线。
  // 断网时：已缓存到本地的歌照常播；没缓存的歌置灰、不可点，悬浮提示「无网络无法播放」。
  var audioCached = new Set();
  var netOffline = false;          // 接口层判定结果（同时上报宿主）
  var probeFail = 0;               // 连续探测失败次数
  var probeBusy = false;
  var probeTimer = 0;
  var probeLastAt = 0;
  var PROBE_ONLINE_MS = 3000;      // 在线心跳（3s：断网后最多一个心跳周期就被发现）
  var PROBE_OFFLINE_MS = 3000;     // 离线恢复探测
  var PROBE_RETRY_MS = 200;        // 失败后的快速复核（几乎立即复测，确认不是单次抖动）
  var PROBE_MAX_FAIL = 2;          // 连续失败达到次数才判离线（复核失败即离线）
  var PROBE_TIMEOUT_MS = 2000;     // 单次探测超时（真断网通常是立即失败，这里只兜底挂起）
  function isOffline() { return netOffline || (navigator && navigator.onLine === false); }
  function markOfflineRows() {
    try {
  window.neOfflineMark = markOfflineRows;   // 供 MutationObserver 自动补灰 / 自测
      var rows = document.querySelectorAll('.song-row,.pl-item');
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i];
        var id = r.getAttribute('data-sid');
        var bad = isOffline() && id && !audioCached.has(String(id));
        r.classList.toggle('offline', !!bad);
        r.classList.toggle('offline', !!bad);
        // 明确标记：右侧加「无网络」小标签（纯变暗在深色下不够直观）
        var tag = r.querySelector('.offline-tag');
        if (bad) {
          r.title = '无网络无法播放'; r.setAttribute('aria-disabled', 'true');
          if (!tag) { tag = document.createElement('span'); tag.className = 'offline-tag'; tag.textContent = '无网络';
            var host = r.querySelector('.sr-title') || r.querySelector('.pl-item-title') || r; host.appendChild(tag); }
        } else {
          r.removeAttribute('title'); r.removeAttribute('aria-disabled');
          if (tag) tag.remove();
        }
      }
    } catch (e) { }
  }
  function applyNetState() {
    try { document.documentElement.classList.toggle('offline', isOffline()); } catch (e) { }
    try { NE.post({ type: 'net_state', offline: isOffline() }); } catch (e) { }   // 让 C# 也停下预取/缓存/重试
    if (isOffline()) { try { NE.post({ type: 'audio_cache_list' }); } catch (e) { } }
    markOfflineRows();
  }
  // ---- 接口探测：login/status 最轻，未登录也返回业务响应，能区分「接口通」与「网络不通」 ----
  function probeOnce() {
    return new Promise(function (resolve, reject) {
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; reject(new Error('probe timeout')); } }, PROBE_TIMEOUT_MS);
      NE.loginStatus().then(function (d) { if (!done) { done = true; clearTimeout(t); resolve(d); } })
        .catch(function (e) { if (!done) { done = true; clearTimeout(t); reject(e); } });
    });
  }
  function scheduleProbe() {
    clearTimeout(probeTimer);
    var wait = isOffline() ? PROBE_OFFLINE_MS : (probeFail > 0 ? PROBE_RETRY_MS : PROBE_ONLINE_MS);
    probeTimer = setTimeout(function () { apiProbe('timer'); }, wait);
  }
  function apiProbe(reason) {
    if (probeBusy) return;
    probeBusy = true;
    probeLastAt = Date.now();
    probeOnce().then(function () {
      probeBusy = false; probeFail = 0;
      if (netOffline) { netOffline = false; applyNetState(); }   // 接口恢复 → 回到在线
      scheduleProbe();
    }).catch(function () {
      probeBusy = false; probeFail++;
      if (probeFail >= PROBE_MAX_FAIL && !netOffline) { netOffline = true; applyNetState(); }
      scheduleProbe();
    });
  }
  window.neApiProbe = function () { apiProbe('manual'); return { busy: probeBusy, offline: netOffline, fail: probeFail }; };   // 自测
  window.neSetOffline = function (v) { netOffline = !!v; applyNetState(); };   // 自测用（断网状态注入）
  // 自检：一次看清「为什么没置灰」（离线判定 / 探测状态 / 已缓存数量 / 置灰数量 / 宿主状态）
  window.neOfflineDebug = function () {
    return { offline: isOffline(), onLine: navigator.onLine, injected: netOffline,
      probeFail: probeFail, probeBusy: probeBusy, lastProbeAgo: probeLastAt ? (Date.now() - probeLastAt) : -1,
      cached: audioCached.size,
      rows: document.querySelectorAll('.song-row').length, greyRows: document.querySelectorAll('.song-row.offline').length,
      plRows: document.querySelectorAll('.pl-item').length, greyPl: document.querySelectorAll('.pl-item.offline').length,
      htmlOffline: document.documentElement.classList.contains('offline') };
  };
  // 链路层事件只做加速：断开 → 立即离线；恢复 → 立即探测（不等 60s 心跳）
  window.addEventListener('online', function () { apiProbe('online'); });
  window.addEventListener('offline', function () { netOffline = true; applyNetState(); scheduleProbe(); });
  // 任意接口报错：在线时安排一次快速复核（5s 限流），单次偶发失败不直接判离线
  window.addEventListener('ne-api-error', function () {
    if (netOffline || probeBusy) return;
    clearTimeout(probeTimer);
    probeTimer = setTimeout(function () { apiProbe('api-error'); }, Math.max(0, 800 - (Date.now() - probeLastAt)));
  });
  apiProbe('boot');   // 启动先探一次
  // 宿主(host)回传的离线状态：设置标志后只做本地重绘，不再回发 net_state（否则与 applyNetState 互相触发）
  NE.on('net_state', function (d) {
    netOffline = !!(d && d.offline);
    try { document.documentElement.classList.toggle('offline', isOffline()); } catch (e) { }
    markOfflineRows();
  });
  NE.on('audio_cache_list', function (d) {
    audioCached = new Set(((d && d.ids) || []).map(String));
    markOfflineRows();
  });
  async function go(viewName, data) {
    try {
      if (multiOn) exitMulti();   // 换页自动退出多选（选中集合只对当前列表有效）
      var prevView = curView;
      curView = viewName; curViewData = data;   // 切语言时要按当前页重画
      // 离开列表页：把内存里的列表副本丢掉（磁盘缓存里还有，回去时再读）
      if (prevView && prevView !== viewName) { try { currentList = []; } catch (eCL) { } }
      // 离开设置页：顶栏换回搜索框（设置导航只在设置页存在）
      if (viewName !== 'settings') clearSetNavTopbar();
      var task = null;
      if (viewName==='home') task = goHome();
      else if (viewName==='recommend') task = goRecommend();
      else if (viewName==='toplist') task = goToplist();
      else if (viewName==='playlist') task = (data && data.id) ? goPlaylist(data.id, data.name) : goPlaylists();
      else if (viewName==='search') task = goSearch(data);
      else if (viewName==='lyric') task = goLyric();
      else if (viewName==='account') task = goAccount();
      else if (viewName==='settings') task = goSettings();
      else if (viewName==='liked') task = goLiked();
      else if (viewName==='downloads') task = goDownloads();
      else if (viewName==='plugins') task = (window.PLUGHOST ? window.PLUGHOST.render(view) : null);
      if (task) { await task; animateView(); }
    } catch(e) { if (viewName === 'settings') clearSetNavTopbar(); view.innerHTML = '<div class="big-load">加载失败: '+esc(e.message)+'</div>'; animateView(); }
  }

  async function goHome() {
    loading();
    // 首页的「每日推荐」同样按 6:00 边界走缓存：一天只请求一次；点刷新按钮可强制重取。
    var songs = null;
    var ent = await pcGetEntry('recommend');
    if (ent && ent.t && ent.t >= dailyBoundary() && ent.v) songs = ent.v;
    var st;
    if (!songs) {
      const [ r, st2 ] = await Promise.all([ NE.recommend(), NE.loginStatus().catch(function(){ return {}; }) ]);
      songs = (r.data && r.data.dailySongs) || [];
      st = st2;
      pcPut('recommend', songs);
    } else {
      st = await NE.loginStatus().catch(function(){ return {}; });
    }
    var prof = (st && st.data && st.data.profile) || (st && st.profile) || {};
    var nick = prof.nickname || '朋友';
    var h = new Date().getHours();
    var tw = T(h < 5 ? '凌晨' : h < 9 ? '早' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : '晚上');
    const html = el('div','page');
    html.appendChild(el('h2','greet-title', esc(nick) + '，' + tw + '好！想听点什么？'));
    html.appendChild(el('h3','sec-title','每日推荐'));
    html.appendChild(allBtns(songs, refreshBtn(function () { goHome(); })));
    html.appendChild(songBlock(songs));
    view.innerHTML=''; view.appendChild(html);
  }
  async function goRecommend() {
    loading();
    // 每日推荐按「当天 6:00 之后抓到的」为准：6:00 之前沿用昨天那份，之后重新抓。
    // 这样一天只请求一次（原来 10 分钟就过期重抓，纯浪费，也不符合网易云 6:00 更新的节奏）。
    var songs = null;
    var ent = await pcGetEntry('recommend');
    if (ent && ent.t && ent.t >= dailyBoundary() && ent.v) songs = ent.v;
    if (!songs) {
      const r = await NE.recommend();
      songs = (r.data && r.data.dailySongs) || [];
      pcPut('recommend', songs);
    }
    const html = el('div','page');
    html.appendChild(el('h2','page-title','每日推荐 ('+songs.length+')'));
    html.appendChild(allBtns(songs, refreshBtn(function () { goRecommend(); })));
    html.appendChild(songBlock(songs));
    view.innerHTML=''; view.appendChild(html);
  }
  async function goToplist() {
    loading();
    const r = await NE.topList();
    const html = el('div','page');
    html.appendChild(el('h2','page-title','排行榜'));
    const grid = el('div','pl-grid');
    (r.list||[]).forEach(t => grid.appendChild(playlistCard({ id:t.id, name:t.name, coverImgUrl:t.coverImgUrl, trackCount:t.trackCount })));
    html.appendChild(grid); view.innerHTML=''; view.appendChild(html);
  }
  async function goPlaylists() {
    loading();
    const r = await NE.topPlaylist('全部', 30);
    const html = el('div','page');
    html.appendChild(el('h2','page-title','歌单'));
    const grid = el('div','pl-grid');
    (r.playlists||[]).forEach(p=>grid.appendChild(playlistCard(p)));
    html.appendChild(grid); view.innerHTML=''; view.appendChild(html);
  }
  async function goPlaylist(id, name) {
    loading();
    var songs = await pcGet('pl_' + id);
    if (!songs) {
      const tracks = await NE.playlistTracks(id, 1000, 0);
      songs = (tracks && tracks.songs) || [];
      pcPut('pl_' + id, songs);
    }
    const html = el('div','page');
    html.appendChild(el('h2','page-title', name || '歌单'));
    html.appendChild(allBtns(songs));
    html.appendChild(songBlock(songs));
    view.innerHTML=''; view.appendChild(html);
  }
  // ================= 搜索结果分页 =================
  // 单页条数可调（50/100/200），用网易返回的 songCount 算总页数，支持上一页 / 下一页。
  var SEARCH_SIZES = [50, 100, 200];
  var searchLast = { kw: '', size: 50 };
  async function showSearchResults(kw, page, size) {
    kw = String(kw || '').trim(); if (!kw) return;
    size = SEARCH_SIZES.indexOf(Number(size)) >= 0 ? Number(size) : (searchLast.size || 50);
    page = Math.max(0, Math.floor(Number(page) || 0));
    searchLast = { kw: kw, size: size };
    loading();
    var songs = [], total = 0;
    try {
      var r = await NE.search(kw, size, page * size);
      songs = (r.result && r.result.songs) || [];
      total = (r.result && r.result.songCount) || 0;
    } catch (e) { toast('搜索失败: ' + (e && e.message ? e.message : e)); return; }
    var pages = Math.max(1, Math.ceil((total || songs.length) / size));
    if (page > pages - 1) { showSearchResults(kw, pages - 1, size); return; }   // 防越界
    var html = el('div', 'page');
    html.appendChild(el('h2', 'page-title', '“' + esc(kw) + '” 搜索结果 (' + (total || songs.length) + ')'));
    // 每页条数（可调整）
    var bar = el('div', 'search-bar');
    var sel = el('select', 'page-size');
    SEARCH_SIZES.forEach(function (n) {
      var o = el('option', '', String(n));
      o.value = String(n);
      if (n === size) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = function () { showSearchResults(kw, 0, Number(sel.value)); };
    bar.appendChild(el('span', 'search-bar-tx', '每页'));
    bar.appendChild(sel);
    bar.appendChild(el('span', 'search-bar-tx', '第 ' + (page + 1) + ' / ' + pages + ' 页'));
    html.appendChild(bar);
    // 结果列表
    html.appendChild(songBlock(songs));
    // 翻页条
    var pager = el('div', 'pager');
    var prev = el('button', 'pager-btn', '上一页');
    prev.disabled = page <= 0;
    prev.onclick = function () { if (page > 0) showSearchResults(kw, page - 1, size); };
    var next = el('button', 'pager-btn', '下一页');
    next.disabled = page >= pages - 1;
    next.onclick = function () { if (page < pages - 1) showSearchResults(kw, page + 1, size); };
    pager.appendChild(prev);
    pager.appendChild(el('span', 'pager-info', '第 ' + (page + 1) + ' / ' + pages + ' 页 · 共 ' + (total || songs.length) + ' 首'));
    pager.appendChild(next);
    html.appendChild(pager);
    view.innerHTML = ''; view.appendChild(html);
    document.querySelectorAll('#sidebar a[data-nav]').forEach(function (x) { x.classList.remove('on'); });
  }
  async function goSearch(data) {
    loading();
    const html = el('div', 'page');
    html.appendChild(el('h2', 'page-title', '搜索'));
    const box = el('div', 'search-row');
    const input = el('input', 'search-input'); input.placeholder = '搜索音乐、歌手、专辑'; if (data && data.kw) input.value = data.kw;
    const btn = el('button', 'action-btn', '搜索');
    const doSearch = async () => {
      const kw = input.value.trim(); if (!kw) return;
      await showSearchResults(kw, 0, searchLast.size || 50);
    };
    btn.onclick = doSearch; input.onkeydown = e => { if (e.key === 'Enter') doSearch(); };
    box.appendChild(input); box.appendChild(btn); html.appendChild(box);
    try { const h = await NE.searchHot(); const hots = (h.result && h.result.hots) || []; const hw = el('div', 'hot-wrap'); hw.appendChild(el('h3', 'sec-title', '热门搜索')); const hg = el('div', 'hot-grid'); hots.slice(0, 20).forEach(it => { const t = el('span', 'hot-item', esc(it.first || it.keyword || '')); t.onclick = () => { input.value = t.textContent; doSearch(); }; hg.appendChild(t); }); hw.appendChild(hg); html.appendChild(hw); } catch (e) { }
    view.innerHTML = ''; view.appendChild(html);
    if (data && data.kw) doSearch();   // 带关键词进来直接出结果
  }
  // ================= 全窗口歌词页（点封面进入） =================
  var npOpen = false, npLines = [], npIndex = -1, npSongId = 0;
  try { document.getElementById('np').classList.add('hidden'); } catch (e) { }
  var npDurMs = 0, npPosMs = 0, npPlaying = false;   // 由 position / playing 消息维护
  // 歌词手动浏览（滚轮）：相对“当前行自动居中”的像素偏移。
  // 偏移非 0 时可视效果以视口中心那行为中心、且不跟着换行移动；停手 5 秒自动滑回当前行。
  var npScrollOff = 0, npBrowseTimer = 0, npTrackAnchor = null;
  var npGeomTrack = { base: [], h: [] };             // npLayout 算出的静态行位（滚动钳位 / 视口中心行用）
  var npTr = [], npRo = [];                           // 翻译 / 罗马音（与 npLines 同时间轴）
  // 把翻译与罗马音按时间戳挂到原词行上（允许 ±500ms 误差）
  function npMergeSubLines() {
    function pick(arr, t) {
      for (var i = 0; i < arr.length; i++) if (arr[i].t === t) return arr[i].s;
      var best = null, bestD = 501;
      for (var j = 0; j < arr.length; j++) { var d = Math.abs(arr[j].t - t); if (d < bestD) { bestD = d; best = arr[j].s; } }
      return best || '';
    }
    npLines.forEach(function (l) {
      l.tr = npTr.length ? pick(npTr, l.t) : '';
      l.ro = npRo.length ? pick(npRo, l.t) : '';
      if (l.tr === l.s) l.tr = '';
    });
  }
  function npSetPlaying(on) {
    npPlaying = !!on;
    var b = npEl('np-play'); if (b) b.innerHTML = npPlaying ? SVG.pause : SVG.play;
    // 歌词页大封面和 dock 小封面用同一套「呼吸」动画，所以播放态要同步到 #np
    var np = document.getElementById('np'); if (np) np.classList.toggle('playing', npPlaying);
  }

  function parseLrc(lrc) {
    var out = [];
    (lrc || '').split('\n').forEach(function (line) {
      var m = line.match(/^\s*\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*(.*)$/);
      if (!m) return;
      var ms = parseInt(m[1], 10) * 60000 + parseInt(m[2], 10) * 1000;
      if (m[3]) ms += parseInt((m[3] + '00').slice(0, 3), 10);
      var txt = (m[4] || '').trim();
      if (txt) out.push({ t: ms, s: txt });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }


  // ---- 歌词页外观设置（辉光/阴影/描边/排列/逐字/模糊/曲线）----
  var lyStyles = {
    glow: false, shadow: true,
    layout: 'vertical', curve: 50, charAnim: false,
    charStyle: 'jump', charPower: 60,
    blur: false, blurAmt: 40, ease: 'smooth',
    showTr: true, showRo: true,
    fontSize: 22, roSize: 13, trSize: 14,
    bgBlur: true, bgBlurAmt: 30,
    vz: false, vzStyle: 'bars', vzStrength: 60, vzSens: 100
  };
  // 曲线取值参考 refined-now-playing-netease
  var LY_EASE = {
    smooth: 'cubic-bezier(.18,.77,.58,.99)',   // 平滑
    sharp:  'cubic-bezier(.45,0,.07,1)',       // 急促
    gentle: 'cubic-bezier(.25,.46,.45,.94)',   // 温和
    easeout:'cubic-bezier(.15,.6,.35,1)'       // 缓出
  };
  // 逐字动画样式 → CSS 动画名（默认「字符上跳」；每个字的延迟按整句时长平均分配，见 npLayout）
  var LY_CH_ANIM = {
    jump:  'ly-beat-up',      // 字符上跳
    pulse: 'ly-beat-pulse',   // 缩放脉冲
    glow:  'ly-beat-glow',    // 颜色高亮
    fade:  'ly-ch-in',        // 逐字浮现
    fill:  'none'             // 仅逐字填充（KTV 进度色，没有跳动）
  };

  function npApplyLyricSettings(s) {
    lyStyles.glow = cfgBool(s, 'lyric_glow', false);
    lyStyles.shadow = cfgBool(s, 'lyric_shadow', true);
    // 字体效果合并成一个下拉（无/辉光/阴影）；老配置没有这个键时按 glow/shadow 推导
    lyStyles.fontEffect = String(cfgGet(s, 'lyric_font_effect', lyStyles.glow ? 'glow' : (lyStyles.shadow ? 'shadow' : 'none')));
    lyStyles.layout = String(cfgGet(s, 'lyric_layout', 'vertical'));
    lyStyles.curve = Number(cfgGet(s, 'lyric_curve', 50)) || 0;
    lyStyles.charAnim = cfgBool(s, 'lyric_char_anim', false);
    lyStyles.charStyle = String(cfgGet(s, 'lyric_char_style', 'jump'));
    lyStyles.charPower = Math.max(0, Math.min(100, Number(cfgGet(s, 'lyric_char_power', 60)) || 0));
    lyStyles.blur = cfgBool(s, 'lyric_blur', false);
    lyStyles.blurAmt = Number(cfgGet(s, 'lyric_blur_amount', 40)) || 0;
    lyStyles.ease = String(cfgGet(s, 'lyric_ease', 'smooth'));
    lyStyles.showTr = cfgBool(s, 'lyric_show_translation', true);
    lyStyles.showRo = cfgBool(s, 'lyric_show_romaji', true);
    lyStyles.fontSize = Math.max(12, Math.min(64, Number(cfgGet(s, 'lyric_font_size', 22)) || 22));
    // 副行字号各自独立设置；没设过就按主行字号的比例给默认（保证老用户观感不变）
    var dRo = Math.round(lyStyles.fontSize * 0.6), dTr = Math.round(lyStyles.fontSize * 0.64);
    lyStyles.roSize = Math.max(8, Math.min(48, Number(cfgGet(s, 'lyric_romaji_size', dRo)) || dRo));
    lyStyles.trSize = Math.max(8, Math.min(48, Number(cfgGet(s, 'lyric_trans_size', dTr)) || dTr));
    // 性能开关
    lyStyles.bgBlur = cfgBool(s, 'perf_bg_blur', true);
    lyStyles.bgBlurAmt = Math.max(0, Math.min(100, Number(cfgGet(s, 'perf_bg_blur_amount', 30)) || 0));
    lyStyles.bgStyle = String(cfgGet(s, 'np_bg_style', 'cover'));   // 歌词页背景：cover 歌词封面 / color 纯色 / fluid 动态
    lyStyles.flowSpeed = Math.max(0, Math.min(100, Number(cfgGet(s, 'np_bg_flow_speed', 40)) || 0));   // 动态背景流动速度 0~100
    lyStyles.playAnim = cfgBool(s, 'perf_play_anim', true);
    lyStyles.vzFps = Math.max(10, Math.min(120, Number(cfgGet(s, 'perf_vz_fps', 33)) || 33));
    lyStyles.vz = cfgBool(s, 'vz_enabled', false);
    lyStyles.vzStyle = String(cfgGet(s, 'vz_style', 'bars'));
    lyStyles.vzStrength = Math.max(0, Math.min(100, Number(cfgGet(s, 'vz_strength', 60)) || 0));
    lyStyles.vzSens = Math.max(10, Math.min(200, Number(cfgGet(s, 'vz_sens', 100)) || 100));
    npApplyStyleFromState();
    if (npLines.length) npRenderLyric(npLines);   // 逐字动画开关变了要重建 span
  }

  function npApplyStyleFromState() {
    var np = npEl('np'); if (!np) return;
    var s = lyStyles;
    var fx = s.fontEffect || (s.glow ? 'glow' : (s.shadow ? 'shadow' : 'none'));
    np.classList.toggle('ly-glow', fx === 'glow');
    np.classList.toggle('ly-shadow', fx === 'shadow');
    np.classList.toggle('ly-blur', !!s.blur);
    np.classList.toggle('ly-curved', s.layout === 'curved');
    np.classList.toggle('ly-char', !!s.charAnim);
    np.classList.toggle('ly-tr', !!s.showTr);
    np.classList.toggle('ly-ro', !!s.showRo);
    np.classList.toggle('no-bg-blur', !lyStyles.bgBlur);
    document.documentElement.classList.toggle('no-play-anim', !lyStyles.playAnim);
    VZ_FRAME_MS = Math.round(1000 / (lyStyles.vzFps || 33));
    np.style.setProperty('--ly-blur', (s.blurAmt / 100 * 5).toFixed(2) + 'px');
    np.style.setProperty('--np-bg-blur', (lyStyles.bgBlurAmt / 100 * 40).toFixed(1) + 'px');   // 歌词页背景模糊量（0% = 不模糊，30% ≈ 原来的 12px）
    try { npSetBgStyle(lyStyles.bgStyle, lyStyles.ease, lyStyles.flowSpeed); } catch (eBg) { }  // 背景三态：歌词封面 / 纯色 / 动态
    np.style.setProperty('--ly-ch-anim', LY_CH_ANIM[s.charStyle] || LY_CH_ANIM.jump);          // 逐字动画样式
    np.style.setProperty('--ly-ch-power', (s.charPower / 100).toFixed(2));                     // 跳动强度 0~1
    np.style.setProperty('--ly-ease', LY_EASE[s.ease] || LY_EASE.smooth);
    np.style.setProperty('--ly-font-size', s.fontSize + 'px');   // 主行字号（行高与排版会跟着重算）
    np.style.setProperty('--ly-fs-ro', lyStyles.roSize + 'px');  // 罗马音字号
    np.style.setProperty('--ly-fs-tr', lyStyles.trSize + 'px');  // 译文字号
    npLayout();
    try { npCharFill(); } catch (e18) { }   // 打开/切行后立即画一次
    vzApply();                                                   // 背景音乐律动
  }

  function lyBlurPx(off) {
    if (!lyStyles.blur) return 0;
    var a = Math.abs(off); if (a === 0) return 0;
    // 模糊程度 0~100 → 最远行 0~10px，最近的相邻行拿到 1/3 强度。
    // （原来上限只有 7px 且按 pow(a,.8)*0.8 递增：相邻行仅 0.8px，肉眼几乎看不出，等于开关没生效）
    var maxB = lyStyles.blurAmt / 100 * 10;
    if (maxB < 0.3) return 0;
    return Math.min(a * maxB / 3, maxB);
  }
  // 圆弧排列：圆心在左侧，半径随曲率变化
  function lyArc(yOffset, height, curvature) {
    var origin = [-120 + (curvature - 25), -(yOffset + height / 2)];
    var len = Math.sqrt(origin[0] * origin[0] + origin[1] * origin[1]) || 1;
    var rot = Math.min(yOffset / Math.max(1, window.innerHeight) * -curvature, 90);
    var deg = rot + Math.atan2(origin[1], origin[0]) * 180 / Math.PI;
    var maxShift = 90;                     // 限制横向漂移，别把远行推到屏幕外
    var left = Math.cos(deg * Math.PI / 180) * len - origin[0];
    if (left < -maxShift) left = -maxShift;
    return {
      rotate: rot,
      extraTop: Math.sin(deg * Math.PI / 180) * len - origin[1],
      left: left
    };
  }

  var lyPrevIndex = 0;
  var npGeom = { h: [], fs: 0 };      // 行高/字号缓存（只在重新渲染歌词或字号变化时重算）
  // 关键点：行与行之间的“滚动”交给容器的 translateY（可过渡），
  // 每行自己的 top 用【未缩放】的自然行高算一次即可（静态），
  // 缩放/模糊/透明/旋转/弧线位移全部放在 transform 里 —— 这样换行是连续滑动而不是瞬移。
  function npLayout() {
    var wrap = npEl('np-lyric'), box = npEl('np-lyric-inner');
    if (!wrap || !box) return;
    var nodes = box.children; if (!nodes.length) return;
    var cur = (npIndex < 0) ? 0 : Math.min(npIndex, nodes.length - 1);
    var curved = lyStyles.layout === 'curved';
    var curvature = Math.max(1, lyStyles.curve) * 0.9;
    var fs = npGeom.fs || 22;
    var space = fs * 1.25;
    var h = [], s = [], b = [], o = [], base = [];
    var needMeasure = npGeom.h.length !== nodes.length || npGeom.fs === 0;
    if (needMeasure) {
      fs = parseFloat(getComputedStyle(nodes[cur]).fontSize) || 22;
      npGeom.fs = fs; space = fs * 1.25;
      npGeom.h = [];
      for (var i0 = 0; i0 < nodes.length; i0++) npGeom.h[i0] = nodes[i0].offsetHeight || fs * 1.5;
    }
    for (var i = 0; i < nodes.length; i++) h[i] = npGeom.h[i];
    // 静态基准位置（从未缩放行高累加）
    base[0] = 0;
    for (var i = 1; i < nodes.length; i++) base[i] = base[i - 1] + h[i - 1] + space;
    // 可视效果的中心行：平时就是当前播放行；手动滚动浏览时改成视口中心那一行（否则翻出来的行全是透明的）
    var visCur = npVisCur(base, h, cur);
    for (var i = 0; i < nodes.length; i++) {
      var off = i - visCur;
      s[i] = off === 0 ? 1 : lyScale(off);
      b[i] = off === 0 ? 0 : lyBlurPx(off);
      o[i] = off === 0 ? 1 : lyOpacity(off);
    }
    var centerY = wrap.clientHeight * 0.5;
    var off3, extraTop, left, deg, rel;
    // 浏览时按偏移把绘制窗口撑大，保证滚出来的行有渲染（平时只画当前行 ±10）
    var browsePad = npScrollOff ? Math.ceil(Math.abs(npScrollOff) / Math.max(24, h[cur] + space)) : 0;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i]; var off2 = i - visCur;
      // 只保留中心行附近的行参与绘制（73 行全画会明显吃 CPU/GPU）
      var near = Math.abs(off2) <= 10 + browsePad || (browsePad > 0 && Math.abs(i - cur) <= 10);
      if (!near) { n.style.display = 'none'; continue; }
      if (n.style.display === 'none') n.style.display = '';
      n.style.top = base[i].toFixed(1) + 'px';
      extraTop = 0; left = 0; deg = 0;
      if (curved) {
        var yOff = base[visCur] - base[i];
        var arc = lyArc(yOff, h[i] * s[i], curvature);
        deg = arc.rotate; extraTop = arc.extraTop; left = arc.left;
        rel = Math.abs(yOff * 2 / Math.max(1, window.innerHeight));
        o[i] = Math.min(o[i], Math.max(1 - Math.pow(rel, 1.15) * 1.2, 0));
      }
      n.style.transform = 'translateY(' + extraTop.toFixed(1) + 'px) translateX(' + left.toFixed(1) + 'px) scale(' + s[i].toFixed(3) + ')' + (curved ? (' rotate(' + deg.toFixed(2) + 'deg)') : '');
      // 只给中心行附近的行加 filter（远处本来就透明看不见，还给 70 个元素加模糊层会很贵）
      n.style.filter = (b[i] > 0.05 && Math.abs(off2) <= 4) ? 'blur(' + b[i].toFixed(2) + 'px)' : '';
      n.style.opacity = o[i].toFixed(3);
      n.style.zIndex = String(900 - Math.abs(off2));
      // 错落：离中心行越远，动得越晚一点（换行时形成波浪感）。
      // 延迟写成 CSS 变量 --ly-dly，由 .np-line 的 transition-delay 消费（过渡定义留在 CSS）
      var dly = off2 === 0 ? 0 : Math.min(Math.abs(off2), 4) * 22 + 16;
      n.style.setProperty('--ly-dly', dly + 'ms');
      n.classList.toggle('on', i === cur && npIndex >= 0);
    }
    // 逐字动画的节奏：把这一句的时长（到下一句为止）平均分给每个字，写进 --beat-step
    try {
      if (lyStyles.charAnim && npLines[cur]) {
        var lnCur = nodes[cur];
        var nch = lnCur.querySelectorAll ? lnCur.querySelectorAll('.ly-ch').length : 0;
        if (nch > 0) {
          var t0 = npLines[cur].t, nxtL = npLines[cur + 1];
          var t1 = (nxtL && nxtL.t > t0) ? nxtL.t : (t0 + (npLines[cur].d || 4000));
          var step = Math.max(45, Math.min(700, (t1 - t0) / nch));
          lnCur.style.setProperty('--beat-step', step.toFixed(0) + 'ms');
        }
      }
    } catch (e21) { }
    // 容器整体滑动，使当前行居中（这一层是有过渡的，换行不再瞬移）；浏览时叠加手动偏移
    npGeomTrack.base = base; npGeomTrack.h = h;
    npSetTrack();
    lyPrevIndex = cur;
  }
  // 视口中心对应的行：不浏览就是当前播放行；浏览时取最靠近视口中心的那行
  function npVisCur(base, h, cur) {
    if (!npScrollOff) return cur;
    var want = base[cur] + (h[cur] || 0) / 2 - npScrollOff;
    var best = cur, bestD = Infinity;
    for (var k = 0; k < base.length; k++) {
      var d = Math.abs(base[k] + (h[k] || 0) / 2 - want);
      if (d < bestD) { bestD = d; best = k; }
    }
    return best;
  }
  // 轨道 transform：让当前行居中，再叠加浏览偏移（浏览时换行不移动视野）
  function npSetTrack() {
    var box = npEl('np-lyric-inner'), wrap = npEl('np-lyric');
    if (!box || !wrap) return;
    var g = npGeomTrack; if (!g.base || !g.base.length) return;
    var cur = (npIndex < 0) ? 0 : Math.min(npIndex, g.base.length - 1);
    var anchor = g.base[cur] + (g.h[cur] || 0) / 2;
    if (npScrollOff && npTrackAnchor != null) npScrollOff += anchor - npTrackAnchor;   // 播放行变了也不动视野
    npTrackAnchor = anchor;
    npClampScroll();
    box.style.transform = 'translateY(' + (wrap.clientHeight * 0.5 - anchor + npScrollOff).toFixed(1) + 'px)';
  }
  // 偏移钳位：往上最多露到第一行，往下最多露到最后一行
  function npClampScroll() {
    var g = npGeomTrack; if (!g.base || !g.base.length) return;
    var cur = (npIndex < 0) ? 0 : Math.min(npIndex, g.base.length - 1);
    var anchor = g.base[cur] + (g.h[cur] || 0) / 2, n = g.base.length;
    var up = anchor - (g.base[0] + (g.h[0] || 0) / 2);
    var dn = (g.base[n - 1] + (g.h[n - 1] || 0) / 2) - anchor;
    if (npScrollOff > up) npScrollOff = up;
    if (npScrollOff < -dn) npScrollOff = -dn;
  }
  var npWheelIdle = 0;
  // 结束浏览：滑回当前行
  function npBrowseEnd() {
    clearTimeout(npBrowseTimer);
    var n = npEl('np'); if (n) n.classList.remove('np-scrolling');
    if (!npScrollOff) return;
    npScrollOff = 0; npTrackAnchor = null;
    npLayout();
  }
  // 滚轮浏览歌词（设置面板自己会滚，别抢它的滚轮）
  function npWheel(e) {
    if (!npOpen) return;
    var t = e.target;
    if (t && t.closest && t.closest('.np-settings')) return;
    var g = npGeomTrack; if (!g.base || !g.base.length) return;
    var d = e.deltaY || 0;
    if (e.deltaMode === 1) d *= 40; else if (e.deltaMode === 2) d *= 400;
    if (!d) return;
    e.preventDefault();
    var before = npScrollOff;
    npScrollOff -= d;
    npClampScroll();
    if (npScrollOff === before) return;               // 已经到头，不动
    var n = npEl('np');
    if (n) n.classList.add('np-scrolling');            // 滚轮期间用短过渡，跟手一点
    clearTimeout(npWheelIdle);
    npWheelIdle = setTimeout(function () { var e2 = npEl('np'); if (e2) e2.classList.remove('np-scrolling'); }, 260);
    npLayout();                                        // 重算可视效果 + 轨道
    clearTimeout(npBrowseTimer);
    npBrowseTimer = setTimeout(npBrowseEnd, 5000);     // 停手 5 秒回到当前行
  }
  // 点击某行歌词 → 跳到那行的时间
  function npSeekTo(ms) {
    if (!(ms >= 0)) return;
    NE.post({ type: 'seek', pos: ms });
    npPosMs = ms; pcKick();
    npScrollOff = 0; npTrackAnchor = null; clearTimeout(npBrowseTimer);
    var n = npEl('np'); if (n) n.classList.remove('np-scrolling');
    npSync(ms);            // 立刻高亮/居中到该行；宿主回来的 position 消息会继续同步
    npLayout();
  }

  function npRenderLyric(lines) {
    var box = npEl('np-lyric-inner'); if (!box) return;
    npGeom.h = []; npGeom.fs = 0;      // 重建歌词 → 行高缓存作废
    npScrollOff = 0; npTrackAnchor = null; clearTimeout(npBrowseTimer);   // 换歌/重建歌词 → 回到自动跟随
    box.innerHTML = '';
    if (!lines.length) { box.innerHTML = '<div class="np-line on" style="top:45%">暂无歌词</div>'; return; }
    var chars = !!lyStyles.charAnim;
    lines.forEach(function (l) {
      var div = el('div', 'np-line');
      var main = el('div', 'np-orig');
      if (chars) {
        var txt = l.s, frag = '';
        // 有逐字时间(yrc)就用真实起唱时间当每个字的延迟，跳动与点亮就落在同一时刻；
        // 没有(yrc 缺失或对不上字)就退回 npLayout 写的 --beat-step（整句时长平均分配）
        var ct = null;
        try { var u0 = yrcUnitsFor(l.t, txt); if (u0 && u0.length) ct = charTimesFor(txt, u0); } catch (e23) { }
        for (var i = 0; i < txt.length; i++) {
          var stl = '--i:' + i;
          if (ct && ct[i] != null) stl += ';--beat-delay:' + Math.max(0, Math.round(ct[i] - l.t)) + 'ms';
          frag += '<span class="ly-ch" style="' + stl + '">' + esc(txt.charAt(i)) + '</span>';
        }
        main.innerHTML = frag;
      } else {
        main.textContent = l.s;
      }
      div.appendChild(main);
      if (l.ro) div.appendChild(el('div', 'np-sub np-ro', esc(l.ro)));
      if (l.tr) div.appendChild(el('div', 'np-sub np-tr', esc(l.tr)));
      box.appendChild(div);
      if (typeof l.t === 'number' && l.t >= 0) {          // 点这行 → 跳到这句的时间
        div.dataset.t = String(l.t);
        div.setAttribute('title', fmt(l.t) + ' · 点击跳转');
        div.addEventListener('click', function () { npSeekTo(l.t); });
      }
    });
    npIndex = -1;
    npLayout();
  }

  // ---- 逐字填充（KTV 式）：没有逐字时间戳，就在行内按字符数均匀分配 ----
  var npFillCache = { line: -1, n: 0, sung: -1 };
  // ---- 逐字歌词（yrc）：解析出每个字的开始时间与时长 ----
  var yrcMap = {};                       // 行开始时间(ms) → [{ch,t,d}]（毫秒精确命中的快查表）
  var yrcList = [];                      // 同一份数据按时间排序，供"行时间有偏差"时模糊匹配
  function parseYrc(txt) {
    var map = {}, list = [];
    try {
      String(txt || "").split("\n").forEach(function (raw) {
        var s = raw.trim(); if (!s || s.charAt(0) !== "[") return;
        var m = /^\[(\d+),(\d+)\]/.exec(s); if (!m) return;
        var lt = parseInt(m[1], 10), rest = s.slice(m[0].length), chars = [], re = /\((\d+),(\d+),\d+\)([^()]*)/g, mm;
        while ((mm = re.exec(rest))) { var t = mm[3]; if (!t) continue; chars.push({ ch: t, t: parseInt(mm[1], 10), d: parseInt(mm[2], 10) }); }
        if (chars.length) { map[lt] = chars; list.push({ t: lt, units: chars }); }
      });
      list.sort(function (a, b) { return a.t - b.t; });
    } catch (e) { }
    yrcList = list;
    return map;
  }
  // yrc 的行时间和 lrc 的行时间经常差几十~几百毫秒（实测 ヒバナ 差 190ms），只按毫秒精确查表会全部落空、
  // 逐字就退化成"整句平均分配"。所以：先查精确表，再在 ±700ms 内按"时间最近且逐字核对文本能对上"找。
  function yrcUnitsFor(t, text) {
    try {
      var u = yrcMap[t];
      if (u && u.length && (!text || charTimesFor(text, u))) return u;
      var best = null, bestD = 701;
      for (var i = 0; i < yrcList.length; i++) {
        var d = Math.abs(yrcList[i].t - t); if (d > 700) continue;
        if (!charTimesFor(text, yrcList[i].units)) continue;
        if (d < bestD) { bestD = d; best = yrcList[i].units; }
      }
      return best;
    } catch (e) { return null; }
  }
  // 把 yrc 的字（词/音节）摊平成「每个显示字符的起唱时间」，并逐字核对文本对不对得上。
  // 对得上 → 返回和 text 等长的数组（空格位 null）；对不上 → null（调用方退回平均分配）
  function charTimesFor(text, units) {
    try {
      var flat = [];
      units.forEach(function (u) { var s = String(u.ch || ""); for (var i = 0; i < s.length; i++) flat.push({ c: s.charAt(i), t: u.t }); });
      var out = [], fi = 0;
      for (var i = 0; i < text.length; i++) {
        var c = text.charAt(i);
        if (c === " " || c === "\u3000") { out.push(null); continue; }
        if (fi < flat.length && flat[fi].c === c) { out.push(flat[fi].t); fi++; continue; }
        return null;
      }
      return out;
    } catch (e) { return null; }
  }
  // 把 yrc 的字（可能是词/音节）摊平成"每个显示字符对应的时间"，与歌词行按顺序对齐
  function alignCharTimes(spans, units) {
    try {
      var flat = [];
      units.forEach(function (u) { var s = String(u.ch || ""); for (var i = 0; i < s.length; i++) flat.push({ c: s.charAt(i), t: u.t, d: u.d }); });
      var out = [], fi = 0;
      for (var i = 0; i < spans.length; i++) {
        var c = spans[i].textContent || "";
        if (c === " " || c === "\u3000") { out.push(null); continue; }
        if (fi < flat.length && flat[fi].c === c) { out.push(flat[fi]); fi++; continue; }
        return null;                       // 对不上就放弃，退回均匀分配
      }
      return out;
    } catch (e) { return null; }
  }
  function npCharFill() {
    try {
      if (!npOpen || !npLines.length || !lyStyles.charAnim) return;
      var ln = document.querySelector(".np-line.on"); if (!ln) return;
      if (npFillCache.line !== npIndex) {
        npFillCache.line = npIndex;
        npFillCache.n = ln.querySelectorAll(".ly-ch").length;
        npFillCache.sung = -1; npFillCache.times = null;
      }
      var n = npFillCache.n; if (!n) return;
      var cur = npLines[npIndex]; if (!cur) return;
      var t0 = cur.t;
      var t1 = (npLines[npIndex + 1] && npLines[npIndex + 1].t > t0) ? npLines[npIndex + 1].t : (t0 + (cur.d || 4000));
      var pos = (typeof PC !== "undefined") ? pcNow() : npPosMs;
      var spans = ln.querySelectorAll(".ly-ch");
      var units = yrcUnitsFor(t0, cur.s);
      if (units && !npFillCache.times) npFillCache.times = alignCharTimes(spans, units);
      var times = units ? npFillCache.times : null;
      var sung = 0;
      if (times && times.length === spans.length) {
        for (var q = 0; q < times.length; q++) {
          var e = times[q]; if (!e) { sung = q + 1; continue; }
          if (pos >= e.t) sung = q + 1;                       // 这个字一开始唱就点亮（和跳动同一时刻）
          else break;
        }
      } else {
        var r = (pos - t0) / Math.max(1, t1 - t0);
        r = Math.max(0, Math.min(1, r));
        // 与跳动的延迟 i*(句长/字数) 对齐：第 i 个字在 r > i/n 时点亮（原来 floor(r*n) 会整整晚一格）
        sung = Math.min(n, Math.ceil(r * n - 1e-6));
      }
      if (sung === npFillCache.sung) return;
      for (var i2 = 0; i2 < spans.length; i2++) {
        var on = i2 < sung;
        if (on !== spans[i2].classList.contains("sung")) spans[i2].classList.toggle("sung", on);
      }
      npFillCache.sung = sung;
    } catch (e) { }
  }
  function npSync(pos) {
    if (!npOpen || !npLines.length) return;
    var i = -1;
    for (var k = 0; k < npLines.length; k++) { if (npLines[k].t <= pos) i = k; else break; }
    if (i === npIndex) return;
    npIndex = i;
    npFillCache.line = -1; npFillCache.times = null;
    npLayout();
    var l = npLines[i];
    plugEmit('lyric', { index: i, time: l ? l.t : 0, text: l ? (l.o || l.t2 || '') : '', next: (npLines[i + 1] && (npLines[i + 1].o || npLines[i + 1].t2)) || '' });
  }
  // 底部控制条（进度 + 控制键）：鼠标一动就滑出来，停 3 秒自己从底部滑走
  var npBarIdle = 0;
  function npBarPoke() {
    var bar = document.querySelector('#np .np-bar'); if (!bar) return;
    if (bar.classList.contains('bar-away')) bar.classList.remove('bar-away');
    // 齿轮的隐现状态挂在 #np 上（见 nowplaying.js 的 npBarHide），一起恢复
    var npBox = npEl('np');
    if (npBox && npBox.classList.contains('bar-away')) npBox.classList.remove('bar-away');
    clearTimeout(npBarIdle);
    npBarIdle = setTimeout(function () { if (npOpen) npBarHide(); }, 3000);
  }
  (function initNpBarAutoHide() {
    var np = npEl('np'); if (!np) return;
    np.addEventListener('mousemove', npBarPoke);
    np.addEventListener('mouseenter', npBarPoke);
    np.addEventListener('wheel', npWheel, { passive: false });   // 滚轮浏览歌词
    np.addEventListener('mouseleave', function () {          // 鼠标移出歌词页就早点收起，别等到 3 秒
      clearTimeout(npBarIdle);
      npBarIdle = setTimeout(function () { if (npOpen) npBarHide(); }, 1200);
    });
  })();

  async function openNowPlaying() {
    var np = npEl('np'); if (!np) return;
    var wasOpen = npOpen;
    npOpen = true;
    np.classList.remove('hidden');          // 恢复渲染
    void np.offsetWidth;                    // 关键：强制回流一帧，让初始态生效，否则 show 的过渡不会播
    np.classList.add('show'); np.setAttribute('aria-hidden', 'false');
    npBarPoke();                            // 进歌词页先把控制条显示出来并开始计时
    if (lyStyles.vz) setTimeout(function () { vzApply(); }, 60);
    if (!wasOpen) requestAnimationFrame(npCoverFlip);
    var ns = nowPlaying || queue[playingIndex];
    if (!ns) { npEl('np-title').textContent = '未在播放'; npEl('np-artist').textContent = '—'; npEl('np-album').textContent = ''; npRenderLyric([]); return; }
    npRenderSong(ns);
    if (npSongId !== ns.Id) {
      npSongId = ns.Id; npLines = []; npIndex = -1;
      npRenderLyric([]); npEl('np-lyric-inner').innerHTML = '<div class="np-line">歌词加载中…</div>';
      try {
        // 歌词优先读磁盘缓存（歌词基本不变，存 7 天）——省一次请求，断网也能看
        var cached = await pcGetTtl('lyric_' + ns.Id, LYRIC_TTL);
        var r = cached || await NE.lyric(ns.Id);
        if (!cached && r) pcPut('lyric_' + ns.Id, r);
        // 原词 / 翻译(tlyric) / 罗马音(romalrc) 三轨合并
        npTr = parseLrc((r && r.tlyric && r.tlyric.lyric) || '');
        npRo = parseLrc((r && r.romalrc && r.romalrc.lyric) || '');
        if (!npOpen || npSongId !== ns.Id) return;
        npLines = parseLrc((r && r.lrc && r.lrc.lyric) || '');
    try { yrcMap = parseYrc(r && r.yrc && r.yrc.lyric); npFillCache.line = -1; npFillCache.times = null; } catch (e20) { }
        npMergeSubLines();
        npRenderLyric(npLines);
        npIndex = -1;
      } catch (e) { npRenderLyric([]); }
    }
  }

  window.addEventListener('resize', function () { if (npOpen) npLayout(); });

  // 全局快捷键
  var hkRecording = null;                 // { key, btn, cancelBtn } 录制中
  document.addEventListener('keydown', function (e) {
    if (hkRecording) {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { stopRecord(false); return; }
      if (e.key === 'Backspace') { stopRecord(true, HK_OFF); return; }   // Backspace = 关闭该快捷键
      if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.shiftKey) {  // Enter = 保存刚录的组合键
        if (hkRecording.pending) stopRecord(true, hkRecording.pending);
        return;
      }
      var name = evKeyName(e);
      if (!name || name === 'Ctrl' || name === 'Alt' || name === 'Shift') return;   // 只按了修饰键，等真正的键
      hkRecording.pending = name;
      hkRecording.btn.textContent = name + '（Enter 保存）';
      return;
    }
    if (isTyping(e.target)) return;
    var name = evKeyName(e);
    if (!name) return;
    for (var action in hotkeys) {
      if (hotkeys[action] && hotkeys[action] === name) { e.preventDefault(); runHotkey(action); return; }
    }
  }, true);
  function stopRecord(commit, name) {
    if (!hkRecording) return;
    var rec = hkRecording; hkRecording = null;
    rec.btn.classList.remove('rec');
    if (commit && name) {
      var off = (name === HK_OFF);
      if (!rec.global) hotkeys[rec.key] = off ? '' : name;   // 软件内键才进 hotkeys（全局键由 C# 注册）
      NE.setSetting(rec.key, off ? HK_OFF : name);
      applyLiveSetting(rec.key, off ? HK_OFF : name);
      rec.btn.textContent = off ? (rec.global ? '未设置' : '已关闭') : name;
      rec.btn.classList.toggle('off', off);
    } else {
      var cur = rec.global ? String(cfgGet(appSettings, rec.key, '') || '') : hotkeys[rec.key];
      if (cur === HK_OFF) cur = '';
      rec.btn.textContent = cur ? cur : (rec.global ? '未设置' : '已关闭');
      rec.btn.classList.toggle('off', !cur);
    }
  }

  // ---- 歌词页内的“歌词显示设置”面板（可视化实时调整）----
  function npBuildSettings() {
    var box = npEl('np-settings-body'); if (!box) return;
    box.innerHTML = '';
    var s = appSettings || {};
    function persist(k, v) { NE.setSetting(k, v); npApplyStyleFromState(); if (npLines.length) npRenderLyric(npLines); }
    function row(label) {
      var r = el('div', 'nps-row'); r.appendChild(el('label', 'nps-label', label)); box.appendChild(r); return r;
    }
    function addSwitch(label, key, field, def) {
      var r = row(label);
      var t = el('div', 'nps-switch' + (lyStyles[field] ? ' on' : ''));
      r.appendChild(t);
      t.onclick = function () {
        var on = !t.classList.contains('on'); t.classList.toggle('on', on);
        lyStyles[field] = on;
        if (field === 'glow' && on) { lyStyles.shadow = false; NE.setSetting('lyric_shadow', 'false'); }
        if (field === 'shadow' && on) { lyStyles.glow = false; NE.setSetting('lyric_glow', 'false'); }
        persist(key, on ? 'true' : 'false');
        npBuildSettings();                       // 互斥项要刷新另一个开关的状态
      };
    }
    function addRange(label, key, field, lo, hi) {
      var r = row(label);
      r.classList.add('nps-row-rng');
      var val = el('span', 'nps-val', String(lyStyles[field]));
      var i = el('input'); i.type = 'range'; i.min = lo; i.max = hi; i.value = lyStyles[field];
      i.oninput = function () { val.textContent = i.value; lyStyles[field] = Number(i.value); npApplyStyleFromState(); };
      i.onchange = function () { persist(key, i.value); };
      r.appendChild(i); r.appendChild(val);
    }
    function addSelect(label, key, field, opts, onChange) {
      var r = row(label);
      r.classList.add('nps-row-sel');
      var box = el('div', 'cust-select nps-cust');
      var cur = opts[0];
      opts.forEach(function (o) { if (o.v === lyStyles[field]) cur = o; });
      var v = el('div', 'cs-value');
      v.innerHTML = '<span>' + esc(cur.t) + '</span><i class="ic">&#xE70D;</i>';
      var list = el('div', 'cs-list');
      opts.forEach(function (o) {
        var it = el('div', 'cs-item' + (o.v === lyStyles[field] ? ' sel' : ''), esc(o.t));
        it.onclick = function (e) {
          e.stopPropagation();
          box.classList.remove('open');
          lyStyles[field] = o.v;
          v.querySelector('span').textContent = o.t;
          Array.prototype.forEach.call(list.children, function (x) { x.classList.remove('sel'); });
          it.classList.add('sel');
          persist(key, o.v);
          if (onChange) onChange(o.v);
        };
        list.appendChild(it);
      });
      v.onclick = function (e) {
        e.stopPropagation();
        var wasOpen = box.classList.contains('open');
        document.querySelectorAll('.cust-select.open').forEach(function (x) { x.classList.remove('open'); });
        if (wasOpen) return;
        // 下方空间不足就向上弹，避免被面板边缘裁掉
        var bodyEl = npEl('np-settings-body');
        var bb = box.getBoundingClientRect();
        var limit = bodyEl ? bodyEl.getBoundingClientRect().bottom : window.innerHeight;
        var need = Math.min(list.children.length, 6) * 34 + 16;
        box.classList.toggle('drop-up', (limit - bb.bottom) < need);
        box.classList.add('open');
      };
      document.addEventListener('click', function () { box.classList.remove('open'); });
      box.appendChild(v); box.appendChild(list); r.appendChild(box);
    }
    // ---- 字体设置 ----
    box.appendChild(el('div', 'nps-title', '字体设置'));
    addSelect('字体效果', 'lyric_font_effect', 'fontEffect', [
      { v: 'none', t: '无' }, { v: 'glow', t: '辉光' }, { v: 'shadow', t: '阴影' }
    ], function (v) {
      // 兼容旧的两项独立设置：同步写回 lyric_glow / lyric_shadow，其他读取方行为不变
      lyStyles.glow = v === 'glow';
      lyStyles.shadow = v === 'shadow';
      NE.setSetting('lyric_glow', lyStyles.glow ? 'true' : 'false');
      NE.setSetting('lyric_shadow', lyStyles.shadow ? 'true' : 'false');
      npApplyStyleFromState();
    });
    addRange('主行字号', 'lyric_font_size', 'fontSize', 14, 56);
    addRange('罗马音字号', 'lyric_romaji_size', 'roSize', 8, 40);
    addRange('译文字号', 'lyric_trans_size', 'trSize', 8, 40);

    // ---- 歌词排版 ----
    box.appendChild(el('div', 'nps-title', '歌词排版'));
    addSelect('歌词排列', 'lyric_layout', 'layout', [{ v: 'vertical', t: '竖向' }, { v: 'curved', t: '旋转弧形' }]);
    addRange('排列曲率', 'lyric_curve', 'curve', 0, 100);
    addSwitch('显示翻译', 'lyric_show_translation', 'showTr');
    addSwitch('显示罗马音', 'lyric_show_romaji', 'showRo');
    addSwitch('非当前行模糊', 'lyric_blur', 'blur');
    addRange('模糊程度', 'lyric_blur_amount', 'blurAmt', 0, 100);

    // ---- 逐字动画 ----
    box.appendChild(el('div', 'nps-title', '逐字动画'));
    addSwitch('逐字动画', 'lyric_char_anim', 'charAnim');
    addSelect('逐字动画样式', 'lyric_char_style', 'charStyle', [
      { v: 'jump', t: '字符上跳' }, { v: 'pulse', t: '缩放脉冲' }, { v: 'glow', t: '颜色高亮' },
      { v: 'fade', t: '逐字浮现' }, { v: 'fill', t: '仅逐字填充' }
    ]);
    addRange('跳动强度', 'lyric_char_power', 'charPower', 0, 100);
    addSelect('动画曲线', 'lyric_ease', 'ease', [
      { v: 'smooth', t: '平滑' }, { v: 'sharp', t: '急促' }, { v: 'gentle', t: '温和' }, { v: 'easeout', t: '缓出' }
    ]);

    // ---- 背景特效 ----
    box.appendChild(el('div', 'nps-title', '背景特效'));
    addSelect('背景样式', 'np_bg_style', 'bgStyle', [
      { v: 'cover', t: '歌词封面' }, { v: 'color', t: '纯色' }, { v: 'fluid', t: '动态' }
    ]);
    addRange('流动速度', 'np_bg_flow_speed', 'flowSpeed', 0, 100);
    addRange('背景模糊度', 'perf_bg_blur_amount', 'bgBlurAmt', 0, 100);
    addSwitch('音乐律动（频谱）', 'vz_enabled', 'vz');
    addSelect('律动样式', 'vz_style', 'vzStyle', [
      { v: 'bars', t: '柱状' }, { v: 'ring', t: '环形（绕封面）' }, { v: 'wave', t: '波形' }
    ]);
    addRange('律动强度', 'vz_strength', 'vzStrength', 0, 100);
    addRange('灵敏度', 'vz_sens', 'vzSens', 20, 200);
  }
  function npToggleSettings(force) {
    var p = npEl('np-settings'); if (!p) return;
    var on = (force === undefined) ? !p.classList.contains('show') : !!force;
    if (on) { npBuildSettings(); npBarPoke(); }   // 面板一开就把控制条/齿轮唤回来，且面板开着时齿轮不参与自动收起
    p.classList.toggle('show', on);
    p.setAttribute('aria-hidden', on ? 'false' : 'true');
    var g = npEl('np-gear'); if (g) g.classList.toggle('on', on);
  }

  function closeNowPlaying() {
    var np = npEl('np'); if (!np) return;
    npToggleSettings(false);
    var wrap = document.querySelector('#np .np-cover-wrap');
    var from = document.getElementById('pl-cover-wrap');
    if (wrap && from) {                          // 收起时反向飞回 dock
      var a = from.getBoundingClientRect(), b = wrap.getBoundingClientRect();
      if (a.width && b.width) {
        var s = Math.max(.12, Math.min(a.width / b.width, a.height / b.height));
        var dx = (a.left + a.width / 2) - (b.left + b.width / 2);
        var dy = (a.top + a.height / 2) - (b.top + b.height / 2);
        // 收起飞回：过渡曲线在 CSS（.np-fly-out），不再写内联 transition
        wrap.classList.remove('np-fly-in', 'np-no-trans');
        wrap.classList.add('np-fly-out');
        wrap.style.transformOrigin = 'center';
        wrap.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + s + ')';
        wrap.style.opacity = '.6';
      }
    }
    npOpen = false;
    np.classList.remove('show');
    np.setAttribute('aria-hidden', 'true');
    setTimeout(function () {
      if (npOpen) return;
      var w = document.querySelector('#np .np-cover-wrap');
      if (w) {
        // 收尾复位：回到无过渡状态，避免下次打开时残留 transform/opacity（过渡开关同样走 class）
        w.classList.remove('np-fly-out', 'np-fly-in');
        w.classList.add('np-no-trans');
        w.style.transform = 'none';
        w.style.opacity = '';
      }
    }, 460);
    try { setTimeout(function () { if (!npOpen) document.getElementById('np').classList.add('hidden'); }, 420); } catch (e) { }
  }

  // 旧的 go('lyric') 也走全窗口歌词页
  async function goLyric() { return openNowPlaying(); }
  // ---- 新建歌单：输入名称 → 调 playlist/create → 回到我的歌单刷新 ----
  function createPlaylistDialog() {
    var mask = el('div','modal-mask');
    mask.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true">'
      + '<div class="modal-head"><span class="modal-dot"></span><h3>新建歌单</h3></div>'
      + '<div class="modal-body"><p>输入歌单名称（最多 40 个字）：</p>'
      + '<input class="modal-input" type="text" maxlength="40" placeholder="歌单名称" autocomplete="off"></div>'
      + '<div class="modal-foot"><button class="action-btn ghost" data-x="cancel">取消</button>'
      + '<button class="action-btn" data-x="ok">创建</button></div></div>';
    document.body.appendChild(mask);
    requestAnimationFrame(function () { requestAnimationFrame(function () { mask.classList.add('show'); }); });
    var input = mask.querySelector('.modal-input');
    function close() {
      mask.classList.remove('show');
      setTimeout(function () { try { document.body.removeChild(mask); } catch (e) { } }, 240);
    }
    function submit() {
      var name = (input.value || '').trim();
      if (!name) { toast('请输入歌单名称'); try { input.focus(); } catch (e) { } return; }
      close();
      createPlaylist(name);
    }
    mask.querySelector('[data-x=cancel]').onclick = close;
    mask.querySelector('[data-x=ok]').onclick = submit;
    input.onkeydown = function (e) {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    };
    mask.onclick = function (e) { if (e.target === mask) close(); };
    setTimeout(function () { try { input.focus(); } catch (e) { } }, 260);
  }

  async function createPlaylist(name) {
    try {
      var args = { name: name, privacy: '0' };
      var r = await NE.api('playlist/create', args, true);
      var code = r && (r.code || (r.data && r.data.code));
      if (code !== 200) {
        r = await NE.api('playlist/create', args);
        code = r && (r.code || (r.data && r.data.code));
      }
      var ok = code === 200 || (r && (r.playlist || r.id));
      if (!ok) throw new Error((r && r.message) ? r.message : ('code=' + code));
      toast('歌单《' + name + '》已创建');
      if (curView === 'liked') go('liked');
    } catch (e) {
      toast('创建歌单失败: ' + (e && e.message ? e.message : e));
    }
  }

  // 我的歌单：登录后展示账号下的歌单（创建 + 收藏）
  async function goLiked() {
    loading();
    const html = el('div','page'); html.appendChild(el('h2','page-title','我的歌单'));
    try {
      const st = await NE.loginStatus();
      const uid = (st && st.data && st.data.profile && st.data.profile.userId)
        || (st && st.profile && st.profile.userId) || 0;
      if (!uid) {
        html.appendChild(el('p','muted','登录后可以查看你创建和收藏的歌单'));
        const b = el('button','action-btn','去登录'); b.onclick = () => { document.querySelectorAll('#sidebar a').forEach(x=>x.classList.remove('on')); go('account'); };
        html.appendChild(b);
      } else {
        const r = await NE.userPlaylist(uid, 200);
        const list = (r && r.playlist) || [];
        const sub = (r && r.playlist && r.playlist.length) ? '' : '';
        // 新建歌单按钮
        const row = el('div','action-row');
        const nb = el('button','action-btn','新建歌单');
        nb.type = 'button';
        nb.onclick = createPlaylistDialog;
        row.appendChild(nb);
        html.appendChild(row);
        html.appendChild(el('p','muted','共 ' + list.length + ' 个歌单'));
        const grid = el('div','pl-grid');
        list.forEach(p => grid.appendChild(playlistCard(p, true)));
        html.appendChild(grid);
      }
    } catch (e) { html.appendChild(el('div','big-load','加载失败: ' + e.message)); }
    view.innerHTML=''; view.appendChild(html);
  }
  async function goAccount() {
    loading();
    const html = el('div','page'); html.appendChild(el('h2','page-title','账号'));
    try {
      const st = await NE.loginStatus();
      const d = (st && st.data) || st || {};
      const p = d.profile || {};
      if (p.userId) {
        html.appendChild(el('div','account-info',
          '<img class="acc-avatar"' + imgSrc(p.avatarUrl, '?param=120y120') + ' alt="">'
          + '<div><div class="acc-nick">' + esc(p.nickname || '') + '</div>'
          + '<div class="acc-sub">已登录 · uid=' + p.userId + '</div></div>'));
        const out = el('button','action-btn','退出登录');
        out.onclick = async () => {
          try { await NE.logout(); } catch (e) { }
          NE.post({ type:'save_cookie', cookie:'' });
          toast('已退出登录'); go('account');
        };
        html.appendChild(out);
      } else {
        html.appendChild(el('p','muted','未登录 —— 用手机上的网易云音乐 App 扫描二维码登录'));
        const card = el('div','qr-card');
        const img = el('img','qr-img');
        const mask = el('div','qr-mask');
        const stat = el('div','qr-status','');
        const btn = el('button','action-btn','获取二维码');
        card.appendChild(img); card.appendChild(mask);
        html.appendChild(card); html.appendChild(stat); html.appendChild(btn);

        let polling = false, unikey = '';
        function stop() { polling = false; }
        async function poll() {
          if (!polling) return;
          try {
            const ch = await NE.loginQrCheck(unikey);
            const code = ch && ch.code;
            if (code === 800) { stop(); stat.textContent = '二维码已过期，请点「刷新二维码」'; mask.className = 'qr-mask show'; mask.textContent = '已过期'; return; }
            if (code === 801) stat.textContent = '等待扫码…';
            else if (code === 802) stat.textContent = '已扫码，请在手机上确认登录';
            else if (code === 803) {
              stop();
              if (ch.cookie) NE.post({ type: 'save_cookie', cookie: ch.cookie });
              stat.textContent = '登录成功，正在加载…'; toast('登录成功');
              setTimeout(function () { go('account'); }, 500);
              return;
            }
          } catch (e) { }
          setTimeout(poll, 2500);
        }
        async function start() {
          stop();
          img.removeAttribute('src');
          mask.className = 'qr-mask show'; mask.textContent = '正在获取…';
          stat.textContent = '正在获取二维码…';
          try {
            const k = await NE.loginQrKey();
            unikey = (k && k.data && k.data.unikey) || (k && k.unikey) || '';
            if (!unikey) throw new Error('未取到二维码 key');
            const c = await NE.loginQrCreate(unikey);
            const qrimg = (c && c.data && c.data.qrimg) || (c && c.qrimg) || '';
            if (!qrimg) throw new Error('未取到二维码图片');
            img.src = qrimg;
            mask.className = 'qr-mask'; mask.textContent = '';
            stat.textContent = '请用网易云音乐 App 扫码';
            btn.textContent = '刷新二维码';
            polling = true; poll();
          } catch (e) {
            mask.className = 'qr-mask show'; mask.textContent = '获取失败';
            stat.textContent = '获取二维码失败：' + e.message;
          }
        }
        btn.onclick = start;
        start();
      }
    } catch (e) { html.appendChild(el('div','big-load','获取登录状态失败')); }
    view.innerHTML = ''; view.appendChild(html);
  }


  // 下载目录：路径框引用（folder_picked 回来后原地刷新，不用整页重绘）
  let dlDirEl = null;
  let dlDir = '';
  // 缓存（[Cache] 段）：位置框 + 占用条引用
  let cacheDirPath = '', cacheDirEl = null, cacheUsageEl = null;
  function renderCacheUsage() {
    if (!cacheUsageEl) return;
    var used = Number((appSettings && appSettings.cacheSizeMb) || 0) || 0;
    var lim = Number((appSettings && appSettings.cacheLimitMb) || 1024) || 1024;
    var pct = Math.max(0, Math.min(100, lim > 0 ? (used / lim * 100) : 0));
    cacheUsageEl.fill.style.width = pct.toFixed(1) + '%';
    cacheUsageEl.fill.classList.toggle('warn', pct >= 85);
    cacheUsageEl.txt.textContent = used.toFixed(1) + ' MB / ' + lim + ' MB（' + pct.toFixed(0) + '%）';
  }
  function refreshCacheUsage() {
    NE.getSettings().then(function (ns) {
      if (!ns) return;
      try { appSettings.cacheSizeMb = ns.cacheSizeMb; appSettings.cacheLimitMb = ns.cacheLimitMb; if (ns.cacheDir) appSettings.cacheDir = ns.cacheDir; } catch (e) { }
      cacheDirPath = ns.cacheDir || cacheDirPath;
      if (cacheDirEl) { cacheDirEl.textContent = cacheDirPath || '（默认 temp）'; cacheDirEl.title = cacheDirPath; }
      renderCacheUsage();
    }).catch(function () { });
  }
  async function goSettings() {
    loading();
    var s = await NE.getSettings();
    var html = el('div','page');
    html.appendChild(el('h2','page-title','设置'));
    // 每个分组都登记一下，最后在标题下面生成一排「快捷跳转」按钮
    var navItems = [];
    function group(title, rows) {
      var g = el('div','set-group');
      g.id = 'setg-' + navItems.length;
      navItems.push({ id: g.id, t: title });
      g.appendChild(el('h3','',title));
      rows.forEach(function(r){ g.appendChild(r); });
      return g;
    }
    function sw(label, key, val) { var r = el('div','set-row'); r.appendChild(el('label','',label)); var t = el('div','set-switch'+(val?' on':'')); t.setAttribute('data-key', key); t.onclick = function(){ var on=!t.classList.contains('on'); t.classList.toggle('on',on); NE.setSetting(key, on?'true':'false'); applyLiveSetting(key, on?'true':'false'); applyLiveSetting(key, on?'true':'false'); }; r.appendChild(t); return r; }
    // 原生 <select> 的弹层在 WebView2 里定位会飘，这里统一用自定义下拉
    function sel(label, key, val, opts, onPick) { return custSel(label, key, val, opts, onPick); }
    function txt(label, key, val) { var r = el('div','set-row'); r.appendChild(el('label','',label)); var i=el('input'); i.type='text'; i.value=val||''; i.onchange=function(){ NE.setSetting(key, i.value); applyLiveSetting(key, i.value); }; r.appendChild(i); return r; }
    // 自定义范围的滑条（用于动画速率这类非 0-100 的项）
    // 滑块 + 数值作为一个整体靠右（数值紧贴滑块，符合滑块控件规范）
    function ctlRow(ctrl, valEl) {
      var g = el('div','set-ctl');
      g.appendChild(ctrl); if (valEl) g.appendChild(valEl);
      return g;
    }
    function rng2(label, key, val, min, max, suffix, step) {
      suffix = suffix || '';
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var i2 = el('input'); i2.type='range'; i2.min=min; i2.max=max; i2.step=step||5; i2.value=val;
      var vEl = el('span','set-value', val + suffix);
      i2.oninput = function(){ vEl.textContent = i2.value + suffix; NE.setSetting(key, i2.value); applyLiveSetting(key, i2.value); };
      r.appendChild(ctlRow(i2, vEl)); return r;
    }
    // 数字输入框：比滑块精确；非法输入弹提示并还原
    function numRow(label, key, val, min, max, suffix) {
      suffix = suffix || '';
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var i = el('input'); i.type='number'; i.className='set-num'; i.step=1; i.min=min; i.max=max; i.value=val;
      var unit = el('span','set-value', suffix);
      i.onchange = function () {
        var v = parseInt(i.value, 10);
        if (!isFinite(v) || v < min || v > max) { i.value = String(val); toast('请输入 ' + min + ' ~ ' + max + ' 之间的整数'); return; }
        val = v; i.value = String(v);
        NE.setSetting(key, v);
        applyLiveSetting(key, v);
      };
      r.appendChild(ctlRow(i, unit)); return r;
    }
    function rng(label, key, val) {
      var v0 = (val === undefined || val === null || val === '') ? 80 : Number(val);
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var i = el('input'); i.type='range'; i.min=0; i.max=100; i.value=v0;
      var vEl = el('span','set-value', String(v0));
      i.oninput = function(){ vEl.textContent = i.value; NE.setSetting(key, i.value); applyLiveSetting(key, i.value); };
      r.appendChild(ctlRow(i, vEl)); return r;
    }
    function info(label, value) {
      var r = el('div','set-row');
      r.appendChild(el('label','',label));
      if (value !== undefined) r.appendChild(el('span','set-value', esc(String(value))));
      return r;
    }
    // 反馈：设置页只放一个入口按钮，点了弹二级窗口，再点按钮用系统浏览器打开 GitHub 新建 issue 页
    function feedbackRow() {
      var r = el('div','set-row');
      r.appendChild(el('label','','反馈'));
      var b = el('button','action-btn','反馈');
      b.type = 'button';
      b.onclick = function (e) { e.stopPropagation(); feedbackDialog(); };
      r.appendChild(b);
      return r;
    }
    function feedbackDialog() {
      var mask = el('div','modal-mask');
      mask.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true">'
        + '<div class="modal-head"><span class="modal-dot"></span><h3>' + esc(T('反馈')) + '</h3></div>'
        + '<div class="modal-body"><p>' + esc(T('点击下方按钮将打开浏览器进入反馈界面,若无法访问请尝试使用魔法')) + '</p></div>'
        + '<div class="modal-foot"><button class="action-btn" data-x="open">' + esc(T('打开反馈')) + '</button></div></div>';
      document.body.appendChild(mask);
      // 新建元素如果直接带 show，浏览器会把它当成初始终态，opacity/transform 的 transition 不会触发。
      // 先挂到 DOM，下一帧再加 show，才能看到遮罩淡入 + 卡片上滑的回弹过渡。
      requestAnimationFrame(function () { requestAnimationFrame(function () { mask.classList.add('show'); }); });
      function close() {
        mask.classList.remove('show');   // 先播退出过渡
        setTimeout(function () { try { document.body.removeChild(mask); } catch (e) { } }, 240);
      }
      mask.querySelector('[data-x=open]').onclick = function () {
        close();
        NE.post({ type: 'open_repo', name: 'github', page: 'issues' });
      };
      mask.onclick = function (e) { if (e.target === mask) close(); };   // 只有一个按钮，留个点遮罩关闭的退路
      return mask;
    }
    // 开源仓库：两个圆形品牌图标按钮，点了让 C# 用系统默认浏览器打开（前端不传任意 URL）
    function repoRow(s) {
      var r = el('div','set-row');
      r.appendChild(el('label','','开源仓库'));
      var box = el('div','repo-btns');
      [['github', SVG.github, 'GitHub', s.repoGithub], ['gitee', SVG.gitee, 'Gitee', s.repoGitee]].forEach(function (it) {
        var b = el('button','repo-btn', it[1]);
        b.type = 'button';
        b.title = it[2] + ' 仓库：' + (it[3] || '');
        b.onclick = function () { NE.post({ type: 'open_repo', name: it[0] }); };
        box.appendChild(b);
      });
      r.appendChild(box);
      return r;
    }
    // 设置组里的说明行：和快捷键那段的 .muted 同款
    function hint(text) { return el('p','muted', text); }
    // 子项容器：visible=false 时整块收起（和「鼠标特效」的 fx-detail 一个做法）
    function subBlock(rows, visible) {
      var d = el('div','set-detail'+(visible ? '' : ' hidden'));
      (rows || []).forEach(function (row) { if (row) d.appendChild(row); });
      return d;
    }
    // 主开关 + 它的子项：关掉就收起子项，子项里放开关/滑条/下拉都行
    function masterSw(label, key, val, subRows, onToggle) {
      var box = el('div','set-block');
      var row = el('div','set-row');
      row.appendChild(el('label','',label));
      var t = el('div','set-switch'+(val ? ' on' : '')); t.title = label;
      t.setAttribute('data-key', key);   // 供 C# 广播状态时反查（见 desktop_lyric_state）
      row.appendChild(t);
      var d = subBlock(subRows, val);
      box.appendChild(row); box.appendChild(d);
      t.onclick = function () {
        var on = !t.classList.contains('on');
        t.classList.toggle('on', on);
        d.classList.toggle('hidden', !on);
        NE.setSetting(key, on ? 'true' : 'false');
        if (onToggle) { try { onToggle(on); } catch (e) { } }
        else { applyLiveSetting(key, on ? 'true' : 'false'); }
      };
      return box;
    }
    // 下载目录：路径显示框 + 「选择…」（C# 弹图形化文件夹选择器）+「打开文件夹」
    // 缓存（[Cache] 段）：位置 + 上限 + 实际占用条
    function cacheDirRow() {
      var r = el('div','set-row');
      r.appendChild(el('label','','缓存位置'));
      var ctl = el('div','dir-ctl');
      cacheDirPath = s.cacheDir || '';
      var box = el('div','dir-path', cacheDirPath || '（默认 temp）');
      box.title = cacheDirPath;
      cacheDirEl = box;
      var bPick = el('button','dir-btn','选择…');
      bPick.onclick = function (e) { e.stopPropagation(); NE.post({ type: 'pick_folder', key: 'cacheDir' }); };
      var bClear = el('button','dir-btn','清空缓存');
      bClear.onclick = function (e) {
        e.stopPropagation();
        NE.post({ type: 'cache_clear' });
        setTimeout(function () { try { appSettings.cacheSizeMb = 0; renderCacheUsage(); } catch (er) { } }, 60);
        setTimeout(refreshCacheUsage, 500);
      };
      ctl.appendChild(box); ctl.appendChild(bPick); ctl.appendChild(bClear);
      r.appendChild(ctl);
      return r;
    }
    function cacheUsageRow() {
      var r = el('div','set-row');
      r.appendChild(el('label','','缓存占用'));
      var wrap = el('div','cache-usage');
      var bar = el('div','cache-bar');
      var fill = el('div','cache-fill');
      bar.appendChild(fill);
      var txt = el('span','cache-txt','—');
      wrap.appendChild(bar); wrap.appendChild(txt);
      cacheUsageEl = { fill: fill, txt: txt };
      renderCacheUsage();
      setTimeout(refreshCacheUsage, 80);       // 进设置页刷一次真实占用
      r.appendChild(wrap);
      return r;
    }
    function dirRow() {
      var r = el('div','set-row');
      r.appendChild(el('label','','下载目录'));
      var ctl = el('div','dir-ctl');
      dlDir = s.downloadDir || '';
      var box = el('div','dir-path', dlDir || '（未设置）');
      box.title = dlDir;
      dlDirEl = box;
      var bPick = el('button','dir-btn','选择…');
      bPick.onclick = function (e) { e.stopPropagation(); NE.post({ type:'pick_folder' }); };
      var bOpen = el('button','dir-btn','打开文件夹');
      bOpen.onclick = function (e) {
        e.stopPropagation();
        if (!dlDir) { toast('还没有设置下载目录'); return; }
        NE.post({ type:'open_folder' });
      };
      ctl.appendChild(box); ctl.appendChild(bPick); ctl.appendChild(bOpen);
      r.appendChild(ctl);
      return r;
    }
    // 字体下拉：列本机所有字体（C# 用 GDI 枚举后随 settings 一起下发）
    function fontOpts(cur) {
      var list = [{ v: '', t: '默认' }];
      var fonts = (s && s.fonts) || [];
      fonts.forEach(function (f) { list.push({ v: f, t: f }); });
      if (cur && fonts.indexOf(cur) < 0) list.splice(1, 0, { v: cur, t: cur + '（本机没装）' });
      return list;
    }
    function fontRow(label, key, val, onPick) {
      return custSel(label, key, val, fontOpts(String(val || '')), onPick);
    }
    // 桌面歌词的常用色（第一个是洛天依官方应援色「天依蓝」#66CCFF）
    var DL_TEXT_COLORS = [
      { c: '#66ccff', t: '天依蓝' },
      { c: '#a8e6ff', t: '天依浅蓝' },
      { c: '#ffffff', t: '纯白' },
      { c: '#d6dbe6', t: '银灰' },
      { c: '#ffd75e', t: '暖黄' },
      { c: '#ffa45b', t: '橘' },
      { c: '#ff9ec4', t: '樱粉' },
      { c: '#ff7a7a', t: '珊瑚红' },
      { c: '#b79bff', t: '紫' },
      { c: '#7be3c8', t: '薄荷' }
    ];
    var DL_STROKE_COLORS = [
      { c: '#000000', t: '纯黑' },
      { c: '#0a2a44', t: '天依深蓝' },
      { c: '#1b1f2a', t: '墨灰' },
      { c: '#3a2a12', t: '深棕' },
      { c: '#66ccff', t: '天依蓝' },
      { c: '#ffffff', t: '纯白' }
    ];
    function normHex(v, def) {
      var s = String(v || '').trim().toLowerCase();
      return /^#[0-9a-f]{6}$/.test(s) ? s : def;
    }
    // 颜色行：一排预设色块（悬停出名字）+ 取色器，两者互相同步
    function colorRow2(label, key, val, presets, def) {
      def = def || '#ffffff';
      var r = el('div','set-row');
      r.appendChild(el('label','',label));
      var ctl = el('div','color-ctl');
      var cur = normHex(val, def);
      var sws = [];
      if (presets && presets.length) {
        var strip = el('div','swatches');
        presets.forEach(function (p) {
          var s = el('span','sw' + (p.c.toLowerCase() === cur ? ' on' : ''));
          s.style.background = p.c;
          s.title = (p.t ? p.t + ' ' : '') + p.c.toUpperCase();
          s.onclick = function (e) { e.stopPropagation(); pick(p.c); };
          sws.push({ el: s, c: p.c.toLowerCase() });
          strip.appendChild(s);
        });
        ctl.appendChild(strip);
      }
      var i = el('input'); i.type = 'color'; i.value = cur;
      i.onchange = function () { pick(i.value); };
      ctl.appendChild(i);
      r.appendChild(ctl);
      function pick(hex) {
        var h = normHex(hex, def);
        i.value = h;
        sws.forEach(function (x) { x.el.classList.toggle('on', x.c === h); });
        NE.setSetting(key, h);
      }
      return r;
    }
    // ---- 桌面歌词颜色：单色 / 双色 / 四色 / 自定义渐变 ----
    // 四色「四角」= 沿对角线的四色渐变（C# 侧同样实现：WinUI 的文本只能吃一个画刷，没有网格渐变）
    var DL_GRAD_PRESETS = [
      { n: '紫雾', c: ['#b18fd8', '#8d84b1', '#c98fc0', '#a67eac'] },
      { n: '钢蓝', c: ['#8fa2c6', '#7f8ead', '#7f9fc0', '#8190ad'] },
      { n: '暖橙', c: ['#cfa184', '#b28d79', '#c98a63', '#b2907f'] },
      { n: '青绿', c: ['#7fc39c', '#659c7b', '#86c2b0', '#789c9a'] }
    ];
    var DL_DEF_COLORS = ['#ffffff', '#66ccff', '#ff9ec4', '#ffd75e', '#b79bff', '#7be3c8'];
    function dlColorSection() {
      var host = el('div', 'dl-color');
      var mode = String(cfgGet(s, 'dl_color_mode', 'single') || 'single');
      if (mode !== 'dual' && mode !== 'quad' && mode !== 'custom' && mode !== 'flow' && mode !== 'fluid') mode = 'single';
      var flowSpeed = Number(cfgGet(s, 'dl_flow_speed', 40)); if (!isFinite(flowSpeed)) flowSpeed = 40;
      flowSpeed = Math.max(1, Math.min(100, Math.round(flowSpeed)));
      var fluidTurb = Number(cfgGet(s, 'dl_fluid_turb', 50)); if (!isFinite(fluidTurb)) fluidTurb = 50;
      fluidTurb = Math.max(0, Math.min(100, Math.round(fluidTurb)));
      var st = {
        dir: String(cfgGet(s, 'dl_color_dir', 'lr') || 'lr'),
        angle: Number(cfgGet(s, 'dl_color_angle', 90)) || 90,
        count: Math.max(2, Math.min(64, Number(cfgGet(s, 'dl_color_count', 4)) || 4)),
        colors: [], positions: []
      };
      for (var ci = 0; ci < 64; ci++) {
        st.colors.push(normHex(cfgGet(s, 'dl_color_' + (ci + 1), ''), DL_DEF_COLORS[ci % DL_DEF_COLORS.length]));
        var pv = cfgGet(s, 'dl_color_pos_' + (ci + 1), '');
        st.positions.push(pv === '' || pv === null || pv === undefined ? null : Number(pv));
      }
      if (mode === 'single') st.colors[0] = normHex(cfgGet(s, 'dl_color', '#ffffff'), '#ffffff');
      if (st.dir !== 'tb' && st.dir !== 'diag') st.dir = 'lr';
      if (mode === 'dual' && st.dir === 'diag') st.dir = 'lr';   // 双色没有四角

      function save(k, v) { NE.setSetting(k, v); }
      function stopCount() { return mode === 'single' ? 1 : (mode === 'dual' ? 2 : (mode === 'quad' || mode === 'flow' || mode === 'fluid' ? 4 : st.count)); }
      function colorAt(i) { return normHex(st.colors[i], DL_DEF_COLORS[i % DL_DEF_COLORS.length]); }
      function gradDeg() { return mode === 'custom' ? (st.angle + 90) + 'deg' : (st.dir === 'tb' ? '180deg' : (st.dir === 'diag' ? '135deg' : '90deg')); }

      function previewEl() {
        var p = el('div', 'dl-preview');
        var cols = [];
        for (var i = 0; i < stopCount(); i++) cols.push(colorAt(i));
        p.style.background = 'linear-gradient(' + gradDeg() + ',' + cols.join(',') + ')';
        // 动态模式的预览条自己也动起来，让人一眼看出这不是静态渐变
        if (mode === 'flow' || mode === 'fluid') p.classList.add('dyn');
        return p;
      }

      function rowMode() {
        return sel('颜色模式', 'dl_color_mode', mode, [
          { v: 'single', t: '单色' }, { v: 'dual', t: '双色' },
          { v: 'quad', t: '四色' }, { v: 'custom', t: '自定义' },
          { v: 'flow', t: '流光（动态）' }, { v: 'fluid', t: '流体（动态）' }
        ], function (v) {
          mode = v;
          save('dl_color_mode', v);
          if (v === 'dual') { st.dir = 'lr'; save('dl_color_dir', 'lr'); }
          if (v === 'quad' && st.dir === 'lr') { st.dir = 'diag'; save('dl_color_dir', 'diag'); }
          if (v === 'quad') { st.count = 4; save('dl_color_count', 4); }
          // 动态模式同样用 4 个色标当调色板；流光默认走四角方向，流体没有方向概念
          if (v === 'flow' || v === 'fluid') { st.count = 4; save('dl_color_count', 4); }
          if (v === 'flow' && st.dir === 'lr') { st.dir = 'diag'; save('dl_color_dir', 'diag'); }
          if (v === 'fluid') { st.dir = 'lr'; save('dl_color_dir', 'lr'); }
          rebuild();
        });
      }

      function rowPreset() {
        var r = el('div', 'set-row');
        r.appendChild(el('label', '', '渐变预设'));
        var box = el('div', 'dl-presets');
        DL_GRAD_PRESETS.forEach(function (p) {
          var b = el('button', 'dl-preset');
          b.type = 'button';
          b.title = p.n;
          b.style.background = 'linear-gradient(135deg,' + p.c.join(',') + ')';
          b.onclick = function (e) {
            e.stopPropagation();
            mode = 'quad'; st.dir = 'diag'; st.count = 4;
            save('dl_color_mode', 'quad'); save('dl_color_dir', 'diag'); save('dl_color_count', 4);
            p.c.forEach(function (c, i) { st.colors[i] = c; st.positions[i] = null; save('dl_color_' + (i + 1), c); save('dl_color_pos_' + (i + 1), ''); });
            rebuild();
          };
          box.appendChild(b);
        });
        r.appendChild(box);
        return r;
      }

      function rowDir() {
        var opts = mode === 'dual'
          ? [{ v: 'lr', t: '左右' }, { v: 'tb', t: '上下' }]
          : [{ v: 'lr', t: '左右' }, { v: 'tb', t: '上下' }, { v: 'diag', t: '四角（对角）' }];
        return sel('渐变方向', 'dl_color_dir', st.dir, opts, function (v) { st.dir = v; save('dl_color_dir', v); rebuild(); });
      }

      function rowCount() {
        var r = el('div', 'set-row');
        r.appendChild(el('label', '', '色标数量'));
        var i = el('input'); i.type = 'number'; i.className = 'set-num'; i.min = 2; i.max = 64; i.step = 1; i.value = st.count;
        i.onchange = function () {
          var v = parseInt(i.value, 10);
          if (!isFinite(v) || v < 2 || v > 64) { i.value = String(st.count); toast('请输入 2 ~ 64 之间的整数'); return; }
          st.count = v; save('dl_color_count', v); rebuild();
        };
        r.appendChild(ctlRow(i, el('span', 'set-value', '个')));
        return r;
      }

      function rowStop(i, showPos) {
        var r = el('div', 'set-row dl-stop-row');
        r.appendChild(el('label', '', mode === 'single' ? '歌词颜色' : ('色标 ' + (i + 1))));
        var box = el('div', 'dl-stop');
        var inp = el('input'); inp.type = 'color'; inp.value = colorAt(i);
        inp.onchange = function () {
          var h = normHex(inp.value, colorAt(i));
          st.colors[i] = h;
          save('dl_color_' + (i + 1), h);
          if (mode === 'single') save('dl_color', h);
          rebuild();
        };
        box.appendChild(inp);
        if (showPos) {
          var pos = el('input'); pos.type = 'number'; pos.className = 'set-num dl-pos'; pos.min = 0; pos.max = 100; pos.step = 1;
          pos.placeholder = Math.round(i / Math.max(1, stopCount() - 1) * 100) + '';
          pos.title = '色标位置（留空 = 均匀分布）';
          pos.value = st.positions[i] === null ? '' : st.positions[i];
          pos.onchange = function () {
            var raw = String(pos.value).trim();
            if (raw === '') { st.positions[i] = null; save('dl_color_pos_' + (i + 1), ''); return; }
            var v = parseInt(raw, 10);
            if (!isFinite(v) || v < 0 || v > 100) { pos.value = st.positions[i] === null ? '' : st.positions[i]; toast('位置请输入 0 ~ 100'); return; }
            st.positions[i] = v; pos.value = String(v); save('dl_color_pos_' + (i + 1), v);
          };
          box.appendChild(el('span', 'dl-pos-lb', '位置'));
          box.appendChild(pos);
          box.appendChild(el('span', 'dl-pos-lb', '%'));
        }
        r.appendChild(box);
        return r;
      }

      function rowAngle() {
        return rng2('渐变角度', 'dl_color_angle', st.angle, 0, 360, '°', 1);
      }

      function rebuild() {
        host.textContent = '';
        host.appendChild(previewEl());
        host.appendChild(rowMode());
        host.appendChild(rowPreset());
        if (mode !== 'single' && mode !== 'fluid') host.appendChild(rowDir());
        if (mode === 'custom') host.appendChild(rowCount());
        var n = stopCount();
        for (var i = 0; i < n; i++) host.appendChild(rowStop(i, mode === 'custom'));
        if (mode === 'custom') host.appendChild(rowAngle());
        // 动态模式的节奏控制：流光 = 色带滑动速度；流体 = 速度 + 湍动幅度
        if (mode === 'flow') host.appendChild(rng2('流动速度', 'dl_flow_speed', flowSpeed, 1, 100, '', 1));
        if (mode === 'fluid') {
          host.appendChild(rng2('流动速度', 'dl_flow_speed', flowSpeed, 1, 100, '', 1));
          host.appendChild(rng2('湍动幅度', 'dl_fluid_turb', fluidTurb, 0, 100, '', 1));
        }
        // 描边：单色模式给「描边颜色」，渐变模式换成「按渐变最深色加深 N%」
        if (mode === 'single') {
          host.appendChild(colorRow2('描边颜色', 'dl_stroke_color', String(cfgGet(s, 'dl_stroke_color', '#000000')), DL_STROKE_COLORS, '#000000'));
        } else {
          var boost = Number(cfgGet(s, 'dl_stroke_boost', 40));
          if (!(boost >= 0)) boost = 40;
          host.appendChild(rng2('描边加深', 'dl_stroke_boost', boost, 0, 95, '%', 1));
        }
        host.appendChild(rng2('描边粗细', 'dl_stroke_width', dlStrokeW, 0, 5, 'px', 0.1));
      }
      rebuild();
      return host;
    }
    // 自定义下拉：opts 支持字符串数组或 [{v:值,t:显示名}]；onPick(值) 用于即时生效
    function custSel(label, key, val, opts, onPick) {
      var list0 = opts || [];
      function valOf(o) { return (o && typeof o === 'object') ? o.v : o; }
      function txtOf(o) { return (o && typeof o === 'object') ? o.t : o; }
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var box = el('div','cust-select');
      var cur = null;
      list0.forEach(function(o){ if (valOf(o) === val) cur = o; });
      if (cur === null && list0.length) cur = list0[0];
      var v = el('div','cs-value'); v.innerHTML = '<span>'+esc(txtOf(cur))+'</span><i class="ic">&#xE70D;</i>';
      var list = el('div','cs-list');
      list0.forEach(function(o){
        var it = el('div','cs-item'+(valOf(o)===val?' sel':''), esc(txtOf(o)));
        it.onclick = function(e){
          e.stopPropagation();
          var rr = it.getBoundingClientRect();
          if (key === 'scheme') { rippleArm(rr.left + rr.width/2, rr.top + rr.height/2, [function(){ box.classList.remove('open'); }]); }
          else { box.classList.remove('open'); }
          NE.setSetting(key, valOf(o));
          v.querySelector('span').textContent = txtOf(o);
          list.querySelectorAll('.cs-item').forEach(function(x){ x.classList.remove('sel'); });
          it.classList.add('sel');
          if (key === 'scheme') { setTimeout(function(){ box.classList.remove('open'); }, 1200); }
          if (onPick) { try { onPick(valOf(o)); } catch (err) { } }
          else { applyLiveSetting(key, valOf(o)); }
        };
        list.appendChild(it);
      });
      v.onclick=function(e){ e.stopPropagation(); document.querySelectorAll('.cust-select.open').forEach(function(x){ if(x!==box) x.classList.remove('open'); }); box.classList.toggle('open'); };
      box.appendChild(v); box.appendChild(list); r.appendChild(box);
      document.addEventListener('click', function(){ box.classList.remove('open'); });
      return r;
    }
    // ---- 鼠标特效（细分设置；改动即时生效，不用重开界面）----
    function fxApply(p) { try { if (window.FX && window.FX.setConfig) window.FX.setConfig(p); } catch (e) { } }
    function fxSw(label, key, val, fk) {
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var t = el('div','set-switch'+(val?' on':'')); t.title = label;
      t.onclick = function(){ var on=!t.classList.contains('on'); t.classList.toggle('on',on); NE.setSetting(key, on?'true':'false'); var p={}; p[fk]=on; fxApply(p); };
      r.appendChild(t); return r;
    }
    function fxSel(label, key, val, opts, fk) {
      return custSel(label, key, val, opts, function(v){ var p={}; p[fk]=v; fxApply(p); });
    }
    function fxRng(label, key, val, fk) {
      var v = (val===undefined||val===null||val==='') ? 50 : Number(val);
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var i = el('input'); i.type='range'; i.min=0; i.max=100; i.value=v;
      var vEl = el('span','set-value', String(v));
      i.oninput = function(){ vEl.textContent = i.value; NE.setSetting(key, i.value); applyLiveSetting(key, i.value); var p={}; p[fk]=Number(i.value); fxApply(p); };
      r.appendChild(ctlRow(i, vEl)); return r;
    }
    function fxColorRow(colorVal, autoVal) {
      var PALETTE = ['#e23535', '#07c160', '#1d6eff', '#5865f2', '#9b59b6', '#f0a020', '#00bcd4', '#ffffff'];
      var r = el('div','set-row'); r.appendChild(el('label','','特效颜色'));
      var box = el('div','fx-color');
      var auto = el('div','set-switch'+(autoVal?' on':'')); auto.title = '跟随当前配色方案的强调色';
      var tip = el('span','fx-color-tip','跟随主题');
      var cur = (colorVal && colorVal !== 'auto' && /^#[0-9a-fA-F]{6}$/.test(colorVal)) ? colorVal : '#e23535';
      var wrap = el('div','fx-picker' + (autoVal ? ' off' : ''));
      var sw = el('div','fx-swatch-list');
      PALETTE.forEach(function(c){
        var s = el('span','fx-swatch' + (!autoVal && c.toLowerCase() === cur.toLowerCase() ? ' on' : ''));
        s.style.background = c; s.title = c;
        s.onclick = function(){
          if (auto.classList.contains('on')) return;
          cur = c;
          sw.querySelectorAll('.fx-swatch').forEach(function(x){ x.classList.remove('on'); });
          s.classList.add('on'); hex.value = c;
          NE.setSetting('fx_color', c); fxApply({ color: c });
        };
        sw.appendChild(s);
      });
      var hex = el('input'); hex.type = 'text'; hex.className = 'fx-hex';
      hex.value = autoVal ? '' : cur; hex.placeholder = autoVal ? '跟随主题' : '#RRGGBB'; hex.disabled = !!autoVal;
      hex.onchange = function(){
        var v = (hex.value || '').trim(); if (v.charAt(0) !== '#') v = '#' + v;
        if (!/^#[0-9a-fA-F]{6}$/.test(v)) { hex.value = cur; return; }
        cur = v.toLowerCase(); hex.value = cur;
        NE.setSetting('fx_color', cur); fxApply({ color: cur });
        sw.querySelectorAll('.fx-swatch').forEach(function(x){ x.classList.remove('on'); });
      };
      wrap.appendChild(sw); wrap.appendChild(hex);
      auto.onclick = function(){
        var on = !auto.classList.contains('on'); auto.classList.toggle('on', on);
        wrap.classList.toggle('off', on); hex.disabled = on;
        hex.value = on ? '' : cur;
        NE.setSetting('fx_color', on ? 'auto' : cur); fxApply({ color: on ? 'auto' : cur });
      };
      box.appendChild(tip); box.appendChild(auto); box.appendChild(wrap); r.appendChild(box); return r;
    }
    // 自定义设置键（snake_case）统一从 C# 回传的 [App] 段里取，新增项无需改 C#
    function fxGroup(s) {
      var g = el('div','set-group');
      g.appendChild(el('h3','','鼠标特效'));
      var on = cfgBool(s, 'ui_effects', true);
      var master = el('div','set-row'); master.appendChild(el('label','','启用鼠标特效'));
      var mt = el('div','set-switch'+(on?' on':'')); master.appendChild(mt); g.appendChild(master);
      var d = el('div','fx-detail'+(on?'':' hidden'));
      // 拖尾
      d.appendChild(fxSw('光标拖尾','fx_trail', cfgBool(s,'fx_trail',true), 'trail'));
      d.appendChild(fxRng('拖尾长度','fx_trail_len', cfgGet(s,'fx_trail_len',55), 'trailLen'));
      d.appendChild(fxRng('拖尾粗细','fx_trail_width', cfgGet(s,'fx_trail_width',50), 'trailWidth'));
      d.appendChild(fxSw('光标光晕','fx_glow', cfgBool(s,'fx_glow',true), 'glow'));
      // 点击
      d.appendChild(fxSw('点击特效','fx_click', cfgBool(s,'fx_click',true), 'click'));
      d.appendChild(fxSel('点击样式','fx_click_style', cfgGet(s,'fx_click_style','both'), [ {v:'both',t:'波纹 + 火花'}, {v:'ring',t:'仅波纹'}, {v:'spark',t:'仅火花'} ], 'clickStyle'));
      d.appendChild(fxRng('特效大小','fx_click_size', cfgGet(s,'fx_click_size',50), 'clickSize'));
      // 抖动
      d.appendChild(fxSw('按钮抖动','fx_shake', cfgBool(s,'fx_shake',true), 'shake'));
      d.appendChild(fxRng('抖动强度','fx_shake_power', cfgGet(s,'fx_shake_power',50), 'shakePower'));
      // 颜色
      var col = cfgGet(s, 'fx_color', 'auto');
      d.appendChild(fxColorRow(col, col === 'auto'));
      g.appendChild(d);
      mt.onclick = function(){ var v=!mt.classList.contains('on'); mt.classList.toggle('on',v); d.classList.toggle('hidden',!v); NE.setSetting('ui_effects', v?'true':'false'); fxApply({ enabled: v }); };
      return g;
    }

    function colorRow() {
      var rr = el('div','set-row');
      rr.appendChild(el('label','','自定义强调色'));
      var ii = el('input'); ii.type = 'color';
      ii.value = (s.app && s.app.custom_accent) || '#b5b9d6';
      ii.onchange = function () {
        NE.setSetting('custom_accent', ii.value);
        if (!appSettings) appSettings = {};
        appSettings.app = appSettings.app || {};
        appSettings.app.custom_accent = ii.value;
        applyAccentOverrides();
        toast('自定义强调色已应用');
      };
      rr.appendChild(ii); return rr;
    }
    var accentDetail = subBlock([colorRow()], String(s.scheme) === 'custom');
    // 液态玻璃的两个外观参数是「材质」的子设置：材质不是液态玻璃时收起（别再摆在外面误导）
    var matCur = String(cfgGet(s, 'ui_material', 'acrylic'));
    // 液态玻璃这几个参数只给"开 / 关"两种状态：开 = 该参数的满值（强度 200%，其余 100%），关 = 0。
    // 理由（用户反馈）：只有开到满值才看得出效果。历史值 >0 一律显示为"开"，第一次拨动就写成 0/满值。
    function glassSw(label, key, onVal, cur) {
      var r = el('div','set-row'); r.appendChild(el('label','',label));
      var on = Number(cur) > 0;
      var t = el('div','set-switch'+(on?' on':'')); t.title = label;
      t.onclick = function () {
        var nv = t.classList.contains('on') ? 0 : onVal;
        t.classList.toggle('on', nv === onVal);
        NE.setSetting(key, String(nv));
        applyLiveSetting(key, String(nv));
      };
      r.appendChild(t); return r;
    }
    var glassDetail = subBlock([
      hint('该材质显著影响性能，请酌情启用'),
      // 引擎已换成 Liquid-Glass-HTML：只保留它真正支持的两个参数
      glassSw('折射强度（200%）','ui_liquid_power', 200, glassPowerValue(s)),
      glassSw('扰动强度','ui_liquid_fluid', 100, glassFluidValue(s))
    ], matCur === 'liquid');
    html.appendChild(group('主题 / 外观', [
      custSel('配色方案','scheme', s.scheme, zhOpts('scheme', s.schemes||[]).concat([{ v:'custom', t:'自定义…' }]), function (v) {
        accentDetail.classList.toggle('hidden', v !== 'custom');
        applyLiveSetting('scheme', v);
      }),
      accentDetail,
      fontRow('界面字体','ui_font', String(cfgGet(s,'ui_font','')), applyAppFont),
      masterSw('窗口材质','mica', s.mica, [
        sel('材质','ui_material', matCur, [
          { v: 'acrylic', t: '亚克力' },
          { v: 'micaAlt', t: 'Mica Alt' },
          { v: 'liquid', t: '液态玻璃' }
        ], function (v) {
          applyLiveSetting('ui_material', v);
          glassDetail.classList.toggle('hidden', v !== 'liquid');
        }),
        rng2('界面不透明度','ui_mica_alpha', Number(cfgGet(s,'ui_mica_alpha',78))||78, 55, 100, '%', 1),
        glassDetail
      ]),
      sw('关闭按钮最小化到托盘','closeToTray', s.closeToTray),
      sw('侧边栏悬停展开','ui_sidebar_hover', sidebarHoverOn(s))
    ]));
    html.appendChild(fxGroup(s));
    html.appendChild(group('下载', [ dirRow(), sel('音乐命名格式','ui_name_format', String(cfgGet(s,'ui_name_format','title-artist')), [{v:'title-artist',t:'歌曲名 - 歌手（默认）'},{v:'artist-title',t:'歌手 - 歌曲名'},{v:'title',t:'歌曲名'} ]), sel('音质','quality', s.quality, zhOpts('quality', ['standard','exhigh','lossless'])) ]));
    function rngXfade() {
      var r = el('div','set-row'); r.appendChild(el('label','','歌曲切换淡化'));
      var cur = Math.max(0, Math.min(12, Number(s.crossfade || 0) || 0));
      var i = el('input'); i.type='range'; i.min=0; i.max=12; i.step=1; i.value=cur;
      var vEl = el('span','set-value', cur + ' 秒');
      i.oninput = function(){ vEl.textContent = i.value + ' 秒'; AU.xfade = Number(i.value); };
      i.onchange = function(){ NE.setSetting('crossfade', i.value); };
      r.appendChild(ctlRow(i, vEl)); return r;
    }
    html.appendChild(group('播放', [
      rng('默认音量','volume', s.volume),
      sel('播放模式','playMode', s.playMode, zhOpts('playMode', ['order','list','single','random'])),
      sw('启停淡化（播放淡入 / 暂停淡出 0.5 秒）','ui_fade_on', cfgBool(s,'ui_fade_on',true)),
      rngXfade(),
      sw('听歌打卡（切歌时上报一次）','ui_scrobble', cfgBool(s,'ui_scrobble',false)),
      sw('歌词投送至 SMTC（替代歌手）','ui_smtc_lyric', cfgBool(s,'ui_smtc_lyric',false))
    ]));
    var dlStrokeW = Number(cfgGet(s, 'dl_stroke_width', 1));
    if (!(dlStrokeW >= 0)) dlStrokeW = 1;            // 0 是合法值（= 不描边），不能被 || 吃掉
    html.appendChild(group('桌面歌词', [
      masterSw('启用桌面歌词','desktopLyric', s.desktopLyric, [
        sw('锁定桌面歌词','desktopLyricTopmost', s.desktopLyricTopmost),
        hint('想换位置：把「锁定桌面歌词」关掉就能直接拖动（这时歌词周围有一圈淡虚线框提示可拖），位置会自动记住。'),
        fontRow('歌词字体','dl_font', String(cfgGet(s,'dl_font',''))),
        rng2('主行字号','dl_main_size', Number(cfgGet(s,'dl_main_size',34))||34, 14, 96, 'px'),
        rng2('副行字号','dl_sub_size', Number(cfgGet(s,'dl_sub_size',20))||20, 10, 64, 'px'),
        dlColorSection(),                                              // 歌词颜色（模式/预设/方向/色标/角度/描边）
        rng2('不透明度','dl_opacity', Number(cfgGet(s,'dl_opacity',100))||100, 10, 100, '%'),
        sw('主行加粗','dl_bold', cfgBool(s,'dl_bold',true)),
        sw('显示下一句 / 译文','dl_show_sub', cfgBool(s,'dl_show_sub',true)),
        sel('换句动画曲线','dl_anim_ease', String(cfgGet(s,'dl_anim_ease','smooth')||'smooth'), [
          { v:'smooth', t:'平滑（默认）' }, { v:'sharp', t:'急促' }, { v:'gentle', t:'温和' }, { v:'easeout', t:'缓出' }
        ])
      ])
    ]));
    // ---- 以管理员身份运行：切换后弹窗提示重启；全局快捷键开时强制开启并置灰 ----
    function adminRow() {
      var r = el('div','set-row');
      r.appendChild(el('label','','以管理员身份运行'));
      var t = el('div','set-switch' + (cfgBool(s,'ui_run_admin',false) ? ' on' : ''));
      t.setAttribute('data-key','ui_run_admin');
      t.title = '以管理员身份运行';
      if (cfgBool(s, 'ui_global_hotkey', false)) {
        t.classList.add('locked');
        t.title = '全局快捷键开启时，必须以管理员身份运行';
      }
      t.onclick = function () {
        if (t.classList.contains('locked')) { toast('全局快捷键开启时，必须以管理员身份运行'); return; }
        var on = !t.classList.contains('on');
        t.classList.toggle('on', on);
        NE.setSetting('ui_run_admin', on ? 'true' : 'false');
        applyLiveSetting('ui_run_admin', on ? 'true' : 'false');
        if (on && !s.isAdmin) showAdminRestartDialog();
      };
      r.appendChild(t);
      return r;
    }
    // 管理员设置切换后的重启提示：手动重启 / 重启（强调色）
    function showAdminRestartDialog() {
      var mask = el('div','modal-mask');
      mask.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true">'
        + '<div class="modal-head"><span class="modal-dot"></span><h3>以管理员身份运行</h3></div>'
        + '<div class="modal-body"><p>该设置需要重启软件后生效，是否现在重启？</p></div>'
        + '<div class="modal-foot"><button class="action-btn ghost" data-x="manual">手动重启</button>'
        + '<button class="action-btn" data-x="restart">重启</button></div></div>';
      document.body.appendChild(mask);
      requestAnimationFrame(function () { requestAnimationFrame(function () { mask.classList.add('show'); }); });
      function close() { mask.classList.remove('show'); setTimeout(function () { try { document.body.removeChild(mask); } catch (e) { } }, 240); }
      mask.querySelector('[data-x=manual]').onclick = close;
      mask.querySelector('[data-x=restart]').onclick = function () { close(); NE.post({ type: 'restart_app', mode: 'admin' }); };
      mask.onclick = function (e) { if (e.target === mask) close(); };
    }

    // ---- 快捷键（可自定义）：软件内 + 全局两列 ----
    function hotkeyGroup() {
      var g = el('div','set-group');
      // 这个分组是手工拼的、不走 group()，所以要自己登记到顶栏导航里，否则 set-mode 下没有「快捷键」跳转按钮
      g.id = 'setg-' + navItems.length;
      navItems.push({ id: g.id, t: '快捷键' });
      g.appendChild(el('h3','','快捷键'));

      // 全局快捷键开关（打开后自动强制「以管理员身份运行」并置灰该开关）
      var gOn = cfgBool(s, 'ui_global_hotkey', false);
      var gRow = el('div','set-row');
      gRow.appendChild(el('label','','全局快捷键（软件失焦时也生效）'));
      var gSw = el('div','set-switch' + (gOn ? ' on' : ''));
      gSw.setAttribute('data-key','ui_global_hotkey');
      gSw.onclick = function () {
        var on = !gSw.classList.contains('on');
        gSw.classList.toggle('on', on);
        NE.setSetting('ui_global_hotkey', on ? 'true' : 'false');
        applyLiveSetting('ui_global_hotkey', on ? 'true' : 'false');
        var aSw = document.querySelector('.set-switch[data-key="ui_run_admin"]');
        if (on) {
          if (aSw) { aSw.classList.add('on','locked'); aSw.title = '全局快捷键开启时，必须以管理员身份运行'; }
          NE.setSetting('ui_run_admin', 'true'); applyLiveSetting('ui_run_admin', 'true');
          if (!s.isAdmin) showAdminRestartDialog();
        } else if (aSw) {
          aSw.classList.remove('locked'); aSw.title = '以管理员身份运行';
        }
      };
      gRow.appendChild(gSw);
      g.appendChild(gRow);

      // 头区一行说明：区分软件内 / 全局两列胶囊（不做表格）
      g.appendChild(el('p','muted','每行右侧两个胶囊：左边是「软件内快捷键」（仅本软件前台时生效），右边是「全局快捷键」（软件失焦时也生效）。'));

      var GLOBAL_NA = { hk_lyric: 1, hk_close: 1 };   // 这两个动作不支持全局快捷键
      Object.keys(HK_LABELS).forEach(function (key) {
        var row = el('div','set-row');
        row.appendChild(el('label','', HK_LABELS[key]));

        // 软件内快捷键
        var b = el('button','hk-btn' + (hotkeys[key] ? '' : ' off'), hotkeys[key] || '已关闭');
        b.onclick = function (e) {
          e.stopPropagation();
          if (hkRecording) stopRecord(false);
          hkRecording = { key: key, btn: b, global: false, pending: '' };
          b.classList.add('rec'); b.textContent = '按下按键…';
        };
        row.appendChild(b);

        // 全局快捷键（歌词页两个动作不可用）
        var gk = 'hk_g_' + key.slice(3);   // hk_play → hk_g_play
        if (GLOBAL_NA[key]) {
          var dis = el('button','hk-btn off disabled','不可用');
          dis.disabled = true;
          dis.title = '该动作不支持全局快捷键';
          dis.onclick = function (e) { e.stopPropagation(); };
          row.appendChild(dis);
        } else {
          var gv = String(cfgGet(s, gk, '') || '');
          if (gv === HK_OFF) gv = '';
          var gb = el('button','hk-btn' + (gv ? '' : ' off'), gv || '未设置');
          gb.onclick = function (e) {
            e.stopPropagation();
            if (hkRecording) stopRecord(false);
            hkRecording = { key: gk, btn: gb, global: true, pending: '' };
            gb.classList.add('rec'); gb.textContent = '按下按键…';
          };
          row.appendChild(gb);
        }

        // 重置：软件内恢复默认；全局清空
        var rst = el('button','hk-reset','重置');
        rst.onclick = function (e) {
          e.stopPropagation();
          hotkeys[key] = HK_DEFAULTS[key];
          NE.setSetting(key, HK_DEFAULTS[key]);
          b.textContent = HK_DEFAULTS[key]; b.classList.remove('off');
          if (!GLOBAL_NA[key]) { NE.setSetting(gk, ''); applyLiveSetting(gk, ''); }
        };
        row.appendChild(rst);
        g.appendChild(row);
      });
      g.appendChild(el('p','muted','点按键框后按下组合键即可重新绑定；录制时按 Backspace = 关闭这一项，Esc = 取消录制，右侧「重置」恢复默认。按 Enter 保存快捷键设置。'));
      return g;
    }
    html.appendChild(hotkeyGroup());
    var animEase = String(cfgGet(s, 'perf_anim_ease', 'smooth'));
    var easeCustom = subBlock([
      rng2('自定义速率','perf_anim_speed', Number(cfgGet(s, 'perf_anim_speed', 100)) || 100, 30, 250, '%'),
      sel('自定义曲线','perf_anim_curve', String(cfgGet(s, 'perf_anim_curve', 'cubic-bezier(.18,.77,.58,.99)')), [
        { v: 'cubic-bezier(.18,.77,.58,.99)', t: '平滑' }, { v: 'cubic-bezier(.45,0,.07,1)', t: '急促' },
        { v: 'cubic-bezier(.25,.46,.45,.94)', t: '温和' }, { v: 'cubic-bezier(.15,.6,.35,1)', t: '缓出' },
        { v: 'linear', t: '匀速' }
      ], function (v) { applyLiveSetting('perf_anim_curve', v); })
    ], animEase === 'custom');
    var bgBlurAmt = Number(cfgGet(s, 'perf_bg_blur_amount', 30));
    if (!(bgBlurAmt >= 0)) bgBlurAmt = 30;
    html.appendChild(group('性能', [
      sw('GPU 加速（硬件渲染，改动需重启）','perf_gpu', cfgBool(s, 'perf_gpu', true)),
      // 开机自动启动 + 子选项「以高优先级启动」（登录时最高权限启动 + 进程优先级 High）
      masterSw('开机自动启动','ui_autostart', cfgBool(s, 'ui_autostart', false), [
        sw('以高优先级启动','ui_autostart_high', cfgBool(s, 'ui_autostart_high', false)),
        hint('以高优先级启动：登录时通过任务计划程序以最高权限启动本软件，并把进程优先级设为「高」（HIGH_PRIORITY_CLASS）。')
      ]),
      masterSw('界面动画总开关','perf_anim', cfgBool(s, 'perf_anim', true), [
        sel('动画速率','perf_anim_ease', animEase, [
          { v: 'smooth', t: '平滑（默认）' }, { v: 'sharp', t: '急促' }, { v: 'gentle', t: '温和' },
          { v: 'easeout', t: '缓出' }, { v: 'custom', t: '自定义…' }
        ], function (v) {
          easeCustom.classList.toggle('hidden', v !== 'custom');
          applyLiveSetting('perf_anim_ease', v);
        }),
        easeCustom,
        sw('页面 / 列表过渡','perf_anim_page', cfgBool(s, 'perf_anim_page', true)),
        sw('歌词页动画（进入·换行滑动）','perf_anim_np', cfgBool(s, 'perf_anim_np', true)),
        sw('播放态动画（呼吸 / 封面浮动）','perf_play_anim', cfgBool(s, 'perf_play_anim', true)),
        sw('配色切换水波纹','perf_anim_ripple', cfgBool(s, 'perf_anim_ripple', true))
      ]),
      sw('歌词页背景模糊','perf_bg_blur', cfgBool(s, 'perf_bg_blur', true)),
      rng2('背景模糊程度','perf_bg_blur_amount', bgBlurAmt, 0, 100, '%', 5),
      masterSw('长名称走马灯（悬停时滚动显示全名）','ui_marquee', cfgBool(s,'ui_marquee',true), [
        rng2('走马灯速度','ui_marquee_speed', Number(cfgGet(s,'ui_marquee_speed',40))||40, 20, 120, 'px/s', 5)
      ]),
      sel('频谱帧率','perf_vz_fps', String(cfgGet(s, 'perf_vz_fps', 33)), [
        { v: '15', t: '15 fps（最省）' }, { v: '24', t: '24 fps' }, { v: '33', t: '33 fps（默认）' }, { v: '60', t: '60 fps（最顺）' }
      ]),
      cacheDirRow(),
      numRow('缓存上限','cacheLimitMb', Number(s.cacheLimitMb) || 1024, 64, 16384, 'MB'),
      cacheUsageRow()
    ]));
    html.appendChild(group('网络 / 代理', [
      txt('代理地址','proxy', s.proxy),
      // 更新源：国内默认走 Gitee，海外走 GitHub；两个源都会试，这里只是决定先问谁
      sel('更新源','updateSource', String(s.updateSource || 'auto'), [
        { v: 'auto',   t: '自动（当前判定：' + ((s.updateRegion === 'cn') ? '国内 → 优先 Gitee' : '海外 → 优先 GitHub') + '）' },
        { v: 'gitee',  t: 'Gitee（国内镜像，GitHub 兜底）' },
        { v: 'github', t: 'GitHub（Gitee 兜底）' }
      ]),
      hint('更新会同时问 GitHub 和 Gitee，谁给出的版本新就用谁，另一个当兜底 —— 所以选错也不会漏更新。')
    ]));
    html.appendChild(group('语言', [ sel('界面语言','language', s.language, zhOpts('language', ['zh_cn','en_US'])) ]));
    html.appendChild(group('通知', [ sw('下载完成通知','toast', s.toast) ]));
    html.appendChild(group('6K Labs', [
      sw('启用本机状态服务', 'ui_6klabs', cfgGet(s, 'ui_6klabs', 'true') !== 'false'),
      sw('用当前歌词替换歌手名（Amuse 歌词显示）', 'ui_6klabs_lyric', cfgBool(s, 'ui_6klabs_lyric', false)),
      (function () {
        var r = el('div', 'set-row');
        r.appendChild(el('label', '', '6K Labs Amuse 面板'));
        var b = el('button', 'action-btn', '打开 6K Labs');
        b.type = 'button';
        b.onclick = function (e) {
          e.stopPropagation();
          NE.post({ type: 'open_url', url: 'https://6klabs.com/dashboard/widgets/amuse' });
        };
        r.appendChild(b);
        return r;
      })(),
      hint('调整教程：① 保持本软件运行（服务在后台提供播放状态）；② 打开 6K Labs 的 Amuse 面板；③「音乐服务」选择 Pear Desktop；④ 复制 OBS Setup 里 Browser Source URL；⑤ 到 OBS 添加「浏览器源」，把该链接粘贴进输入框。若同时运行 BetterNCM-6K-Labs，请关掉其中一个 —— 端口 9863 只能被一个程序占用。')
    ]));
    html.appendChild(group('高级', [
      feedbackRow(),
      adminRow(),
      sw('显示帧率','ui_fps', cfgBool(s,'ui_fps',false)),
      sw('显示控制台','ui_console', cfgBool(s,'ui_console',false)),
      sw('开发者工具（F12 打开）','ui_devtools', cfgBool(s,'ui_devtools',false))
    ]));
    // ---- 插件自带的设置项（插件通过 nethe.settings.add 注册）----
    try {
      var plugRows = [];
      var pset = (window.PLUGHOST && window.PLUGHOST.settings) || [];
      pset.forEach(function (p) {
        var row = el('div','set-row');
        row.appendChild(el('label','', String(p.label)));
        if (p.type === 'switch') {
          var cur = p.value === true || String(p.value) === 'true';
          var t = el('div','set-switch' + (cur ? ' on' : ''));
          t.onclick = function () {
            var on = !t.classList.contains('on');
            t.classList.toggle('on', on);
            window.PLUGHOST.setPluginSetting(p.pid, p.key, on);
          };
          row.appendChild(t);
        } else if (p.type === 'number') {
          var i2 = el('input'); i2.type = 'range'; i2.min = 0; i2.max = 100; i2.value = Number(p.value) || 50;
          var lb = el('span','set-value', String(i2.value));
          i2.oninput = function () { lb.textContent = i2.value; };
          i2.onchange = function () { window.PLUGHOST.setPluginSetting(p.pid, p.key, Number(i2.value)); };
          row.appendChild(ctlRow(i2, lb));
        } else {
          var tx = el('input'); tx.type = 'text'; tx.value = p.value == null ? '' : String(p.value);
          tx.onchange = function () { window.PLUGHOST.setPluginSetting(p.pid, p.key, tx.value); };
          row.appendChild(tx);
        }
        plugRows.push(row);
      });
      if (plugRows.length) {
        plugRows.unshift(hint('这些是插件加进来的设置项（来自：' + Array.from(new Set(pset.map(function (x) { return x.pid; }))).join('、') + '）。'));
        html.appendChild(group('插件设置', plugRows));
      }
    } catch (e) { }

    html.appendChild(group('关于', [
      info('版本', 'v' + (s.version||'')),
      info('技术栈', 'WinUI3 + WebView2'),
      repoRow(s),
      hint('第三方软件，与网易云音乐官方无关。本项目采用 MIT 许可证（允许包括商业用途在内的自由使用），仅供学习交流，请勿用于侵权或违法用途。')
    ]));

    view.innerHTML=''; view.appendChild(html);
    // 设置页有了专属 headtop：这排分组按钮铺到顶栏上（替换搜索框），不再占内容区高度
    if (navItems.length > 1) mountSetNavTopbar(navItems);
  }

  // 缓存占用变化（C# 改上限后回传）
  NE.on('cache_stat', function (d) {
    if (!d) return;
    try { appSettings.cacheSizeMb = d.sizeMb; appSettings.cacheLimitMb = d.limitMb; } catch (e) { }
    renderCacheUsage();
  });

  // C# 的图形化文件夹选择器选完后回传
  NE.on('folder_picked', function (d) {
    if (!d || !d.ok) return;
    if (d.key === 'cacheDir') {
      cacheDirPath = d.path || '';
      if (cacheDirEl) { cacheDirEl.textContent = cacheDirPath || '（默认 temp）'; cacheDirEl.title = cacheDirPath; }
      if (appSettings) appSettings.cacheDir = cacheDirPath;
      toast('缓存目录已改为：' + cacheDirPath);
      refreshCacheUsage();
      return;
    }
    if (d.key !== 'downloadDir') return;
    dlDir = d.path || '';
    if (dlDirEl) { dlDirEl.textContent = dlDir || '（未设置）'; dlDirEl.title = dlDir; }
    if (appSettings) appSettings.downloadDir = dlDir;
    toast('下载目录已改为：' + dlDir);
  });

  // 主题：把 C# 传来的 Material You 变量以【行内样式】写到 <html>（优先级最高，覆盖 :root 默认值）
  function applyThemeVars(d) {
    if (d.dark !== undefined) {
      document.documentElement.classList.toggle('dark', !!d.dark);
      // 让原生表单控件（滑块轨道、滚动条、下拉）跟着应用的深浅色走 —— WebView 里默认跟系统走，
      // 所以浅色配色下滑块轨道会是深色的（观感很怪）
      try { document.documentElement.style.colorScheme = d.dark ? 'dark' : 'light'; } catch (eCS) { }
    }
    plugEmit('theme', { dark: !!d.dark, vars: d.vars || '' });
    if (d.vars) {
      var root = document.documentElement;
      d.vars.split(';').forEach(function (pair) {
        var i = pair.indexOf(':'); if (i <= 0) return;
        var name = pair.slice(0, i).trim(), val = pair.slice(i + 1).trim();
        if (name && val) root.style.setProperty(name, val);
      });
      window._themeVars = d.vars;
    }
    applyAccentOverrides();     // 主题变量之后再叠加自定义强调色，否则会被覆盖
  }

  // ---------- 配色切换水波：以列表项为圆心向外扩散，用新配色覆盖旧界面 ----------
  var rippleJob = null, rippleToken = 0;
  function rippleArm(x, y, after) {
    var tok = ++rippleToken;
    // 夹取到视口内：万一列表项被滚动到可视区之外，水波也从最近的屏幕边缘发起
    x = Math.min(Math.max(x, 0), window.innerWidth);
    y = Math.min(Math.max(y, 0), window.innerHeight);
    rippleJob = { x: x, y: y, after: after || [] };
    try { NE.post({ type: 'log', msg: 'ripple origin=' + Math.round(x) + ',' + Math.round(y) + ' viewport=' + window.innerWidth + 'x' + window.innerHeight }); } catch (e) { }
    setTimeout(function () { if (rippleJob && tok === rippleToken) rippleJob = null; }, 2000); // 兜底：未等到配色推送就作废
  }
  function themeWithRipple(d) {
    var job = rippleJob; rippleJob = null;
    var after = job ? job.after : [], done = false;
    function finish() { if (done) return; done = true; after.forEach(function (f) { try { f(); } catch (e) { } }); }
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!job || reduce || typeof document.startViewTransition !== 'function') {
      applyThemeVars(d);
      if (job) { rippleRing(job.x, job.y); setTimeout(finish, 280); } else { finish(); }
      return;
    }
    var rs = document.documentElement.style;
    rs.setProperty('--nm-ripple-x', job.x + 'px');
    rs.setProperty('--nm-ripple-y', job.y + 'px');
    rs.setProperty('--nm-ripple-r', rippleRadius(job.x, job.y) + 'px');
    var vt;
    try { vt = document.startViewTransition(function () { applyThemeVars(d); }); }
    catch (e) { applyThemeVars(d); rippleRing(job.x, job.y); setTimeout(finish, 280); return; }
    vt.finished.then(finish, finish);
    setTimeout(finish, 1600);
  }
  NE.on('theme', themeWithRipple);
  NE.on('playing', function(d){
    if(d.song){
      nowPlaying = normSong(d.song);
      // 高亮必须跟着"正在播的这首"走：以前这里只 renderQueue()、不更新 playingIndex，
      // 于是从列表里点歌后高亮仍停在上一首（要重开面板触发 queue_get 才对）——本 bug 的根因。
      try {
        var nid = nowPlaying ? String(nowPlaying.Id) : '';
        if (nid && nid !== '0') {
          for (var qi = 0; qi < queue.length; qi++) {
            var qs = queue[qi];
            if (qs && String(qs.Id) === nid) { playingIndex = qi; break; }
          }
        }
      } catch (eIdx) { }
      setPlayer(d.song);
      npSetPlaying(true);
      if (npOpen) openNowPlaying();          // 歌词页开着时跟着换歌换词
      renderQueue();                          // 刷新播放列表高亮
    }
  });
  // 新版接口对部分歌曲的 lrc.lyric 返回「每行一个 JSON」的歌词（{"t":毫秒,"c":[{"tx":"字"}]}），
  // 歌词页的 parseLrc 只认 [mm:ss] 文本，这里给 6K Labs 的歌词上报单独做个兼容解析。
  function parseAnyLyric(txt) {
    var out = [];
    try {
      String(txt || '').split('\n').forEach(function (line) {
        var s = line.trim(); if (!s) return;
        if (s.charAt(0) === '{') {
          try {
            var j = JSON.parse(s);
            if (j && typeof j.t === 'number') {
              var t = (j.c || []).map(function (u) { return (u && u.tx) || ''; }).join('');
              if (t) out.push({ t: j.t, s: t });
            }
            return;
          } catch (e) { }
        }
        var m = s.match(/^\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*(.*)$/);
        if (m) {
          var ms = parseInt(m[1], 10) * 60000 + parseInt(m[2], 10) * 1000 + (m[3] ? parseInt((m[3] + '00').slice(0, 3), 10) : 0);
          var text = m[4] || '';
          if (text) out.push({ t: ms, s: text });
        }
      });
      out.sort(function (a, b) { return a.t - b.t; });
    } catch (e) { }
    return out;
  }

  // 全局快捷键（C# RegisterHotKey 触发）→ 与窗口内快捷键走同一个 runHotkey
  NE.on('hotkey', function (d) { if (d && d.action) { try { runHotkey(String(d.action)); } catch (e) { } } });

  // ---- 6K Labs Amuse：把当前歌词行同步给 C#（设置开启后 Amuse 的歌手位置显示歌词）----
  // 歌词页没打开也要有：这里独立缓存一份「环境歌词」，按播放进度算当前行，换行才上报。
  var ambLyric = { songId: 0, lines: [], idx: -1 };
  async function ensureAmbientLyric(songId) {
    if (!songId || ambLyric.songId === songId) return;
    ambLyric.songId = songId; ambLyric.lines = []; ambLyric.idx = -1;
    NE.post({ type: 'lyric_line', text: '' });
    try {
      var r = await NE.lyric(songId);
      if (ambLyric.songId !== songId) return;      // 加载期间换歌了，丢弃
      var raw = (r && r.lrc && r.lrc.lyric) || '';
      // 混合格式：元信息是 JSON 行、正文是 LRC 行，逐行识别后合并
      ambLyric.lines = parseAnyLyric(raw);
    } catch (e) { }
  }
  function ambientLyricTick(ms) {
    if (!ambLyric.lines.length) return;
    var idx = -1;
    for (var i = 0; i < ambLyric.lines.length; i++) {
      if (ambLyric.lines[i].t <= ms) idx = i; else break;
    }
    if (idx === ambLyric.idx) return;             // 同一行不重复上报
    ambLyric.idx = idx;
    NE.post({ type: 'lyric_line', text: idx >= 0 ? (ambLyric.lines[idx].s || '') : '' });
  }
  NE.on('position', function(d){
    $('#pl-cur').textContent=fmt(d.pos||0); if(d.dur){ $('#pl-dur').textContent=fmt(d.dur); }
    $('#pl-fill').style.width=(d.dur?Math.min(100,(d.pos||0)/d.dur*100):0)+'%';
    // 全窗口歌词页
    npPosMs = d.pos || 0;
    if (d.dur) npDurMs = d.dur;
    npSync(npPosMs);
    var f = $('#np-fill'), c = $('#np-cur'), u = $('#np-dur');
    if (f) f.style.width = (d.dur ? Math.min(100, (d.pos||0)/d.dur*100) : 0) + '%';
    if (c) c.textContent = fmt(d.pos||0);
    if (u && d.dur) u.textContent = fmt(d.dur);
    // 6K Labs Amuse：歌词行同步（与歌词页开没开无关）
    var curA = nowPlaying || queue[playingIndex];
    if (curA && curA.Id) { ensureAmbientLyric(curA.Id); ambientLyricTick(d.pos || 0); }
  });
  // 只有「下载」类提示受设置里的「下载完成通知」开关控制，其它提示（错误、分享成功等）照常弹
  NE.on('toast', function(d){
    if (d && d.kind === 'download' && !cfgBool(appSettings, 'toast', true)) return;
    toast(d.text||'');
  });
  NE.on('nav', function(d){ if(d.view) go(d.view, d); });

  // ================= Dock：图标 / 播放模式 / 桌面歌词 / 当前播放列表 =================
  var MODES = [
    { v: 'order',  ic: 'modeOrder',  t: '顺序播放' },
    { v: 'list',   ic: 'modeList',   t: '列表循环' },
    { v: 'single', ic: 'modeSingle', t: '单曲循环' },
    { v: 'random', ic: 'modeRandom', t: '随机播放' }
  ];
  var curMode = 'order';
  function modeInfo(v) { for (var i = 0; i < MODES.length; i++) if (MODES[i].v === v) return MODES[i]; return MODES[0]; }
  function applyMode(v, silent) {
    var m = modeInfo(v); curMode = m.v;
    var b = $('#pb-mode'); if (b) { b.innerHTML = SVG[m.ic]; b.title = T('播放模式：' + m.t + '（点击切换）'); }
    if (!silent) { NE.setSetting('playMode', curMode); toast(m.t); }
  }
  // 托盘菜单里切了播放模式：C# 已经写好配置，这里只负责把界面切过去
  NE.on('playMode', function (d) { if (d && d.value) applyMode(String(d.value), false); });

  function setLyricBtn(on) {
    var b = $('#pb-lyric'); if (!b) return;
    b.classList.toggle('on', !!on);
    b.title = on ? '桌面歌词：已开启（点击关闭）' : '桌面歌词：已关闭（点击开启）';
  }
  // ---- 喜欢（爱心）：写进网易云「我喜欢的音乐」，切歌时自动检测是否已喜欢 ----
  var likedUid = 0, likedIds = null, likeBusy = false, likedLoading = false;
  async function ensureLikes() {
    if (likedIds) return likedIds;
    try {
      var st = await NE.loginStatus();
      likedUid = (st && st.data && st.data.profile && st.data.profile.userId) || (st && st.profile && st.profile.userId) || 0;
      if (!likedUid) return null;
      var r = await NE.api('likelist', { uid: likedUid });
      likedIds = {};
      ((r && r.ids) || []).forEach(function (id) { likedIds[String(id)] = 1; });
      return likedIds;
    } catch (e) { return null; }
  }
  function curSong() { return nowPlaying || queue[playingIndex] || null; }
  function syncLikeBtn() {
    var b = $('#pl-like'); if (!b) return;
    var ns = curSong();
    var liked = !!(ns && likedIds && likedIds[String(ns.Id)]);
    b.innerHTML = liked ? SVG.heartFill : SVG.heart;
    b.classList.toggle('liked', liked);
    b.title = T(liked ? '取消喜欢' : '喜欢');
  }
  function kickLikes() {
    try {
      syncLikeBtn();
      if (likedIds === null && !likedLoading) { likedLoading = true; ensureLikes().then(function () { likedLoading = false; syncLikeBtn(); }); }
    } catch (e) { }
  }
  // 收藏接口：不同实现有的只认 GET、有的只认 POST，先在 GET 失败时补一次 POST
  async function likeApi(id, on) {
    var args = { id: id, like: on ? 'true' : 'false' };
    var r = await NE.api('like', args);
    var code = r && (r.code || (r.data && r.data.code));
    if (code !== 200) r = await NE.api('like', args, true);
    return r;
  }
  async function deletePlaylistApi(id) {
    var args = { id: id };
    var r = await NE.api('playlist/delete', args);
    var code = r && (r.code || (r.data && r.data.code));
    if (code !== 200) r = await NE.api('playlist/delete', args, true);
    return r;
  }
  async function toggleLike() {
    if (likeBusy) return;
    var ns = curSong();
    if (!ns) { toast('还没有在播放的歌曲'); return; }
    var ids = await ensureLikes();
    if (!ids) { toast('请先在「账号」页扫码登录'); go('account'); return; }
    var liked = !!ids[String(ns.Id)];
    likeBusy = true;
    try {
      var r = await likeApi(ns.Id, !liked);
      var code = r && (r.code || (r.data && r.data.code));
      if (code !== 200) throw new Error((r && (r.message || r.msg)) || ('code ' + code));
      if (liked) delete ids[String(ns.Id)]; else ids[String(ns.Id)] = 1;
      syncLikeBtn();
      toast(liked ? '已从「我喜欢的音乐」移除' : '已添加到「我喜欢的音乐」');
    } catch (e) {
      toast('操作失败: ' + (e && e.message ? e.message : e));
    } finally { likeBusy = false; }
  }
  if ($('#pl-like')) $('#pl-like').onclick = toggleLike;
  function initDockIcons() {
    var map = { 'pb-prev': SVG.prev, 'pb-next': SVG.next, 'pl-like': SVG.heart, 'pl-dl': SVG.dl, 'pl-list': SVG.playlist };
    Object.keys(map).forEach(function (id) { var b = document.getElementById(id); if (b) b.innerHTML = map[id]; });
    var pb = $('#pb-play'); if (pb && !pb.innerHTML.trim()) pb.innerHTML = SVG.play;
    applyMode(curMode, true);
  }

  // ---- 当前播放列表面板 ----
  var plOpen = false, plCtxIndex = -1;

  function renderQueue() {
    var box = $('#plpanel-list'); if (!box) return;
    var cnt = $('#plpanel-count'); if (cnt) cnt.textContent = queue.length ? (queue.length + ' 首') : '';
    box.innerHTML = '';
    if (!queue.length) { box.innerHTML = '<div class="pl-empty">播放列表是空的</div>'; return; }
    queue.forEach(function (ns, i) {
      var it = el('div', 'pl-item' + (i === playingIndex ? ' on' : ''));
      try { it.setAttribute('data-sid', String(ns.Id || '')); } catch (eSid2) { }
      it.innerHTML = '<span class="pl-item-idx">' + String(i + 1).padStart(2, '0') + '</span>'
        + '<span class="pl-item-title">' + esc(ns.Title) + '</span>'
        + '<span class="pl-item-artist">' + esc(ns.Artist) + '</span>';
      it.onclick = function () {
        if (isOffline() && !audioCached.has(String(ns.Id))) { toast('无网络无法播放：' + ns.Title); return; }
        NE.post({ type: 'play_index', index: i });
      };
      it.oncontextmenu = function (e) { e.preventDefault(); e.stopPropagation(); showQueueMenu(e.clientX, e.clientY, i); };
      box.appendChild(it);
    });
    try { markOfflineRows(); } catch (eRO) { }   // 断网时播放列表里没缓存的歌也要置灰
    var cur = box.querySelector('.pl-item.on'); if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }

  // 播放列表右键菜单：播放 / 下一首播放 / 删除 / 分享
  var PL_MENU = [
    { a: 'play', ic: 'play', t: '播放' },
    { a: 'next', ic: 'playNext', t: '下一首播放' },
    { a: 'remove', ic: 'trash', t: '删除' },
    { a: 'share', ic: 'share', t: '分享' }
  ];
  function ensureQueueMenu() {
    var m = $('#pl-ctx'); if (!m || m.dataset.ready) return m;
    m.innerHTML = '';
    PL_MENU.forEach(function (it) {
      var d = el('div', 'ctx-item');
      d.innerHTML = '<span class="ctx-ic">' + SVG[it.ic] + '</span><span>' + it.t + '</span>';
      d.onclick = function (e) {
        e.stopPropagation();
        var idx = plCtxIndex;              // 先取下标！hideQueueMenu 会把 plCtxIndex 置 -1
        if (idx < 0 || !queue[idx]) { hideQueueMenu(); return; }
        var ns = queue[idx];
        hideQueueMenu();
        if (it.a === 'play') NE.post({ type: 'play_index', index: idx });
        else if (it.a === 'next') { NE.post({ type: 'queue_next', index: idx }); toast('已把《' + ns.Title + '》设为下一首播放'); }
        else if (it.a === 'remove') { NE.post({ type: 'queue_remove', index: idx }); toast('已从播放列表移除'); }
        else if (it.a === 'share') NE.post({ type: 'share', song: ns });
      };
      m.appendChild(d);
    });
    m.dataset.ready = '1';
    return m;
  }
  function showQueueMenu(x, y, index) {
    hideAllCtxMenus();
    var m = ensureQueueMenu(); if (!m) return;
    plCtxIndex = index;
    m.style.display = 'block';
    m.style.left = Math.min(x, window.innerWidth - 170) + 'px';
    m.style.top = Math.min(y, window.innerHeight - 170) + 'px';
  }
  function hideQueueMenu() { var m = $('#pl-ctx'); if (m) m.style.display = 'none'; plCtxIndex = -1; }
  // 右键菜单互斥：开新菜单前先把其它菜单关掉（原来右键点别处不会关掉已经开着的菜单，会叠一堆）
  function hideAllCtxMenus() {
    try { hideQueueMenu(); } catch (e1) { }
    try { hidePlCardMenu(); } catch (e2) { }
    try { hideMenu(); } catch (e3) { }
    try { qualClose(); } catch (e4) { }
  }
  document.addEventListener('click', hideQueueMenu);
  document.addEventListener('contextmenu', function (e) {
    if (plOpen && !(e.target.closest && e.target.closest('.pl-item'))) hideQueueMenu();
  });
  function toggleQueuePanel(force) {
    plOpen = (force === undefined) ? !plOpen : !!force;
    var p = $('#plpanel'); if (!p) return;
    p.classList.toggle('show', plOpen);
    if (plOpen) NE.post({ type: 'queue_get' });
  }

  initDockIcons();
  // 播放列表「全部收藏到歌单」按钮
  (function initCollectBtn() {
    var b = $('#plpanel-collect'); if (!b) return;
    // 图标：文件夹中间一个 +；后面跟文字「收藏全部到歌单」
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">'
      + '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.1a2 2 0 0 1 1.6.8l1 1.4h7.3A2.5 2.5 0 0 1 21 9.7v9.3A2.5 2.5 0 0 1 18.5 21h-13A2.5 2.5 0 0 1 3 18.5z"/>'
      + '<line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/>'
      + '</svg><span>收藏全部到歌单</span>';
    b.title = '收藏全部到歌单';
    b.onclick = function (e) { e.stopPropagation(); collectAllToPlaylist(); };
  })();

  // ---- 全部收藏到歌单：把当前播放列表批量加入用户歌单 ----
  async function collectAllToPlaylist() {
    var ids = [], seen = {};
    queue.forEach(function (s) {
      if (s && s.Id && !seen[s.Id]) { seen[s.Id] = 1; ids.push(s.Id); }
    });
    if (!ids.length) { toast('播放列表为空'); return; }
    var uid = likedUid;
    if (!uid) {
      try {
        var st = await NE.loginStatus();
        uid = (st && st.data && st.data.profile && st.data.profile.userId) || (st && st.profile && st.profile.userId) || 0;
      } catch (e) { uid = 0; }
    }
    if (!uid) { toast('请先登录网易云账号'); return; }
    var playlists = [];
    try {
      var r = await NE.userPlaylist(uid, 200);
      playlists = (r && r.playlist) || [];
    } catch (e) { playlists = []; }
    if (!playlists.length) { toast('没有取到歌单列表（请确认已登录）'); return; }
    openCollectPicker(ids, playlists);
  }

  function openCollectPicker(ids, playlists) {
    var liked = playlists.filter(function (p) { return p && p.specialType === 5; })[0];
    var mine = playlists.filter(function (p) { return p && p.specialType !== 5; });
    var rows = '';
    if (liked) {
      rows += '<button class="pick-item" data-pid="' + liked.id + '" data-special="1"><span>我喜欢的音乐</span><span class="pick-sub">' + (liked.trackCount || 0) + ' 首</span></button>';
    }
    mine.forEach(function (p) {
      rows += '<button class="pick-item" data-pid="' + p.id + '"><span>' + esc(p.name) + '</span><span class="pick-sub">' + (p.trackCount || 0) + ' 首</span></button>';
    });
    if (!rows) rows = '<p class="muted">没有可用歌单</p>';
    var mask = el('div', 'modal-mask');
    mask.innerHTML = '<div class="modal-card" role="dialog" aria-modal="true">'
      + '<div class="modal-head"><span class="modal-dot"></span><h3>全部收藏到歌单</h3></div>'
      + '<div class="modal-body"><p>共 ' + ids.length + ' 首，选择目标歌单：</p><div class="pick-list">' + rows + '</div></div>'
      + '<div class="modal-foot"><button class="action-btn ghost" data-x="cancel">取消</button></div></div>';
    document.body.appendChild(mask);
    requestAnimationFrame(function () { requestAnimationFrame(function () { mask.classList.add('show'); }); });
    function close() {
      mask.classList.remove('show');
      setTimeout(function () { try { document.body.removeChild(mask); } catch (e) { } }, 240);
    }
    mask.querySelector('[data-x=cancel]').onclick = close;
    mask.onclick = function (e) { if (e.target === mask) close(); };
    Array.prototype.forEach.call(mask.querySelectorAll('.pick-item'), function (btn) {
      btn.onclick = function () {
        var pid = btn.getAttribute('data-pid');
        var special = btn.getAttribute('data-special') === '1';
        close();
        doCollectToPlaylist(ids, pid, special);
      };
    });
  }

  async function doCollectToPlaylist(ids, pid, special) {
    var ok = 0, fail = 0;
    if (special) {
      // 「我喜欢的音乐」优先走批量 like（trackIds 一次提交），失败再逐首兜底
      try {
        var args = { trackIds: ids.join(','), like: 'true' };
        var r = await NE.api('like', args, true);
        var code = r && (r.code || (r.data && r.data.code));
        if (code !== 200) {
          r = await NE.api('like', args);
          code = r && (r.code || (r.data && r.data.code));
        }
        if (code !== 200) throw new Error('like batch failed: ' + code);
        ok = ids.length;
        ids.forEach(function (id) { if (likedIds) likedIds[String(id)] = 1; });
      } catch (e) {
        for (var i = 0; i < ids.length; i++) {
          try { await likeApi(ids[i], true); ok++; if (likedIds) likedIds[String(ids[i])] = 1; }
          catch (e2) { fail++; }
        }
      }
    } else {
      // 普通歌单：playlist/tracks op=add 一次请求
      try {
        await NE.api('playlist/tracks', { op: 'add', pid: String(pid), tracks: ids.join(',') }, true);
        ok = ids.length;
      } catch (e) { fail = ids.length; }
    }
    toast(fail ? ('收藏完成：成功 ' + ok + ' 首，失败 ' + fail + ' 首') : ('已收藏 ' + ok + ' 首'));
    try { syncLikeBtn(); } catch (e) { }
  }

  // 播放列表“清空”按钮：点一次变成确认态，再点才真的清空
  (function initClearBtn() {
    var b = $('#plpanel-clear'); if (!b) return;
    b.innerHTML = SVG.trash;
    var armed = false, timer = 0;
    b.onclick = function (e) {
      e.stopPropagation();
      if (!armed) {
        armed = true; b.classList.add('armed'); b.title = '再点一次确认清空';
        clearTimeout(timer); timer = setTimeout(function () { armed = false; b.classList.remove('armed'); b.title = '清空播放列表'; }, 3000);
        toast('再点一次确认清空播放列表');
        return;
      }
      armed = false; clearTimeout(timer); b.classList.remove('armed'); b.title = '清空播放列表';
      NE.post({ type: 'queue_clear' });
      toast('播放列表已清空');
    };
  })();
  $('#pb-play').onclick = () => { NE.post({type:'toggle'}); setPlaying(!$('#player').classList.contains('playing')); pop($('#pb-play')); };
  $('#pb-prev').onclick = () => NE.post({type:'prev'});
  $('#pb-next').onclick = () => NE.post({type:'next'});
  $('#pb-mode').onclick = function () {
    var vs = MODES.map(function (m) { return m.v; });
    applyMode(vs[(vs.indexOf(curMode) + 1) % vs.length], false);
  };
  // 桌面歌词按钮
  var LYRIC_LOCKED = false;
  $('#pb-lyric').onclick = function () {
    if (LYRIC_LOCKED) { toast('桌面歌词开发中…'); return; }
    var on = !$('#pb-lyric').classList.contains('on');
    setLyricBtn(on); NE.post({ type: 'desktop_lyric', on: on });
  };
  $('#pl-list').onclick = function (e) { e.stopPropagation(); toggleQueuePanel(); };
  document.addEventListener('click', function (e) {
    if (plOpen && !(e.target.closest && (e.target.closest('#plpanel') || e.target.closest('#pl-list')))) toggleQueuePanel(false);
  });
  $('#pl-dl').onclick = () => { if(queue[playingIndex]) NE.post({type:'download', song:queue[playingIndex]}); };
  // 点击播放条封面 → 进入歌词页
  $('#pl-cover').onclick = () => openNowPlaying();
  $('#pl-like').onclick = toggleLike;   // 真正的喜欢/取消喜欢（见上方 toggleLike）
  // ---- 音量：悬浮在喇叭上浮出竖向胶囊（底部 0、顶部 100），移开自动收起；点喇叭静音/恢复 ----
  var lastVol = 80;
  var volWrap = $('#vol-wrap'), volPop = $('#vol-pop'), volNum = $('#vol-pop-num');
  var volHideT = 0, volDrag = false;
  function volPlace() {
    if (!volWrap || !volPop) return;
    var fr = document.getElementById('player');
    var wr = volWrap.getBoundingClientRect();
    var lift = 46;
    if (fr) {
      var pr = fr.getBoundingClientRect();
      lift = Math.max(10, Math.round(wr.top - pr.top) + 8);   // 让胶囊整体落在 dock 上方，不压住播放条
    }
    volPop.style.bottom = (Math.round(wr.height) + lift) + 'px';
  }
  function volShow() {
    if (!volWrap) return;
    clearTimeout(volHideT);
    volPlace();
    volWrap.classList.add('show');
    if (volPop) volPop.setAttribute('aria-hidden', 'false');
  }
  function volHideSoon(ms) {
    if (!volWrap || volDrag) return;      // 拖动滑块期间不收起
    clearTimeout(volHideT);
    volHideT = setTimeout(function () {
      volWrap.classList.remove('show');
      if (volPop) volPop.setAttribute('aria-hidden', 'true');
    }, ms);
  }
  function updateVolUI(v) {
    var s = $('#pl-volume'); if (s) s.value = v;
    if (volNum) volNum.textContent = String(v);
    var ic = $('#pl-vol-icon');
    if (ic) {
      ic.innerHTML = v <= 0 ? SVG.volMute : SVG.volOn;
      ic.classList.toggle('muted', v <= 0);
      ic.title = T(v <= 0 ? '已静音（点击恢复音量 ' + lastVol + '%）' : '音量 ' + v + '%（点击静音）');
    }
  }
  function applyVolume(v, post) {
    v = Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
    if (v > 0) lastVol = v;
    updateVolUI(v);
    plugEmit('volume', { volume: v });
    try { if (window.AU) { AU.vol = v; if (typeof auSetVolume === 'function') auSetVolume(v); } } catch (e) { }
    if (post) NE.post({ type: 'volume', v: v });
  }
  $('#pl-volume').oninput = e => { volShow(); applyVolume(e.target.value, true); };
  var volIcon0 = $('#pl-vol-icon');
  if (volIcon0) volIcon0.onclick = () => { var cur = Number($('#pl-volume').value) || 0; applyVolume(cur > 0 ? 0 : lastVol, true); };
  // 悬浮展开：喇叭与胶囊都算「悬浮区」，两者之间的 10px 间隙留 160ms 缓冲，鼠标穿过不会闪一下收起
  if (volWrap) {
    volWrap.addEventListener('mouseenter', volShow);
    volWrap.addEventListener('mouseleave', function () { volHideSoon(160); });
    if (volPop) {
      volPop.addEventListener('pointerenter', volShow);
      volPop.addEventListener('pointerleave', function () { volHideSoon(160); });
      volPop.addEventListener('focusin', volShow);
      volPop.addEventListener('focusout', function () { volHideSoon(220); });
      volPop.addEventListener('pointerdown', function () { volDrag = true; volShow(); });
    }
    window.addEventListener('pointerup', function () {
      if (!volDrag) return;
      volDrag = false;
      volHideSoon(260);                   // 拖完松手：鼠标若已离开就慢慢收起
    });
  }
  NE.on('volume_changed', function (d) { applyVolume(d.v, false); });

  // ---- 全窗口歌词页：按钮 / Esc / 进度条跳转 ----
  (function initNowPlaying() {
    var np = document.getElementById('np'); if (!np) return;
    var close = document.getElementById('np-close');
    if (close) { close.innerHTML = ico('<polyline points="6 9 12 15 18 9"/>'); close.onclick = closeNowPlaying; }
    var dl = document.getElementById('np-download');
    if (dl) { dl.innerHTML = SVG.dl; dl.onclick = function () { var ns = queue[playingIndex]; if (ns) NE.post({ type: 'download', song: ns }); }; }
    var sh = document.getElementById('np-share');
    if (sh) { sh.innerHTML = SVG.share; sh.onclick = function () { var ns = queue[playingIndex]; if (ns) NE.post({ type: 'share', song: ns }); }; }
    // 进度条：点击 / 拖动跳转（时长取播放器真实时长，队列里的 Duration 常常是 0）
    function npSeekRatio(clientX, barEl) {
      var prog = barEl || document.getElementById('np-prog'); if (!prog) return -1;
      var r = prog.getBoundingClientRect();
      if (!r.width) return -1;
      return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    }
    function npApplySeek(clientX, commit, barEl) {
      var ratio = npSeekRatio(clientX, barEl); if (ratio < 0) return;
      PC.drag = !commit; PC.pos = 0;
      var d = npDurMs || (queue[playingIndex] && queue[playingIndex].Duration) || 0;
      if (d <= 0) { if (commit) toast('时长还没加载出来，稍后再试'); return; }
      var ms = Math.round(ratio * d);
      PC.pos = ms; PC.t0 = performance.now();
      var tip = document.getElementById('np-tip');
      if (tip) { tip.textContent = fmt(ms); tip.style.left = (ratio * 100) + '%'; }
      var f = document.getElementById('np-fill');
      if (f) f.style.clipPath = 'inset(0 ' + (100 - ratio * 100).toFixed(4) + '% 0 0 round 4px)';
      var c = document.getElementById('np-cur');
      if (c) c.textContent = fmt(ms);
      if (commit) { PC.drag = false; NE.post({ type: 'seek', pos: ms }); npPosMs = ms; pcKick(); }
    }
    var npProg = document.getElementById('np-prog');
    if (npProg) {
      var dragging = false;
      npProg.onmousedown = function (e) { e.preventDefault(); dragging = true; npApplySeek(e.clientX, false); };
      document.addEventListener('mousemove', function (e) { if (dragging) npApplySeek(e.clientX, false); });
      document.addEventListener('mouseup', function (e) {
        if (!dragging) return;
        dragging = false;
        npApplySeek(e.clientX, true);
      });
    }
    // 播放控制
    function npIcon(id, svg) { var b = document.getElementById(id); if (b) b.innerHTML = svg; return b; }
    var pv = npIcon('np-prev', SVG.prev); if (pv) pv.onclick = function () { NE.post({ type: 'prev' }); };
    var nx = npIcon('np-next', SVG.next); if (nx) nx.onclick = function () { NE.post({ type: 'next' }); };
    var gear = npIcon('np-gear', ico('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 8.9 19a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.9 8.9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9.4a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'));
    if (gear) gear.onclick = function (e) { e.stopPropagation(); npToggleSettings(); };
    // 设置面板展开时，点面板和齿轮以外的空白处也收起（原来只能再点一次齿轮）
    document.addEventListener('click', function (e) {
      var p = document.getElementById('np-settings');
      if (!p || !p.classList.contains('show')) return;
      if (p.contains(e.target)) return;
      if (e.target && e.target.closest && e.target.closest('#np-gear')) return;
      npToggleSettings(false);
    });
    var pl = npIcon('np-play', npPlaying ? SVG.pause : SVG.play);
    if (pl) pl.onclick = function () { NE.post({ type: 'toggle' }); npSetPlaying(!npPlaying); };
    // dock 的进度条也支持点击跳转
    var dockBar = document.getElementById('pl-bar');
    if (dockBar) {
      var dockDrag = false;
      dockBar.onmousedown = function (e) { e.preventDefault(); dockDrag = true; npApplySeek(e.clientX, false, dockBar); };
      document.addEventListener('mousemove', function (e) { if (dockDrag) npApplySeek(e.clientX, false, dockBar); });
      document.addEventListener('mouseup', function (e) { if (!dockDrag) return; dockDrag = false; npApplySeek(e.clientX, true, dockBar); });
    }
  })();

  NE.on('queue', function (d) {
    queue = (d.songs || []).map(normSong);
    playingIndex = (typeof d.index === 'number') ? d.index : -1;
    renderQueue();
    var cur = queue[playingIndex];
    if (cur && $('#pl-title').textContent === '未在播放') showSongMeta(cur);
  });
  NE.on('queue_changed', function (d) {
    // 面板开着时不要"先用新下标配旧列表"——那正是"高亮停在上一首"的成因；
    // 统一以 queue_get 拉回来的整份列表为准（列表和下标同一次到达，原子更新）。
    if (plOpen) { NE.post({ type: 'queue_get' }); return; }
    if (d && typeof d.index === 'number') playingIndex = d.index;
  });
  // 桌面歌词开关有两个入口：dock 上的「词」按钮、设置页的开关。C# 一广播状态就两边一起同步，
  // 否则从任意一边改完，另一边还是旧状态（用户报过：设置页关掉后 dock 按钮还亮着）。
  NE.on('desktop_lyric_state', function (d) {
    var on = !!d.on;
    if (!LYRIC_LOCKED) setLyricBtn(on);
    var swEl = document.querySelector('.set-switch[data-key="desktopLyric"]');
    if (swEl) swEl.classList.toggle('on', on);
  });
  // 插件宿主：拉一次插件列表（启用的插件会由 C# 把代码下发回来执行）
  try { if (window.PLUGHOST) window.PLUGHOST.init(); } catch (e) { }
  // 图标字体可用性（Win10 没有 Segoe Fluent Icons，会回退到 MDL2）—— 出方框问题时先看这行
  try {
    var ff = document.fonts;
    NE.post({ type: 'log', msg: '[env] SegoeFluentIcons=' + ff.check('16px "Segoe Fluent Icons"') + ' MDL2=' + ff.check('16px "Segoe MDL2 Assets"') });
  } catch (e0) { }
  // dev 构建徽章（顶栏右侧淡绿色胶囊）：宿主 settings.dev 只在 Debug 构建里为 true，
  // Release 下这个字段不存在 → 徽章保持 hidden，线上用户看不到
  function applyDevBadge(s) {
    var b = document.getElementById('devBadge'); if (!b) return;
    var dev = !!(s && (s.dev === true || s.dev === 'true'));
    b.hidden = !dev;
  }
  // 启动时同步：播放模式 / （未锁定时）桌面歌词状态 / 上次的播放列表
  NE.getSettings().then(function (s) {
    try {
      appSettings = s || {};
      applyDevBadge(s);                                        // Debug 版顶栏标记
      applyGlassUI();
      applySidebarMode(s);                                     // 侧边栏展开方式（悬停 / 按钮）
      applyNetState();                                          // 启动时按网络状态给未缓存的歌置灰                                          // 顶部标题条渐变 + 液态玻璃
      applyMode(s.playMode || 'order', true);
      applyVolume(s.volume != null ? s.volume : 80, false);   // 音量滑块跟随真实音量，别再出现“滑块 80% 实际静音”
      npApplyLyricSettings(s);                                 // 歌词页外观设置
      applyPerfAnim(s);                                        // 性能：动画开关与速率
      applyFps(cfgBool(s, 'ui_fps', false));                   // 帧率显示（设置→高级）
      if (s && s.quality) { qualCur = String(s.quality); }
      qualBind();
      hotkeysFromSettings(s);                                  // 快捷键绑定
      AU.xfade = Math.max(0, Math.min(12, Number(s.crossfade || 0) || 0));   // 交叉淡化秒数
      AU.vol = Number(s.volume != null ? s.volume : 70) || 0;
      applyAppFont(cfgGet(s, 'ui_font', ''));                  // 界面字体
      if (!LYRIC_LOCKED) {
        var dlOn = String(s.desktopLyric) !== 'false' && s.desktopLyric !== false;
        setLyricBtn(dlOn);
        if (dlOn) NE.post({ type: 'desktop_lyric', on: true });
      }
    } catch (e) { }
  }).catch(function () { });
  setTimeout(function () { NE.post({ type: 'queue_get' }); }, 900);

  const navLinks = document.querySelectorAll('#sidebar a[data-nav]');
  navLinks.forEach(a => a.onclick = () => {
    if (a.dataset.nav === 'settings') { navLinks.forEach(x => x.classList.remove('on')); a.classList.add('on'); go('settings'); return; }
    navLinks.forEach(x => x.classList.remove('on')); a.classList.add('on'); go(a.dataset.nav);
  });

  // 把控件上方和横向间隙的边界交给 WinUI 注册为系统标题栏。
  (function () {
    const bar = document.getElementById('topbar');
    const overlays = '#np, .modal-mask, .ctx-menu';
    let frame = 0;
    let previous = '';

    function updateTitleBar() {
      frame = 0;
      const areas = [];
      const menuOpen = Array.from(document.querySelectorAll('.ctx-menu')).some(menu => menu.getClientRects().length > 0);
      if (!menuOpen && !document.querySelector('#np.show, .modal-mask.show')) {
        const bounds = bar.getBoundingClientRect();
        const controls = Array.from(bar.children)
          .filter(control => !control.hasAttribute('data-titlebar-drag'))
          .map(control => control.getBoundingClientRect())
          .filter(rect => rect.width > 0 && rect.height > 0)
          .sort((a, b) => a.left - b.left);
        const rowTop = Math.min(bounds.bottom, ...controls.map(rect => rect.top));
        const scale = window.devicePixelRatio;
        function addArea(left, top, right, bottom) {
          const area = [Math.ceil(left * scale), Math.ceil(top * scale), Math.floor(right * scale), Math.floor(bottom * scale)];
          if (area[2] > area[0] && area[3] > area[1]) areas.push(area);
        }
        const rightEdge = window.innerWidth;
        addArea(bounds.left, 0, rightEdge, rowTop);
        let edge = bounds.left;
        for (const rect of controls) {
          addArea(edge, rowTop, Math.min(rect.left, bounds.right), bounds.bottom);
          edge = Math.max(edge, rect.right);
        }
        addArea(edge, rowTop, rightEdge, bounds.bottom);
      }

      const signature = JSON.stringify(areas);
      if (signature === previous) return;
      previous = signature;
      NE.post({ type: 'title_bar_regions', areas });
    }

    function scheduleUpdate() {
      if (!frame) frame = requestAnimationFrame(updateTitleBar);
    }

    const resize = new ResizeObserver(scheduleUpdate);
    resize.observe(bar);
    for (const control of bar.children) resize.observe(control);
    for (const menu of document.querySelectorAll('.ctx-menu')) resize.observe(menu);
    window.addEventListener('resize', scheduleUpdate);
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes' && record.target.matches(overlays)) scheduleUpdate();
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1 || !node.matches(overlays)) continue;
          if (node.matches('.ctx-menu')) resize.observe(node);
          scheduleUpdate();
        }
        for (const node of record.removedNodes) {
          if (node.nodeType !== 1 || !node.matches(overlays)) continue;
          resize.unobserve(node);
          scheduleUpdate();
        }
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    scheduleUpdate();
  })();

  // 顶栏搜索框 → 触发后端搜索并在主内容区展示结果
  const topSearch = document.getElementById('topbar-search');
  if (topSearch) {
    topSearch.addEventListener('keydown', e => { if (e.key === 'Enter') { const kw = topSearch.value.trim(); if (kw) doTopSearch(kw); } });
  }
  async function doTopSearch(kw) {
    await showSearchResults(kw, 0, searchLast.size || 50);
  }

  // ---------- 设置页专属 headtop ----------
  // 进设置页时整条顶栏换成设置分组导航（搜索框让位），离开设置页自动换回搜索框。
  // 内容仍是一整页：点按钮滚到对应分组 + 闪一下，滚动时导航联动高亮当前分组。
  var setNavState = null;   // { bar, btns, groups, lock, idx }
  const setNavShell = document.getElementById('set-nav-shell');
  const setNavBar = document.getElementById('set-nav');
  const setNavTrack = document.getElementById('set-nav-track');
  const setNavPrev = document.getElementById('set-nav-prev');
  const setNavNext = document.getElementById('set-nav-next');
  function mountSetNavTopbar(navItems) {
    var topbar = document.getElementById('topbar');
    setNavTrack.textContent = '';
    var btns = [], groups = [];
    navItems.forEach(function (it, i) {
      groups.push(document.getElementById(it.id));
      // 「主题 / 外观」「网络 / 代理」在按钮上只留前半截，省地方
      var b = el('button','set-nav-btn', it.t.replace(/\s*\/\s*(外观|代理)$/, ''));
      b.type = 'button';
      b.title = it.t;
      b.onclick = function () {
        var t = groups[i]; if (!t) return;
        setNavState.lock = true;      // 先锁在被点的分组，免得平滑滚动过程中高亮乱跳
        setNavActive(i);
        try { t.scrollIntoView({ behavior:'smooth', block:'start' }); } catch (e) { t.scrollIntoView(); }
        // 滚过去之后闪一下，让人知道跳到哪儿了
        t.classList.remove('flash'); void t.offsetWidth; t.classList.add('flash');
        setTimeout(function () { t.classList.remove('flash'); }, 1100);
      };
      setNavTrack.appendChild(b); btns.push(b);
    });
    setNavState = { bar: setNavBar, btns: btns, groups: groups, lock: false, idx: -1 };
    topbar.classList.add('set-mode');
    setNavFades();
    setNavActive(0);
  }
  function clearSetNavTopbar() {
    setNavState = null;
    setNavTrack.textContent = '';
    setNavBar.classList.remove('fade-l', 'fade-r');
    setNavShell.classList.remove('has-overflow');
    document.getElementById('topbar').classList.remove('set-mode');
  }
  function setNavActive(i) {
    if (!setNavState || i < 0 || i >= setNavState.btns.length) return;
    setNavState.idx = i;
    setNavState.btns.forEach(function (b, k) { b.classList.toggle('on', k === i); });
    // 当前分组按钮留在可视范围内：横条自己滚，不碰内容区
    var b = setNavState.btns[i], sc = setNavState.bar;
    var br = b.getBoundingClientRect(), cr = sc.getBoundingClientRect();
    if (br.left < cr.left + 8) sc.scrollLeft -= (cr.left + 8 - br.left);
    else if (br.right > cr.right - 8) sc.scrollLeft += (br.right - cr.right + 8);
  }
  function setNavFades() {
    if (!setNavState) return;
    setNavShell.classList.toggle('has-overflow', setNavTrack.offsetWidth > setNavShell.clientWidth);
    const max = setNavBar.scrollWidth - setNavBar.clientWidth;
    const canGoLeft = setNavBar.scrollLeft > 1;
    const canGoRight = setNavBar.scrollLeft < max - 1;
    setNavBar.classList.toggle('fade-l', canGoLeft);
    setNavBar.classList.toggle('fade-r', canGoRight);
    setNavPrev.disabled = !canGoLeft;
    setNavNext.disabled = !canGoRight;
  }
  function scrollSetNav(direction) {
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    setNavBar.scrollBy({ left: direction * Math.max(48, setNavBar.clientWidth * .8), behavior: reduceMotion ? 'auto' : 'smooth' });
  }
  setNavPrev.addEventListener('click', () => scrollSetNav(-1));
  setNavNext.addEventListener('click', () => scrollSetNav(1));
  setNavBar.addEventListener('scroll', setNavFades);
  setNavBar.addEventListener('wheel', e => {
    if (e.ctrlKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY) || setNavBar.scrollWidth <= setNavBar.clientWidth) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? setNavBar.clientWidth : 1;
    e.preventDefault();
    setNavBar.scrollLeft += e.deltaY * unit;
  }, { passive: false });
  const setNavObserver = new ResizeObserver(setNavFades);
  setNavObserver.observe(setNavShell);
  setNavObserver.observe(setNavTrack);
  function updateSetNavActive() {
    if (!setNavState || !setNavState.groups.length) return;
    var gs = setNavState.groups, vr = view.getBoundingClientRect(), best = 0;
    for (var i = 0; i < gs.length; i++) {
      var g = gs[i]; if (!g) continue;
      if (g.getBoundingClientRect().top - vr.top <= 28) best = i; else break;
    }
    // 滚到底时最后一组永远到不了顶端，直接高亮它，免得高亮停在上一组
    if (view.scrollTop + view.clientHeight >= view.scrollHeight - 2) best = gs.length - 1;
    setNavActive(best);
  }
  view.addEventListener('scroll', function () {
    if (!setNavState) return;
    if (!setNavState.lock) updateSetNavActive();
    setNavFades();
  });
  // 用户自己滚（滚轮 / 键盘）就把高亮交还给联动，不再锁在被点的分组
  view.addEventListener('wheel', function () { if (setNavState) setNavState.lock = false; }, { passive: true });
  window.addEventListener('keydown', function (e) {
    if (!setNavState) return;
    if (/^(ArrowUp|ArrowDown|PageUp|PageDown|Home|End| )$/.test(e.key)) setNavState.lock = false;
  });

  // ---------- 下载管理：正在下载 / 已下载音乐 ----------
  var dlTab = 'active';      // active | done
  var dlTasks = [];          // C# 推来的下载队列快照
  var dlItems = [];          // 已下载音乐（扫下载目录 ∩ 下载历史）
  var dlDirNow = '';
  var dlArmTimers = {};      // 「再点一次确认」的复位计时器
  var dlClearTimer = null;   // 「清除下载历史」的复位计时器

  function dlIds() { return dlTasks.map(function (t) { return t.id; }).join(','); }

  // 注意：go() 用 `if (task) { await task; animateView(); }` 判断要不要播入场动画，
  // 所以每个页面函数都必须返回 Promise（之前这里是普通函数，导致切到下载管理没有过渡动画）
  async function goDownloads() {
    var html = el('div', 'page');
    html.appendChild(el('h2', 'page-title', '下载管理'));
    var tabs = el('div', 'dl-tabs');
    [['active', '正在下载'], ['done', '已下载音乐']].forEach(function (pair) {
      var b = el('button', 'dl-tab' + (dlTab === pair[0] ? ' on' : ''), pair[1]);
      b.type = 'button';
      b.onclick = function () {
        if (dlTab === pair[0]) return;
        dlTab = pair[0];
        tabs.querySelectorAll('.dl-tab').forEach(function (x) { x.classList.toggle('on', x === b); });
        renderDlBody();
        NE.post({ type: dlTab === 'active' ? 'dl_state' : 'dl_list' });
      };
      tabs.appendChild(b);
    });
    html.appendChild(tabs);
    html.appendChild(el('div', 'dl-body'));
    view.innerHTML = ''; view.appendChild(html);
    renderDlBody();
    NE.post({ type: dlTab === 'active' ? 'dl_state' : 'dl_list' });
  }

  function renderDlBody() {
    var body = view.querySelector('.dl-body');
    if (!body) return;
    body.textContent = '';
    if (dlTab === 'active') renderDlActive(body); else renderDlDone(body);
    applyI18n(body);
  }

  // ---- 正在下载 ----
  function renderDlActive(body) {
    var bar = el('div', 'action-row');
    var bAll = el('button', 'action-btn', '开始全部'); bAll.type = 'button';
    bAll.onclick = function () { NE.post({ type: 'dl_resume_all' }); toast('已开始全部下载'); };
    var bPause = el('button', 'action-btn ghost', '暂停全部'); bPause.type = 'button';
    bPause.onclick = function () { NE.post({ type: 'dl_pause_all' }); toast('已暂停全部下载'); };
    bar.appendChild(bAll); bar.appendChild(bPause);
    body.appendChild(bar);

    if (!dlTasks.length) {
      body.appendChild(el('div', 'big-load', '下载队列是空的 —— 在歌曲列表点下载按钮加进来'));
      return;
    }
    var list = el('div', 'dl-list'); list.id = 'dl-active-list';
    dlTasks.forEach(function (t) { list.appendChild(buildDlRow(t)); });
    list.dataset.ids = dlIds();
    body.appendChild(list);
  }

  function buildDlRow(t) {
    var r = el('div', 'dl-row');
    r.dataset.id = t.id;
    r.innerHTML =
      '<img class="dl-cover" loading="lazy"' + imgSrc(dlPic(t.pic)) + '>' +
      '<div class="dl-meta"><div class="dl-name">' + esc(t.title || '未知歌曲') + '</div>' +
      '<div class="dl-sub">' + esc((t.artist || '未知歌手') + (t.qualityLabel ? ' · ' + t.qualityLabel : '')) + '</div></div>' +
      '<div class="dl-prog"><div class="dl-bar"><div class="dl-fill"></div></div><span class="dl-pct">0%</span></div>' +
      '<div class="dl-status"></div>' +
      '<button class="row-btn" data-do="toggle"></button>' +
      '<button class="row-btn" data-do="remove" title="从列表移除">' + SVG.x + '</button>';
    r.querySelector('[data-do=toggle]').onclick = function (e) { e.stopPropagation(); dlToggle(t.id); };
    r.querySelector('[data-do=remove]').onclick = function (e) { e.stopPropagation(); NE.post({ type: 'dl_remove', id: t.id }); };
    updateDlRow(r, t);
    return r;
  }

  function dlToggle(id) {
    var t = dlTasks.filter(function (x) { return x.id === id; })[0];
    if (!t) return;
    if (t.status === 'paused' || t.status === 'failed') NE.post({ type: 'dl_resume', id: id });
    else if (t.status === 'downloading' || t.status === 'queued') NE.post({ type: 'dl_pause', id: id });
  }

  function updateDlRow(r, t) {
    var pct = t.status === 'done' ? 100 : Math.round((t.progress || 0) * 100);
    var fill = r.querySelector('.dl-fill'); if (fill) fill.style.width = pct + '%';
    var p = r.querySelector('.dl-pct'); if (p) p.textContent = pct + '%';
    var st = r.querySelector('.dl-status'); if (st) st.textContent = T(dlStatusText(t));
    r.classList.toggle('is-done', t.status === 'done');
    r.classList.toggle('is-failed', t.status === 'failed');
    var btn = r.querySelector('[data-do=toggle]');
    if (btn) {
      var can = t.status !== 'done';
      var resumable = (t.status === 'paused' || t.status === 'failed');
      btn.disabled = !can;
      btn.innerHTML = can ? (resumable ? SVG.play : SVG.pause) : '';
      btn.title = can ? T(resumable ? '继续下载' : '暂停下载') : '';
    }
  }

  // 进度推送很频繁：任务集合没变就只就地更新，避免整列重建（滚动位置/按钮状态被冲掉）
  function syncDlActive() {
    var list = document.getElementById('dl-active-list');
    // 列表不存在（刚才是空状态）或任务集合变了 → 整块重画
    if (!list || list.dataset.ids !== dlIds()) { renderDlBody(); return; }
    dlTasks.forEach(function (t) {
      var r = list.querySelector('.dl-row[data-id="' + t.id + '"]');
      if (r) updateDlRow(r, t);
    });
  }

  // ---- 已下载音乐 ----
  function renderDlDone(body) {
    var head = el('div', 'dl-hint');
    head.appendChild(el('span', 'dl-dim', '下载目录：' + (dlDirNow || '（未设置）')));
    var clr = el('button', 'action-btn ghost', '清除下载历史');
    clr.type = 'button';
    clr.title = '只清下载历史记录，磁盘上的音乐文件不动';
    clr.onclick = function () {
      if (!clr.dataset.armed) {           // 二次确认
        clr.dataset.armed = '1';
        clr.textContent = '再点一次确认清除';
        clearTimeout(dlClearTimer);
        dlClearTimer = setTimeout(function () { delete clr.dataset.armed; clr.textContent = '清除下载历史'; }, 4000);
        return;
      }
      clearTimeout(dlClearTimer);
      delete clr.dataset.armed;
      clr.textContent = '清除下载历史';
      NE.post({ type: 'dl_history_clear' });
    };
    head.appendChild(clr);
    body.appendChild(head);
    if (!dlItems.length) {
      body.appendChild(el('div', 'big-load', '下载目录里还没有已下载的音乐'));
      return;
    }
    var list = el('div', 'dl-list'); list.id = 'dl-done-list';
    dlItems.forEach(function (it) {
      var r = el('div', 'dl-row');
      r.innerHTML =
        '<img class="dl-cover" loading="lazy"' + imgSrc(dlPic(it.pic)) + '>' +
        '<div class="dl-meta"><div class="dl-name">' + esc(it.title || it.fileName) + '</div>' +
        '<div class="dl-sub">' + esc(it.artist || '') + '</div></div>' +
        '<div class="dl-info"><span class="dl-chip">' + esc(it.qualityLabel || '') + '</span>' +
        '<span class="dl-dim">' + fmtSize(it.size) + '</span>' +
        '<span class="dl-dim">' + fmt(it.duration) + '</span>' +
        '<span class="dl-dim">' + esc(it.finishedAt || '') + '</span></div>' +
        '<button class="row-btn" data-do="open" title="打开所在文件夹">' + SVG.folder + '</button>' +
        '<button class="row-btn danger" data-do="del" title="删除文件（移入回收站）">' + SVG.trash + '</button>';
      r.querySelector('[data-do=open]').onclick = function (e) {
        e.stopPropagation();
        NE.post({ type: 'dl_open_file', fileName: it.fileName });
      };
      var del = r.querySelector('[data-do=del]');
      del.onclick = function (e) {
        e.stopPropagation();
        if (!del.classList.contains('armed')) {   // 二次确认：第一下只「上膛」
          del.classList.add('armed');
          del.title = '再点一次确认删除（移到回收站）';
          clearTimeout(dlArmTimers[it.fileName]);
          dlArmTimers[it.fileName] = setTimeout(function () {
            del.classList.remove('armed');
            del.title = '删除文件（移入回收站）';
          }, 4000);
          return;
        }
        clearTimeout(dlArmTimers[it.fileName]);
        NE.post({ type: 'dl_delete', fileName: it.fileName });
      };
      list.appendChild(r);
    });
    body.appendChild(list);
  }

  NE.on('download_state', function (d) {
    dlTasks = (d && d.tasks) || [];
    if (dlTab === 'active') syncDlActive();
  });
  NE.on('download_list', function (d) {
    dlDirNow = (d && d.dir) || '';
    dlItems = (d && d.items) || [];
    if (dlTab === 'done') renderDlBody();
  });

  // ----- 自定义右键菜单（屏蔽 html 默认右键） -----
  document.addEventListener('contextmenu', e => e.preventDefault());
  const menu = document.createElement('div'); menu.className='ctx-menu'; menu.style.display='none'; menu.innerHTML =
    '<div class="ctx-item" data-a="play">播放</div><div class="ctx-item" data-a="next">下一首播放</div><div class="ctx-item" data-a="dl">下载</div>';
  document.body.appendChild(menu);
  let ctxSong = null;
  menu.querySelectorAll('.ctx-item').forEach(it => { it.onclick = (e)=>{ e.stopPropagation(); const a=it.getAttribute('data-a'); if(ctxSong){ if(a==='play') play(ctxSong); else if(a==='next') { NE.post({type:'playnext', song:ctxSong}); toast('已加入下一首播放'); } else if(a==='dl') NE.post({type:'download', song:ctxSong}); } hideMenu(); }; });
  document.addEventListener('click', ()=>hideMenu());
  function hideMenu(){ menu.style.display='none'; }
  function showMenu(x,y,song){ hideAllCtxMenus(); ctxSong=song; menu.style.display='block'; menu.style.left=x+'px'; menu.style.top=y+'px'; }

  // 给列表行的右键绑定自定义菜单
  view.addEventListener('contextmenu', function(e){
    const row = e.target.closest('.song-row');
    if(row){ e.preventDefault(); e.stopPropagation(); const idx=Number(row.querySelector('.sr-idx').textContent)-1; const ns = currentList[idx]; if(ns) showMenu(e.clientX, e.clientY, ns); }
  });


  // ---------- 更新公告弹窗（由 C# 比对 config [Version] 后触发）----------
  (function notice() {
    var mask = document.getElementById('notice'); if (!mask) return;
    var verEl = document.getElementById('notice-ver');
    var leadEl = document.getElementById('notice-lead');
    var pending = null;   // 待回写的版本号（看完公告才写入 config）
    var closed = false;

    // 只有点「知道了」才算看过：已去掉右上角 ×、点遮罩关闭、Esc 关闭，避免用户没看到内容就关掉
    function close() {
      if (closed) return;
      closed = true;
      mask.classList.remove('show'); mask.setAttribute('aria-hidden', 'true');
      if (pending) { NE.post({ type: 'notice_seen', version: pending }); pending = null; }
    }
    mask.querySelectorAll('[data-close]').forEach(function (b) { b.onclick = close; });


    var bodyEl = document.getElementById("notice-body");

    // ---- 极简 Markdown 渲染：标题 / 加粗 / 斜体 / 行内代码 / 代码块 / 有序无序列表 / 分隔线 / 链接 ----
    function mdToHtml(src) {
      var lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
      var out = [], para = [], list = "", code = false, buf = [];
      function inl(t) {
        t = esc(t);
        t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
        t = t.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
        t = t.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
        t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "<a href=\"$2\" target=\"_blank\" rel=\"noreferrer\">$1</a>");
        return t;
      }
      function fp() { if (para.length) { out.push("<p>" + inl(para.join(" ")) + "</p>"); para = []; } }
      function fl() { if (list) { out.push("</" + list + ">"); list = ""; } }
      lines.forEach(function (raw) {
        var s = raw.replace(/\s+$/, ""), t = s.trim();
        if (/^```/.test(t)) {
          if (code) { out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>"); buf = []; code = false; }
          else { fp(); fl(); code = true; }
          return;
        }
        if (code) { buf.push(s); return; }
        if (!t) { fp(); fl(); return; }
        if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { fp(); fl(); out.push("<hr>"); return; }
        var m;
        if ((m = /^(#{1,4})\s+(.*)$/.exec(t))) {
          fp(); fl();
          var lv = m[1].length + 2;                       // 用 h3~h6，避免和弹窗自己的标题抢层级
          out.push("<h" + lv + ">" + inl(m[2]) + "</h" + lv + ">");
          return;
        }
        if ((m = /^[-*+]\s+(.*)$/.exec(t))) { fp(); if (list !== "ul") { fl(); out.push("<ul>"); list = "ul"; } out.push("<li>" + inl(m[1]) + "</li>"); return; }
        if ((m = /^\d+[.)]\s+(.*)$/.exec(t))) { fp(); if (list !== "ol") { fl(); out.push("<ol>"); list = "ol"; } out.push("<li>" + inl(m[1]) + "</li>"); return; }
        fl(); para.push(t);
      });
      fp(); fl();
      if (code && buf.length) out.push("<pre><code>" + esc(buf.join("\n")) + "</code></pre>");
      return out.join("");
    }
    // 请求更新日志（从 GitHub Release 取，不在程序里写死）
    function loadNotes(ver) {
      if (!bodyEl) return;
      bodyEl.innerHTML = '<p class="notice-loading">正在获取本次更新日志…</p>';
      try { NE.post({ type: "release_notes", version: ver }); } catch (e) { }
    }

    // C# 检测到 config 里的版本比当前版本旧 → 弹更新公告
    NE.on("update_notice", function (d) {
      if (!d) return;
      var from = d.from ? d.from : "首次运行";
      pending = d.to;
      closed = false;
      if (leadEl) leadEl.innerHTML = "软件已更新到 <b>netHEmusic " + esc(d.to) + "</b>";
      if (verEl) verEl.textContent = "版本：" + from + " → " + d.to;
      mask.classList.add("show");
      mask.setAttribute("aria-hidden", "false");
      loadNotes(d.to);
    });

    // C# 取到 Release 正文 → 按 Markdown 渲染
    NE.on("release_notes", function (d) {
      if (!bodyEl || !d) return;
      if (d.error) { bodyEl.innerHTML = '<p class="notice-loading">更新日志获取失败：' + esc(d.error) + "</p>"; return; }
      var html = mdToHtml(d.body || "");
      bodyEl.innerHTML = html || '<p class="notice-loading">本次没有更新说明。</p>';
    });
  })();

  // 启动：拉一次发现页并渲染首页
  window.addEventListener('load', function () {
    try { NE.post({ type: 'discover' }); } catch (e) { }
    // 开屏 slash splash：等首页渲染完（go('home') 的 promise 完成）再斩开，期间盖住「加载中…」
    try {
      var hp = go('home');
      var reveal = function () { try { if (window.neSplashReveal) window.neSplashReveal(); } catch (e) { } };
      if (hp && hp.then) hp.then(reveal, reveal); else reveal();
    } catch (e) { try { if (window.neSplashReveal) window.neSplashReveal(); } catch (e2) { } }
  });

})();


