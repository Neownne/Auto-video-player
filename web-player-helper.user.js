// ==UserScript==
// @name         网页播放助手
// @namespace    local-web-helper
// @version      0.9.3
// @description  网页视频播放辅助：窗口池管理、按剩余课时比例调度、播放看门狗、自动播放、倍速控制。
// @author       local
// @match        *://*.u.ccb.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 0. 页面可见性伪装（后台标签播放的关键） =================
   * v0.9.0：@run-at 从 document-idle 提前到 document-start——
   * 必须在页面自己的 JS 读取 visibilityState 之前就完成伪装，否则播放器
   * 已在"我在后台"的认知下初始化，事后改 getter 无效（后台卡加载的根因之一）。
   * 两个世界都要写：window（脚本沙箱）+ unsafeWindow（页面主世界）。
   * iframe（播放器）中只伪装、不跑主逻辑。播放仍是真实播放，只是不让页面"知道"自己在后台。 */
  function spoofVisibility(win) {
    try {
      const d = win.document;
      Object.defineProperty(d, 'hidden', { get: () => false, configurable: true });
      Object.defineProperty(d, 'visibilityState', { get: () => 'visible', configurable: true });
      Object.defineProperty(d, 'webkitHidden', { get: () => false, configurable: true });
      d.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
    } catch (e) { /* 某个世界伪装失败不致命 */ }
  }
  spoofVisibility(window);
  try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow !== window) spoofVisibility(unsafeWindow); } catch (e) {}
  if (window !== window.top) return; // iframe（播放器）里只做可见性伪装，主逻辑只在顶层跑

  /* ================= 1. 配置（按需修改） ================= */
  const CFG = {
    /* --- 播放 --- */
    tickMs: 1000,               // 主循环节拍
    minRate: 1,                 // 倍速下限
    maxRate: 2,                 // 倍速上限=平台官方上限（再高心跳丢失严重，3x实测单课只记~90%）
    mute: true,                 // 静音播放：避免浏览器自动播放限制，也不打扰你
    completeRatio: 0.995,       // currentTime/duration 达到该比例视为看完
    waitAfterCompleteMs: 8000,  // 播完后等待心跳上报完成再跳转

    /* --- 窗口池 --- */
    openCount: 5,               // 目标并行窗口数（面板可调，1-10，全局同步）
    autoReplenish: true,        // 调度员自动补充失效/关闭的窗口
    replenishMs: 3000,          // 补给基础间隔（毫秒）
    jitterMs: 2500,             // 补给间隔随机抖动（0~该值），避免多标签同拍开窗互相踩踏
    lockStaleMs: 180000,        // 心跳/预占锁过期时间（窗口崩溃/关闭后自动回收名额）。
                               // v0.9.2: 90s→180s。后台标签被浏览器冻结时心跳会中断，
                               // 实测后台标签心跳间隔已达 6~23 秒，90s 会把活窗口误判成死窗口 → 重复补窗。
    idleBeatMs: 5000,           // 无课在刷的标签心跳降频为该间隔（v0.9.2）。
                               // 148 个空闲标签每秒各写一次 localStorage 会直接把浏览器拖垮。
    reapGraceMs: 30000,         // 新开窗口的免收割宽限期（v0.9.2）：刚开出来还没轮到接课的窗口不参与超编自收割。
    idleRecycleMs: 300000,      // v0.9.3：满池闲置翻新——脚本窗口连续 5 分钟没课、且工位已满 → 关窗还名额，
                                // 调度员下一拍补新窗重新拉队列。修"满池空转"：工位全被闲置窗口占着、
                                // 调度员又被池满闸门挡住，系统死寂（20:25 诊断实测：6/6 工位全闲、0 窗在刷）。
    recycleGapMs: 120000,       // v0.9.3：全局翻新节流——两批翻新至少隔 2 分钟，多个窗口同时闲置时排队翻新。
    rescueAfterMs: 60000,       // v0.9.3：搁浅救援——无课标签停在非任务页（被 SPA 弹到错误路由等）超过 1 分钟
                                // → 导航回课程中心列表页。旧版这种窗口永远不选课、不导航、不关闭。
    schedLeaseMs: 8000,         // 调度员租约时长（持有者每拍续期，失联后其他标签接管）
    closeOnComplete: true,      // 脚本开的窗口刷完一门后自动关闭

    /* --- 播放看门狗（卡死自愈，逐级升级） --- */
    noVideoTimeoutMs: 25000,    // 播放页迟迟无 video 元素 → 重载页面
    loadTimeoutMs: 30000,       // video 存在但 readyState<2（数据未就绪）超时 → 先重试播放，再重载
    recoverNudgeMs: 15000,      // 进度停滞该时长 → 第一级恢复：重新 play()
    stallTimeoutMs: 45000,      // 停滞该时长 → 第二级恢复：微调进度+play；两倍时长 → 重载页面
    maxReloadsPerCourse: 2,     // 每门课允许页面重载次数，超过则放弃本课程（关窗，调度员补新窗）
    badCourseMs: 30 * 60000,    // 放弃的课程进黑名单时长（防反复分到同一门坏课）

    /* --- 调度与配额 --- */
    preferVideoOnly: true,      // 选课队列优先单视频课程（课程包流程复杂，放后面）
    targetHours: 50,            // 网络自学目标学时（API会返回平台真实目标，自动覆盖）
    targetJizhong: 90,          // 集中培训目标学时（同上）
    autoStopOnTarget: true,     // 两类学时都达标才全局停止；单边达标只停该类的名额
    maxRunMinutes: 0,           // 全局运行总时长上限（分钟），0=不限；超时自动全局停止

    /* --- 其他 --- */
    maxErrors: 10,              // 连续异常次数上限，超过本标签待机
    navCooldownMs: 4000,        // 两次页面跳转/点击的最小间隔，等SPA渲染
    listLoadTimeoutMs: 20000,   // 列表页等待课程卡片渲染的超时时间
    idleRetryMs: 60000,         // 没课可选时，待机多久后重试
    hoursPollMs: 30000,         // 学时API轮询间隔
  };

  const VERSION = '0.9.3'; // 改版本号时头部 @version 也要一起改（两处保持一致）
  const API = 'https://api.u.ccb.com';

  /* ================= 2. 持久化状态 ================= */
  // localStorage：跨标签共享（开关、倍速、已完成记录、注册表、学时快照）
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('ph_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) { try { localStorage.setItem('ph_' + k, JSON.stringify(v)); } catch (e) {} },
    del(k) { try { localStorage.removeItem('ph_' + k); } catch (e) {} },
  };
  // sessionStorage：本标签页私有（进行中的课程、本页统计、重载计数）
  const sstore = {
    get(k, d) {
      try {
        const v = sessionStorage.getItem('ph_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) { try { sessionStorage.setItem('ph_' + k, JSON.stringify(v)); } catch (e) {} },
  };

  /* ---- 2.1 标签身份（窗口池的基石） ----
   * v0.9.0 修复两类身份冲突：
   * ① window.open 的子窗口会复制父窗口 sessionStorage → 必须重新生成 tabId（v0.6.3 已修）；
   * ② 用户手动"复制标签页"同样复制 sessionStorage、但 window.opener 为 null（旧版漏网）——
   *    用 bootId 检测：每次页面加载生成新 bootId，若注册表里同 tabId 的条目
   *    心跳新鲜且 bootId 不同，说明是复制出来的另一个标签 → 重新生成 tabId。 */
  const bootId = Math.random().toString(36).slice(2, 10);
  let tabId = window.opener ? null : sstore.get('tabId', null);
  if (tabId) {
    const ent = store.get('tab_' + tabId, null);
    if (ent && ent.bootId && ent.bootId !== bootId && Date.now() - (ent.ts || 0) < CFG.lockStaleMs) {
      tabId = null; // 复制标签冲突，另起身份
    }
  }
  if (!tabId) {
    tabId = Math.random().toString(36).slice(2, 6) + Math.random().toString(36).slice(2, 4);
    sstore.set('tabId', tabId);
  }
  if (window.opener) { // 脚本开的窗口：继承来的 pending/统计是别人的，清掉
    sstore.set('pending', null);
    sstore.set('stats', { courses: 0, zHours: 0, jHours: 0 });
    sstore.set('statsEpoch', 0);
  }

  // 旧存储键迁移（ccbh_ → ph_），并清理 v0.8.x 的共享注册表对象（v0.9.0 改独立键）
  try {
    ['running', 'rate', 'doneIds', 'doneSigs', 'platform'].forEach(k => {
      const old = localStorage.getItem('ccbh_' + k);
      if (old !== null) {
        if (localStorage.getItem('ph_' + k) === null) localStorage.setItem('ph_' + k, old);
        localStorage.removeItem('ccbh_' + k);
      }
    });
    localStorage.removeItem('ccbh_pending');
    ['tabId', 'stats', 'pending', 'statsEpoch'].forEach(k => {
      const old = sessionStorage.getItem('ccbh_' + k);
      if (old !== null) { sessionStorage.setItem('ph_' + k, old); sessionStorage.removeItem('ccbh_' + k); }
    });
    // v0.8.x 的注册表是单一对象 ph_tabs，多标签并发读写互相覆盖（窗口丢失根因），废弃
    localStorage.removeItem('ph_tabs');
    localStorage.removeItem('ph_replenishLock');
  } catch (e) {}

  let running  = store.get('running', false);   // 全局开关：任一标签按开始/暂停，全部生效
  let rate     = Math.min(CFG.maxRate, Math.max(CFG.minRate, store.get('rate', 2)));
  let openCount = store.get('openCount', CFG.openCount);
  let doneIds  = store.get('doneIds', []);
  let doneSigs = store.get('doneSigs', []);
  let platform = store.get('platform', null);   // 平台学时快照 {jizhong, zixue, tJizhong, tZixue, updatedAt}
  let stats    = sstore.get('stats', { courses: 0, zHours: 0, jHours: 0 });
  if (stats.hours !== undefined && stats.zHours === undefined) {
    stats = { courses: stats.courses, zHours: stats.hours, jHours: 0 }; // 旧格式迁移
  }
  let pending  = sstore.get('pending', null);   // 本标签正在学的课程 {id, hours, sig, kind}
  let statsEpoch = sstore.get('statsEpoch', 0);

  const bornAt = Date.now();      // 本标签加载时刻（v0.9.2：超编自收割的免割宽限期用）
  let lastBeatAt = 0;             // 上次心跳时刻（v0.9.2：空闲标签降频心跳用）
  let lastReapAt = 0;             // 上次超编自收割检查时刻（v0.9.2）
  let lastReapTryAt = 0;          // 上次实际尝试收工的時刻（v0.9.2：防日志刷屏）
  let lastIdleWhy = '';           // v0.9.3：最近一次闲置原因（写进心跳/诊断/面板，用户可见）
  let idleSince = 0;              // v0.9.3：连续无课起始时刻（满池闲置翻新判定用；一有课即清零）
  let lastRescueAt = 0;           // v0.9.3：上次搁浅救援导航时刻（冷却防循环）

  /* ================= 3. 日志 ================= */
  const logs = [];
  function log(msg) {
    const line = new Date().toLocaleTimeString() + ' [' + tabId + '] ' + msg;
    logs.push(line);
    if (logs.length > 50) logs.shift();
    console.log('[播放助手][' + tabId + '] ' + msg);
  }

  /* ================= 4. DOM 工具 ================= */
  const $all = (sel, root) => [...(root || document).querySelectorAll(sel)];
  const text = el => (el && el.textContent ? el.textContent.trim() : '');
  const visible = el => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
  function findLeafByText(texts, sel) {
    return $all(sel || 'span, button, a, div, li').find(el =>
      visible(el) && el.children.length === 0 && texts.includes(text(el))
    );
  }
  function clickEl(el, why) {
    if (!el) return false;
    el.click();
    log('点击: ' + (why || text(el).slice(0, 20)));
    return true;
  }
  function shash(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h;
  }

  /* ================= 5. API 工具 ================= */
  // 401 → 全局登录失效标记：所有标签停止开窗并在面板提示，重新登录后自动恢复
  const authHeaders = () => ({ token: localStorage.getItem('token') || '', source: '501' });
  function markAuthDead() { store.set('authDead', Date.now()); }
  async function apiGet(path) {
    const r = await fetch(API + path, { credentials: 'include', headers: authHeaders() });
    if (r.status === 401) { markAuthDead(); throw new Error('token失效，请刷新页面重新登录'); }
    return r.json();
  }
  async function apiPost(path, body) {
    const r = await fetch(API + path, {
      method: 'POST', credentials: 'include',
      headers: Object.assign({ 'content-type': 'application/json;charset=UTF-8' }, authHeaders()),
      body: JSON.stringify(body || {}),
    });
    if (r.status === 401) { markAuthDead(); throw new Error('token失效，请刷新页面重新登录'); }
    return r.json();
  }

  /* ================= 6. 平台学时（API直读，任意页面可用） ================= */
  let lastApiPoll = 0;
  let apiBroken = false;
  async function fetchPlatformHours() {
    try {
      const j = await apiGet('/v2/hf/userside/video4Hour/getUserStudyHistoryHomeV2');
      const d = j && j.data;
      if (!d || d.yearOnlDrtn === undefined) return;
      store.del('authDead'); // 接口通了，登录失效标记解除
      const res = {
        jizhong: d.yearTrDrtn, zixue: d.yearOnlDrtn,
        tJizhong: d.foucusUpToHours || CFG.targetJizhong,
        tZixue: d.selfStudyUpToHours || CFG.targetHours,
        updatedAt: Date.now(),
      };
      const changed = !platform || platform.jizhong !== res.jizhong || platform.zixue !== res.zixue;
      platform = res;
      store.set('platform', res);
      if (changed) {
        log('平台学时：集中培训 ' + res.jizhong + '/' + res.tJizhong +
            ' · 网络自学 ' + res.zixue + '/' + res.tZixue +
            '（还差 ' + (res.tJizhong - res.jizhong).toFixed(2) + ' / ' + (res.tZixue - res.zixue).toFixed(2) + '）');
        if (CFG.autoStopOnTarget) {
          const tabs = registry();
          if (estZixueTotal(tabs) >= res.tZixue && estJizhongTotal(tabs) >= res.tJizhong && running) {
            log('两类学时均达标（自学 ' + res.tZixue + ' / 集中 ' + res.tJizhong + '），全局停止');
            setRunning(false);
          }
        }
      }
    } catch (e) {
      if (!apiBroken) { apiBroken = true; log('学时API不可用（' + e.message + '），回退到首页组件读取'); }
    }
  }

  // 回退方案：门户首页统计组件 DOM 读取
  function readPlatformHoursFromDom() {
    const res = {};
    for (const n of $all('.cuWeb-rankingNumber-web-style1-number')) {
      const li = n.closest('li');
      if (!li) continue;
      const label = text(li.querySelector('h3') || li);
      const val = parseFloat(n.getAttribute('to') || text(n).replace(/,/g, ''));
      if (isNaN(val)) continue;
      if (/集中培训/.test(label)) res.jizhong = val;
      else if (/网络自学/.test(label)) res.zixue = val;
    }
    if (res.jizhong === undefined && res.zixue === undefined) return;
    if (platform && Date.now() - platform.updatedAt < 60000) return;
    platform = { jizhong: res.jizhong, zixue: res.zixue,
                 tJizhong: CFG.targetJizhong, tZixue: CFG.targetHours, updatedAt: Date.now() };
    store.set('platform', platform);
    log('平台学时(DOM)：集中培训 ' + (res.jizhong ?? '-') + ' / 网络自学 ' + (res.zixue ?? '-'));
  }

  /* ================= 7. 跨标签注册表（v0.9.0：独立键，消灭读写竞争） =================
   * v0.8.x 把所有标签的心跳写在同一个 ph_tabs 对象里，每个标签每秒"读-改-写"一次，
   * 并发时后写者覆盖先写者（lost update）→ 窗口条目被吞 → 窗口数与实际不符。
   * v0.9.0：每个标签只写自己的键 ph_tab_<id>，读取时聚合所有键——没有共享对象，没有竞争。
   * 预占锁同理：ph_rsv_<courseId> 一锁一键。过期条目读取时过滤，偶尔物理清理。 */
  const TAB_PREFIX = 'ph_tab_';
  const RSV_PREFIX = 'ph_rsv_';

  function eachStored(prefix, fn) {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(prefix) !== 0) continue;
        let v = null;
        try { v = JSON.parse(localStorage.getItem(k)); } catch (e) { continue; }
        fn(k.slice(prefix.length), v, k);
      }
    } catch (e) {}
  }

  // 聚合所有存活标签的心跳 {tabId: {sig, kind, zHours, jHours, courses, bootId, ts}}
  function registry() {
    const tabs = {};
    const now = Date.now();
    eachStored(TAB_PREFIX, (id, v, fullKey) => {
      if (!v || now - (v.ts || 0) > CFG.lockStaleMs) {
        // 过期 10 倍时长后物理清理（低频，避免每次都删）
        if (v && now - (v.ts || 0) > CFG.lockStaleMs * 10) { try { localStorage.removeItem(fullKey); } catch (e) {} }
        return;
      }
      tabs[id] = v;
    });
    return tabs;
  }
  /* 聚合所有有效预占锁 {courseId: kind}
   * v0.9.1：区分两态。taken=false 是"已分配、窗口还在加载"（最长 lockStaleMs）；
   * taken=true 是"窗口已接管该课程"——接管后不立即删锁，而是保留一小段宽限期（RSV_GRACE_MS）。
   * 原因：窗口删除锁到其他标签看到它的心跳之间有约 1 拍空档，旧版就在这个空档里
   * 误判"少了一个窗口"并重复补窗（窗口数超标的根因）。 */
  const RSV_GRACE_MS = 15000;
  function reservations() {
    const rsv = {};
    const now = Date.now();
    eachStored(RSV_PREFIX, (id, v, fullKey) => {
      if (!v) return;
      const age = now - (v.ts || 0);
      const limit = v.taken ? RSV_GRACE_MS : CFG.lockStaleMs;
      if (age > limit) {
        if (age > CFG.lockStaleMs * 10) { try { localStorage.removeItem(fullKey); } catch (e) {} }
        return;
      }
      rsv[id] = v.kind || 'zx';
    });
    return rsv;
  }

  /* 本标签在池子里的角色（v0.9.2）：
   * 'ctrl'   = 控制台标签：门户页 / 专题班详情页，且当前没有课在刷。它是调度员席位，不占刷课工位。
   * 'worker' = 工位标签：有课在刷，或停在课程中心列表页/详情页/播放页待机。
   * 区分原因：池子满闸门按"工位数"判断，若把用户自己的门户页也算成工位，
   * openCount=5 时第 5 个刷课窗就会被自己的控制台挤掉，永远补不满。 */
  function pageRole() {
    if (pending) return 'worker';
    if (location.pathname.includes('/portal/')) return 'ctrl';
    if (location.pathname.includes('/workshop/') && /detail/.test(location.hash)) return 'ctrl';
    return 'worker';
  }

  function heartbeat() {
    const now = Date.now();
    // 快照对齐：平台快照更新后，本标签累计清零（平台数字已包含，防重复计数）
    if (platform && platform.updatedAt > statsEpoch) {
      stats = { courses: 0, zHours: 0, jHours: 0 };
      statsEpoch = platform.updatedAt;
      sstore.set('stats', stats);
      sstore.set('statsEpoch', statsEpoch);
    }
    store.set('tab_' + tabId, {
      bootId: bootId,
      sig: pending ? pending.sig : null,
      kind: pending ? (pending.kind || 'zx') : null,
      role: pageRole(),
      zHours: stats.zHours, jHours: stats.jHours, courses: stats.courses,
      // v0.9.3：排障字段——每个标签停在哪个页面、为什么闲置，一眼可见
      url: location.pathname + location.hash,
      idleWhy: pending ? null : (lastIdleWhy || null),
      idleSince: pending ? 0 : (idleSince || 0),
      ts: now,
    });
    // 真实接管课程后把预占锁转为 taken（不删）：名额从"预占"平滑过渡到"在刷"，
    // 期间即使别的标签还没看到本标签的心跳，也不会误判缺窗（配合 countKind 去重）
    if (pending && pending.id) {
      store.set('rsv_' + pending.id, { kind: pending.kind || 'zx', ts: now, taken: true });
    }
  }
  // 预占锁：分配课程时立刻写入，窗口加载的几秒内其他标签不会重复选它
  function reserve(id, kind) { store.set('rsv_' + id, { kind: kind, ts: Date.now() }); }
  function unreserve(id) { store.del('rsv_' + id); }

  /* ---- 2.2 在途窗口计数（v0.9.1 修复：多开期间调度员重复补窗） ----
   * 一键多开时先同步开 N 个空白窗，再异步拉队列分配课程，这中间有数秒空档。
   * 旧逻辑里调度员看到"池子里只有 0 个窗口"就会反复补给，结果实际窗口数 = 多开数 + 补给数。
   * 现在开窗瞬间就把在途数写进 localStorage，调度员把它算进池子总量，窗口落地（分配课程）后逐个扣减。
   * 带 90 秒过期，避免异常中断后残留计数把补给永久卡死。 */
  function addIncoming(n) {
    const cur = incomingRaw();
    store.set('incoming', { n: (cur.n || 0) + n, ts: Date.now() });
  }
  function decIncoming() {
    const cur = incomingRaw();
    store.set('incoming', { n: Math.max(0, (cur.n || 0) - 1), ts: Date.now() });
  }
  function clearIncoming() { store.set('incoming', { n: 0, ts: Date.now() }); }
  function incomingRaw() {
    const v = store.get('incoming', { n: 0, ts: 0 });
    if (!v || Date.now() - (v.ts || 0) > CFG.lockStaleMs) return { n: 0, ts: 0 };
    return v;
  }
  const incomingCount = () => incomingRaw().n || 0;
  /* 池子当前总量 = 所有存活标签（含空闲的）+ 在途窗口（已开出来但脚本还没加载上的空白页）
   * v0.9.2 修正（本次最关键的修复）：
   * 旧版只统计"有课在刷"的标签（countKind），空闲标签（无课、停在列表页待机）不占计数。
   * 实测后果：148 个标签里 144 个空闲时，账本仍显示 4/6，调度员永远认为缺窗 →
   * 每完成一课就补一窗，而完成的课又留下一个空闲标签 → 标签数只增不减。
   * 这正是用户最初报的"窗口越开越多/开窗数与实际不符"的最终形态。
   * 判定"池子是否已满"必须按真实工位数来——每个活标签都占内存、CPU 和 localStorage 写入。
   * 控制台标签（role='ctrl'，门户页/专题班详情页且无课）是调度员席位，不占工位；
   * 否则 openCount=5 时第 5 个刷课窗会被用户自己的门户页挤掉，永远补不满。
   * 旧版心跳没有 role 字段，按 'worker' 计（保守：多算不漏算）。 */
  function poolTotal(tabs, rsv) {
    let n = incomingCount();
    for (const k of Object.keys(tabs)) if ((tabs[k].role || 'worker') !== 'ctrl') n++;
    return n;
  }
  // 空闲工位标签数：存活、没课在刷、且不是控制台（停在列表页待机的僵尸窗口）
  const idleTabCount = tabs => {
    let n = 0;
    for (const k of Object.keys(tabs)) {
      if (!tabs[k].sig && (tabs[k].role || 'worker') !== 'ctrl') n++;
    }
    return n;
  };

  function lockedSigs(tabs, rsv) {
    const sigs = Object.keys(tabs).filter(k => k !== tabId && tabs[k].sig).map(k => tabs[k].sig);
    return sigs.concat(Object.keys(rsv).map(id => 'id:' + id));
  }
  function totalStats(tabs) {
    let zHours = 0, jHours = 0, courses = 0;
    for (const k of Object.keys(tabs)) {
      zHours += tabs[k].zHours || 0;
      jHours += tabs[k].jHours || 0;
      courses += tabs[k].courses || 0;
    }
    return { zHours, jHours, courses, count: Object.keys(tabs).length };
  }
  /* 按类型统计窗口数：在刷的（心跳带kind）+ 已预占但窗口尚未上报心跳的。
   * v0.9.1：同一门课被某标签接管后，其预占锁还留一段宽限期，
   * 这里用"该课程 id 是否已出现在存活心跳里"去重，避免同一个窗口被算两次。 */
  function countKind(tabs, rsv, kind) {
    let n = 0;
    const liveSigs = new Set();
    for (const k of Object.keys(tabs)) if (tabs[k].sig) liveSigs.add(tabs[k].sig);
    for (const k of Object.keys(tabs)) if (tabs[k].sig && tabs[k].kind === kind) n++;
    for (const id of Object.keys(rsv)) if (rsv[id] === kind && !liveSigs.has('id:' + id)) n++;
    return n;
  }
  // 关窗前自删注册表条目与预占锁：窗口关闭即释放名额，调度员下一拍就能补窗
  function closeSelf(releaseId) {
    store.del('tab_' + tabId);
    if (releaseId || (pending && pending.id)) store.del('rsv_' + (releaseId || pending.id));
    try { window.close(); } catch (e) {}
  }

  /* ---- 超编自收割 + 满池闲置翻新（v0.9.2 / v0.9.3）----
   * 空闲标签在旧版里永远不会自己关掉：
   *   · handleList 没课可选 → goIdle() 无限待机（每 60 秒重试一次，永远不退出）
   *   · chainNext 队列空   → 回列表页 → 同上
   * 配合"空闲标签不计入池子"的旧账本，结果是每完成一课就多留一个僵尸标签。
   * v0.9.2：脚本开的窗口（window.opener 存在）+ 当前无课 + 加载超过宽限期
   *      + 存活工位数已超 openCount → 自己收工关窗，把名额还给调度员。
   * v0.9.3 满池闲置翻新：工位刚好满（= 未超编）但本窗口连续无课超过 idleRecycleMs
   *      → 同样关窗还名额，调度员下一拍补一个全新窗口重新拉队列。
   *      这修的是"满池空转"死寂：工位全被闲置窗口占着，调度员的池满闸门又拒绝开窗，
   *      两边互相等——实测 6/6 工位全闲、0 窗在刷、集中培训几小时不涨。
   *      翻新后新窗重新走"拉队列→选课→详情页"全流程，队列后来有货就能自愈。
   * 手动开的窗口（window.opener 为 null）脚本无权关闭，只放行不动作。 */
  function reapIdleSelf(why) {
    if (!window.opener) return false;                         // 手动窗口关不掉
    if (pending) return false;                                // 有课在刷，不是空闲
    if (Date.now() - bornAt < CFG.reapGraceMs) return false;  // 刚开出来，还没轮到接课
    const alive = poolTotal(registry(), reservations());
    const over = alive > openCount;
    // 满池闲置翻新：池子已满（含刚好等于）且本窗口连续无课超阈值
    const staleIdle = !over && alive >= openCount &&
      idleSince && Date.now() - idleSince > CFG.idleRecycleMs;
    if (!over && !staleIdle) return false;
    if (staleIdle) {
      // 全局翻新节流：多个窗口同时闲置时排队翻新，两批之间至少隔 recycleGapMs
      const last = store.get('lastRecycleAt', 0);
      if (Date.now() - last < CFG.recycleGapMs) return false;
      store.set('lastRecycleAt', Date.now());
    }
    const now = Date.now();
    if (now - lastReapTryAt > 30000) {                        // 30 秒节流，防日志刷屏
      lastReapTryAt = now;
      if (over) log('池子超编（存活 ' + alive + ' / 上限 ' + openCount + '，' + why + '），本空闲窗口收工');
      else log('满池闲置 ' + Math.round((now - idleSince) / 1000) + 's（' + why + '），翻新本窗口让名额回池');
    }
    closeSelf();
    return true;
  }
  // 池子明细（排障用）：心跳在刷数 + 尚未上报心跳的预占数 + 在途窗口数
  function poolTrace(tabs, rsv) {
    const liveSigs = new Set();
    for (const k of Object.keys(tabs)) if (tabs[k].sig) liveSigs.add(tabs[k].sig);
    const split = kind => {
      let beat = 0, lock = 0;
      for (const k of Object.keys(tabs)) if (tabs[k].sig && tabs[k].kind === kind) beat++;
      for (const id of Object.keys(rsv)) if (rsv[id] === kind && !liveSigs.has('id:' + id)) lock++;
      return beat + '心跳+' + lock + '预占';
    };
    const raw = [];
    const now = Date.now();
    eachStored(RSV_PREFIX, (id, v) => {
      if (!v) return;
      const age = now - (v.ts || 0);
      const limit = v.taken ? RSV_GRACE_MS : CFG.lockStaleMs;
      raw.push(id.slice(0, 4) + '/' + (v.kind || '?') + (v.taken ? 'T' : '-') + age + 'ms' + (age > limit ? '过期' : ''));
    });
    return '集中[' + split('jz') + '] 自学[' + split('zx') + '] 空闲' + idleTabCount(tabs) +
      ' 在途' + incomingCount() + ' 总量' + poolTotal(tabs, rsv) + '/' + openCount +
      ' | 锁:' + (raw.join(',') || '无');
  }
  const estZixueTotal = tabs => (platform && platform.zixue !== undefined ? platform.zixue : 0) + totalStats(tabs).zHours;
  const estJizhongTotal = tabs => (platform && platform.jizhong !== undefined ? platform.jizhong : 0) + totalStats(tabs).jHours;

  /* ================= 8. 配额：按剩余课时比例分配窗口（v0.9.0 核心） =================
   * 唯一配额函数，一键多开/自动补给/链式续课三条路径全部走这里——
   * 缺口比例变化时，池子构成随续课自然漂移（超编窗口刷完当前课自动收工，
   * 调度员补另一类窗口），不再出现"先刷完自学再刷集中"。 */
  function computeQuotas(tabs) {
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    const gapZ = Math.max(0, tZ - estZixueTotal(tabs));
    const gapJ = Math.max(0, tJ - estJizhongTotal(tabs));
    const total = gapZ + gapJ;
    if (total <= 0) return { zx: 0, jz: 0, gapZ: gapZ, gapJ: gapJ };
    if (gapZ <= 0) return { zx: 0, jz: openCount, gapZ: gapZ, gapJ: gapJ };
    if (gapJ <= 0) return { zx: openCount, jz: 0, gapZ: gapZ, gapJ: gapJ };
    // 两类都缺：按比例分，且每类至少 1 个窗口
    let jz = Math.round(openCount * gapJ / total);
    jz = Math.min(openCount - 1, Math.max(1, jz));
    return { zx: openCount - jz, jz: jz, gapZ: gapZ, gapJ: gapJ };
  }

  /* ================= 9. 坏课黑名单（看门狗放弃的课程，30分钟内不再分配） ================= */
  function badIds() {
    const m = store.get('badIds', {});
    const now = Date.now();
    const out = {};
    let dirty = false;
    for (const id of Object.keys(m)) {
      if (now - m[id] < CFG.badCourseMs) out[id] = m[id];
      else dirty = true;
    }
    if (dirty) store.set('badIds', out);
    return out;
  }
  function markBad(id) {
    if (!id) return;
    const m = badIds();
    m[id] = Date.now();
    store.set('badIds', m);
  }

  /* ================= 10. 课程身份识别 ================= */
  const courseIdFromHash = () => (location.hash.match(/(?:detail|play)\/([0-9a-f-]+)/) || [])[1] || null;
  function cardCourseId(score) {
    let el = score;
    for (let i = 0; i < 8 && el; i++) {
      if (el.__vue__) {
        const vm = el.__vue__;
        for (const src of [vm.$data, vm.$props, vm.$options && vm.$options.propsData]) {
          if (!src) continue;
          for (const k of Object.keys(src)) {
            const v = src[k];
            if (v && typeof v === 'object' && typeof v.id === 'string' && v.title) return v.id;
          }
        }
      }
      el = el.parentElement;
    }
    return null;
  }
  function parseCourseHours() {
    const hits = $all('span, div, li, em, i')
      .filter(el => visible(el) && el.children.length === 0)
      .map(el => text(el).match(/^(\d+(?:\.\d+)?)\s*学时$/))
      .filter(Boolean)
      .map(m => parseFloat(m[1]));
    return hits.length ? hits[0] : 0;
  }
  function ensurePending() {
    const id = courseIdFromHash();
    if (!id) return;
    if (pending && pending.id === id) return;
    const kmHit = store.get('kindMap', {})[id] === 'jz';
    const kind = kmHit ? 'jz' : 'zx';
    const was = !!pending;
    pending = { id: id, hours: parseCourseHours(), sig: 'id:' + id, ts: Date.now(), kind: kind };
    sstore.set('pending', pending);
    // 接管即把预占锁转为 taken（而不是删除）：删除会留下"锁没了、心跳还没被其他标签看到"的
    // 空档，调度员在这 1 拍里会以为少了一个窗口并重复补窗（v0.9.1 修复多开超量的根因）。
    store.set('rsv_' + id, { kind: kind, ts: Date.now(), taken: true });
    log((was ? '切换课程' : '接管当前课程') + '（' + (pending.hours || '?') + ' 学时' + (kind === 'jz' ? '·集中培训' : '') +
        ' id=' + id.slice(0, 4) + (kmHit ? ' kindMap命中' : '') + '）');
  }

  /* ================= 11. 课程队列（API拉取） ================= */
  async function fetchCourseProgress(id) {
    try {
      const j = await apiPost('/v1/knowledge/' + id, {
        packageId: '', planId: '', readFlag: '1', sourceType: 'SingleStudy',
        masterType: '', masterID: '', checkDelete: '1',
      });
      return (j && typeof j.studyschedule === 'number') ? j.studyschedule : null;
    } catch (e) { return null; }
  }
  async function filterUncompleted(courses) {
    const kept = [], dropped = [];
    for (let i = 0; i < courses.length; i += 5) {
      const batch = courses.slice(i, i + 5);
      const progs = await Promise.all(batch.map(c => fetchCourseProgress(c.id)));
      batch.forEach((c, j) => {
        const p = progs[j];
        if (p !== null && p >= 99) dropped.push(c);
        else kept.push(c);
      });
    }
    return { kept, dropped };
  }

  async function fetchCourseQueue(need) {
    let historyIds = new Set();
    try {
      const h = await apiPost('/v1/hf/studyHistory/query', { pageSize: 500, currPage: 1 });
      if (h && h.list) historyIds = new Set(h.list.map(x => x.resourceId).filter(Boolean));
    } catch (e) { /* 忽略 */ }

    const bad = badIds();
    const locks = lockedSigs(registry(), reservations());
    const queue = [];
    const seenIds = new Set();
    const filt = { total: 0, dup: 0, done: 0, locked: 0, notVideo: 0, noHours: 0, bad: 0, pageErr: 0 };
    for (let offset = 0; offset < 1300 && queue.length < need * 5; offset += 100) {
      let j;
      try {
        j = await apiPost('/v1/userSide/knowledge/centre/list?offset=' + offset + '&limit=100', {
          title: '', moduleType: 1, orderType: '1', platform: '', displayEBookFlag: 0,
          authTagIds: '[]', deptId: '', knowledgeSizeType: 0, theDeptFlag: 0, packageFlag: 0,
          lastMonth: 3, orderTypeBy: 1,
        });
      } catch (e) { filt.pageErr++; log('课程列表第 ' + (offset / 100 + 1) + ' 页拉取失败: ' + e.message); continue; }
      const items = (j && j.datas) || [];
      if (items.length === 0) break;
      for (const c of items) {
        filt.total++;
        if (!c.id) continue;
        if (seenIds.has(c.id)) { filt.dup++; continue; }
        seenIds.add(c.id);
        if (doneIds.includes(c.id)) { filt.done++; continue; }
        if (bad[c.id]) { filt.bad++; continue; }
        if (locks.includes('id:' + c.id)) { filt.locked++; continue; }
        if (CFG.preferVideoOnly && c.fileType !== 'Video') { filt.notVideo++; continue; }
        const mins = c.standardStudyHours || 0;
        const hours = c.knowledgeHours || 0;
        if (!mins || !hours) { filt.noHours++; continue; }
        queue.push({ id: c.id, title: c.title, hours: hours, mins: mins,
                     fresh: !historyIds.has(c.id), ratio: hours * 60 / mins });
      }
    }
    log('课程扫描：共 ' + filt.total + ' 门，排除[已完成' + filt.done + ' 锁定' + filt.locked +
        ' 课程包' + filt.notVideo + ' 无学时' + filt.noHours + ' 重复' + filt.dup + ' 黑名单' + filt.bad + ']' +
        '，可用 ' + queue.length + ' 门' + (filt.pageErr ? '，接口失败 ' + filt.pageErr + ' 页' : ''));
    queue.sort((a, b) => b.ratio - a.ratio || ((b.fresh ? 1 : 0) - (a.fresh ? 1 : 0)));
    const head = queue.slice(0, Math.max(need * 8, 20));
    const { kept, dropped } = await filterUncompleted(head);
    if (dropped.length) {
      log('平台进度预检：剔除已学完 ' + dropped.length + ' 门');
      const dropIds = dropped.map(c => c.id);
      doneIds = doneIds.concat(dropIds.filter(id => !doneIds.includes(id)));
      store.set('doneIds', doneIds);
    }
    return kept.concat(queue.slice(head.length));
  }

  /* ================= 12. 专题班（集中培训） ================= */
  const wsIdFromUrl = () => (location.href.match(/[?&]id=([0-9a-f-]{8,})/) || [])[1] || null;
  const onWsDetail = () => location.pathname.includes('/workshop/') && /detail/.test(location.hash);

  async function fetchWorkshop(wsId) {
    try {
      const j = await apiGet('/v1/workshop/users/workshops/v2/' + wsId);
      const d = j && (j.data || j);
      if (d && d.contentList) return d;
    } catch (e) {}
    const j2 = await apiGet('/v1/workshop/workshops/' + wsId);
    return j2 && (j2.data || j2);
  }
  function wsCourses(d) {
    return (d.contentList || [])
      .filter(c => (c.filetype === 'Video' || c.fileType === 'Video') && c.knowledgeId)
      .map(c => ({ id: c.knowledgeId, title: c.knowledgeName || '', hours: c.hours || 0,
                   mins: c.standardStudyHours || 0, progress: c.progress || 0 }))
      .filter(c => c.hours > 0 && c.mins > 0);
  }
  function markJz(ids, wsId) {
    const m = store.get('kindMap', {});
    ids.forEach(id => { m[id] = 'jz'; });
    const keys = Object.keys(m);
    if (keys.length > 300) delete m[keys[0]];
    store.set('kindMap', m);
    if (wsId) {
      const w = store.get('wsMap', {});
      ids.forEach(id => { w[id] = wsId; });
      const wk = Object.keys(w);
      if (wk.length > 300) delete w[wk[0]];
      store.set('wsMap', w);
    }
  }

  async function getWsQueue(wsId) {
    const q = store.get('wsq_' + wsId, null);
    if (q && Date.now() - q.ts < 60000 && q.items.length) return q;
    const d = await fetchWorkshop(wsId);
    const items = wsCourses(d).filter(c => c.progress < 100);
    items.sort((a, b) => (b.hours * 60 / b.mins) - (a.hours * 60 / a.mins));
    const fresh = { items, ts: Date.now(), name: d.name || '' };
    store.set('wsq_' + wsId, fresh);
    return fresh;
  }
  // 弹出与预占同一拍完成（v0.7.8 修复的防重复分配，v0.9.0 改为独立锁键）
  async function popWsQueue(wsId) {
    const q = await getWsQueue(wsId);
    const bad = badIds();
    const locks = lockedSigs(registry(), reservations());
    const item = q.items.find(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) &&
      !bad[c.id] && !locks.includes('id:' + c.id)) || null;
    if (item) {
      q.items = q.items.filter(c => c.id !== item.id);
      store.set('wsq_' + wsId, q);
      reserve(item.id, 'jz');
    }
    return item;
  }

  async function pickWorkshopQueues(k) {
    const picks = [];
    const seen = new Set();
    const bad = badIds();
    const remainOf = d => {
      const locks = lockedSigs(registry(), reservations());
      const r = wsCourses(d).filter(c => c.progress < 100 &&
        !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) &&
        !bad[c.id] && !locks.includes('id:' + c.id));
      r.sort((a, b) => (b.hours * 60 / b.mins) - (a.hours * 60 / a.mins));
      return r;
    };
    const add = hit => { if (hit && !seen.has(hit.wsId)) { seen.add(hit.wsId); picks.push(hit); } };
    const tryRegistered = async w => {
      let d = null;
      try {
        const r = await apiGet('/v1/workshop/users/workshops/v2/' + w.id);
        d = r && (r.data || r);
      } catch (e) { d = null; }
      if (!d || !d.contentList) return null;
      const remain = remainOf(d);
      return remain.length ? { wsId: w.id, name: d.name || w.name || '', items: remain } : null;
    };
    const j = await apiGet('/v1/workshop/workshops/home?limit=50&offset=0&orderby=praise&direction=DESC&collegeId=&departmentId=&key=&tagId=&status=1');
    const list = (j && j.datas) || [];
    for (const w of list) {
      if (picks.length >= k) return picks;
      add(await tryRegistered(w));
    }
    try {
      const mj = await apiGet('/v1/workshop/users/workshops?limit=50&offset=0');
      const mine = (mj && (mj.datas || (mj.data && mj.data.datas) || mj.data)) || [];
      for (const w of mine) {
        if (picks.length >= k) return picks;
        add(await tryRegistered(w));
      }
    } catch (e) { log('我的专题班列表拉取失败: ' + e.message); }
    for (const w of list) {
      if (picks.length >= k) return picks;
      if (seen.has(w.id)) continue;
      let pub;
      try { pub = await apiGet('/v1/workshop/workshops/' + w.id); } catch (e) { continue; }
      pub = pub && (pub.data || pub);
      if (!pub || !wsCourses(pub).length) continue;
      try { await apiPost('/v1/workshop/workshops/' + w.id + '/registerPOST?channelId=undefined', {}); }
      catch (e) { log('专题班报名异常（' + e.message + '），换下一个'); continue; }
      log('自动报名专题班：《' + (w.name || '').slice(0, 18) + '》');
      let d = null;
      try {
        const r = await apiGet('/v1/workshop/users/workshops/v2/' + w.id);
        d = r && (r.data || r);
      } catch (e) { d = null; }
      if (!d || !d.contentList) continue;
      const remain = remainOf(d);
      if (remain.length) add({ wsId: w.id, name: d.name || w.name || '', items: remain });
    }
    return picks;
  }

  // 调度员取集中培训课程来源：当前在专题班页用本班，否则用缓存的自动选班（60秒新鲜度）
  async function jzSourceWs() {
    if (onWsDetail() && wsIdFromUrl()) return wsIdFromUrl();
    const c = store.get('autoWs', null);
    if (c && Date.now() - c.ts < 60000) return c.wsId;
    const picks = await pickWorkshopQueues(1);
    if (!picks.length) return null;
    store.set('autoWs', { wsId: picks[0].wsId, ts: Date.now() });
    log('调度员选中专题班：《' + (picks[0].name || '').slice(0, 16) + '》（可刷 ' + picks[0].items.length + ' 门）');
    return picks[0].wsId;
  }

  let wsEnrollAt = 0, wsAdvanceAt = 0;
  // 专题班页控制：只负责报名与换班导航；窗口补充统一由调度员 ensurePool 负责
  async function handleWorkshop() {
    if (!onWsDetail()) return;
    const wsId = wsIdFromUrl();
    if (!wsId) return;
    store.set('lastWsId', wsId);
    const enrollBtn = findLeafByText(['立即报名']);
    if (enrollBtn) {
      if (Date.now() - wsEnrollAt > 10000) {
        wsEnrollAt = Date.now();
        clickEl(enrollBtn, '报名专题班');
        setTimeout(async () => {
          try {
            const stillBtn = findLeafByText(['立即报名']);
            if (stillBtn) {
              await apiPost('/v1/workshop/workshops/' + wsId + '/registerPOST?channelId=undefined', {});
              log('按钮报名未生效，改用API报名');
            }
          } catch (e) { log('API报名失败: ' + e.message); }
        }, 10000);
      }
      return;
    }
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    if (estJizhongTotal(registry()) >= tJ) return;
    let q;
    try { q = await getWsQueue(wsId); } catch (e) { return; }
    const remain = q.items.filter(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id));
    if (!remain.length && Date.now() - wsAdvanceAt > 15000) {
      wsAdvanceAt = Date.now();
      log('《' + (q.name || '').slice(0, 18) + '》刷完，找下一个专题班…');
      store.del('autoWs'); // 调度员缓存同步失效
      nextWorkshop(wsId);
    }
  }

  async function nextWorkshop(curWsId) {
    try {
      const j = await apiGet('/v1/workshop/workshops/home?limit=50&offset=0&orderby=praise&direction=DESC&collegeId=&departmentId=&key=&tagId=&status=1');
      const list = (j && j.datas) || [];
      for (const w of list) {
        if (w.id === curWsId) continue;
        let d;
        try { d = await fetchWorkshop(w.id); } catch (e) { continue; }
        const remain = wsCourses(d).filter(c => c.progress < 100 && !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id));
        if (remain.length) {
          log('换专题班：《' + (w.name || '').slice(0, 18) + '》（可刷 ' + remain.length + ' 门）');
          location.href = '/workshop/#/detail?id=' + w.id;
          return;
        }
      }
      try {
        const mj = await apiGet('/v1/workshop/users/workshops?limit=50&offset=0');
        const mine = (mj && (mj.datas || (mj.data && mj.data.datas) || mj.data)) || [];
        for (const w of mine) {
          if (w.id === curWsId) continue;
          let d;
          try { d = await fetchWorkshop(w.id); } catch (e) { continue; }
          const remain = wsCourses(d).filter(c => c.progress < 100 && !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id));
          if (remain.length) {
            log('换专题班（我的已报名）：《' + (w.name || '').slice(0, 18) + '》（可刷 ' + remain.length + ' 门）');
            location.href = '/workshop/#/detail?id=' + w.id;
            return;
          }
        }
      } catch (e) { log('我的专题班列表拉取失败: ' + e.message); }
      log('所有专题班都刷完了！（剩余集中培训差额需直播/课程包，暂未支持）');
    } catch (e) { log('专题班列表拉取失败: ' + e.message); }
  }

  /* ================= 13. 窗口池调度员（v0.9.0 统一窗口管理） =================
   * 任何"稳定空闲"标签（门户首页/专题班详情页、非脚本窗口、无进行中课程）都可竞选调度员；
   * 租约 8 秒，持有者每拍续期，失联后其他标签接管——调度员本身也有容错。
   * 职责：按 computeQuotas 的配额清点池子（在刷+预占），哪类缺补哪类，一拍至多补一个，
   * 间隔带随机抖动。窗口失效（崩溃/被关/看门狗放弃）→ 心跳/预占过期 → 自动补充。 */
  let schedBusy = false;
  let nextReplenishAt = 0;
  let replenishWarnedAt = 0;
  let lastPoolTraceAt = 0;

  function canScheduleHere() {
    if (window.opener || pending) return false; // 脚本窗口随时会关、有课在刷的标签角色不稳定
    return location.pathname.includes('/portal/') || onWsDetail();
  }
  function acquireSched() {
    const now = Date.now();
    const l = store.get('sched', null);
    if (l && l.tabId !== tabId && now - l.ts < CFG.schedLeaseMs) return false;
    store.set('sched', { tabId: tabId, ts: now });
    return true;
  }

  function openWorker(url, item, kind) {
    // 开窗前复核名额：异步拉队列期间别的调度可能已落地
    const tabs = registry(), rsv = reservations();
    const q = computeQuotas(tabs);
    // 注意：课程在 popQueue/popWsQueue 里已先预占（本窗口已计入 countKind），
    // 所以这里必须用 >（用 >= 会把自己挡在门外，导致永远补不满）。
    // 防超量由 ensurePool 的 poolTotal 闸门负责（含在途窗口）。
    if (countKind(tabs, rsv, kind) > q[kind]) {
      if (item) unreserve(item.id);
      log('窗口配额已满（' + (kind === 'jz' ? '集中' : '自学') + ' ' + countKind(tabs, rsv, kind) + '/' + q[kind] + '），取消本次补给');
      return;
    }
    const w = window.open(url, '_blank');
    if (w) {
      log('补给新窗口[' + (kind === 'jz' ? '集中' : '自学') + ']：' +
          (item ? item.title.slice(0, 15) + '（' + item.hours + '学时/' + item.mins + '分钟）' : url) +
          '（当前 ' + (countKind(registry(), reservations(), kind)) + '/' + q[kind] + '）');
    } else {
      if (item) unreserve(item.id);
      const now = Date.now();
      if (now - replenishWarnedAt > 60000) {
        replenishWarnedAt = now;
        log('补给窗口被拦截：请允许本站弹窗，或手动点"一键多开"');
      }
    }
  }

  function ensurePool() {
    if (!CFG.autoReplenish || !running || opening) return;
    if (!platform) return;                       // 快照不可用时不补给（防错刷赛道）
    if (store.get('authDead', 0)) return;        // 登录失效，停止扩张
    if (!canScheduleHere() || schedBusy) return;
    if (!acquireSched()) return;
    const now = Date.now();
    if (now < nextReplenishAt) return;
    const tabs = registry(), rsv = reservations();
    const q = computeQuotas(tabs);
    /* 池子满闸门（v0.9.2 重写）：按真实存活标签数判断，空闲标签也占名额。
     * 旧版只在"多开在途"时拦，且 poolTotal 不数空闲标签 → 账本永远显示不满 →
     * 补给永不停止，标签数只增不减（实测 148 个标签 / 目标 6 个）。
     * 现在只要存活标签数达到 openCount 就不再开新窗；
     * 配额漂移（如自学达标、集中要多补）靠超编窗口刷完当前课自行收工来腾名额。 */
    if (poolTotal(tabs, rsv) >= openCount) {
      nextReplenishAt = Date.now() + CFG.replenishMs;
      return;
    }
    // 池子未满：打印一次明细（30秒节流），便于排查"窗口数不对"类问题
    if (now - lastPoolTraceAt > 30000) {
      lastPoolTraceAt = now;
      log('补给判定：' + poolTrace(tabs, rsv));
    }
    /* v0.9.3：候选类别按缺口排队，某一类队列空时自动顺延另一类。
     * 旧版逻辑：先选 jz，jz 配额没补满但专题班队列空 → 直接 return，
     * 结果集中侧卡死时，明明有货的自学名额也一起饿死（实测：集中培训几小时不涨，
     * 自学配额 2 个窗口一个都没开出来）。现在两类逐个尝试，开成功一个就收工。 */
    const tryKinds = [];
    if (countKind(tabs, rsv, 'jz') < q.jz) tryKinds.push('jz');
    if (countKind(tabs, rsv, 'zx') < q.zx) tryKinds.push('zx');
    if (!tryKinds.length) return;
    nextReplenishAt = now + CFG.replenishMs + Math.random() * CFG.jitterMs;
    schedBusy = true;
    (async () => {
      for (const k of tryKinds) {
        if (k === 'jz') {
          const wsId = await jzSourceWs();
          if (!wsId) {
            store.set('jzEmptyAt', Date.now()); // v0.9.3：集中队列空标记（面板提示需报名新专题班）
            log('没有可刷的专题班（集中培训差额需直播/课程包）');
            continue;
          }
          const item = await popWsQueue(wsId);
          if (!item) {
            store.set('jzEmptyAt', Date.now());
            store.del('autoWs'); store.del('wsq_' + wsId);
            log('专题班队列已空，下周期重新选班');
            continue;
          }
          store.del('jzEmptyAt');
          markJz([item.id], wsId);
          store.set('lastWsId', wsId);
          openWorker('https://u.ccb.com/course/#/detail/' + item.id, item, 'jz');
          return;
        }
        const item = await popQueue();
        if (!item) { log('课程队列已空，暂不补给'); continue; }
        openWorker('https://u.ccb.com/course/#/detail/' + item.id, item, 'zx');
        return;
      }
    })().catch(e => log('补给失败: ' + e.message))
        .finally(() => { schedBusy = false; });
  }

  /* ================= 14. 自学队列缓存 ================= */
  async function popQueue() {
    let q = store.get('queue', { items: [], ts: 0 });
    if (!q.items.length || Date.now() - q.ts > 10 * 60 * 1000) {
      const fresh = await fetchCourseQueue(20);
      q = { items: fresh, ts: Date.now() };
    }
    const bad = badIds();
    const locks = lockedSigs(registry(), reservations());
    let item = null;
    while (q.items.length) {
      const c = q.items.shift();
      if (!bad[c.id] && !locks.includes('id:' + c.id) && !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id)) {
        item = c; break;
      }
    }
    store.set('queue', q);
    if (item) reserve(item.id, 'zx'); // 原子预占
    return item;
  }

  /* ================= 15. 一键多开（v0.9.0：按配额比例分配两类窗口） ================= */
  let opening = false;
  let lastMultiOpenAt = store.get('lastMultiOpenAt', 0);
  async function multiOpen() {
    if (opening) return;
    const now = Date.now();
    if (now - lastMultiOpenAt < 30000) { log('30秒内已发起过多开，忽略本次点击'); return; }
    /* v0.9.2 总量闸门：池子里已有活窗口（含空闲的）就只补足到 openCount，不再无条件新开一批。
     * 旧版每次点击都开 openCount 个，间隔超过 30 秒的连点会把窗口数叠成 openCount 的倍数
     * （README 还教用户"连点几次即可开满"，正是这么叠起来的）。 */
    const alive = poolTotal(registry(), reservations());
    if (alive >= openCount) {
      log('已有 ' + alive + ' 个窗口在跑（上限 ' + openCount + '），忽略本次多开；要重开请先关掉多余窗口');
      return;
    }
    lastMultiOpenAt = now; store.set('lastMultiOpenAt', now);
    opening = true;
    const want = Math.min(openCount, openCount - alive); // 补足到目标数，不是每次都开满
    // 先在点击手势内同步开空白窗（手势过期后window.open会被拦截），再异步分配课程
    const wins = [];
    for (let i = 0; i < want; i++) {
      const w = window.open('about:blank', '_blank');
      if (w) wins.push(w);
      else break;
    }
    if (!wins.length) {
      log('弹窗被拦截：点地址栏右侧拦截图标→始终允许 u.ccb.com 弹窗');
      opening = false;
      return;
    }
    if (wins.length < want) {
      log('已开 ' + wins.length + ' 个，其余被浏览器拦截（允许本站弹窗后可一键开满）');
    }
    addIncoming(wins.length); // 同步占位：拉队列期间调度员不得再补窗
    setRunning(true);
    await fetchPlatformHours();
    if (!platform) {
      wins.forEach(w => { try { w.close(); } catch (e) {} });
      clearIncoming();
      log('学时快照读取失败（接口异常或存储被清空），中止多开。请刷新页面等面板显示学时后重试');
      opening = false;
      return;
    }
    // 按缺口比例决定这批窗口的赛道构成（修复：旧版两类都缺时全部刷自学）
    const q = computeQuotas(registry());
    if (q.zx + q.jz <= 0) {
      wins.forEach(w => { try { w.close(); } catch (e) {} });
      clearIncoming();
      log('集中培训与网络自学均已达标，无需刷课');
      opening = false;
      return;
    }
    const jzNeed = Math.min(q.jz, wins.length);
    const zxNeed = Math.min(q.zx, wins.length - jzNeed);
    log('已开 ' + wins.length + ' 个窗口，按缺口分配：集中培训 ' + jzNeed + ' 个 · 网络自学 ' + zxNeed +
        ' 个（缺口 集中' + q.gapJ.toFixed(1) + '/自学' + q.gapZ.toFixed(1) + '）');

    const bad = badIds();
    const locks = lockedSigs(registry(), reservations());
    // 两路队列并行拉取
    const zxPromise = zxNeed > 0 ? fetchCourseQueue(wins.length) : Promise.resolve([]);
    const jzPromise = jzNeed > 0 ? (async () => {
      const wsId = (onWsDetail() && wsIdFromUrl()) || await jzSourceWs();
      if (!wsId) return [];
      const wq = await getWsQueue(wsId);
      const items = wq.items.filter(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) &&
        !bad[c.id] && !locks.includes('id:' + c.id));
      markJz(items.map(x => x.id), wsId);
      store.set('lastWsId', wsId);
      store.set('autoWs', { wsId: wsId, ts: Date.now() }); // 调度员后续也从这里补
      return items;
    })() : Promise.resolve([]);

    Promise.all([zxPromise, jzPromise])
      .then(([zxItems, jzItems]) => {
        if (jzNeed > 0 && !jzItems.length) log('集中培训无可刷课程（专题班可能已全部刷完）');
        if (zxNeed > 0 && !zxItems.length) log('自学课程队列为空');
        let wi = 0;
        const assigned = [];
        const nav = (w, url) => { try { w.location.href = url; } catch (e) {} };
        // 先分集中培训，再分网络自学；集中队列不足时剩余窗口自动顺延给自学（比例漂移由调度员后续修正）
        const plan = [];
        jzItems.slice(0, jzNeed).forEach(it => plan.push({ item: it, kind: 'jz' }));
        zxItems.slice(0, wins.length - plan.length).forEach(it => plan.push({ item: it, kind: 'zx' }));
        for (const p of plan) {
          if (wi >= wins.length) break;
          if (p.kind === 'jz') {
            const wsq = store.get('wsq_' + store.get('lastWsId', ''), null); // 从班队列移除（与popWsQueue口径一致）
            if (wsq) { wsq.items = wsq.items.filter(c => c.id !== p.item.id); store.set('wsq_' + store.get('lastWsId', ''), wsq); }
          }
          reserve(p.item.id, p.kind);
          decIncoming(); // 该窗口已落地：释放一个在途名额（预占锁接手）
          nav(wins[wi], 'https://u.ccb.com/course/#/detail/' + p.item.id);
          assigned.push(p.item.title.slice(0, 12) + '(' + (p.kind === 'jz' ? '集中' : '自学') + p.item.hours + '学时)');
          wi++;
        }
        // 多余窗口直接关闭：调度员会按配额在需要时补新窗（旧版送列表页待命会白刷自学）
        for (; wi < wins.length; wi++) { try { wins[wi].close(); } catch (e) {} }
        if (assigned.length) log('分配完成：' + assigned.join('、').slice(0, 120));
        log('多开落地复核：' + poolTrace(registry(), reservations()));
        // 自学队列余量存入缓存，调度员后续直接用
        if (zxItems.length > zxNeed) {
          store.set('queue', { items: zxItems.slice(zxNeed), ts: Date.now() });
        }
      })
      .catch(e => {
        wins.forEach(w => { try { w.close(); } catch (e2) {} });
        log('课程队列获取失败: ' + e.message);
      })
      .finally(() => { opening = false; clearIncoming(); });
  }

  /* ================= 16. 弹窗与页面错误处理 ================= */
  const POPUP_SEL = '.el-dialog__wrapper, .el-message-box__wrapper, .layui-layer, [class*="dialog"], [class*="modal"], [class*="popup"]';
  const CONFIRM_TEXTS = ['确定', '继续学习', '我知道了', '知道了', '继续', '是'];
  function handlePopups() {
    for (const wrap of $all(POPUP_SEL)) {
      if (!visible(wrap)) continue;
      for (const t of CONFIRM_TEXTS) {
        const btn = $all('button, span, a', wrap).find(el =>
          visible(el) && el.children.length === 0 && text(el) === t &&
          !/取消|关闭|否/.test(text(el.parentElement || el))
        );
        if (btn) { clickEl(btn, '弹窗-' + t); return; }
      }
    }
  }
  // 页面级报错提示（el-message 错误条）：只记录不操作，便于排查
  let lastErrToastAt = 0;
  function handleErrorToasts() {
    if (Date.now() - lastErrToastAt < 30000) return;
    const t = $all('.el-message--error, .el-notification--error').find(visible);
    if (t) { lastErrToastAt = Date.now(); log('页面报错提示：' + text(t).slice(0, 60)); }
  }
  window.addEventListener('error', e => {
    if (Date.now() - lastErrToastAt < 30000) return;
    lastErrToastAt = Date.now();
    log('页面脚本异常：' + (e.message || '').slice(0, 60));
  });

  /* ================= 17. 倍速锁定 ================= */
  let lockedVideo = null;
  function lockRateOn(v) {
    if (lockedVideo === v) return;
    try {
      const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');
      Object.defineProperty(v, 'playbackRate', {
        configurable: true,
        get() { return desc.get.call(this); },
        set() { desc.set.call(this, rate); },
      });
      lockedVideo = v;
      log('已锁定视频倍速通道');
    } catch (e) {
      lockedVideo = v;
      log('倍速锁定失败（改用定时强制）: ' + e.message);
    }
    ['play', 'loadedmetadata', 'ratechange', 'seeked'].forEach(ev =>
      v.addEventListener(ev, () => { if (v.playbackRate !== rate) v.playbackRate = rate; })
    );
  }

  /* ================= 18. 播放页 + 看门狗（v0.9.0 卡死自愈） =================
   * 三级检测、逐级升级：
   * A. 无 video 元素超过 noVideoTimeoutMs → 重载页面；
   * B. video 存在但 readyState<2（数据未就绪）超过 loadTimeoutMs → 重试 play()，
   *    再超一倍 → 重载页面（后台标签卡加载的主要自愈路径）；
   * C. 播放中 currentTime 停滞：>recoverNudgeMs 重新 play()，>stallTimeoutMs 微调进度+play，
   *    >2倍 stallTimeoutMs → 重载页面；
   * D. video error 事件 → 直接重载；
   * 每门课最多重载 maxReloadsPerCourse 次，仍无效 → 进黑名单、关窗（调度员补新窗）。 */
  let completedAt = 0;
  let lastNavAt = 0;
  let lastVidSig = '';
  let verifying = false;
  const rewatch = {};
  // 看门狗状态
  let noVideoSince = 0;
  let notReadySince = 0;
  let lastCt = -1, lastCtAt = 0, stallStage = 0;

  function reloadCountFor(id) {
    const r = sstore.get('reloads', { id: null, n: 0 });
    return r.id === id ? r.n : 0;
  }
  function reloadOrAbandon(reason) {
    const id = pending ? pending.id : courseIdFromHash();
    const n = reloadCountFor(id || '?') + 1;
    sstore.set('reloads', { id: id || '?', n: n });
    if (n <= CFG.maxReloadsPerCourse) {
      log(reason + '，2秒后重载页面（第' + n + '/' + CFG.maxReloadsPerCourse + '次）');
      setTimeout(() => { try { location.reload(); } catch (e) {} }, 2000);
    } else {
      log(reason + '，重载' + CFG.maxReloadsPerCourse + '次均无效，放弃本课程（' + CFG.badCourseMs / 60000 + '分钟内不再分配）');
      markBad(id);
      const kind = pending ? pending.kind : null;
      pending = null;
      sstore.set('pending', null);
      if (window.opener) { closeSelf(id); return; } // 调度员检测到名额缺口后自动补新窗
      chainNext(kind, id);
    }
  }

  function getVideo() {
    const vs = $all('.prism-player video, video').filter(v => v.duration > 0);
    return vs[0] || $all('video')[0] || null;
  }

  function handlePlay() {
    ensurePending();
    const now = Date.now();
    const v = getVideo();

    // 看门狗A：无视频元素
    if (!v) {
      if (!noVideoSince) { noVideoSince = now; log('未找到视频元素，等待页面加载…'); }
      else if (now - noVideoSince > CFG.noVideoTimeoutMs) { noVideoSince = 0; reloadOrAbandon('播放页无视频元素'); }
      return;
    }
    noVideoSince = 0;

    const sig = (v.currentSrc || '').slice(-40) + '|' + Math.round(v.duration || 0);
    if (sig !== lastVidSig) {
      lastVidSig = sig;
      completedAt = 0;
      notReadySince = 0; lastCt = -1; stallStage = 0;
      lockRateOn(v);
      v.addEventListener('error', () => {
        log('视频error事件（code ' + (v.error && v.error.code) + '）');
        reloadOrAbandon('视频加载错误');
      });
      log('识别到视频，时长 ' + Math.round(v.duration || 0) + 's');
    }

    // 播放守护：倍速 + 静音 + 暂停恢复
    if (v.playbackRate !== rate) { v.playbackRate = rate; log('倍速设置为 ' + rate + 'x'); }
    if (CFG.mute && !v.muted) v.muted = true;
    if (v.paused && !v.ended) {
      try {
        const p = v.play();
        if (p && typeof p.then === 'function') {
          p.then(() => log('检测到暂停，已恢复播放')).catch(e => log('play()被拒: ' + e.message));
        } else if (v.paused === false) {
          log('检测到暂停，已恢复播放');
        }
      } catch (e) { log('play()异常: ' + e.message); }
    }

    // 看门狗B：数据未就绪（后台标签卡加载的典型状态）
    if (!v.ended && v.readyState < 2) {
      if (!notReadySince) notReadySince = now;
      const stuck = now - notReadySince;
      if (stuck > CFG.loadTimeoutMs) {
        if (stuck > CFG.loadTimeoutMs * 2) {
          notReadySince = 0;
          reloadOrAbandon('视频加载超时（readyState=' + v.readyState + '）');
          return;
        }
        // 第一阶段：周期性重试播放（每5秒最多记一次日志）
        if (stuck % 5000 < CFG.tickMs) log('视频未就绪 ' + Math.round(stuck / 1000) + 's，重试播放…');
        try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
    } else notReadySince = 0;

    // 看门狗C：播放中进度停滞
    if (!v.paused && !v.ended && v.readyState >= 2) {
      if (v.currentTime !== lastCt) { lastCt = v.currentTime; lastCtAt = now; stallStage = 0; }
      else if (lastCtAt) {
        const stall = now - lastCtAt;
        if (stallStage === 0 && stall > CFG.recoverNudgeMs) {
          stallStage = 1;
          log('进度停滞 ' + Math.round(stall / 1000) + 's，重新播放…');
          try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
        } else if (stallStage === 1 && stall > CFG.stallTimeoutMs) {
          stallStage = 2;
          log('停滞未恢复，微调进度重试');
          try { v.currentTime = Math.max(0, v.currentTime - 0.5); const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
        } else if (stallStage === 2 && stall > CFG.stallTimeoutMs * 2) {
          stallStage = 0; lastCt = -1;
          reloadOrAbandon('播放进度停滞');
          return;
        }
      }
    } else { lastCt = -1; lastCtAt = 0; stallStage = 0; }

    // 完成检测：三条路任一命中
    if (!completedAt) {
      const ratio = v.duration > 0 ? v.currentTime / v.duration : 0;
      const progressEl = $all('.el-progress__text').find(visible);
      const progressPct = progressEl ? parseFloat(text(progressEl)) : NaN;
      if (v.ended || ratio >= CFG.completeRatio || progressPct >= 100) {
        completedAt = Date.now();
        log('检测到看完（进度 ' + Math.round(ratio * 100) + '%），等待心跳上报…');
      }
      return;
    }

    if (Date.now() - completedAt < CFG.waitAfterCompleteMs) return;
    if (Date.now() - lastNavAt < CFG.navCooldownMs) return;

    const nextBtn = findLeafByText(['下一节', '下一课', '下一讲', '下一个']);
    if (nextBtn) {
      lastNavAt = Date.now();
      completedAt = 0;
      clickEl(nextBtn, '下一节');
      return;
    }

    // 结算前校验平台侧真实进度：倍速播放心跳可能丢尾部区间，
    // 平台没记完成的课程不能记doneIds——留在队列里稍后自动补尾，否则学时白丢
    if (verifying) return;
    const doneKind = pending ? pending.kind : null;
    const doneId = pending ? pending.id : null;
    verifying = true;
    (doneId ? fetchCourseProgress(doneId) : Promise.resolve(null))
      .then(prog => {
        if (prog !== null && prog < 99 && (rewatch[doneId] || 0) < 2) {
          rewatch[doneId] = (rewatch[doneId] || 0) + 1;
          log('平台进度仅 ' + prog + '%（倍速丢心跳），不记完成，稍后自动补尾（第' + rewatch[doneId] + '次）');
          stats.courses += 1;
          sstore.set('stats', stats);
          pending = null;
          sstore.set('pending', null);
        } else {
          if (prog !== null && prog < 99) log('平台进度仍 ' + prog + '%，已补尾2次，按完成处理');
          commitCourse();
        }
        lastNavAt = Date.now();
        completedAt = 0;
        if (CFG.closeOnComplete && window.opener) {
          log('本窗口任务完成，自动关闭');
          setTimeout(closeSelf, 1500);
          return;
        }
        if (doneKind === 'jz') { chainNext(doneKind, doneId); return; }
        log('返回课程列表…');
        location.hash = '#/list/1';
      })
      .catch(() => {
        commitCourse();
        lastNavAt = Date.now();
        completedAt = 0;
        if (doneKind === 'jz') { chainNext(doneKind, doneId); return; }
        location.hash = '#/list/1';
      })
      .finally(() => { verifying = false; });
  }

  function commitCourse() {
    if (pending) {
      stats.courses += 1;
      const h = pending.hours || 0;
      if (pending.kind === 'jz') stats.jHours += h; else stats.zHours += h;
      if (pending.id && !doneIds.includes(pending.id)) doneIds.push(pending.id);
      if (pending.sig && !doneSigs.includes(pending.sig)) doneSigs.push(pending.sig);
      if (doneIds.length > 500) doneIds = doneIds.slice(-500);
      if (doneSigs.length > 500) doneSigs = doneSigs.slice(-500);
      log('完成课程，学时 +' + h + (pending.kind === 'jz' ? '（集中培训）' : '') +
          '（本标签 ' + stats.courses + ' 门 / 自学' + stats.zHours + ' 集中' + stats.jHours + '）');
      pending = null;
      sstore.set('stats', stats);
      sstore.set('pending', null);
      store.set('doneIds', doneIds);
      store.set('doneSigs', doneSigs);
    } else {
      stats.courses += 1;
      sstore.set('stats', stats);
      log('完成课程（无学时信息，本标签 ' + stats.courses + ' 门）');
    }
    const tabs = heartbeat2();
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    if (CFG.autoStopOnTarget && estZixueTotal(tabs) >= tZ && estJizhongTotal(tabs) >= tJ) {
      log('两类学时均达标（自学 ' + tZ + ' / 集中 ' + tJ + '），全局停止');
      setRunning(false);
    }
  }
  // commitCourse 内需要先写心跳再读注册表（自身学时即时入账）
  function heartbeat2() { heartbeat(); return registry(); }

  // 平台侧早已100%的课程：只补记完成记录（防重复分配），不加学时
  function markDoneOnly() {
    if (!pending) return;
    if (pending.id && !doneIds.includes(pending.id)) doneIds.push(pending.id);
    if (pending.sig && !doneSigs.includes(pending.sig)) doneSigs.push(pending.sig);
    store.set('doneIds', doneIds);
    store.set('doneSigs', doneSigs);
    pending = null;
    sstore.set('pending', null);
  }

  /* ================= 19. 详情页 ================= */
  let detailSince = 0;
  let lastDetailId = null;

  function handleDetail() {
    if (Date.now() - lastNavAt < CFG.navCooldownMs) return;
    ensurePending();

    const curId = courseIdFromHash();
    if (curId !== lastDetailId) { lastDetailId = curId; detailSince = Date.now(); }

    // 总进度已100%：平台侧早已学完，只记完成不加学时，然后换下一门
    const label = findLeafByText(['总进度：', '总进度:']);
    if (label && label.parentElement) {
      const m = text(label.parentElement).match(/(\d+)\s*%/);
      if (m && parseInt(m[1], 10) >= 100) {
        log('总进度已100%（平台侧早已学完），标记跳过');
        const doneKind = pending ? pending.kind : null;
        markDoneOnly();
        lastNavAt = Date.now();
        if (window.opener || doneKind === 'jz') { chainNext(doneKind, curId); return; }
        location.hash = '#/list/1';
        return;
      }
    }

    const enter = findLeafByText(['继续学习']) || findLeafByText(['我要学习']);
    if (enter) {
      lastNavAt = Date.now();
      clickEl(enter, '进入学习');
      return;
    }

    // 兜底：详情页15秒还没找到进入按钮，标记跳过并换课，防止卡死循环
    if (Date.now() - detailSince > 15000) {
      log('详情页无可进入按钮（可能已学完或是课程包），标记跳过');
      const skipKind = pending ? pending.kind : null;
      if (pending && pending.sig && !doneSigs.includes(pending.sig)) {
        doneSigs.push(pending.sig);
        store.set('doneSigs', doneSigs);
      }
      pending = null;
      sstore.set('pending', null);
      lastNavAt = Date.now();
      if (window.opener || skipKind === 'jz') { chainNext(skipKind, curId); return; }
      location.hash = '#/list/1';
    }
  }

  /* ================= 20. 链式换课（v0.9.0：配额感知） =================
   * forceKind：结算/跳过后 pending 已清空，调用方把刚结掉的课程kind传进来；
   * fromId：刚结掉的课程id——多班并行时靠 wsMap 找回"这门课属于哪个班"。
   * 配额感知：脚本窗口续课前重算配额，本类名额已降为0或本类窗口超编 → 收工关窗，
   * 调度员会按最新缺口比例补另一类窗口（池子构成随缺口漂移的闭环）。 */
  function chainNext(forceKind, fromId) {
    const kind = forceKind || (pending && pending.kind);
    if (platform && kind) {
      const tabs = registry(), rsv = reservations();
      const q = computeQuotas(tabs);
      if (window.opener) {
        const others = countKind(tabs, rsv, kind); // pending已清，本窗口不在计数内
        if (q[kind] <= 0 || others >= q[kind]) {
          log((kind === 'jz' ? '集中培训' : '自学') + '名额调整为 ' + q[kind] +
              '（当前 ' + others + ' 个），本窗口收工');
          closeSelf();
          return;
        }
      } else {
        // 手动窗口不能脚本关闭，用达标闸门兜底
        if (kind !== 'jz' && estZixueTotal(tabs) >= ((platform && platform.tZixue) || CFG.targetHours)) {
          log('自学已达标，本窗口停止续课'); return;
        }
        if (kind === 'jz' && estJizhongTotal(tabs) >= ((platform && platform.tJizhong) || CFG.targetJizhong)) {
          log('集中培训已达标，本窗口停止续课'); return;
        }
      }
    }
    const jzId = kind === 'jz'
      ? ((fromId && store.get('wsMap', {})[fromId]) || store.get('lastWsId', null))
      : null;
    const pop = jzId ? popWsQueue(jzId) : popQueue();
    pop.then(item => {
      lastNavAt = Date.now();
      if (item) {
        pending = { id: item.id, hours: item.hours, sig: 'id:' + item.id, ts: Date.now(), kind: jzId ? 'jz' : 'zx' };
        sstore.set('pending', pending);
        // 预占转正式：保留 taken 锁覆盖"换课导航→新页面上报心跳"的空档（配合 countKind 去重）
        store.set('rsv_' + item.id, { kind: jzId ? 'jz' : 'zx', ts: Date.now(), taken: true });
        log('换一门：' + item.title.slice(0, 15) + '（' + item.hours + ' 学时）');
        location.hash = '#/detail/' + item.id;
      } else {
        if (jzId) { log('本班课程已刷完，交给调度员换班补窗，本窗口关闭'); closeSelf(); return; }
        log('队列已空，回列表页自选');
        location.hash = '#/list/1';
      }
    }).catch(() => { if (jzId) { closeSelf(); return; } location.hash = '#/list/1'; });
  }

  /* ================= 21. 列表页 ================= */
  let listWaitSince = 0;
  let lastListHash = '';
  let idleUntil = 0;

  function goIdle(why) {
    lastIdleWhy = why;   // v0.9.3：闲置原因可见化（进心跳/诊断/面板，不再只埋在日志里）
    if (reapIdleSelf(why)) return;   // v0.9.2：池子已超编，空闲窗口直接收工，不再无限待机
    idleUntil = Date.now() + CFG.idleRetryMs;
    listWaitSince = 0;
    log(why + '，待机 ' + CFG.idleRetryMs / 1000 + ' 秒后重试');
  }

  function handleList() {
    if (Date.now() - lastNavAt < CFG.navCooldownMs) return;
    if (location.hash !== lastListHash) { lastListHash = location.hash; listWaitSince = 0; }

    // 自学配额闸门：自学名额为0的窗口在课程中心列表页直接待机
    if (platform) {
      const q = computeQuotas(registry());
      if (q.zx <= 0) { goIdle('自学名额为0（达标或配额全给集中培训）'); return; }
    }

    const scores = $all('.studyScore');
    if (scores.length === 0) {
      if (!listWaitSince) { listWaitSince = Date.now(); log('课程列表未渲染，等待加载…'); }
      if (Date.now() - listWaitSince > CFG.listLoadTimeoutMs) goIdle('列表加载超时');
      return;
    }
    listWaitSince = 0;

    const bad = badIds();
    const locks = lockedSigs(registry(), reservations());
    const candidates = [];
    for (const score of scores) {
      let card = score, hop = 0;
      while (card.parentElement && hop < 8 &&
             card.parentElement.querySelectorAll('.studyScore').length === 1) {
        card = card.parentElement; hop++;
      }
      const cardText = text(card);
      if (/已完成|100%/.test(cardText)) continue;
      const id = cardCourseId(score);
      if (!id) continue;
      const sig = 'id:' + id;
      if (doneIds.includes(id)) continue;
      if (doneSigs.includes(sig)) continue;
      if (bad[id]) continue;
      if (locks.includes(sig)) continue;
      candidates.push({ sig, id, hours: parseFloat(text(score)) || 0 });
    }

    if (candidates.length === 0) {
      const nextBtn = findLeafByText(['下一页'], 'span.pagetext, span, a, button') ||
                      $all('.el-pagination .btn-next').find(el => visible(el) && !el.disabled);
      if (nextBtn) {
        lastNavAt = Date.now();
        clickEl(nextBtn, '翻页');
        return;
      }
      goIdle('没有可选课程（' + scores.length + ' 张卡片均已学完或被锁定）');
      return;
    }

    candidates.sort((a, b) => shash(a.sig + tabId) - shash(b.sig + tabId));
    const pick = candidates[0];

    pending = { id: pick.id, hours: pick.hours, sig: pick.sig, ts: Date.now(), kind: 'zx' };
    sstore.set('pending', pending);
    heartbeat(); // 立刻上锁
    lastNavAt = Date.now();
    log('选中课程（' + pick.hours + ' 学时，候选 ' + candidates.length + '/' + scores.length + '），本页直达详情');
    location.hash = '#/detail/' + pick.id;
  }

  /* ---- v0.9.3 搁浅救援 ----
   * tick 的页面路由只覆盖 /play/、/detail/、/list、/workshop、/portal/。
   * 窗口一旦被 SPA 弹到别的地方（错误路由如 /hf/#/401、详情页课程失效后的停留页等），
   * 没有任何分支命中 → 不选课、不导航、不关闭，永远搁浅（20:25 诊断：6 个工位全这么死掉的，
   * 调度员又被"池子已满"挡住不补窗 → 满池空转，系统死寂）。
   * 连续搁浅超过 rescueAfterMs → 导航回课程中心列表页，让 handleList 接手。
   * 控制页（/portal/、/workshop/）不救——那是调度员席位和用户操作区。 */
  function gotoList() {
    lastNavAt = Date.now();
    if (location.pathname.includes('/course/')) location.hash = '#/list/1';
    else location.href = 'https://u.ccb.com/course/#/list/1';
  }
  function rescueStray() {
    if (pending || !running) return;
    if (location.pathname.includes('/portal/')) return;
    if (location.pathname.includes('/workshop/')) return;
    const h = location.hash;
    if (h.includes('/play/') || h.includes('/detail/') || h.includes('/list')) return; // 任务页有各自处理器
    if (Date.now() - bornAt < CFG.rescueAfterMs) return;        // 刚加载，可能还在跳转中
    if (Date.now() - lastRescueAt < CFG.rescueAfterMs) return;  // 救援冷却，防循环
    lastRescueAt = Date.now();
    lastIdleWhy = '页面搁浅（' + (location.pathname + h).slice(0, 40) + '），导航回列表页';
    log(lastIdleWhy);
    gotoList();
  }

  /* ================= 22. 悬浮面板（Shadow DOM） ================= */
  const PANEL_CSS = `
    .box { position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
      background: rgba(20, 20, 30, 0.94); color: #dfe6ee;
      font: 12px/1.6 Menlo, Consolas, monospace;
      padding: 10px 12px; border-radius: 8px; min-width: 280px;
      box-shadow: 0 2px 12px rgba(0,0,0,.5); }
    .title { font-weight: bold; margin-bottom: 4px; color: #ffffff; }
    .row { margin: 1px 0; }
    .lbl { color: #8fa3b8; }
    .val { color: #dfe6ee; }
    .ok { color: #7ee787; }
    .warn { color: #ffa657; }
    .lack { color: #6cb6ff; }
    .log { margin-top: 4px; color: #9fb3c8; white-space: pre-wrap;
      max-height: 90px; overflow: hidden; }
    button { background: #2d3748; color: #e2e8f0; border: 1px solid #4a5568;
      border-radius: 4px; cursor: pointer; font: 12px Menlo, Consolas, monospace; }
    button:hover { background: #3c4a5e; }
    .ratebtn { width: 24px; }
    .toggle { margin-top: 6px; width: 100%; padding: 4px; }
    .openbtn { margin-top: 4px; width: 100%; padding: 4px; background: #1d4ed8; border-color: #2563eb; color: #fff; }
    .openbtn:hover { background: #2563eb; }
    .diagbtn { margin-top: 4px; width: 100%; padding: 4px; background: #374151; border-color: #4b5563; color: #cbd5e1; }
    .diagbtn:hover { background: #475569; }
    .oc { background: #2d3748; color: #e2e8f0; border: 1px solid #4a5568;
      border-radius: 4px; width: 46px; text-align: center; font: 12px Menlo, Consolas, monospace; }
  `;
  const HOST_CSS = `#web-helper-panel { display: block !important; position: static !important;
    width: 0 !important; height: 0 !important; overflow: visible !important; }`;

  function injectCSS(css, target) {
    try {
      const s = new CSSStyleSheet();
      s.replaceSync(css);
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, s];
      return 'adoptedStyleSheets';
    } catch (e) {
      try {
        const st = document.createElement('style');
        st.textContent = css;
        (target === document ? document.head : target).appendChild(st);
        return 'style-tag';
      } catch (e2) { return 'failed'; }
    }
  }

  /* ================= 22.5 诊断报告（真实环境排障用） =================
   * 面板"导出诊断报告"按钮：把版本、窗口池快照、配额、看门狗状态、学时、最近日志
   * 打包成 JSON，同时下载文件 + 复制到剪贴板 + 打印到控制台。
   * 出现"窗口数不对/某类不刷/卡加载"时，跑 5 分钟后导出一份发我即可定位。 */
  function buildDiag() {
    const tabs = registry(), rsv = reservations();
    const v = getVideo();
    const q = computeQuotas(tabs);
    const lease = store.get('sched', null);
    return {
      version: VERSION,
      exportedAt: new Date().toISOString(),
      url: location.href,
      tabId: tabId,
      bootId: bootId,
      isTop: window === window.top,
      cfg: {
        openCount: openCount, rate: rate, running: running,
        targetHours: CFG.targetHours, targetJizhong: CFG.targetJizhong,
        maxRunMinutes: CFG.maxRunMinutes, autoReplenish: CFG.autoReplenish,
      },
      flags: {
        authDead: store.get('authDead', 0),
        idleUntil: idleUntil || 0,
        completedAt: completedAt || 0,
        listWaitSince: listWaitSince || 0,
        runStartedAt: store.get('runStartedAt', 0),
      },
      // 关键：伪装生效后 hidden 应为 false、visibilityState 应为 'visible'（后台标签也一样）
      visibility: {
        documentHidden: document.hidden,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
      },
      page: {
        hasVideoEl: !!v,
        courseId: courseIdFromHash(),
        isWsDetail: onWsDetail(),
      },
      video: v ? {
        currentTime: Math.round(v.currentTime * 100) / 100,
        duration: Math.round(v.duration * 100) / 100,
        paused: v.paused,
        readyState: v.readyState,
        networkState: v.networkState,
        playbackRate: v.playbackRate,
        muted: v.muted,
        volume: v.volume,
        error: v.error ? (v.error.code + ':' + v.error.message) : null,
        src: (v.currentSrc || v.src || '').slice(0, 120),
      } : null,
      watchdog: {
        noVideoSince: noVideoSince || 0,
        notReadySince: notReadySince || 0,
        stallStage: stallStage || 0,
        lastCt: lastCt,
        lastCtAt: lastCtAt || 0,
        reloads: sstore.get('reloads', null),
      },
      platform: platform,
      quotas: q,
      counts: {
        tabsAlive: Object.keys(tabs).length,
        idle: idleTabCount(tabs),
        jz: countKind(tabs, rsv, 'jz'),
        zx: countKind(tabs, rsv, 'zx'),
        incoming: incomingCount(),
        poolTotal: poolTotal(tabs, rsv),
        openCount: openCount,
      },
      reservations: rsv,
      badIds: badIds(),
      done: { ids: (doneIds || []).length, sigs: (doneSigs || []).length },
      // v0.9.3：每个标签的页面与闲置原因——"窗口在干嘛、为什么闲着"一眼可见，
      // 不用再靠猜（20:25 报告 6 个工位全闲，缺的就是这几个字段）
      tabs: Object.keys(tabs).map(k => ({
        tab: k, kind: tabs[k].kind || null, sig: tabs[k].sig || null,
        role: tabs[k].role || 'worker',
        url: tabs[k].url || null, idleWhy: tabs[k].idleWhy || null,
        idleForMs: tabs[k].idleSince ? Date.now() - tabs[k].idleSince : null,
        zHours: tabs[k].zHours || 0, jHours: tabs[k].jHours || 0,
        courses: tabs[k].courses || 0, ageMs: Date.now() - (tabs[k].ts || 0),
      })),
      // v0.9.3：两类课程队列余量（缓存口径）与集中队列空标记
      queues: (() => {
        const zxq = store.get('queue', { items: [] });
        const lastWsId = store.get('lastWsId', '');
        const wsq = lastWsId ? store.get('wsq_' + lastWsId, null) : null;
        return {
          zxCached: (zxq.items || []).length,
          wsId: lastWsId || null,
          wsName: wsq && wsq.name ? wsq.name : null,
          wsCached: wsq && wsq.items ? wsq.items.length : null,
          jzEmptySince: store.get('jzEmptyAt', 0) || null,
        };
      })(),
      // v0.9.3：停机结论——脚本自己判断"现在停着是因为什么"，排障不用猜
      stall: (() => {
        if (store.get('authDead', 0)) return '登录失效（重新登录后自动恢复）';
        if (!running) return '已暂停（点面板"开始"）';
        if (countKind(tabs, rsv, 'jz') + countKind(tabs, rsv, 'zx') > 0) return null; // 有窗在刷，正常
        if (q.jz + q.zx <= 0) return '两类学时均已达标';
        if (poolTotal(tabs, rsv) >= openCount && idleTabCount(tabs) > 0) {
          return '满池空转：工位被闲置窗口占满且无窗在刷（翻新/搁浅救援会自愈）';
        }
        return '补给中（队列拉取或选课失败重试）';
      })(),
      sched: {
        holder: lease ? lease.tabId : null,
        leaseAgeMs: lease ? Date.now() - lease.ts : null,
        iAmHolder: !!lease && lease.tabId === tabId,
        canScheduleHere: canScheduleHere(),
      },
      logs: logs.slice(),
    };
  }
  // 供控制台手动调用：window.__phDiag()
  try { window.__phDiag = buildDiag; } catch (e) {}

  function copyText(s) {
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) { return false; }
  }
  function exportDiag(withDownload) {
    let text;
    try {
      text = JSON.stringify(buildDiag(), null, 2);
    } catch (e) {
      log('诊断导出失败：' + e.message);
      return;
    }
    console.log('[播放助手] 诊断报告:\n' + text);
    log('诊断报告已导出（控制台/剪贴板' + (withDownload ? '/下载文件' : '') + '）');
    let copied = copyText(text);
    if (!copied && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(() => {}, () => {});
      copied = true;
    }
    if (withDownload) {
      try {
        const a = document.createElement('a');
        a.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(text);
        a.download = 'ph-diag-' + tabId + '-' + Date.now() + '.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } catch (e) {}
    }
    if (!copied) log('剪贴板复制失败，请从控制台复制');
  }

  let panelEls = null;
  function buildPanel() {
    const host = document.createElement('div');
    host.id = 'web-helper-panel';
    (document.body || document.documentElement).appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    const cssMode = injectCSS(PANEL_CSS, shadow);
    injectCSS(HOST_CSS, document);

    const box = document.createElement('div');
    box.className = 'box';
    box.innerHTML =
      '<div class="title">网页播放助手 v' + VERSION + ' <span data-p="state"></span></div>' +
      '<div class="row"><span class="lbl">标签: </span><span class="val" data-p="tab"></span></div>' +
      '<div class="row"><span class="lbl">页面: </span><span class="val" data-p="page">-</span></div>' +
      '<div class="row"><span class="lbl">视频: </span><span class="val" data-p="video">-</span></div>' +
      '<div class="row"><span class="lbl">倍速: </span><span class="val">目标<span data-p="rate"></span>x / 实际<span data-p="actualRate">-</span>x</span> ' +
        '<button class="ratebtn" data-a="rate-">−</button>' +
        '<button class="ratebtn" data-a="rate+">＋</button></div>' +
      '<div class="row"><span class="lbl">本标签完成: </span><span class="val" data-p="stats"></span></div>' +
      '<div class="row"><span class="lbl">集中培训: </span><span class="val" data-p="jz"></span></div>' +
      '<div class="row"><span class="lbl">网络自学: </span><span class="val" data-p="zx"></span></div>' +
      '<div class="row"><span class="lbl">还差: </span><span class="lack" data-p="lack"></span></div>' +
      '<div class="row"><span class="lbl">窗口配额: </span><span class="val" data-p="quota"></span></div>' +
      '<div class="row"><span class="lbl">闲置/队列: </span><span class="val" data-p="idlewhy"></span></div>' +
      '<div class="row"><span class="lbl">窗口数: </span><input class="oc" data-p="oc" type="number" min="1" max="10" step="1"> <span class="lbl">（1~10，全局同步）</span></div>' +
      '<div class="log" data-p="log"></div>' +
      '<button class="toggle" data-a="toggle"></button>' +
      '<button class="openbtn" data-a="open"></button>' +
      '<button class="diagbtn" data-a="diag">导出诊断报告（排障用）</button>';
    shadow.appendChild(box);

    panelEls = {
      host, box,
      state: box.querySelector('[data-p=state]'),
      tab: box.querySelector('[data-p=tab]'),
      page: box.querySelector('[data-p=page]'),
      video: box.querySelector('[data-p=video]'),
      rate: box.querySelector('[data-p=rate]'),
      actualRate: box.querySelector('[data-p=actualRate]'),
      stats: box.querySelector('[data-p=stats]'),
      jz: box.querySelector('[data-p=jz]'),
      zx: box.querySelector('[data-p=zx]'),
      lack: box.querySelector('[data-p=lack]'),
      quota: box.querySelector('[data-p=quota]'),
      idlewhy: box.querySelector('[data-p=idlewhy]'),
      log: box.querySelector('[data-p=log]'),
      toggle: box.querySelector('[data-a=toggle]'),
      openbtn: box.querySelector('[data-a=open]'),
      oc: box.querySelector('[data-p=oc]'),
    };
    box.addEventListener('click', e => {
      const a = e.target.dataset && e.target.dataset.a;
      if (a === 'toggle') setRunning(!running);
      if (a === 'rate-') setRate(rate - 0.5);
      if (a === 'rate+') setRate(rate + 0.5);
      if (a === 'open') multiOpen();
      if (a === 'diag') exportDiag(true);
    });
    panelEls.oc.addEventListener('change', e => {
      let n = Math.round(parseInt(e.target.value, 10));
      if (isNaN(n)) n = openCount;
      n = Math.min(10, Math.max(1, n));
      openCount = n;
      store.set('openCount', n);
      e.target.value = n;
      log('窗口数设为 ' + n + '（全局同步）');
      renderPanel();
    });
    log('面板已挂载（CSS模式: ' + cssMode + '）');

    setTimeout(() => {
      const cs = getComputedStyle(box);
      const r = box.getBoundingClientRect();
      log('面板自检: position=' + cs.position +
          ', 尺寸=' + Math.round(r.width) + 'x' + Math.round(r.height) +
          (cs.position !== 'fixed' || r.width < 50 ? ' ←异常，请反馈' : '，正常'));
    }, 2000);
  }

  function renderPanel() {
    if (!panelEls) return;
    const hash = location.hash;
    const page = hash.includes('/play/') ? '播放页' :
                 hash.includes('/detail/') && location.pathname.includes('/workshop/') ? '专题班' :
                 hash.includes('/detail/') ? '详情页' :
                 hash.includes('/list') ? '列表页' :
                 location.pathname.includes('/portal/') ? '门户首页' : '其他';
    const v = getVideo();
    const tabs = registry(), rsv = reservations();
    const total = totalStats(tabs);
    const q = computeQuotas(tabs);
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const authDead = store.get('authDead', 0);
    // v0.9.3：识别"满池空转"——running 但一个窗都没在刷、工位还全被占着
    const playing = countKind(tabs, rsv, 'jz') + countKind(tabs, rsv, 'zx');
    panelEls.state.textContent = authDead ? '🔒 登录失效' :
      !running ? '⏸ 已暂停' :
      playing === 0 && poolTotal(tabs, rsv) >= openCount ? '💤 满池空转（无窗在刷）' :
      (Date.now() < idleUntil ? '💤 待机' : '▶ 运行中');
    panelEls.state.className = running && !authDead ? 'ok' : 'warn';
    panelEls.tab.textContent = tabId + ' · 并行 ' + total.count + ' 个标签';
    panelEls.page.textContent = page;
    let vText = '无视频';
    if (v) {
      vText = v.duration > 0
        ? Math.round(v.currentTime) + 's / ' + Math.round(v.duration) + 's (' +
          Math.round(v.currentTime / v.duration * 100) + '%)' + (v.paused ? ' 已暂停' : ' 播放中')
        : '加载中';
      // 看门狗状态可视化
      if (notReadySince) vText += ' · 未就绪' + Math.round((Date.now() - notReadySince) / 1000) + 's';
      else if (stallStage > 0 && lastCtAt) vText += ' · 停滞' + Math.round((Date.now() - lastCtAt) / 1000) + 's';
    } else if (noVideoSince) {
      vText = '等待视频元素 ' + Math.round((Date.now() - noVideoSince) / 1000) + 's';
    }
    panelEls.video.textContent = vText;
    panelEls.rate.textContent = rate;
    panelEls.actualRate.textContent = v ? v.playbackRate : '-';
    panelEls.stats.textContent = stats.courses + ' 门 · 自学' + stats.zHours + '/集中' + stats.jHours +
      ' · 全部标签 ' + total.courses + ' 门（自学' + total.zHours + '/集中' + total.jHours + '）';
    const fmt = (cur, tgt) => Math.round(cur * 100) / 100 + ' / ' + tgt;
    panelEls.jz.textContent = platform && platform.jizhong !== undefined
      ? fmt(platform.jizhong, tJ) : '读取中…';
    const zxEst = estZixueTotal(tabs);
    const snapAge = platform ? Math.round((Date.now() - platform.updatedAt) / 1000) + '秒前' : '无数据';
    panelEls.zx.textContent = fmt(zxEst, tZ) + ' · ' + snapAge;
    panelEls.lack.textContent = platform
      ? '集中 ' + Math.max(0, tJ - estJizhongTotal(tabs)).toFixed(2) + ' · 自学 ' + Math.max(0, tZ - zxEst).toFixed(2)
      : '（登录后自动读取）';
    panelEls.quota.textContent = platform
      ? '集中 ' + countKind(tabs, rsv, 'jz') + '/' + q.jz + ' · 自学 ' + countKind(tabs, rsv, 'zx') + '/' + q.zx +
        '（在刷+预占 / 配额）'
      : '读取中…';
    // v0.9.3：闲置原因 + 队列余量可见化（"脚本没反应了"类问题的第一现场）
    if (pending) {
      panelEls.idlewhy.textContent = '本窗口在刷课';
    } else {
      const parts = [];
      if (lastIdleWhy) parts.push(lastIdleWhy);
      parts.push('自学队列剩' + (store.get('queue', { items: [] }).items || []).length);
      const jzEmptyAt = store.get('jzEmptyAt', 0);
      if (jzEmptyAt && Date.now() - jzEmptyAt < 3600000) parts.push('集中队列空（需报名新专题班）');
      panelEls.idlewhy.textContent = parts.join(' · ');
    }
    panelEls.log.textContent = logs.slice(-3).join('\n');
    panelEls.toggle.textContent = running ? '暂停（全局）' : '开始（全局）';
    panelEls.openbtn.textContent = onWsDetail()
      ? '一键多开本班（' + openCount + '个窗口）'
      : '一键多开刷课（' + openCount + '个窗口，按缺口比例分配）';
    if (!panelEls.oc.matches(':focus')) panelEls.oc.value = openCount;
  }

  function setRunning(val) {
    running = val;
    store.set('running', val);
    if (val && !store.get('runStartedAt', 0)) store.set('runStartedAt', Date.now()); // 总时长上限计时起点
    completedAt = 0;
    listWaitSince = 0;
    idleUntil = 0;
    log(val ? '开始运行（全局开关，所有标签页生效）' : '已暂停（全局）');
    renderPanel();
  }
  function setRate(val) {
    rate = Math.min(CFG.maxRate, Math.max(CFG.minRate, Math.round(val * 2) / 2));
    store.set('rate', rate);
    lockedVideo = null;
    log('倍速调整为 ' + rate + 'x（全局）');
    renderPanel();
  }

  /* ================= 23. 主循环 ================= */
  let errCount = 0;
  let lastTickAt = Date.now();
  function tick() {
    const now = Date.now();
    // 冻结检测：系统节能可能把整个标签冻住，恢复时记日志（便于排查"窗口失效"）
    if (now - lastTickAt > 20000) log('标签疑似被系统冻结 ' + Math.round((now - lastTickAt) / 1000) + 's，已恢复');
    lastTickAt = now;

    // 同步全局开关和倍速（其他标签页改动后，本标签1秒内生效）
    const r = store.get('running', false);
    if (r !== running) {
      running = r;
      completedAt = 0; listWaitSince = 0; idleUntil = 0;
      log(r ? '收到全局开始' : '收到全局暂停');
    }
    const rt = store.get('rate', 2);
    if (rt !== rate) { rate = rt; lockedVideo = null; log('倍速同步为 ' + rate + 'x'); }
    const oc = store.get('openCount', CFG.openCount);
    if (oc !== openCount) { openCount = oc; }

    // 登录失效：全局暂停，面板提示（重新登录后学时接口会通，authDead 自动解除）
    if (store.get('authDead', 0) && running) {
      setRunning(false);
      log('登录已失效，全局暂停。请重新登录后再点开始');
    }
    // 总时长上限
    if (CFG.maxRunMinutes > 0 && running) {
      const started = store.get('runStartedAt', 0);
      if (started && now - started > CFG.maxRunMinutes * 60000) {
        log('已达全局运行时长上限（' + CFG.maxRunMinutes + ' 分钟），自动停止');
        setRunning(false);
      }
    }

    // 残留选课锁清理：不在课程页却挂着pending超过60秒 → 清除
    if (pending && !/detail|play/.test(location.hash) && now - (pending.ts || 0) > 60000) {
      log('清理残留选课锁（' + (pending.sig || '') + '）');
      pending = null; sstore.set('pending', null);
    }
    renderPanel();
    /* v0.9.3 心跳降频 + 超编自收割 + 满池闲置翻新：
     * 有课在刷的标签每秒上报（配额计数要准）；空闲标签降到 idleBeatMs。
     * 旧版所有标签都每秒写一次 localStorage——148 个空闲标签就是 148 次/秒的
     * 同源存储写入竞争，这是"多窗口并行时整机卡顿"的直接原因之一。
     * 自收割/翻新每 idleBeatMs 检查一次：脚本开的空闲窗口发现池子超编、
     * 或满池闲置超过 idleRecycleMs，就关掉自己把名额还给调度员。 */
    if (pending) idleSince = 0;                        // v0.9.3：连续无课计时
    else if (!idleSince) idleSince = now;
    const beatDue = !!pending || (now - lastBeatAt >= CFG.idleBeatMs);
    if (beatDue) { heartbeat(); lastBeatAt = now; }
    if (!pending && now - lastReapAt >= CFG.idleBeatMs) {
      lastReapAt = now;
      reapIdleSelf('周期检查');
    }
    if (now - lastApiPoll > CFG.hoursPollMs) {
      lastApiPoll = now;
      fetchPlatformHours();
    }
    if (!running) return;
    try {
      handlePopups();
      handleErrorToasts();
      ensurePool(); // 窗口池调度（待机中也参与，帮助脱困）
      rescueStray(); // v0.9.3：搁浅在非任务页的窗口导航回列表页（满池空转的死锁出口）
      if (now < idleUntil) return;
      if (location.pathname.includes('/portal/')) readPlatformHoursFromDom();
      const path = location.pathname + location.hash;
      if (path.includes('/workshop/')) {
        handleWorkshop().catch(e => log('专题班异常: ' + e.message));
      } else if (location.hash.includes('/play/')) {
        handlePlay();
      } else if (location.hash.includes('/detail/')) {
        handleDetail();
      } else if (location.hash.includes('/list')) {
        handleList();
      }
      errCount = 0;
    } catch (e) {
      errCount++;
      log('异常(' + errCount + '): ' + e.message);
      if (errCount >= CFG.maxErrors) {
        goIdle('连续异常过多（其他标签不受影响）');
        errCount = 0;
      }
    }
  }

  /* ================= 24. 节拍驱动 ================= */
  // 优先 Web Worker：后台静音标签的 setInterval 会被Chrome节流成1分钟一次，
  // Worker定时器不受此限制。CSP拦截时降级。
  let driver = 'setInterval(降级)';
  try {
    const w = new Worker(URL.createObjectURL(new Blob(
      ['setInterval(function(){postMessage(1)},' + CFG.tickMs + ')'],
      { type: 'text/javascript' }
    )));
    w.onmessage = () => tick();
    driver = 'Web Worker(防节流)';
  } catch (e) {
    setInterval(tick, CFG.tickMs);
  }

  // 面板重建检查（页面JS可能清掉面板）
  setInterval(() => { if (!document.getElementById('web-helper-panel')) buildPanel(); }, 1000);

  if (document.body) buildPanel();
  else window.addEventListener('DOMContentLoaded', buildPanel);
  log('脚本已加载 v' + VERSION + ' @ ' + location.href);
  log('节拍驱动: ' + driver);
  fetchPlatformHours(); // 启动即读一次学时
})();