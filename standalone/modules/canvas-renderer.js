/* 七环画布渲染器（从 instrument.html 拆出）：
   - 画布尺寸/几何、七环与附属图形、连线/粒子/动画状态；
   - 命中区域登记与命中检测。
   页面通过 createCanvasRenderer 注入 canvas、rings 与 getEnv()（当前会话状态/显示配置/时间/翻译），
   不直接依赖页面全局变量。 */
(function (root) {
  'use strict'

  var TAU = Math.PI * 2

  function createCanvasRenderer(options) {
    var opts = options || {}
    var canvas = opts.canvas
    var rings = opts.rings
    var envFn = opts.getEnv || function () { return {} }
    var onChain = opts.onChain || null
    var ctx = canvas.getContext('2d')

    var VW = 0, VH = 0, DPR = 1
    var G = { ox: 0, oy: 0, base: 0, rad: [0, 0, 0, 0] }
    var webC = null, webR = 0, pulse = 0, lastToolCount = -1
    var lastDrawT = 0
    var drawCount = 0
    var X2 = null
    var HIT = { ox: 0, oy: 0, items: [], dots: [], ok: false }
    /* 连线/动画跨帧状态 */
    var CHAIN_PREV = []
    var SUBACT = {}
    var R2GEO = null
    var RSPAN = {}
    var JOBARC = {}
    var SKILL_ANG = null

    function segLine(p0, p1, bright, fr) {
      X2.beginPath(); X2.moveTo(p0.x, p0.y); X2.lineTo(p1.x, p1.y)
      X2.strokeStyle = bright
        ? 'rgba(255,236,205,' + (0.16 + 0.5 * fr).toFixed(3) + ')'
        : 'rgba(168,184,210,0.30)'
      X2.lineWidth = bright ? (1 + 1.4 * fr) : 1.1
      X2.stroke()
      X2.beginPath(); X2.arc(p1.x, p1.y, bright ? 1.8 : 1.1, 0, TAU)
      X2.fillStyle = bright ? 'rgba(255,246,230,.8)' : 'rgba(168,184,210,.45)'
      X2.fill()
    }
    function hitReg(o) { HIT.items.push(o) }

  function measure() {
    var z = rings.getBoundingClientRect();
    G.box = { left: z.left, top: z.top, right: z.right, bottom: z.bottom };
    G.ox = z.left + z.width / 2;
    G.oy = z.top + z.height / 2;
    var R = Math.min(z.width * 0.40, z.height * 0.46);
    G.base = R / 0.66;
    G.rad = [0, 0, 0, 0, 0, 0, 0];
  }
  function buildWeb() {
    var Rc = G.base * 0.245;
    if (!(Rc > 24)) return;
    webR = Rc;
    var d = Math.min(DPR, 1.5);
    webC = document.createElement('canvas');
    webC.width = Math.ceil(2 * Rc * d); webC.height = Math.ceil(2 * Rc * d);
    var c = webC.getContext('2d');
    c.setTransform(d, 0, 0, d, 0, 0); c.translate(Rc, Rc);
    /* 静止的点已去掉：中心只留柔光和一圈描边，动效交给流出的粒子 */
    var g = c.createRadialGradient(0, 0, 0, 0, 0, Rc);
    g.addColorStop(0, 'rgba(170,200,245,.15)');
    g.addColorStop(0.55, 'rgba(150,170,205,.05)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = g; c.beginPath(); c.arc(0, 0, Rc, 0, TAU); c.fill();
    c.strokeStyle = 'rgba(200,215,240,.16)'; c.lineWidth = 1;
    c.beginPath(); c.arc(0, 0, Rc, 0, TAU); c.stroke();
  }
  function resize() {
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    VW = window.innerWidth; VH = window.innerHeight;
    canvas.width = Math.round(VW * DPR); canvas.height = Math.round(VH * DPR);
    canvas.style.width = VW + 'px'; canvas.style.height = VH + 'px';
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    measure(); buildWeb();
  }

  function draw(t) {
    var env = envFn() || {};
    var M = env.M || {};
    var CN = env.CN || {};
    var COL = env.COL || {};
    var SKILL_CN = env.SKILL_CN || {};
    var JOB_CN = env.JOB_CN || {};
    var TOOL_CN = env.TOOL_CN || {};
    var PRESET_CN = env.PRESET_CN || {};
    var TEAMC = env.TEAMC || { n: 0 };
    var rgba = env.rgba || function () { return 'rgba(0,0,0,0)'; };
    var toolColor = env.toolColor || function () { return 'rgba(0,0,0,0)'; };
    var RINGVIS = env.RINGVIS || [];
    var RING_NAME = env.RING_NAME || [];
    var RING_COL = env.RING_COL || [];
    var TURNCFG = env.TURNCFG || {};
    var SUBC = env.SUBC || {};
    var FS = env.FS || 1;
    var tr = env.tr || function (x) { return x; };
    var cn = env.cn || function (map, key) { return (map && map[key]) || key; };
    var rotOf = env.rotOf || function () { return 0; };
    var clockNow = env.clockNow || Date.now;
    var dt = lastDrawT ? Math.min(0.1, Math.max(0, t - lastDrawT)) : (1 / 60);
    lastDrawT = t;
    drawCount++;
    if (lastToolCount !== M.toolCount) { pulse = 1; lastToolCount = M.toolCount; }
    /* 按真实时间衰减：60/30 FPS 下同样的 0.92/帧 视觉时长 */
    pulse *= Math.pow(0.92, dt * 60);
    var X = ctx;
  X2 = ctx;
    HIT.items = [];
    HIT.dots = [];
    X.clearRect(0, 0, VW, VH);
    if (!G.base) return;
    var ox = G.ox, oy = G.oy, R = G.rad, b = pulse;
    var beat = (Math.sin(t * 1.5) + 1) * 0.5;

    /* 网：内核 */
    if (webC) {
      X.save(); X.translate(ox, oy); X.rotate(t * 0.006);
      X.globalAlpha = 0.5 + b * 0.4;
      X.drawImage(webC, -webR, -webR, webR * 2, webR * 2);
      X.restore();
    }
    var stc = { IDLE: '#8a919d', THINKING: '#f0a6c6', STREAMING: '#e6edfa', TOOL: '#ffc46b' }[M.state] || '#8a919d';
    if (!M.ok) stc = '#ff8a6b';
    var cr = 3 + beat * 2 + b * 3;
    var grd = X.createRadialGradient(ox, oy, 0, ox, oy, Math.max(26, G.base * 0.16));
    grd.addColorStop(0, rgba(stc, 0.5 + b * 0.3));
    grd.addColorStop(1, rgba(stc, 0));
    X.fillStyle = grd; X.beginPath(); X.arc(ox, oy, Math.max(26, G.base * 0.16), 0, TAU); X.fill();
    /* 中心不再画点（保留上面那圈柔光） */

    var i, rr, a;

    /* 可见环数决定半径：环少 → 摊开；环多 → 收紧 */
    var visIdx = [];
    for (i = 0; i < RINGVIS.length; i++) if (RINGVIS[i]) visIdx.push(i);
    var RMAX = G.base * 0.66, RMIN = G.base * 0.24;
    if (visIdx.length === 1) R[visIdx[0]] = RMAX * 0.62;
    else if (visIdx.length > 1) {
      for (var vk = 0; vk < visIdx.length; vk++) {
        R[visIdx[vk]] = RMIN + (RMAX - RMIN) * vk / (visIdx.length - 1);
      }
    }
    /* 隐藏的环沿用内侧最近可见环的半径，避免取到过期的值 */
    var carryR = RMIN * 0.7;
    for (i = 0; i < RINGVIS.length; i++) { if (RINGVIS[i]) carryR = R[i]; else R[i] = carryR; }

    /* ---- 先把连线画在环的下面（用上一帧的几何） ---- */
    if (CHAIN_PREV.length) {
      for (var cq = 0; cq < CHAIN_PREV.length; cq++) {
        var ce = CHAIN_PREV[cq], cps = ce.pts;
        for (var cp = 1; cp < cps.length; cp++) segLine(cps[cp - 1], cps[cp], ce.bright, ce.fr);
        /* 用到技能的那一步：③ 上加发光环 + 两段高亮，否则技能环上永远是个空环 */
        if (ce.skill) {
          var sp = ce.skill, si = cps.indexOf(sp);
          var hg = X.createRadialGradient(sp.x, sp.y, 0, sp.x, sp.y, 15);
          hg.addColorStop(0, 'rgba(150,200,255,.42)');
          hg.addColorStop(1, 'rgba(150,200,255,0)');
          X.fillStyle = hg; X.beginPath(); X.arc(sp.x, sp.y, 15, 0, TAU); X.fill();
          X.strokeStyle = 'rgba(160,205,255,.9)'; X.lineWidth = 1.8;
          X.beginPath(); X.arc(sp.x, sp.y, 3.6, 0, TAU); X.stroke();
          X.strokeStyle = 'rgba(150,200,255,.6)'; X.lineWidth = 2;
          X.beginPath();
          if (si > 0) { X.moveTo(cps[si - 1].x, cps[si - 1].y); X.lineTo(sp.x, sp.y); }
          if (si >= 0 && si < cps.length - 1) { X.moveTo(sp.x, sp.y); X.lineTo(cps[si + 1].x, cps[si + 1].y); }
          X.stroke();
        }
        /* 移动光点：按路径长度插值 */
        var lens = [], tot = 0;
        for (var cl = 1; cl < cps.length; cl++) {
          var ldx = cps[cl].x - cps[cl - 1].x, ldy = cps[cl].y - cps[cl - 1].y;
          var lL = Math.sqrt(ldx * ldx + ldy * ldy);
          lens.push(lL); tot += lL;
        }
        if (tot > 4) {
          var cfrac = ((t * 0.55 + ce.phase) % 1 + 1) % 1;
          var want2 = cfrac * tot, acc3 = 0, dotP = cps[cps.length - 1];
          for (var ck = 0; ck < lens.length; ck++) {
            if (acc3 + lens[ck] >= want2) {
              var uu = lens[ck] ? (want2 - acc3) / lens[ck] : 0;
              dotP = {
                x: cps[ck].x + (cps[ck + 1].x - cps[ck].x) * uu,
                y: cps[ck].y + (cps[ck + 1].y - cps[ck].y) * uu
              };
              break;
            }
            acc3 += lens[ck];
          }
          var cA2 = ce.bright ? (0.55 + 0.45 * Math.sin(cfrac * Math.PI)) : 0.28;
          if (ce.bright) {
            var dg2 = X.createRadialGradient(dotP.x, dotP.y, 0, dotP.x, dotP.y, 9);
            dg2.addColorStop(0, 'rgba(255,250,235,' + (0.5 * cA2).toFixed(3) + ')');
            dg2.addColorStop(1, 'rgba(255,214,150,0)');
            X.fillStyle = dg2; X.beginPath(); X.arc(dotP.x, dotP.y, 9, 0, TAU); X.fill();
          }
          X.beginPath(); X.arc(dotP.x, dotP.y, ce.bright ? 2.1 : 1.3, 0, TAU);
          X.fillStyle = 'rgba(255,250,238,' + cA2.toFixed(3) + ')'; X.fill();
        }
      }
      CHAIN_PREV = [];
    }

    /* 连线只画最近 N 轮；把这个集合算一次，②环的"有没有线"和连线本身都用它 */
    var drawTurns = [];
    (function () {
      var list = M.sSteps || [];
      var limit = CN.turns || 999;
      for (var q = list.length - 1; q >= 0 && drawTurns.length < limit; q--) {
        if (drawTurns.indexOf(list[q].turn) < 0) drawTurns.push(list[q].turn);
      }
    })();

    /* ① 会话环：context 进度 + turn 刻度；不转 */
    if (RINGVIS[0]) {
    rr = R[0];
    X.beginPath(); X.arc(ox, oy, rr, 0, TAU);
    X.strokeStyle = rgba(COL.session, 0.30); X.lineWidth = 3.2; X.stroke();
    var pa = -Math.PI / 2 + TAU * Math.min(0.995, M.ctxPct || 0);
    X.beginPath(); X.arc(ox, oy, rr, -Math.PI / 2, pa);
    X.strokeStyle = rgba(COL.session, 0.20); X.lineWidth = 9; X.stroke();
    X.strokeStyle = rgba(COL.session, 0.96); X.lineWidth = 3.2; X.stroke();
    X.fillStyle = '#fff';
    X.beginPath(); X.arc(ox + Math.cos(pa) * rr, oy + Math.sin(pa) * rr, 2.4, 0, TAU); X.fill();
    /* 12 个刻度 = 最近 12 轮（会话长了也不能假称"第 1~12 轮"） */
    var lastTurnNo = Math.max(1, M.turn || 1);
    var firstTickTurn = Math.max(1, lastTurnNo - 11);
    for (i = 0; i < 12; i++) {
      a = -Math.PI / 2 + TAU * i / 12;
      var tickTurn = firstTickTurn + i;
      var past = tickTurn <= lastTurnNo;
      X.beginPath();
      X.moveTo(ox + Math.cos(a) * (rr + 9), oy + Math.sin(a) * (rr + 9));
      X.lineTo(ox + Math.cos(a) * (rr + 16), oy + Math.sin(a) * (rr + 16));
      X.lineWidth = 1; X.strokeStyle = rgba(COL.session, past ? 0.55 : 0.13); X.stroke();
      hitReg({
        kind: 'turn', r: rr + 12, a0: a - 0.035, a1: a + 0.035,
        label: '轮次 ' + tickTurn, sub: past ? '已发生' : '未到', data: { no: tickTurn }
      });
    }
    }

    /* ② 步骤环：整场的每一步都在，按时间分格聚合 —— 格长/格粗 = 那段时间累计花了多久 */
    if (RINGVIS[1]) {
    rr = R[1];
    X.beginPath(); X.arc(ox, oy, rr, 0, TAU);
    X.strokeStyle = rgba(COL.task, 0.20); X.lineWidth = 1; X.stroke();
    var stp = M.sSteps || [];
    if (stp.length) {
      var nb = Math.max(24, Math.min(60, stp.length));
      var spanS = Math.max(120000, clockNow() - stp[0].t);
      R2GEO = { t0: stp[0].t, span: spanS, nb: nb };
      var buckets = [], bi, bucketLine = [];
      for (i = 0; i < nb; i++) { buckets.push(0); bucketLine.push(false); }
      for (i = 0; i < stp.length; i++) {
        var sd = Math.max(0, (stp[i].end || clockNow()) - stp[i].t);
        bi = Math.min(nb - 1, Math.floor((stp[i].t - stp[0].t) / spanS * nb));
        buckets[bi] += sd;
        if (!bucketLine[bi] && drawTurns.indexOf(stp[i].turn) >= 0) bucketLine[bi] = true;
      }
      var maxB = 1;
      for (i = 0; i < nb; i++) if (buckets[i] > maxB) maxB = buckets[i];
      var slotB = TAU / nb;
      for (i = 0; i < nb; i++) {
        var fr = buckets[i] / maxB;
        if (fr <= 0.002) continue;
        var ageB = clockNow() - (stp[0].t + (i + 0.5) / nb * spanS);
        var aB = -Math.PI / 2 + (ageB / spanS) * TAU + rotOf(1, t);   // 和 ④ 一致：越旧越靠顺时针
        var lenB = slotB * (0.2 + 0.75 * fr);
        /* 连线范围之外的格子画暗：告诉人"这些步骤没有线，因为不在最近 N 轮里" */
        var mulB = bucketLine[i] ? 1 : 0.3;
        X.beginPath(); X.arc(ox, oy, rr, aB - lenB, aB);
        X.strokeStyle = rgba(COL.task, (0.20 + 0.65 * fr) * mulB);
        X.lineWidth = 2 + 3.5 * fr;
        X.stroke();
        hitReg({
          kind: 'step', r: rr, a0: aB - lenB, a1: aB,
          label: '步骤 · ' + (buckets[i] / 1000).toFixed(1) + 's',
          sub: '',
          data: { t0: stp[0].t + i / nb * spanS, t1: stp[0].t + (i + 1) / nb * spanS }
        });
      }
      /* 正在跑的那一步：12 点方向点一颗亮头 */
      if (M.turnOpen) {
        X.beginPath(); X.arc(ox, oy, rr, -Math.PI / 2 - 0.035 + rotOf(1, t), -Math.PI / 2 + 0.035 + rotOf(1, t));
        X.strokeStyle = rgba(COL.task, 0.95); X.lineWidth = 6; X.stroke();
      }
    }
    }

    /* ③ 技能环：16 个稀疏刻度，加载一个亮一个（技能是稀疏事件，一亮就代表"用过"） */
    if (RINGVIS[2]) {
    rr = R[2];
    X.beginPath(); X.arc(ox, oy, rr, 0, TAU);
    X.strokeStyle = rgba(COL.skill, 0.22); X.lineWidth = 1; X.stroke();
    if (M.skills.length) {
      var sIdx = Math.min(15, Math.max(0, M.skills.length - 1));
      SKILL_ANG = -Math.PI / 2 + TAU * sIdx / 16 + rotOf(2, t);
    }
    for (i = 0; i < 16; i++) {
      a = rotOf(2, t) - Math.PI / 2 + TAU * i / 16;
      var on = i < M.skills.length;
      X.beginPath();
      X.moveTo(ox + Math.cos(a) * (rr - 3), oy + Math.sin(a) * (rr - 3));
      X.lineTo(ox + Math.cos(a) * (rr + (on ? 13 : 7)), oy + Math.sin(a) * (rr + (on ? 13 : 7)));
      X.lineWidth = on ? 2 : 1;
      X.strokeStyle = rgba(COL.skill, on ? 0.92 : 0.14);
      X.stroke();
      if (on) {
        X.beginPath(); X.arc(ox + Math.cos(a) * (rr + 16), oy + Math.sin(a) * (rr + 16), 1.9, 0, TAU);
        X.fillStyle = rgba(COL.skill, 0.95); X.fill();
        var sk = M.skills[i];
        hitReg({
          kind: 'skill', r: rr, a0: a - 0.05, a1: a + 0.05,
          label: (sk ? (cn(SKILL_CN, sk.name) || sk.name) : '技能'),
          sub: sk ? sk.name : '', data: { i: i }
        });
      }
    }
    /* 技能是被调用的稀疏事件：给它一条自己的连线，别指望"某一步用了 skill"那条阶梯 */
    if (M.skills.length) {
      var nowSk = clockNow();
      var spanSk = RSPAN[1] || (M.sSteps && M.sSteps.length
        ? Math.max(120000, nowSk - M.sSteps[0].t) : 120000);
      for (i = 0; i < M.skills.length && i < 16; i++) {
        var skI = M.skills[i];
        var aSk = rotOf(2, t) - Math.PI / 2 + TAU * i / 16;
        var px = ox + Math.cos(aSk) * rr, py = oy + Math.sin(aSk) * rr;
        var age = nowSk - (skI.last || 0);
        if (age >= 0 && age <= spanSk) {
          var aTo = -Math.PI / 2 + (age / spanSk) * TAU + rotOf(1, t);
          var qx = ox + Math.cos(aTo) * R[1], qy = oy + Math.sin(aTo) * R[1];
          X.strokeStyle = rgba(COL.skill, 0.8); X.lineWidth = 2.6;
          X.beginPath(); X.moveTo(px, py); X.lineTo(qx, qy); X.stroke();
          X.beginPath(); X.arc(qx, qy, 3, 0, TAU);
          X.fillStyle = rgba(COL.skill, 0.95); X.fill();
        }
        var hgS = X.createRadialGradient(px, py, 0, px, py, 19);
        hgS.addColorStop(0, rgba(COL.skill, 0.75));
        hgS.addColorStop(1, rgba(COL.skill, 0));
        X.fillStyle = hgS; X.beginPath(); X.arc(px, py, 19, 0, TAU); X.fill();
        X.beginPath(); X.arc(px, py, 4.2, 0, TAU);
        X.fillStyle = rgba(COL.skill, 0.95); X.fill();
      }
    }
    }

    /* ④ 工具环：不看时间，看「构成」
       每种工具占一段弧，弧长 ∝ 调用次数，颜色区分类型。
       想知道"什么时候调的"看右栏最近调用和底部事件表，环只回答"用了哪些、各多少" */
    rr = R[3];
    if (RINGVIS[3]) {
      X.beginPath(); X.arc(ox, oy, rr, 0, TAU);
      X.strokeStyle = 'rgba(200,215,240,.12)'; X.lineWidth = 1; X.stroke();
    }
    var tn = clockNow();
    var tstats = (M.sStats || []).filter(function (s) { return s.count > 0; });
    /* 占比口径：次数 / 耗时；并且每段至少 3°，否则只调过一次的工具会缩成 1° 看不见 */
    var useMs = (CN.share === 'ms');
    var vals = tstats.map(function (s) { return useMs ? Math.max(s.ms, 1) : s.count; });
    var vtotal = vals.reduce(function (a, v) { return a + v; }, 0) || 1;
    var segAngles;
    var MINS = 0.052;                        /* ≈3° */
    if (tstats.length && tstats.length * MINS < TAU) {
      var free = TAU - tstats.length * MINS;
      segAngles = vals.map(function (v) { return MINS + free * v / vtotal; });
    } else {
      segAngles = tstats.map(function () { return TAU / Math.max(1, tstats.length); });
    }
    var segMap = {};
    var aCur = -Math.PI / 2 + rotOf(3, t);
    for (i = 0; i < tstats.length; i++) {
      var segLen = segAngles[i];
      var gap = Math.min(0.03, segLen * 0.18);
      var a0s = aCur + gap, a1s = aCur + segLen - gap;
      if (RINGVIS[3]) {
        X.beginPath(); X.arc(ox, oy, rr, a0s, a1s);
        X.strokeStyle = toolColor(tstats[i].name, 0.92);
        X.lineWidth = 11; X.stroke();
      }
      segMap[tstats[i].name] = (a0s + a1s) / 2;
      /* 环藏起来了就别登记命中，免得点在看不见的地方还弹卡片；segMap 仍保留给连线用 */
      if (RINGVIS[3]) hitReg({
        kind: 'tool', r: rr, a0: a0s, a1: a1s,
        label: cn(TOOL_CN, tstats[i].name) || tstats[i].name, sub: tstats[i].name,
        data: { name: tstats[i].name }
      });
      aCur += segLen;
    }
    HIT.ox = ox; HIT.oy = oy;
    /* 正在跑的那类工具：在它的段上点个亮头 */
    var live = (M.sTools || []).filter(function (x) { return x.ms == null; }).slice(-6);
    for (i = 0; i < live.length; i++) {
      var la = segMap[live[i].name];
      if (la == null) continue;
      if (RINGVIS[3]) {
        X.beginPath(); X.arc(ox, oy, rr, la - 0.05, la + 0.05);
        X.strokeStyle = 'rgba(255,255,255,.85)'; X.lineWidth = 15; X.stroke();
      }
    }

    /* ⑤ 任务环：后台任务，弧长 ∝ 运行时长，颜色 = 状态 */
    if (RINGVIS[4]) {
      var rr5 = R[4];
      X.beginPath(); X.arc(ox, oy, rr5, 0, TAU);
      X.strokeStyle = rgba(RING_COL[4], 0.14); X.lineWidth = 1; X.stroke();
      var jl5 = (M.sJobs || []).map(function (j) {
        var jend = j.end || (j.state === 'RUN' ? clockNow() : j.t);
        return { j: j, d: Math.max(1, jend - j.t) };
      }).sort(function (a2, b2) { return b2.d - a2.d; }).slice(0, 200);
      var jdS = jl5.reduce(function (a2, x2) { return a2 + x2.d; }, 0) || 1;
      var JM = 0.004, jFree = Math.max(0, TAU - jl5.length * JM), aJ = -Math.PI / 2 + rotOf(4, t);
      for (i = 0; i < jl5.length; i++) {
        var sJ2 = JM + jFree * jl5[i].d / jdS;
        var stJ2 = String(jl5[i].j.state || '');
        var cJ2 = stJ2 === 'RUN' ? 'rgba(127,216,196,.95)'
          : /fail|error/i.test(stJ2) ? 'rgba(255,138,107,.9)'
            : /kill|cancel/i.test(stJ2) ? 'rgba(138,145,157,.8)'
              : 'rgba(127,216,196,.38)';
        X.beginPath(); X.arc(ox, oy, rr5, aJ + 0.003, aJ + sJ2 - 0.003);
        X.strokeStyle = cJ2; X.lineWidth = stJ2 === 'RUN' ? 7 : 4.5; X.stroke();
        var jj = jl5[i].j;
        JOBARC[jj.id] = aJ + sJ2 / 2;
        hitReg({
          kind: 'job', r: rr5, a0: aJ, a1: aJ + sJ2,
          label: (cn(JOB_CN, jj.kind) || '任务') + ' · ' + (jj.state || ''),
          sub: String(jj.label || '').slice(0, 40), data: { id: jj.id }
        });
        aJ += sJ2;
      }
    }

    /* ⑥ 审批环：每次审批一根刻度，颜色 = 结果（绿=放行 / 红=拒绝 / 琥珀=待定） */
    if (RINGVIS[5]) {
      var rr6 = R[5];
      X.beginPath(); X.arc(ox, oy, rr6, 0, TAU);
      X.strokeStyle = rgba(RING_COL[5], 0.14); X.lineWidth = 1; X.stroke();
      var apl = (M.sAppr || []);
      var spanAp = Math.max(120000, apl.length ? (tn - apl[0].t) : 120000);
      RSPAN[5] = spanAp;
      for (i = 0; i < apl.length; i++) {
        var aA = -Math.PI / 2 + ((tn - apl[i].t) / spanAp) * TAU + rotOf(5, t);
        var oc = String(apl[i].outcome || '');
        var cA = /deny|reject|refus/i.test(oc) ? 'rgba(255,138,107,.95)'
          : /allow|approve|grant/i.test(oc) ? 'rgba(143,224,200,.95)'
            : 'rgba(255,196,107,.85)';
        X.beginPath();
        X.moveTo(ox + Math.cos(aA) * (rr6 - 6), oy + Math.sin(aA) * (rr6 - 6));
        X.lineTo(ox + Math.cos(aA) * (rr6 + 7), oy + Math.sin(aA) * (rr6 + 7));
        X.lineWidth = 2.2; X.strokeStyle = cA; X.stroke();
        X.beginPath(); X.arc(ox + Math.cos(aA) * (rr6 + 10), oy + Math.sin(aA) * (rr6 + 10), 1.6, 0, TAU);
        X.fillStyle = cA; X.fill();
        hitReg({
          kind: 'approval', r: rr6, a0: aA - 0.035, a1: aA + 0.035,
          label: '审批 · ' + (apl[i].tool || 'tool'),
          sub: apl[i].outcome || '待定', data: { i: i }
        });
      }
    }

    /* ⑦ 变更环：文件改动 + 交付，每根刻度 = 一次改动 */
    if (RINGVIS[6]) {
      var rr7 = R[6];
      X.beginPath(); X.arc(ox, oy, rr7, 0, TAU);
      X.strokeStyle = rgba(RING_COL[6], 0.14); X.lineWidth = 1; X.stroke();
      var chg = (M.sChg || []).map(function (c) { return { t: c.t, turn: c.turn, big: false } })
        .concat((M.sDeliv || []).map(function (d2) { return { t: d2.t, turn: d2.turn, big: true } }))
        .sort(function (a3, b3) { return a3.t - b3.t; });
      var spanCh = Math.max(120000, chg.length ? (tn - chg[0].t) : 120000);
      RSPAN[6] = spanCh;
      for (i = 0; i < chg.length; i++) {
        var aC = -Math.PI / 2 + ((tn - chg[i].t) / spanCh) * TAU + rotOf(6, t);
        X.beginPath();
        X.moveTo(ox + Math.cos(aC) * (rr7 - (chg[i].big ? 9 : 4)), oy + Math.sin(aC) * (rr7 - (chg[i].big ? 9 : 4)));
        X.lineTo(ox + Math.cos(aC) * (rr7 + (chg[i].big ? 12 : 5)), oy + Math.sin(aC) * (rr7 + (chg[i].big ? 12 : 5)));
        X.lineWidth = chg[i].big ? 3 : 1.4;
        X.strokeStyle = chg[i].big ? 'rgba(255,196,107,.95)' : 'rgba(143,184,255,.8)';
        X.stroke();
        hitReg({
          kind: chg[i].big ? 'deliv' : 'change', r: rr7, a0: aC - 0.03, a1: aC + 0.03,
          label: chg[i].big ? '交付文件' : '文件变更', sub: 'T' + (chg[i].turn || '?'),
          data: { t: chg[i].t, turn: chg[i].turn, big: chg[i].big }
        });
      }
    }

    /* ---- 光束：从核心射向「正在跑的那类工具」所在的扇区 ---- */
    var pulseK = 0.75 + 0.25 * Math.sin(t * 3.2);
    var stpAll = M.sSteps || [];
    var spanS2 = Math.max(120000, stpAll.length ? (tn - stpAll[0].t) : 120000);

    function drawBeam(ang, outer, intensity) {
      var r0 = webR ? webR * 0.95 : G.base * 0.22;
      var r1 = outer;
      /* 扇形辉光：光束看到的是"一片光"，不是一根线 */
      var wedge = X.createRadialGradient(ox, oy, r0, ox, oy, r1);
      wedge.addColorStop(0, 'rgba(255,214,150,0)');
      wedge.addColorStop(0.55, 'rgba(255,214,150,' + (0.05 * intensity).toFixed(3) + ')');
      wedge.addColorStop(1, 'rgba(255,236,205,' + (0.16 * intensity).toFixed(3) + ')');
      X.beginPath();
      X.moveTo(ox + Math.cos(ang - 0.075) * r0, oy + Math.sin(ang - 0.075) * r0);
      X.lineTo(ox + Math.cos(ang - 0.022) * r1, oy + Math.sin(ang - 0.022) * r1);
      X.lineTo(ox + Math.cos(ang + 0.022) * r1, oy + Math.sin(ang + 0.022) * r1);
      X.lineTo(ox + Math.cos(ang + 0.075) * r0, oy + Math.sin(ang + 0.075) * r0);
      X.closePath();
      X.fillStyle = wedge; X.fill();
      var x0 = ox + Math.cos(ang) * r0, y0 = oy + Math.sin(ang) * r0;
      var x1 = ox + Math.cos(ang) * r1, y1 = oy + Math.sin(ang) * r1;
      var g = X.createLinearGradient(x0, y0, x1, y1);
      g.addColorStop(0, 'rgba(255,214,150,0)');
      g.addColorStop(0.35, 'rgba(255,214,150,' + (0.10 * intensity).toFixed(3) + ')');
      g.addColorStop(1, 'rgba(255,246,230,' + (0.72 * intensity).toFixed(3) + ')');
      X.beginPath(); X.moveTo(x0, y0); X.lineTo(x1, y1);
      X.strokeStyle = g; X.lineWidth = 1.6 + 2.4 * intensity; X.stroke();
      var hg = X.createRadialGradient(x1, y1, 0, x1, y1, 15);
      hg.addColorStop(0, 'rgba(255,250,240,' + (0.45 * intensity).toFixed(3) + ')');
      hg.addColorStop(1, 'rgba(255,220,160,0)');
      X.fillStyle = hg; X.beginPath(); X.arc(x1, y1, 15, 0, TAU); X.fill();
      X.beginPath(); X.arc(x1, y1, 2.4, 0, TAU);
      X.fillStyle = 'rgba(255,252,245,' + (0.8 * intensity).toFixed(3) + ')'; X.fill();
      X.beginPath();
      X.moveTo(x1, y1);
      X.lineTo(ox + Math.cos(ang) * (r1 + 30), oy + Math.sin(ang) * (r1 + 30));
      X.strokeStyle = 'rgba(255,230,190,' + (0.25 * intensity).toFixed(3) + ')';
      X.lineWidth = 1; X.stroke();
    }

    if (CN.mode === 'beam' || CN.mode === 'both') {
      if (live.length) {
        /* 有工具在跑：射向它所在的那种工具的扇区（可能多条并发） */
        for (i = 0; i < live.length; i++) {
          var la2 = segMap[live[i].name];
          drawBeam(la2 == null ? -Math.PI / 2 : la2, R[3] + 2, live.length > 1 ? 0.78 : 1);
        }
      } else if (stpAll.length) {
        /* 空闲也画：指向最近那一步在 ② 环上的位置，别让这个模式看起来是空的 */
        var curS = stpAll[stpAll.length - 1];
        var angS = -Math.PI / 2 + ((tn - curS.t) / spanS2) * TAU + rotOf(1, t);
        drawBeam(angS, R[1] + 2, (M.turnOpen ? 0.55 : 0.34) * pulseK);
      }
    }

    /* ---- 节点连线：跨圈的折线（核心 → 步骤 → 这一步用的工具类型 → 下一步 → …）
       工具环现在是"构成环"，所以工具节点落在「它那种工具的扇区中心」上，不再是时间点。
       最近两轮都画；高亮的那一轮 = 有步骤的最新一轮（新一轮还没步骤时，上一轮继续亮） ---- */
    if (CN.mode === 'node' || CN.mode === 'both') {
      var stps = (M.sSteps || []);
      var hasCurStep = false;
      for (i = 0; i < stps.length; i++) if (stps[i].turn === M.turn) { hasCurStep = true; break; }
      var lastTurnWithSteps = stps.length ? stps[stps.length - 1].turn : -1;
      var activeTurn = M.turnOpen ? (hasCurStep ? M.turn : lastTurnWithSteps) : lastTurnWithSteps;

      var turns = drawTurns.slice().reverse();   /* 旧 → 新，和 ② 环的"有没有线"用同一个集合 */

      /* 审批 / 变更常发生在两个步骤之间（等审批时没有步骤在跑），
         按"步骤时间窗"永远接不上 —— 改成挂到"时间上最近的、在它之前的那个步骤" */
      var stepOf = function (tms) {
        var lo = 0, hi = stps.length - 1, ans = -1;
        while (lo <= hi) {
          var md = (lo + hi) >> 1;
          if (stps[md].t <= tms) { ans = md; lo = md + 1 } else hi = md - 1;
        }
        return ans;
      };
      var extras = {};
      var addExtra = function (list, ri) {
        if (!RINGVIS[ri]) return;
        (list || []).forEach(function (ev) {
          var si = stepOf(ev.t);
          if (si < 0) return;
          var sX = stps[si];
          var kX = sX.turn + '-' + sX.step;
          (extras[kX] = extras[kX] || []).push({ ri: ri, t: ev.t });
        });
      };
      addExtra(M.sAppr, 5);
      addExtra(M.sChg, 6);
      addExtra(M.sDeliv, 6);

      var seg3 = function (p0, p1, bright, fr) {
        X.beginPath(); X.moveTo(p0.x, p0.y); X.lineTo(p1.x, p1.y);
        X.strokeStyle = bright
          ? 'rgba(255,236,205,' + (0.16 + 0.5 * fr).toFixed(3) + ')'
          : 'rgba(168,184,210,0.30)';
        X.lineWidth = bright ? (1 + 1.4 * fr) : 1.1;
        X.stroke();
        X.beginPath(); X.arc(p1.x, p1.y, bright ? 1.8 : 1.1, 0, TAU);
        X.fillStyle = bright ? 'rgba(255,246,230,.8)' : 'rgba(168,184,210,.45)';
        X.fill();
      };

      for (var ti3 = 0; ti3 < turns.length; ti3++) {
        var tno = turns[ti3];
        var arr3 = stps.filter(function (s) { return s.turn === tno; });
        if (arr3.length > 40) arr3 = arr3.slice(-40);
        if (!arr3.length) continue;
        var bright = (tno === activeTurn);
        for (i = 0; i < arr3.length; i++) {
          var s5 = arr3[i];
          var aS5;
          if (R2GEO && RINGVIS[1]) {
            /* ② 环是按时间片聚合的，落点必须对齐"这一片的中心"，否则看起来错位 */
            var bi5 = Math.min(R2GEO.nb - 1, Math.max(0, Math.floor((s5.t - R2GEO.t0) / R2GEO.span * R2GEO.nb)));
            var bc5 = R2GEO.t0 + (bi5 + 0.5) / R2GEO.nb * R2GEO.span;
            aS5 = -Math.PI / 2 + ((tn - bc5) / R2GEO.span) * TAU + rotOf(1, t);
          } else {
            aS5 = -Math.PI / 2 + ((tn - s5.t) / spanS2) * TAU + rotOf(1, t);
          }
          var fr5 = (i + 1) / Math.max(1, arr3.length);
          /* 每一步一条独立的"阶梯"：① → ② → ③ → ④，先把路径点收齐，再画线、再放光点 */
          var path = [
            { x: ox + Math.cos(aS5) * R[0], y: oy + Math.sin(aS5) * R[0] },
            { x: ox + Math.cos(aS5) * R[1], y: oy + Math.sin(aS5) * R[1] }
          ];
          /* 这一步到底用没用技能：有 skill 调用才让折线绕一下 ③ 层，否则直接去 ④ 层 */
          var stepTools = (M.sTools || []).filter(function (x5) {
            return x5.turn === s5.turn && x5.step === s5.step;
          });
          var usedSkill = stepTools.some(function (x5) { return x5.name === 'skill'; });
          var skillPt = null;
          if (usedSkill) {
            /* ③ 技能环只落一个点，再向 ④ 扇开（原来每个工具都插一个 ③ 点，会来回跳） */
            var aK0 = (SKILL_ANG == null)
              ? (segMap['skill'] != null ? segMap['skill'] : -Math.PI / 2)
              : SKILL_ANG;
            skillPt = { x: ox + Math.cos(aK0) * R[2], y: oy + Math.sin(aK0) * R[2] };
            path.push(skillPt);
          }
          var used = 0;
          for (var tj = 0; tj < stepTools.length && used < 12; tj++) {
            var tl5 = stepTools[tj];
            var aT5 = segMap[tl5.name];
            if (aT5 == null) continue;
            path.push({ x: ox + Math.cos(aT5) * R[3], y: oy + Math.sin(aT5) * R[3] });
            used++;
          }
          /* ⑤⑥⑦：这一步的时间窗里如果发生了后台任务 / 审批 / 变更，折线继续往外接 */
          var w0 = s5.t, w1 = s5.end || (s5.t + 2500);
          /* 每层用自己画的时候用的那个时间尺度，否则落点会整体偏 */
          var angWin = function (tms, ri) {
            var span = RSPAN[ri] || spanS2;
            return -Math.PI / 2 + ((tn - tms) / span) * TAU + rotOf(ri, t);
          };
          /* ⑤ 任务：这一步时间窗里起来的后台任务 */
          var gotJ = 0;
          for (var m2 = 0; m2 < (M.sJobs || []).length && gotJ < 2; m2++) {
            var jt = M.sJobs[m2];
            if (jt.t < w0 - 800 || jt.t > w1 + 800) continue;
            var aJ3 = JOBARC[jt.id];      /* ⑤ 是按时长排弧的，只能用弧段中心 */
            if (aJ3 == null) continue;
            path.push({ x: ox + Math.cos(aJ3) * R[4], y: oy + Math.sin(aJ3) * R[4] });
            gotJ++;
          }
          /* ⑥⑦：按归属挂上来的审批 / 变更 */
          var exl = (extras[s5.turn + '-' + s5.step] || []).slice(0, 3);
          for (var xe = 0; xe < exl.length; xe++) {
            var e6 = exl[xe];
            var a6 = angWin(e6.t, e6.ri);
            path.push({ x: ox + Math.cos(a6) * R[e6.ri], y: oy + Math.sin(a6) * R[e6.ri] });
          }
          /* 这里只攒几何，真正的绘制在下一帧开头（画环之前）完成 —— 线在环下面 */
          if (path.length > 1) {
            CHAIN_PREV.push({
              pts: path, bright: bright, fr: fr5, skill: skillPt,
              phase: (i / Math.max(1, arr3.length)) * 0.8
            });
          }
        }
      }
      if (env.debug && onChain) onChain(CHAIN_PREV);   /* 调试用：本帧攒下的连线几何 */
    }

    /* 子智能体：迷你主圆（三层弧）+ 与主圆的连线 */
    (function () {
      var subs = (M.subs || []).slice(0, SUBC.n || 0);
      if (!subs.length || !G.base) return;
      var base = G.base;
      var cx = ox, cy = oy;
      var rad = Math.max(26, Math.min(38, base * 0.085));
      var gap = rad * 2 + 30;
      var bx = G.box || { left: 0, top: 0, right: VW, bottom: VH };
      var colX = bx.left + rad + 20;
      var colTop = bx.top + 76;
      var colBottom = bx.bottom - 126;

      /* 活动层：优先用宿主上报的 state；没有就按"哪个数字在涨"推断 */
      var nowMs = Date.now();
      function activeLayer(s) {
        if (!s.running) { SUBACT[s.id] = null; return -1; }
        var prev = SUBACT[s.id];
        var layer = prev && (nowMs - prev.at) < 5000 ? prev.layer : -1;
        if (prev) {
          if ((s.tools || 0) > prev.tools) layer = 1;        /* 工具在涨 → 工具层 */
          else if ((s.step || 0) > prev.step) layer = 2;     /* 步数在涨 → 步骤层 */
        }
        if (s.state === 'TOOL') layer = 1;
        else if (s.state === 'STREAMING') layer = 0;         /* 在出字 → 轮次层 */
        else if (s.state === 'THINKING' && layer < 0) layer = 2;
        SUBACT[s.id] = { tools: s.tools || 0, step: s.step || 0, layer: layer, at: nowMs };
        return layer;
      }

      /* 兄弟之间互相比，最忙的那个画满圈 */
      var maxT = 1, maxTool = 1, maxStep = 1;
      subs.forEach(function (s) {
        maxT = Math.max(maxT, s.turn || 0);
        maxTool = Math.max(maxTool, s.tools || 0);
        maxStep = Math.max(maxStep, s.step || 0);
      });

      var dots = [];
      for (var si = 0; si < subs.length; si++) {
        var s = subs[si];
        var px = colX + (si % 2) * (gap + 8);
        var py = colTop + Math.floor(si / 2) * gap + rad;
        if (py > colBottom) break;
        dots.push({ s: s, x: px, y: py });
      }

      /* 连线：从最外环边缘连到小圆（不横穿画面），虚线缓慢流动 */
      X.save();
      var dashOff = (Date.now() % 1600) / 1600 * 10;
      X.setLineDash([4, 6]);
      X.lineDashOffset = -dashOff;
      dots.forEach(function (d, di) {
        /* 每个小圆的出线角稍微错开，避免几条线重叠成一条 */
        var spread = (di - (dots.length - 1) / 2) * 0.16;
        var ang = Math.atan2(d.y - cy, d.x - cx) + spread;
        var sx = cx + Math.cos(ang) * base * 0.99;
        var sy = cy + Math.sin(ang) * base * 0.99;
        var mx = (sx + d.x) / 2 + (d.y - cy) * 0.06;
        var my = (sy + d.y) / 2 - (d.x - cx) * 0.06;
        X.beginPath();
        X.moveTo(sx, sy);
        X.quadraticCurveTo(mx, my, d.x, d.y);
        X.strokeStyle = d.s.running ? 'rgba(143,224,200,0.85)' : 'rgba(158,180,210,0.55)';
        X.lineWidth = d.s.running ? 2 : 1.4;
        X.stroke();
        /* 起点一个小点，标出方向 */
        X.beginPath(); X.arc(sx, sy, d.s.running ? 3 : 2.3, 0, TAU);
        X.fillStyle = d.s.running ? 'rgba(143,224,200,0.95)' : 'rgba(158,180,210,0.7)';
        X.fill();
        /* 小圆侧的接入点 */
        X.beginPath(); X.arc(d.x, d.y, d.s.running ? 2.6 : 2, 0, TAU);
        X.fillStyle = d.s.running ? 'rgba(143,224,200,0.85)' : 'rgba(158,180,210,0.55)';
        X.fill();
      });
      X.restore();

      /* 迷你主圆：外=轮次 / 中=工具 / 内=步骤 */
      dots.forEach(function (d) {
        var s = d.s, px = d.x, py = d.y;
        var run = s.running;
        /* 当前活动的那一层：TOOL→工具(1)  STREAMING→轮次(0)  THINKING→步骤(2) */
        var act = activeLayer(s);
        var pulse = 0.55 + 0.45 * Math.sin(Date.now() / 210);
        var arc = function (r, frac, color, w, layer) {
          var on = (layer === act);
          X.save();
          if (on) {
            X.shadowColor = color;
            X.shadowBlur = 10 + 10 * pulse;
          }
          X.beginPath();
          X.arc(px, py, r, -Math.PI / 2, -Math.PI / 2 + TAU * Math.max(0.02, Math.min(1, frac)));
          X.strokeStyle = color;
          X.lineWidth = on ? w + 1.8 : w;
          X.stroke();
          X.restore();
        };
        /* 运行中：先铺一层柔和光晕 */
        if (run) {
          var gl = X.createRadialGradient(px, py, rad * 0.25, px, py, rad * 1.9);
          gl.addColorStop(0, 'rgba(143,224,200,' + (0.16 * pulse).toFixed(3) + ')');
          gl.addColorStop(1, 'rgba(143,224,200,0)');
          X.beginPath(); X.arc(px, py, rad * 1.9, 0, TAU);
          X.fillStyle = gl; X.fill();
        }
        /* 外环底 */
        X.beginPath(); X.arc(px, py, rad, 0, TAU);
        X.strokeStyle = run ? 'rgba(143,224,200,' + (0.35 + 0.25 * pulse).toFixed(3) + ')' : 'rgba(150,165,190,0.18)';
        X.lineWidth = 1; X.stroke();
        /* 三层数据弧 */
        arc(rad, (s.turn || 0) / maxT, run ? '#8fe0c8' : 'rgba(160,190,215,0.55)', 2.6, 0);
        arc(rad * 0.70, (s.tools || 0) / maxTool, run ? 'rgba(240,196,120,0.95)' : 'rgba(220,190,130,0.45)', 2.2, 1);
        arc(rad * 0.44, (s.step || 0) / maxStep, run ? 'rgba(226,160,210,0.95)' : 'rgba(200,160,200,0.45)', 2, 2);
        /* 中心：轮次 */
        X.fillStyle = run ? '#eef4ff' : 'rgba(205,216,232,0.8)';
        X.font = '600 ' + Math.round(rad * 0.52) + 'px "Segoe UI",sans-serif';
        X.textAlign = 'center'; X.textBaseline = 'middle';
        X.fillText(String(s.turn == null ? '—' : s.turn), px, py + 0.5);
        X.textBaseline = 'alphabetic';
        /* 名字 + 工具数 */
        X.font = Math.round(9 * FS) + 'px ui-monospace,Consolas,monospace';
        X.fillStyle = run ? 'rgba(143,224,200,0.9)' : 'rgba(150,165,190,0.72)';
        var mname = '';
        try {
          var mm = (M.team && M.team.members) || [];
          for (var mi = 0; mi < mm.length; mi++) if (mm[mi].id === s.id) mname = mm[mi].name;
        } catch (e) { }
        X.fillText(mname || String(s.id).slice(0, 6), px, py + rad + 12);
        X.fillStyle = 'rgba(150,165,190,0.55)';
        X.fillText((s.tools || 0) + 't', px, py + rad + 22);
        /* 命中 */
        HIT.dots.push({
          kind: 'sub', x: px, y: py, rad: rad + 5,
          label: (cn(PRESET_CN, s.preset) || s.preset || 'subagent') + ' · ' + String(s.id).slice(0, 8),
          sub: s
        });
      });
      X.textAlign = 'left';
    })();

    /* 智能体团队：右侧弧带，七格对应七环；弧的范围按上下边界收窄，绝不越线 */
    (function () {
      var tm = M.team;
      if (!tm || !tm.enabled) return;
      if (!TEAMC.n) return;                 /* 关掉就一条都不画 */
      var mem = (tm.members || []).slice();
      var meId = (M.session && M.session.id) || "";
      if (meId && !mem.some(function (m) { return m.id === meId })) {
        mem.unshift({ id: meId, name: "lead", phase: "active" });
      }
      mem = mem.slice(0, TEAMC.n);          /* 补完 lead 再截断，保证总数不超设定 */
      if (!mem.length) return;
      var base = G.base, cx = ox, cy = oy;
      if (!base) return;
      var bx = G.box || { left: 0, top: 0, right: VW, bottom: VH };

      /* 每个成员七环各自的数值：0 会话 1 步骤 2 技能 3 工具 4 运行 5 审批 6 变更 */
      function metricsOf(id) {
        var s = null;
        if (id === meId) {
          s = {
            ctx: M.ctxPct || 0, steps: (M.sSteps || []).length, step: M.step || 0,
            skills: (M.skills || []).length, tools: M.toolCount || 0,
            jobs: (M.sJobs || []).filter(function (j) { return j.state === "RUN" }).length,
            appr: M.approvals || 0, chg: (M.changes || []).length
          };
        } else {
          var c = (M.subs || []).filter(function (x) { return x.id === id })[0];
          if (c) {
            s = {
              ctx: c.ctx || 0, steps: c.steps || 0, step: c.step || 0,
              skills: c.skills || 0, tools: c.tools || 0,
              jobs: c.jobs || 0, appr: c.appr || 0, chg: c.chg || 0
            };
          }
        }
        if (!s) s = { ctx: 0, steps: 0, step: 0, skills: 0, tools: 0, jobs: 0, appr: 0, chg: 0 };
        return [
          s.ctx, s.steps || s.step, s.skills, s.tools, s.jobs, s.appr, s.chg
        ];
      }

      var all = mem.map(function (m) { return metricsOf(m.id) });
      var max = [1, 1, 1, 1, 1, 1, 1];
      all.forEach(function (a) { for (var i = 0; i < 7; i++) if (a[i] > max[i]) max[i] = a[i] });

      var top = bx.top + 18, bottom = bx.bottom - 18;
      var r0 = base * 1.02;
      var step = Math.max(16, base * 0.052);
      /* 可用宽度不够时压缩层距，仍放不下就少画几个，别画到画布外面 */
      var maxR = bx.right - cx - 10;
      var fit = Math.max(0, Math.floor((maxR - r0) / step) + 1);
      if (fit < mem.length) {
        step = Math.max(10, (maxR - r0) / Math.max(1, mem.length - 1));
        fit = Math.max(0, Math.floor((maxR - r0) / step) + 1);
      }
      if (fit > 0 && mem.length > fit) mem = mem.slice(0, fit);
      var w = Math.max(7, base * 0.021);
      var pulse = 0.6 + 0.4 * Math.sin(Date.now() / 240);
      var SEG = 7, GAP = 0.016;

      X.save();
      X.lineCap = "butt";
      mem.forEach(function (m, i) {
        var r = r0 + i * step;
        /* 上下可用空间 → 收窄张角，弧的两端不越过边界线 */
        var room = Math.min(cy - top, bottom - cy) - w / 2;
        var sinA = Math.max(0.10, Math.min(0.86, room / Math.max(1, r)));
        var A = Math.asin(sinA);
        var per = (2 * A - GAP * (SEG - 1)) / SEG;
        var vals = all[i];
        /* 活动格：调工具→工具格(3)；出字/思考→步骤格(1)；空闲→不亮 */
        var st = '';
        if (m.id === meId) st = M.state || '';
        else {
          var cc = (M.subs || []).filter(function (x) { return x.id === m.id })[0];
          if (cc) st = cc.state || '';
        }
        var actSeg = st === 'TOOL' ? 3 : ((st === 'STREAMING' || st === 'THINKING') ? 1 : -1);
        var col = m.phase === "failed" ? "#ff8a6b" : (m.phase === "active" ? "#8fe0c8" : "rgba(160,175,200,0.55)");
        for (var s2 = 0; s2 < SEG; s2++) {
          var a0 = -A + s2 * (per + GAP), a1 = a0 + per;
          X.beginPath(); X.arc(cx, cy, r, a0, a1);
          X.strokeStyle = "rgba(150,170,200,0.12)"; X.lineWidth = w; X.stroke();
          var v = vals[s2] / (max[s2] || 1);
          var f = v <= 0 ? 0 : Math.max(0.14, Math.min(1, v));
          if (f > 0) {
            X.save();
            if (s2 === actSeg) { X.shadowColor = RING_COL[s2]; X.shadowBlur = 8 + 8 * pulse; }
            X.beginPath(); X.arc(cx, cy, r, a0, a0 + per * f);
            X.strokeStyle = RING_COL[s2]; X.lineWidth = w; X.stroke();
            X.restore();
          }
        }
        /* 最内侧那条弧上标出七格的名字（沿弧旋转） */
        if (i === 0) {
          for (var s3 = 0; s3 < SEG; s3++) {
            var am2 = -A + s3 * (per + GAP) + per / 2;
            X.save();
            X.translate(cx + Math.cos(am2) * (r - w - 10), cy + Math.sin(am2) * (r - w - 10));
            X.rotate(am2 + Math.PI / 2);
            X.font = Math.round(9 * FS) + 'px ui-monospace,Consolas,monospace';
            X.fillStyle = RING_COL[s3];
            X.textAlign = 'center';
            X.globalAlpha = 0.85;
            X.fillText(tr(RING_NAME[s3] || ''), 0, 0);
            X.restore();
          }
        }

        /* 名字贴在外侧中部 */
        var am = 0;
        X.font = "600 11px ui-monospace,Consolas,monospace";
        X.fillStyle = col;
        X.textAlign = "left";
        X.fillText(String(m.name || "").slice(0, 12), cx + Math.cos(am) * (r + w * 0.9), cy + Math.sin(am) * (r + w * 0.9) + 4);
        HIT.items.push({
          kind: "team", r: r, a0: -A, a1: A,
          label: (m.name || "member") + " · " + (m.phase || ""),
          member: m
        });
      });
      X.restore();
    })();



    /* 回合结束的标志：只要没有进行中的回合，就从中心不断向外扩散绿色光环 */
    var idleNow = M.ok && !M.turnOpen && (M.turn || 0) > 0;

    /* 收缩膨胀：位置不动的绿圈，半径与线宽一起呼吸 */
    if (TURNCFG.mode === 'breathe' && idleNow) {
      var bph = (Date.now() % 5200) / 5200;
      var bs = 0.5 - 0.5 * Math.cos(bph * TAU);        /* 0 → 1 → 0 */
      var bbase = G.base;
      X.save();
      /* 以最内环（① 会话，固定 0.24×base）为参照：0.72 ~ 0.92 倍之间呼吸
         （最小也放大，幅度收窄，不再忽大忽小） */
      var br = bbase * 0.24 * (0.78 + 0.12 * bs);
      X.beginPath();
      X.arc(ox, oy, br, 0, TAU);
      X.strokeStyle = 'rgba(130,255,205,' + (0.38 + 0.32 * bs).toFixed(3) + ')';
      X.shadowColor = 'rgba(120,255,200,.9)';
      X.shadowBlur = 4 + 7 * bs;
      X.lineWidth = 2.4 + 3.0 * bs;
      X.stroke();
      /* 内圈跟着反向一点，层次更明显 */
      X.beginPath();
      X.arc(ox, oy, Math.max(8, br - 8 - 4 * bs), 0, TAU);
      X.strokeStyle = 'rgba(130,255,205,' + (0.10 + 0.20 * bs).toFixed(3) + ')';
      X.shadowBlur = 0;
      X.lineWidth = 1.2;
      X.stroke();
      /* 中心文字 */
      X.textAlign = 'center';
      X.font = '600 ' + Math.round(10 * FS) + 'px ui-monospace,Consolas,monospace';
      X.fillStyle = 'rgba(143,224,200,0.75)';
      X.shadowBlur = 0;
      X.fillText(tr('本轮完成'), ox, oy + bbase * 0.30);
      X.textAlign = 'left';
      X.restore();
    }

    var showFx = TURNCFG.mode === 'loop'
      || (TURNCFG.mode === 'once' && M.turnEndAt && (Date.now() - M.turnEndAt) < 1800);
    if (showFx && idleNow) {
      var nowMs = Date.now();
      var base = G.base;                  /* 半径基准（这个作用域里没有同名变量） */
      var CYCLE = 4200;                    /* 一圈的周期（慢一点） */
      var RINGS = 2;                       /* 同时只有两圈 */
      X.save();
      for (var ri = 0; ri < RINGS; ri++) {
        var ph = ((nowMs % CYCLE) / CYCLE + ri / RINGS) % 1;
        var rr = base * (0.12 + 0.78 * ph);   /* 外侧不再扩到画布边缘 */
        var al = Math.max(0, 0.85 * (1 - ph));
        X.save();
        X.shadowColor = 'rgba(120,255,200,1)';
        X.shadowBlur = 22 * (1 - ph) + 2;
        X.beginPath();
        X.arc(ox, oy, rr, 0, TAU);
        X.strokeStyle = 'rgba(130,255,205,' + al.toFixed(3) + ')';
        X.lineWidth = 9 * (1 - ph) + 1.8;
        X.stroke();
        X.restore();
      }
      /* 中心扩散的柔光 */
      var ph0 = (nowMs % CYCLE) / CYCLE;
      var gl0 = X.createRadialGradient(ox, oy, 0, ox, oy, base * (0.20 + 0.55 * ph0));
      gl0.addColorStop(0, 'rgba(143,224,200,' + (0.30 * (1 - ph0)).toFixed(3) + ')');
      gl0.addColorStop(1, 'rgba(143,224,200,0)');
      X.beginPath();
      X.arc(ox, oy, base * (0.20 + 0.55 * ph0), 0, TAU);
      X.fillStyle = gl0;
      X.fill();
      /* 中心常驻一圈淡光，表明“停在这里” */
      X.beginPath();
      X.arc(ox, oy, base * 0.155, 0, TAU);
      X.strokeStyle = "rgba(143,224,200,0.30)";
      X.lineWidth = 1.6;
      X.stroke();
      /* 中心文字 */
      X.textAlign = "center";
      X.font = "600 " + Math.round(10 * FS) + "px ui-monospace,Consolas,monospace";
      X.fillStyle = "rgba(143,224,200,0.75)";
      X.fillText(tr("本轮完成"), ox, oy + base * 0.30);
      X.textAlign = "left";
      X.restore();
    }

    /* 从核心射向 ① 会话环的粒子：数量随轮次增长，有上限；alpha 0→1→0 */
    (function () {
      var rEnd = (typeof R !== 'undefined' && R && R[0]) ? R[0] : G.base * 0.24;
      var rStart = 0;                                      /* 从最中心出发 */
      var travel = 4500;                                   /* 一趟 4.5 秒（再慢一半） */
      var turns = M.turns || M.turn || 0;
      var count = Math.max(16, Math.min(112, Math.round(turns / 1.5) || 16));
      var now = Date.now();
      X.save();
      for (var pi = 0; pi < count; pi++) {
        var ph2 = ((now / travel) + pi / count) % 1;
        /* 角度固定（黄金角均匀铺开）；之前这里带了 floor(now/travel) 的偏移，
           每 1.5 秒整体跳一次，看起来就是“突然出现/消失” */
        var ang2 = pi * 2.399963;
        var rr2 = rStart + (rEnd - rStart) * ph2;
        /* 两端都渐隐：起步 18% 淡入，抵达前 22% 淡出 */
        var fadeIn = Math.min(1, ph2 / 0.18);
        var fadeOut = Math.min(1, (1 - ph2) / 0.22);
        var al2 = Math.min(fadeIn, fadeOut);
        var px2 = ox + Math.cos(ang2) * rr2;
        var py2 = oy + Math.sin(ang2) * rr2;
        /* 每颗粒子固定一个随机缩放（用序号算伪随机，避免每帧抖动）：
           fract(sin(i·12.9898)·43758.5453) ∈ [0,1) */
        var seed = Math.sin(pi * 12.9898) * 43758.5453;
        var rnd = seed - Math.floor(seed);
        var sz2 = (1.3 + 1.0 * al2) * (0.35 + 0.65 * rnd);
        X.beginPath();
        X.arc(px2, py2, sz2, 0, TAU);
        X.fillStyle = 'rgba(255,255,255,' + (0.21 * al2).toFixed(3) + ')';
        X.shadowColor = 'rgba(220,240,255,.9)';
        X.shadowBlur = 5 * al2;
        X.fill();
      }
      X.restore();
    })();

    /* 层标签 */
    var lastStep = (M.sSteps && M.sSteps.length) ? M.sSteps[M.sSteps.length - 1] : null;
    var lastSec = lastStep ? Math.max(0, ((lastStep.end || tn) - lastStep.t) / 1000) : 0;
    var cnt = [
      Math.round((M.ctxPct || 0) * 100) + '%',
      lastSec.toFixed(1) + 's',
      M.skills.length + '',
      ((M.sStats || []).filter(function (s) { return s.count > 0; }).length) + ' 种',
      '运行 ' + (M.sJobs || []).filter(function (j) { return j.state === 'RUN'; }).length + ' · 共 ' + (M.sJobs || []).length,
      (M.sAppr || []).length + ' 次',
      (M.sChg || []).length + ' 处'
    ];
    var names = RING_NAME.map(function (x) { return tr(x) });
    var cols = RING_COL;
    X.font = Math.round(10 * FS) + 'px ui-monospace,Consolas,monospace';
    X.textAlign = 'center'; X.textBaseline = 'alphabetic';
    for (i = 0; i < RING_NAME.length; i++) {
      if (!RINGVIS[i]) continue;
      X.fillStyle = rgba(cols[i], 0.55);
      X.fillText(names[i], ox, oy - R[i] - 17);
      X.fillStyle = rgba(cols[i], 0.95);
      X.fillText(tr(cnt[i]), ox, oy - R[i] - 5);
    }
  }


  function hitAt(mx, my) {
    /* 子智能体小圆：笛卡尔命中，优先于极坐标的环 */
    var ds = HIT.dots || [];
    for (var di = 0; di < ds.length; di++) {
      var dd = ds[di];
      var ddx = mx - dd.x, ddy = my - dd.y;
      if (ddx * ddx + ddy * ddy <= dd.rad * dd.rad) return dd;
    }
    if (!HIT.ox) return null;
    var dx = mx - HIT.ox, dy = my - HIT.oy;
    var r = Math.sqrt(dx * dx + dy * dy);
    var ang = Math.atan2(dy, dx);
    var best = null, bestD = 1e9;
    for (var k = 0; k < HIT.items.length; k++) {
      var it = HIT.items[k];
      var d = Math.abs(r - it.r);
      if (d > 12) continue;
      var rel = ((ang - it.a0) % TAU + TAU) % TAU;
      if (rel > (it.a1 - it.a0)) continue;
      if (d < bestD) { bestD = d; best = it; }
    }
    return best;
  }


    function clearHit() { HIT.items = []; HIT.dots = [] }
    function clearChain() { CHAIN_PREV = [] }
    function reset() { clearHit(); clearChain(); R2GEO = null; RSPAN = {}; JOBARC = {}; SKILL_ANG = null }

    /* 测试/诊断：本实例的子智能体活动层状态（不暴露可变引用） */
    function activity() {
      var out = {}
      Object.keys(SUBACT).forEach(function (id) {
        var s = SUBACT[id]
        if (s) out[id] = { tools: s.tools, step: s.step, layer: s.layer, at: s.at }
      })
      return out
    }

    /* 测试/诊断：绘制计数、时间步与当前脉冲衰减值 */
    function stats() {
      return { draws: drawCount, lastT: lastDrawT, pulse: pulse, lastToolCount: lastToolCount }
    }
    function pulseValue() { return pulse }

    return {
      draw: draw,
      resize: resize,
      hitAt: hitAt,
      clearHit: clearHit,
      clearChain: clearChain,
      reset: reset,
      activity: activity,
      stats: stats,
      pulse: pulseValue,
      geometry: function () { return G },
      hit: HIT,
    }
  }

  root.DSHVizRenderer = { createCanvasRenderer: createCanvasRenderer }
})(typeof globalThis !== 'undefined' ? globalThis : this)
