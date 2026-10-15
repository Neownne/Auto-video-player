// ==UserScript==
// @name         网页播放助手
// @namespace    local-web-helper
// @version      0.8.0
// @description  网页视频播放辅助：自动播放、倍速控制、多窗口管理、进度跟踪。
// @author       local
// @match        *://*.u.ccb.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 页面可见性伪装（后台标签播放的关键） ================= */
  // 播放器/页面JS靠 Page Visibility API 判断标签可见性：后台标签里播放器推迟初始化，
  // 视频永远卡在加载态（必须手动点亮才开始）。这里把 API 骗成"永远可见"：
  // 重写 hidden/visibilityState 的 getter，并拦掉 visibilitychange 事件的传播。
  // 注意两个世界都要写：window（脚本沙箱）+ unsafeWindow（页面主世界，TM隔离世界时改动不可见）；
  // 播放器在 media-w.u.ccb.com 的 iframe 里，@match 已覆盖——iframe 中只伪装、不跑主逻辑。
  // 播放仍是真实播放（视频真在走、平台心跳真在报），只是不让页面"知道"自己在后台。
  (function spoofVisibility(win) {
    try {
      const d = win.document;
      Object.defineProperty(d, 'hidden', { get: () => false, configurable: true });
      Object.defineProperty(d, 'visibilityState', { get: () => 'visible', configurable: true });
      Object.defineProperty(d, 'webkitHidden', { get: () => false, configurable: true });
      d.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
    } catch (e) { /* 某个世界伪装失败不致命 */ }
  })(window);
  try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow !== window) {
    (function spoofVisibility2(win) {
      try {
        const d = win.document;
        Object.defineProperty(d, 'hidden', { get: () => false, configurable: true });
        Object.defineProperty(d, 'visibilityState', { get: () => 'visible', configurable: true });
        Object.defineProperty(d, 'webkitHidden', { get: () => false, configurable: true });
        d.addEventListener('visibilitychange', e => e.stopImmediatePropagation(), true);
      } catch (e) {}
    })(unsafeWindow);
  } } catch (e) {}
  if (window !== window.top) return; // iframe（播放器）里只做可见性伪装，主逻辑只在顶层跑

  /* ================= 配置（按需修改） ================= */
  const CFG = {
    tickMs: 1000,               // 主循环节拍
    minRate: 1,                 // 倍速下限
    maxRate: 2,                 // 倍速上限=平台官方上限（再高心跳丢失严重，3x实测单课只记~90%）
    mute: true,                 // 静音播放：避免浏览器自动播放限制，也不打扰你
    completeRatio: 0.995,       // currentTime/duration 达到该比例视为看完
    waitAfterCompleteMs: 8000,  // 播完后等待心跳上报完成再跳转
    maxErrors: 10,              // 连续异常次数上限，超过本标签待机
    navCooldownMs: 4000,        // 两次页面跳转/点击的最小间隔，等SPA渲染
    listLoadTimeoutMs: 20000,   // 列表页等待课程卡片渲染的超时时间
    idleRetryMs: 60000,         // 没课可选时，待机多久后重试
    replenishMs: 3000,          // 自动补给间隔（毫秒）
    lockStaleMs: 90000,         // 选课锁过期时间（标签页崩溃/关闭后自动释放）
    hoursPollMs: 30000,         // 学时API轮询间隔
    openCount: 5,               // 一键多开：一次开几个窗口（也是自动补给维持的窗口数）
    closeOnComplete: true,      // 脚本开的窗口刷完一门后自动关闭
    autoReplenish: true,        // 空闲标签自动充当"补给员"：窗口数不足时自动开新窗口
    preferVideoOnly: true,      // 选课队列优先单视频课程（课程包流程复杂，放后面）
    targetHours: 50,            // 网络自学目标学时（API会返回平台真实目标，自动覆盖）
    targetJizhong: 90,          // 集中培训目标学时（同上）
    autoStopOnTarget: true,     // 两类学时都达标才全局停止；单边达标只停该类的开窗名额
  };

  const VERSION = '0.8.0'; // 改版本号时头部 @version 也要一起改（两处保持一致）
  const API = 'https://api.u.ccb.com';

  /* ================= 持久化状态 ================= */
  // localStorage：跨标签共享（开关、倍速、已完成记录、标签注册表、平台学时快照）
  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('ph_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) { try { localStorage.setItem('ph_' + k, JSON.stringify(v)); } catch (e) {} },
  };
  // sessionStorage：本标签页私有（进行中的课程、本页统计）
  const sstore = {
    get(k, d) {
      try {
        const v = sessionStorage.getItem('ph_' + k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set(k, v) { try { sessionStorage.setItem('ph_' + k, JSON.stringify(v)); } catch (e) {} },
  };

  // 本标签页ID（用于选课锁和统计归属）。
  // 注意：sessionStorage会被window.open复制给子窗口——脚本开的窗口必须重新生成tabId，
  // 否则所有窗口共享同一ID，注册表互相覆盖（锁失效、统计错乱、补给误判）
  let tabId;
  if (window.opener) {
    tabId = Math.random().toString(36).slice(2, 6);
    sstore.set('tabId', tabId);
    sstore.set('pending', null);                        // 继承来的pending是别人的，清掉
    sstore.set('stats', { courses: 0, zHours: 0, jHours: 0 }); // 统计同样不继承
    sstore.set('statsEpoch', 0);
  } else {
    tabId = sstore.get('tabId', null);
    if (!tabId) { tabId = Math.random().toString(36).slice(2, 6); sstore.set('tabId', tabId); }
  }

  // 旧存储键迁移（ccbh_ → ph_），迁移后旧键删除
  try {
    ['running', 'rate', 'doneIds', 'doneSigs', 'platform', 'tabs'].forEach(k => {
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
  } catch (e) {}

  let running  = store.get('running', false);   // 全局开关：任一标签按开始/暂停，全部生效
  // 加载即夹紧倍速：旧版本可能存过 3x，上限收紧后启动时强制回 2x 以内
  let rate     = Math.min(CFG.maxRate, Math.max(CFG.minRate, store.get('rate', 2)));
  let openCount = store.get('openCount', CFG.openCount); // 多开窗口数（面板可调，1-10）
  let doneIds  = store.get('doneIds', []);
  let doneSigs = store.get('doneSigs', []);
  let platform = store.get('platform', null);   // 平台学时快照 {jizhong, zixue, tJizhong, tZixue, updatedAt}
  let stats    = sstore.get('stats', { courses: 0, zHours: 0, jHours: 0 }); // 本标签累计（自学/集中分开计）
  if (stats.hours !== undefined && stats.zHours === undefined) {
    stats = { courses: stats.courses, zHours: stats.hours, jHours: 0 }; // 旧格式迁移
  }
  let pending  = sstore.get('pending', null);                   // 本标签正在学的课程 {id, hours, sig, kind}
  let statsEpoch = sstore.get('statsEpoch', 0); // 本标签统计对齐的快照时间

  /* ================= 日志 ================= */
  const logs = [];
  function log(msg) {
    const line = new Date().toLocaleTimeString() + ' [' + tabId + '] ' + msg;
    logs.push(line);
    if (logs.length > 50) logs.shift();
    console.log('[播放助手][' + tabId + '] ' + msg);
  }

  /* ================= DOM 工具 ================= */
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

  /* ================= API 工具 ================= */
  const authHeaders = () => ({ token: localStorage.getItem('token') || '', source: '501' });
  async function apiGet(path) {
    const r = await fetch(API + path, { credentials: 'include', headers: authHeaders() });
    if (r.status === 401) throw new Error('token失效，请刷新页面重新登录');
    return r.json();
  }
  async function apiPost(path, body) {
    const r = await fetch(API + path, {
      method: 'POST', credentials: 'include',
      headers: Object.assign({ 'content-type': 'application/json;charset=UTF-8' }, authHeaders()),
      body: JSON.stringify(body || {}),
    });
    if (r.status === 401) throw new Error('token失效，请刷新页面重新登录');
    return r.json();
  }

  /* ================= 平台学时（API直读，任意页面可用） ================= */
  let lastApiPoll = 0;
  let apiBroken = false; // API 失败时回退到首页DOM读取
  async function fetchPlatformHours() {
    try {
      const j = await apiGet('/v2/hf/userside/video4Hour/getUserStudyHistoryHomeV2');
      const d = j && j.data;
      if (!d || d.yearOnlDrtn === undefined) return;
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
        const tabs = registry();
        // 双目标都达标才全局停止：单边达标只停该类的开窗（见 maybeReplenish/handleWorkshop 的名额门控），不截断另一边
        if (CFG.autoStopOnTarget && estZixueTotal(tabs) >= res.tZixue && estJizhongTotal(tabs) >= res.tJizhong && running) {
          log('两类学时均达标（自学 ' + res.tZixue + ' / 集中 ' + res.tJizhong + '），全局停止');
          setRunning(false);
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
    if (platform && Date.now() - platform.updatedAt < 60000) return; // API快照更新，不覆盖
    platform = { jizhong: res.jizhong, zixue: res.zixue,
                 tJizhong: CFG.targetJizhong, tZixue: CFG.targetHours, updatedAt: Date.now() };
    store.set('platform', platform);
    log('平台学时(DOM)：集中培训 ' + (res.jizhong ?? '-') + ' / 网络自学 ' + (res.zixue ?? '-'));
  }

  /* ================= 跨标签注册表（选课锁 + 统计汇总） ================= */
  function registry() { return store.get('tabs', {}); }
  function heartbeat() {
    const tabs = registry();
    const now = Date.now();
    // 快照对齐：平台快照更新后，本标签累计清零（平台数字已包含，防重复计数）
    if (platform && platform.updatedAt > statsEpoch) {
      stats = { courses: 0, zHours: 0, jHours: 0 };
      statsEpoch = platform.updatedAt;
      sstore.set('stats', stats);
      sstore.set('statsEpoch', statsEpoch);
    }
    tabs[tabId] = {
      sig: pending ? pending.sig : null,
      kind: pending ? (pending.kind || 'zx') : null,   // 窗口在刷哪类课（配比分配用）
      zHours: stats.zHours,
      jHours: stats.jHours,
      courses: stats.courses,
      ts: now,
    };
    // 真实接管课程后删除对应预占条目，避免重复计数
    if (pending && pending.id) delete tabs['rsv_' + pending.id];
    for (const k of Object.keys(tabs)) {
      if (k !== tabId && now - (tabs[k].ts || 0) > CFG.lockStaleMs) delete tabs[k];
    }
    store.set('tabs', tabs);
    return tabs;
  }
  function lockedSigs(tabs) {
    return Object.keys(tabs).filter(k => k !== tabId && tabs[k].sig).map(k => tabs[k].sig);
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
  // 关窗前自删注册表条目：窗口关闭即释放名额，补给3秒内跟上（不等90秒过期）
  function closeSelf() {
    try { const tabs = registry(); delete tabs[tabId]; store.set('tabs', tabs); } catch (e) {}
    try { window.close(); } catch (e) {}
  }
  const estZixueTotal = tabs => (platform && platform.zixue !== undefined ? platform.zixue : 0) + totalStats(tabs).zHours;
  const estJizhongTotal = tabs => (platform && platform.jizhong !== undefined ? platform.jizhong : 0) + totalStats(tabs).jHours;

  /* ================= 课程身份识别 ================= */
  const courseIdFromHash = () => (location.hash.match(/(?:detail|play)\/([0-9a-f-]+)/) || [])[1] || null;
  // 从卡片 .studyScore 元素挖 Vue 组件数据里的课程id（实测20/20成功）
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
    // 专题班分配的课程标记为集中培训（jz），其余是网络自学（zx）
    const kind = (store.get('kindMap', {})[id] === 'jz') ? 'jz' : 'zx';
    const was = !!pending; // 先记下来再赋值：赋值后 pending 恒真，三目会失效
    pending = { id: id, hours: parseCourseHours(), sig: 'id:' + id, ts: Date.now(), kind: kind };
    sstore.set('pending', pending);
    log((was ? '切换课程' : '接管当前课程') + '（' + (pending.hours || '?') + ' 学时' + (kind === 'jz' ? '·集中培训' : '') + '）');
  }

  /* ================= 课程队列（API拉取，供一键多开） ================= */
  // 单课进度查询（平台侧真实进度 0-100，POST /v1/knowledge/{id} 的 studyschedule 字段）
  async function fetchCourseProgress(id) {
    try {
      const j = await apiPost('/v1/knowledge/' + id, {
        packageId: '', planId: '', readFlag: '1', sourceType: 'SingleStudy',
        masterType: '', masterID: '', checkDelete: '1',
      });
      return (j && typeof j.studyschedule === 'number') ? j.studyschedule : null;
    } catch (e) { return null; } // 失败视为未知，保留该课程
  }
  // 批量剔除平台侧已完成的课程（并发5，失败保留）。返回 {kept, dropped}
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
    // 学习历史（尽力而为）：优先挑没碰过的课，减少"已学完白跑一趟"
    let historyIds = new Set();
    try {
      const h = await apiPost('/v1/hf/studyHistory/query', { pageSize: 500, currPage: 1 });
      if (h && h.list) historyIds = new Set(h.list.map(x => x.resourceId).filter(Boolean));
    } catch (e) { /* 忽略，队列照样能用 */ }

    const locks = lockedSigs(registry());
    const queue = [];
    const seenIds = new Set(); // 分页可能重叠，按id去重
    // 过滤器逐层计数：队列为空时一眼看出哪一层滤光了
    const filt = { total: 0, dup: 0, done: 0, locked: 0, notVideo: 0, noHours: 0, pageErr: 0 };
    // 全量扫描（约1100+门），单页失败跳过不影响整体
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
        if (locks.includes('id:' + c.id)) { filt.locked++; continue; }
        if (CFG.preferVideoOnly && c.fileType !== 'Video') { filt.notVideo++; continue; }
        const mins = c.standardStudyHours || 0;   // 接口字段名有误导，实际是视频分钟数
        const hours = c.knowledgeHours || 0;      // 完成可获得的学时
        if (!mins || !hours) { filt.noHours++; continue; }
        queue.push({ id: c.id, title: c.title, hours: hours, mins: mins,
                     fresh: !historyIds.has(c.id), ratio: hours * 60 / mins });
      }
    }
    log('课程扫描：共 ' + filt.total + ' 门，排除[已完成' + filt.done + ' 锁定' + filt.locked +
        ' 课程包' + filt.notVideo + ' 无学时' + filt.noHours + ' 重复' + filt.dup + ']' +
        '，可用 ' + queue.length + ' 门' + (filt.pageErr ? '，接口失败 ' + filt.pageErr + ' 页' : ''));
    // 性价比优先：学时/分钟 降序（单位挂机时间收益最大），没碰过的作为平局加分项
    queue.sort((a, b) => b.ratio - a.ratio || ((b.fresh ? 1 : 0) - (a.fresh ? 1 : 0)));
    // 平台侧进度预检：剔除账号已学完的（doneIds是本地的，跨浏览器/历史完成盖不住）
    const head = queue.slice(0, Math.max(need * 8, 20));
    const { kept, dropped } = await filterUncompleted(head);
    if (dropped.length) {
      log('平台进度预检：剔除已学完 ' + dropped.length + ' 门');
      const dropIds = dropped.map(c => c.id);
      doneIds = doneIds.concat(dropIds.filter(id => !doneIds.includes(id)));
      store.set('doneIds', doneIds); // 顺手补记，以后不用再查
    }
    return kept.concat(queue.slice(head.length)); // 预检过的在前，未检的垫底
  }

  /* ================= 专题班（集中培训） ================= */
  const wsIdFromUrl = () => (location.href.match(/[?&]id=([0-9a-f-]{8,})/) || [])[1] || null;
  const onWsDetail = () => location.pathname.includes('/workshop/') && /detail/.test(location.hash);

  async function fetchWorkshop(wsId) {
    try { // 已报名视角（含每门课真实进度）
      const j = await apiGet('/v1/workshop/users/workshops/v2/' + wsId);
      const d = j && (j.data || j);
      if (d && d.contentList) return d;
    } catch (e) {}
    const j2 = await apiGet('/v1/workshop/workshops/' + wsId); // 未报名视角
    return j2 && (j2.data || j2);
  }
  function wsCourses(d) {
    return (d.contentList || [])
      .filter(c => (c.filetype === 'Video' || c.fileType === 'Video') && c.knowledgeId)
      .map(c => ({ id: c.knowledgeId, title: c.knowledgeName || '', hours: c.hours || 0,
                   mins: c.standardStudyHours || 0, progress: c.progress || 0 }))
      .filter(c => c.hours > 0 && c.mins > 0);
  }
  // 标记课程属于集中培训，并记住它来自哪个班（多班并行时换课要靠 wsMap 找对队列，否则串班）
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

  // 专题班队列缓存（每班一份，60秒新鲜度，进度随刷在变）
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
  async function popWsQueue(wsId) {
    const q = await getWsQueue(wsId);
    const locks = lockedSigs(registry());
    const item = q.items.find(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) && !locks.includes('id:' + c.id)) || null;
    if (item) {
      q.items = q.items.filter(c => c.id !== item.id);
      store.set('wsq_' + wsId, q);
    }
    return item;
  }

  // 自学已达标时的自动选班：返回最多 k 个班（多班并行：单班尾部课程少于窗口数时第二班补位）
  // 优先已报名且有剩余课程的班（含"我的"列表，公开列表可能漏已报名的班）；都没有则挑公开列表里有课的班先报名再刷
  async function pickWorkshopQueues(k) {
    const picks = [];
    const seen = new Set();
    const remainOf = d => {
      const locks = lockedSigs(registry());
      const r = wsCourses(d).filter(c => c.progress < 100 &&
        !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) && !locks.includes('id:' + c.id));
      // 性价比排序（学时/分钟降序），与课程中心/本班队列口径一致
      r.sort((a, b) => (b.hours * 60 / b.mins) - (a.hours * 60 / a.mins));
      return r;
    };
    const add = hit => { if (hit && !seen.has(hit.wsId)) { seen.add(hit.wsId); picks.push(hit); } };
    // 已报名的班探测：users视角成功=已报名，有真实进度且无需再报名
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
    // ① 公开列表里的已报名班
    const j = await apiGet('/v1/workshop/workshops/home?limit=50&offset=0&orderby=praise&direction=DESC&collegeId=&departmentId=&key=&tagId=&status=1');
    const list = (j && j.datas) || [];
    for (const w of list) {
      if (picks.length >= k) return picks;
      add(await tryRegistered(w));
    }
    // ② "我的"列表（已报名的班可能不在公开列表）
    try {
      const mj = await apiGet('/v1/workshop/users/workshops?limit=50&offset=0');
      const mine = (mj && (mj.datas || (mj.data && mj.data.datas) || mj.data)) || [];
      for (const w of mine) {
        if (picks.length >= k) return picks;
        add(await tryRegistered(w));
      }
    } catch (e) { log('我的专题班列表拉取失败: ' + e.message); }
    // ③ 公开列表里未报名的班：先确认有课再报名（不产生无谓报名记录），报名后取真实进度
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
      if (!d || !d.contentList) continue; // 报名未生效，跳过
      const remain = remainOf(d);
      if (remain.length) add({ wsId: w.id, name: d.name || w.name || '', items: remain });
    }
    return picks;
  }

  let wsEnrollAt = 0, wsAdvanceAt = 0, wsOpenAt = 0;
  async function handleWorkshop() {
    if (!onWsDetail()) return;
    const wsId = wsIdFromUrl();
    if (!wsId) return;
    store.set('lastWsId', wsId); // 供脚本窗口换课时找队列
    // ① 未报名先报名（专题班特有步骤）。DOM按钮+API双保险：
    // 按钮点击10秒后仍在报名页 → 改走 registerPOST 直接报名（按钮失灵/弹确认未闭环的兜底）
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
    if (estJizhongTotal(registry()) >= tJ) return; // 集中培训已达标
    // ② 读本班课程进度
    let q;
    try { q = await getWsQueue(wsId); } catch (e) { return; }
    const remain = q.items.filter(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id));
    if (!remain.length) {
      // ③ 本班刷完，换下一个专题班
      if (Date.now() - wsAdvanceAt > 15000) {
        wsAdvanceAt = Date.now();
        log('《' + (q.name || '').slice(0, 18) + '》刷完，找下一个专题班…');
        nextWorkshop(wsId);
      }
      return;
    }
    // ④ 窗口不足就补开本班课程（按缺口比例分配名额）
    if (opening || replenishInFlight) return;
    if (countWorkersByKind(registry(), 'jz') >= allocShare('jz')) return;
    if (Date.now() - wsOpenAt < CFG.replenishMs) return;
    wsOpenAt = Date.now();
    replenishInFlight = true;
    popWsQueue(wsId).then(item => {
      if (!item) return;
      if (countWorkersByKind(registry(), 'jz') >= allocShare('jz')) return;
      markJz([item.id], wsId); // 先标记集中培训+所属班级（预占在pop内部已按jz记账，这里兜底kindMap/wsMap）
      const w = window.open('https://u.ccb.com/course/#/detail/' + item.id, '_blank');
      if (w) log('集中培训开窗：' + item.title.slice(0, 14) + '（' + item.hours + '学时/' + item.mins + '分钟）');
    }).catch(() => {}).finally(() => { replenishInFlight = false; });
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
      // 公开列表没有可刷的班了：扫一遍"我的"列表，已报名的班可能不在公开列表里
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

  /* ================= 一键多开 ================= */
  let opening = false;
  // 预占锁：分配课程时立刻写入注册表，窗口加载的几秒内其他标签也不会重复选它
  function reserveCourse(id) {
    const tabs = registry();
    tabs['rsv_' + id] = { sig: 'id:' + id, kind: (store.get('kindMap', {})[id] === 'jz') ? 'jz' : 'zx', zHours: 0, jHours: 0, courses: 0, ts: Date.now() };
    store.set('tabs', tabs);
  }
  // 释放预占锁：开窗失败/补给取消时用（预占锁也会占窗口名额并阻止重选该课）
  function unreserveCourse(id) {
    const tabs = registry();
    delete tabs['rsv_' + id];
    store.set('tabs', tabs);
  }
  let lastMultiOpenAt = store.get('lastMultiOpenAt', 0);
  async function multiOpen() {
    if (opening) return;
    const now = Date.now();
    // 防重复点击：30秒内只允许发起一次（队列拉取期间窗口空白，容易误再点）
    if (now - lastMultiOpenAt < 30000) { log('30秒内已发起过多开，忽略本次点击'); return; }
    lastMultiOpenAt = now; store.set('lastMultiOpenAt', now);
    opening = true;
    const wsMode = onWsDetail();
    const wsId = wsIdFromUrl(); // 无论 wsMode 真假都先取：专题班列表/页URL异常时 wsMode 为 false，也能拿到班级id
    // 先在点击手势内同步开空白窗（手势过期后window.open会被拦截），再异步分配课程
    const wins = [];
    for (let i = 0; i < openCount; i++) {
      const w = window.open('about:blank', '_blank');
      if (w) wins.push(w);
      else break; // Chrome 一次点击默认只允许弹一个窗
    }
    if (!wins.length) {
      log('弹窗被拦截：点地址栏右侧拦截图标→始终允许 u.ccb.com 弹窗');
      opening = false;
      return;
    }
    if (wins.length < openCount) {
      log('已开 ' + wins.length + ' 个，其余被浏览器拦截。一次开满的方法：点地址栏右侧拦截图标→「始终允许此网站弹出窗口」→重试；或直接再点几次本按钮');
    }
    // 后台标签的媒体加载靠"可见性伪装"解决（见文件头部）：window.focus() 在macOS/Chrome基本无效，不再尝试
    setRunning(true);
    // 双轨感知：先刷新学时快照再决定刷哪类（修复：此前只看当前页面，自学达标后仍开自学课）
    await fetchPlatformHours();
    // 快照不可用时宁可不刷也不错刷：清过localStorage/接口异常时 gapZ 会误判为"自学未满"，
    // 导致全队刷错赛道（实测一晚+24.5自学、集中零增长的血案）
    if (!platform) {
      wins.forEach(w => { try { w.close(); } catch (e) {} });
      log('学时快照读取失败（接口异常或存储被清空），中止多开。请刷新页面等面板显示学时后重试');
      opening = false;
      return;
    }
    const tabsNow = registry();
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    const gapZ = Math.max(0, tZ - estZixueTotal(tabsNow));
    const gapJ = Math.max(0, tJ - estJizhongTotal(tabsNow));
    if (!wsMode && gapZ <= 0 && gapJ <= 0) {
      wins.forEach(w => { try { w.close(); } catch (e) {} });
      log('集中培训与网络自学均已达标，无需刷课');
      opening = false;
      return;
    }
    // 对称闸门：专题班页点"多开本班"但集中已达标 → 拒开集中窗口（还差自学就引导去课程中心）
    if (wsMode && gapJ <= 0) {
      wins.forEach(w => { try { w.close(); } catch (e) {} });
      log(gapZ > 0
        ? '集中培训已达标，本班多开已取消（还差自学 ' + gapZ.toFixed(1) + ' 学时，请到课程中心页点多开刷自学）'
        : '两类均已达标，无需刷课');
      opening = false;
      return;
    }
    // 自学已达标、集中未达标、不在专题班页：自动转专题班模式（集中培训）
    const autoWs = !wsMode && gapZ <= 0 && gapJ > 0;
    const jzMode = wsMode || autoWs;
    log('已开 ' + wins.length + ' 个窗口，' +
        (wsMode ? '正在分配本班课程…' : autoWs ? '自学已达标，自动挑选专题班（集中培训）…' : '正在分配课程…'));
    // 统一返回 {wsId, items}（单班）或 {picks:[{wsId,name,items},...]}（autoWs 多班并行）；
    // autoWs 找不到可刷的班返回 null。getWsQueue 可能返回空队列，但不会返回 null
    const queuePromise = wsMode
      ? getWsQueue(wsId).then(q => ({ wsId: wsId, items: q.items
          .filter(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id))
          .map(c => ({ id: c.id, title: c.title, hours: c.hours, mins: c.mins })) }))
      : autoWs
        ? (wsId
            // 地址栏里就有班级id（专题班列表/详情页URL异常）→ 直接用该班队列，不再重新选班
            ? getWsQueue(wsId).then(q => ({ wsId: wsId, items: q.items
                .filter(c => !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id) && c.progress < 100)
                .map(c => ({ id: c.id, title: c.title, hours: c.hours, mins: c.mins })) }))
            : pickWorkshopQueues(2).then(picks => {
                if (!picks.length) return null;
                log('选中专题班：' + picks.map(p => '《' + p.name.slice(0, 12) + '》（可刷 ' + p.items.length + ' 门）').join(' + '));
                return { picks: picks };
              }))
        : fetchCourseQueue(wins.length).then(items => ({ wsId: null, items: items }));
    queuePromise
      .then(pack => {
        if (!pack) { // autoWs：专题班全刷完或接口异常
          wins.forEach(w => { try { w.close(); } catch (e) {} });
          log('没有可刷的专题班（可能已全部刷完），剩余集中培训差额需参加直播/课程包（暂未支持）');
          return;
        }
        // 统一展开为班级数组：wsMode/直接取班是单班，autoWs 可能双班并行
        const classes = pack.picks || [{ wsId: pack.wsId, name: '', items: pack.items }];
        // 记账标记 + 换课路由：每门课记 jz 且记它来自哪个班（wsMap），多班并行也不串班
        if (jzMode) classes.forEach(c => { if (c.wsId) markJz(c.items.map(x => x.id), c.wsId); });
        if (jzMode && classes[0].wsId) store.set('lastWsId', classes[0].wsId); // 兜底默认；精确路由靠 wsMap
        // autoWs 没有现成调度页：每个选中的班配一个窗口当调度员（报名/换班/补窗闭环，共享全局名额上限互不超开），别关它们
        const wsUrl = id => 'https://u.ccb.com/workshop/#/detail?id=' + id;
        let wi = 0;
        if (autoWs) {
          for (const c of classes) {
            if (wi < wins.length) { try { wins[wi].location.href = wsUrl(c.wsId); } catch (e) {} wi++; }
          }
          log('调度页×' + Math.min(classes.length, wins.length) + '（自动报名/换班/补窗），别关；其余窗口分课');
        }
        const courseWins = wins.slice(wi);
        // 课程按班依次铺平分配：A班分完分B班（每门课已带 wsId 记账，窗口刷完回本班换课）
        const flat = [];
        classes.forEach(c => c.items.forEach(x => flat.push(x)));
        if (!flat.length) {
          log(jzMode ? '所选班级课程已刷完，多余窗口在调度页待命' : '队列为空：空白窗口改开列表页自选课');
        } else if (flat.length < courseWins.length) {
          log('可刷课程共 ' + flat.length + ' 门，多余窗口' + (jzMode ? '在调度页待命' : '改开列表页自选课'));
        }
        courseWins.forEach((w, i) => {
          try {
            if (flat[i]) {
              reserveCourse(flat[i].id); // 立刻预占，防重复分配
              w.location.href = 'https://u.ccb.com/course/#/detail/' + flat[i].id;
            } else {
              // 不再关窗：自学去列表页DOM选课兜底；集中培训的多余窗口去调度页（去自学列表会白刷自学学时）
              w.location.href = jzMode ? wsUrl(classes[0].wsId) : 'https://u.ccb.com/course/#/list/1';
            }
          } catch (e) { /* 窗口可能已被用户关掉 */ }
        });
        log('分配完成：' + flat.slice(0, courseWins.length)
          .map(c => c.title.slice(0, 12) + '(' + c.hours + '学时/' + c.mins + '分钟)')
          .join('、').slice(0, 90));
        // 队列余量存入缓存，补给员后续直接用（专题班队列由调度页自管）
        if (!jzMode && flat.length > courseWins.length) {
          store.set('queue', { items: flat.slice(courseWins.length), ts: Date.now() });
        }
      })
      .catch(e => {
        wins.forEach(w => { try { w.close(); } catch (e2) {} });
        log('课程队列获取失败: ' + e.message);
      })
      .finally(() => { opening = false; });
  }

  /* ================= 补给员（空闲标签自动补充窗口，形成闭环） ================= */
  // 队列缓存：多开剩余的队列 + 取空后自动重新拉取
  async function popQueue() {
    let q = store.get('queue', { items: [], ts: 0 });
    if (!q.items.length || Date.now() - q.ts > 10 * 60 * 1000) {
      const fresh = await fetchCourseQueue(20);
      q = { items: fresh, ts: Date.now() };
    }
    // 弹出时再核对锁和完成记录（缓存期间状态可能已变）。rsv_预占锁也会挡住重复分配
    const locks = lockedSigs(registry());
    let item = null;
    while (q.items.length) {
      const c = q.items.shift();
      if (!locks.includes('id:' + c.id) && !doneIds.includes(c.id) && !doneSigs.includes('id:' + c.id)) { item = c; break; }
    }
    store.set('queue', q);
    if (item) reserveCourse(item.id); // 原子预占：与弹队列同一拍完成，别的补给员绝对拿不到这门
    return item;
  }

  let replenishWarnedAt = 0;
  let replenishInFlight = false;   // 关键防爆炸：队列拉取是异步的（2-4秒），未落地前绝不再发起
  function countWorkers(tabs) {
    const now = Date.now();
    return Object.keys(tabs).filter(k => tabs[k].sig && now - tabs[k].ts < CFG.lockStaleMs).length;
  }
  function countWorkersByKind(tabs, kind) {
    const now = Date.now();
    return Object.keys(tabs).filter(k => tabs[k].sig && tabs[k].kind === kind && now - tabs[k].ts < CFG.lockStaleMs).length;
  }
  // 按缺口比例分配窗口名额：缺的多分的多；缺口>0时至少1个
  function allocShare(kind) {
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    const tabs = registry();
    const gapZ = Math.max(0, tZ - estZixueTotal(tabs));
    const gapJ = Math.max(0, tJ - estJizhongTotal(tabs));
    if (gapZ + gapJ <= 0) return 0;
    const share = (kind === 'jz' ? gapJ : gapZ) / (gapZ + gapJ);
    const n = Math.round(openCount * share);
    return (kind === 'jz' ? gapJ : gapZ) > 0 ? Math.max(1, n) : 0;
  }
  function maybeReplenish(tabs) {
    if (!CFG.autoReplenish || !running || pending || opening) return;
    if (replenishInFlight) return;
    // 只让门户首页的空闲标签当补给员（列表页标签可能是刷课中转，角色不稳定）
    if (!location.pathname.includes('/portal/')) return;
    const now = Date.now();
    // 补给员互斥锁：10秒有效，持有者每tick续期，防止多标签同时补给
    const lock = store.get('replenishLock', null);
    if (lock && lock.tabId !== tabId && now - lock.ts < 10000) return;
    store.set('replenishLock', { tabId, ts: now });
    // 自学已达标就不再开课程窗口；未达标时按缺口比例分配窗口数
    if (!platform) return; // 快照不可用时不补给（误判"自学未满"会错刷整晚）
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    if (estZixueTotal(tabs) >= tZ) return;
    if (countWorkersByKind(tabs, 'zx') >= allocShare('zx')) return;
    if (now - store.get('lastReplenish', 0) < CFG.replenishMs) return;
    store.set('lastReplenish', now);
    replenishInFlight = true;
    popQueue().then(item => {
      if (!item) { log('课程队列已空，暂不补给'); return; }
      // 开窗前再数一遍：异步期间别的补给可能已落地
      if (countWorkersByKind(registry(), 'zx') >= allocShare('zx')) { unreserveCourse(item.id); log('自学窗口已够，取消本次补给'); return; }
      const w = window.open('https://u.ccb.com/course/#/detail/' + item.id, '_blank');
      if (w) log('补给新窗口：' + item.title.slice(0, 15) + '（当前窗口 ' + countWorkers(registry()) + '/' + openCount + '）');
      else { // 弹窗被拦截：释放预占名额，并按需提示
        unreserveCourse(item.id);
        if (now - replenishWarnedAt > 60000) {
          replenishWarnedAt = now;
          log('补给窗口被拦截：请允许本站弹窗，或手动点"一键多开"');
        }
      }
    }).catch(e => log('补给失败: ' + e.message))
      .finally(() => { replenishInFlight = false; });
  }

  /* ================= 弹窗处理 ================= */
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

  /* ================= 倍速锁定 ================= */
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

  /* ================= 播放页 ================= */
  let completedAt = 0;
  let lastNavAt = 0;
  let lastVidSig = '';
  let verifying = false;   // 结算前平台进度校验进行中（防tick重入重复结算）
  const rewatch = {};      // 补尾计数：同一门补2次平台仍不记完成→放弃（防死循环）

  function getVideo() {
    const vs = $all('.prism-player video, video').filter(v => v.duration > 0);
    return vs[0] || $all('video')[0] || null;
  }

  function handlePlay() {
    ensurePending();
    const v = getVideo();
    if (!v) { log('未找到视频元素，等待页面加载…'); return; }

    const sig = (v.currentSrc || '').slice(-40) + '|' + Math.round(v.duration || 0);
    if (sig !== lastVidSig) {
      lastVidSig = sig;
      completedAt = 0;
      lockRateOn(v);
      log('识别到视频，时长 ' + Math.round(v.duration || 0) + 's');
    }

    // 播放守护：倍速 + 静音 + 暂停恢复（每秒一次，Worker驱动不被后台节流）
    if (v.playbackRate !== rate) { v.playbackRate = rate; log('倍速设置为 ' + rate + 'x'); }
    if (CFG.mute && !v.muted) v.muted = true;
    if (v.paused && !v.ended) {
      // AliPlayer 包装过的 play() 可能不返回 Promise，做防御
      try {
        const p = v.play();
        if (p && typeof p.then === 'function') {
          p.then(() => log('检测到暂停，已恢复播放')).catch(e => log('play()被拒: ' + e.message));
        } else if (v.paused === false) {
          log('检测到暂停，已恢复播放');
        }
      } catch (e) { log('play()异常: ' + e.message); }
    }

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

    // 结算前校验平台侧真实进度：倍速播放心跳可能丢尾部区间（实测3x下单课只记~90%），
    // 平台没记完成的课程不能记doneIds——留在队列里稍后自动补尾，否则学时白丢（本地记done后永不重刷）
    if (verifying) return;
    const doneKind = pending ? pending.kind : null; // commitCourse会清空pending，先记kind
    const doneId = pending ? pending.id : null;
    verifying = true;
    (doneId ? fetchCourseProgress(doneId) : Promise.resolve(null))
      .then(prog => {
        if (prog !== null && prog < 99 && (rewatch[doneId] || 0) < 2) {
          // 平台未记完成：计门数不记学时、不记doneIds，队列会自动补尾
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
        // 脚本开的窗口（有opener）：刷完直接关闭，由补给员/调度页开新窗口接替
        if (CFG.closeOnComplete && window.opener) {
          log('本窗口任务完成，自动关闭');
          setTimeout(closeSelf, 1500);
          return;
        }
        // 手动开的集中培训窗口：本页换下一门，留在jz赛道（回列表会漂到自学白刷）
        if (doneKind === 'jz') { chainNext(doneKind, doneId); return; }
        // 手动开的自学窗口：回列表继续刷下一门
        log('返回课程列表…');
        location.hash = '#/list/1';
      })
      .catch(() => { // 校验接口异常时按原逻辑结算（fail-open）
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
    const tabs = heartbeat();
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    if (CFG.autoStopOnTarget && estZixueTotal(tabs) >= tZ && estJizhongTotal(tabs) >= tJ) {
      log('两类学时均达标（自学 ' + tZ + ' / 集中 ' + tJ + '），全局停止');
      setRunning(false);
    }
  }

  // 平台侧早已100%的课程：只补记完成记录（防重复分配），不加学时——
  // 学时平台早已入账，再加会让本会话估算在下次快照前（≤30秒）重复计数，扭曲名额分配
  function markDoneOnly() {
    if (!pending) return;
    if (pending.id && !doneIds.includes(pending.id)) doneIds.push(pending.id);
    if (pending.sig && !doneSigs.includes(pending.sig)) doneSigs.push(pending.sig);
    store.set('doneIds', doneIds);
    store.set('doneSigs', doneSigs);
    pending = null;
    sstore.set('pending', null);
  }

  /* ================= 详情页 ================= */
  let detailSince = 0;    // 进入当前详情页的时间（防卡死计时）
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
        const doneKind = pending ? pending.kind : null; // 先记kind再清空，换课不能丢赛道
        markDoneOnly();
        lastNavAt = Date.now();
        // 脚本窗口直接换下一门（不关窗，避免闪烁）；jz手动窗口也留集中赛道（回列表会漂到自学白刷）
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

    // 兜底：详情页15秒还没找到进入按钮（已学完的课程按钮是"重新学习"，不在识别范围），
    // 标记跳过并换课，防止卡死循环
    if (Date.now() - detailSince > 15000) {
      log('详情页无可进入按钮（可能已学完或是课程包），标记跳过');
      const skipKind = pending ? pending.kind : null; // 先记kind再清空，换课不能丢赛道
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

  // 脚本窗口本页换下一门（jz从专题班队列取、取空关窗；zx从课程中心队列取、取空回列表DOM选课）
  // forceKind：结算/跳过后 pending 已清空，调用方把刚结掉的课程kind传进来，否则jz窗口会漂到zx队列
  // fromId：刚结掉的课程id——多班并行时靠 wsMap 精确找回"这门课属于哪个班"，不会串班；兜底 lastWsId
  function chainNext(forceKind, fromId) {
    // 集中培训的课从专题班队列取（记住当前班级id），否则从课程中心队列取
    const kind = forceKind || (pending && pending.kind);
    // 达标闸门（两条赛道对称）：任一赛道达标，该赛道窗口收工不续课——
    // 杀链式僵尸窗口：老版本/残留窗口不关就链式刷一整晚（新开窗口的闸门管不住已在链上的）
    if (platform) {
      if (kind !== 'jz') {
        const tZ = platform.tZixue || CFG.targetHours;
        if (estZixueTotal(registry()) >= tZ) { log('自学已达标，本窗口收工不再续课'); closeSelf(); return; }
      } else {
        const tJ = platform.tJizhong || CFG.targetJizhong;
        if (estJizhongTotal(registry()) >= tJ) { log('集中培训已达标，本窗口收工不再续课'); closeSelf(); return; }
      }
    }
    const jzId = kind === 'jz'
      ? ((fromId && store.get('wsMap', {})[fromId]) || store.get('lastWsId', null))
      : null;
    const pop = jzId ? popWsQueue(jzId) : popQueue();
    pop.then(item => {
      lastNavAt = Date.now();
      if (item) {
        reserveCourse(item.id);
        pending = { id: item.id, hours: item.hours, sig: 'id:' + item.id, ts: Date.now(), kind: jzId ? 'jz' : 'zx' };
        sstore.set('pending', pending);
        log('换一门：' + item.title.slice(0, 15) + '（' + item.hours + ' 学时）');
        location.hash = '#/detail/' + item.id;
      } else {
        // 集中培训的班刷完：关窗释放（调度页会自动换班补窗），不要漂到自学列表页白刷
        if (jzId) { log('本班课程已刷完，交给专题班调度换班，本窗口关闭'); closeSelf(); return; }
        log('队列已空，回列表页自选');
        location.hash = '#/list/1';
      }
    }).catch(() => { if (jzId) { closeSelf(); return; } location.hash = '#/list/1'; });
  }

  /* ================= 列表页 ================= */
  let listWaitSince = 0;
  let lastListHash = '';
  let idleUntil = 0;

  function goIdle(why) {
    idleUntil = Date.now() + CFG.idleRetryMs;
    listWaitSince = 0;
    log(why + '，待机 ' + CFG.idleRetryMs / 1000 + ' 秒后重试');
  }

  function handleList() {
    if (Date.now() - lastNavAt < CFG.navCooldownMs) return;
    if (location.hash !== lastListHash) { lastListHash = location.hash; listWaitSince = 0; }

    // 自学赛道达标闸门：自学已满的窗口在课程中心列表页直接待机，不再选课
    if (platform) {
      const tZ = platform.tZixue || CFG.targetHours;
      if (estZixueTotal(registry()) >= tZ) { goIdle('自学已达标'); return; }
    }

    const scores = $all('.studyScore');
    if (scores.length === 0) {
      if (!listWaitSince) { listWaitSince = Date.now(); log('课程列表未渲染，等待加载…'); }
      if (Date.now() - listWaitSince > CFG.listLoadTimeoutMs) goIdle('列表加载超时');
      return;
    }
    listWaitSince = 0;

    const locks = lockedSigs(registry());
    const candidates = [];
    for (const score of scores) {
      let card = score, hop = 0;
      while (card.parentElement && hop < 8 &&
             card.parentElement.querySelectorAll('.studyScore').length === 1) {
        card = card.parentElement; hop++;
      }
      const cardText = text(card);
      if (/已完成|100%/.test(cardText)) continue;
      // 必须拿到课程id：平台的卡片点击是"新开标签页"，脚本不能盲点（会无限开窗口），改用本页hash直达
      const id = cardCourseId(score);
      if (!id) continue;
      const sig = 'id:' + id;
      if (doneIds.includes(id)) continue;
      if (doneSigs.includes(sig)) continue;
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
      goIdle('没有可选课程（' + scores.length + ' 张卡片均已学完或被其他标签锁定）');
      return;
    }

    // 按 标签ID+课程签名 哈希排序：多标签天然岔开选课，配合锁双保险
    candidates.sort((a, b) => shash(a.sig + tabId) - shash(b.sig + tabId));
    const pick = candidates[0];

    pending = { id: pick.id, hours: pick.hours, sig: pick.sig, ts: Date.now(), kind: 'zx' }; // 列表页只有课程中心（自学）
    sstore.set('pending', pending);
    heartbeat(); // 立刻上锁
    lastNavAt = Date.now();
    log('选中课程（' + pick.hours + ' 学时，候选 ' + candidates.length + '/' + scores.length + '），本页直达详情');
    // 关键：不用卡片点击（平台是新开窗口），用hash在本页内跳转
    location.hash = '#/detail/' + pick.id;
  }

  /* ================= 悬浮面板（Shadow DOM，免疫页面CSS与CSP内联样式限制） ================= */
  const PANEL_CSS = `
    .box { position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
      background: rgba(20, 20, 30, 0.94); color: #dfe6ee;
      font: 12px/1.6 Menlo, Consolas, monospace;
      padding: 10px 12px; border-radius: 8px; min-width: 270px;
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
      '<div class="row"><span class="lbl">窗口数: </span><input class="oc" data-p="oc" type="number" min="1" max="10" step="1"> <span class="lbl">（1~10，全局同步）</span></div>' +
      '<div class="log" data-p="log"></div>' +
      '<button class="toggle" data-a="toggle"></button>' +
      '<button class="openbtn" data-a="open"></button>';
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
    const tabs = registry();
    const total = totalStats(tabs);
    const tJ = (platform && platform.tJizhong) || CFG.targetJizhong;
    const tZ = (platform && platform.tZixue) || CFG.targetHours;
    panelEls.state.textContent = running ? (Date.now() < idleUntil ? '💤 待机' : '▶ 运行中') : '⏸ 已暂停';
    panelEls.state.className = running ? 'ok' : 'warn';
    panelEls.tab.textContent = tabId + ' · 并行 ' + total.count + ' 个标签';
    panelEls.page.textContent = page;
    panelEls.video.textContent = v && v.duration > 0
      ? Math.round(v.currentTime) + 's / ' + Math.round(v.duration) + 's (' +
        Math.round(v.currentTime / v.duration * 100) + '%)' + (v.paused ? ' 已暂停' : ' 播放中')
      : '无视频';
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
    panelEls.log.textContent = logs.slice(-3).join('\n');
    panelEls.toggle.textContent = running ? '暂停（全局）' : '开始（全局）';
    panelEls.openbtn.textContent = onWsDetail()
      ? '一键多开本班（' + openCount + '个窗口）'
      : (platform && zxEst >= tZ && estJizhongTotal(tabs) < tJ
          ? '一键多开刷集中·因自学已满（' + openCount + '个窗口）'
          : '一键多开刷课（' + openCount + '个窗口）');
    if (!panelEls.oc.matches(':focus')) panelEls.oc.value = openCount; // 输入中不打扰
  }

  function setRunning(val) {
    running = val;
    store.set('running', val);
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

  /* ================= 主循环 ================= */
  let errCount = 0;
  function tick() {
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
    // 残留选课锁清理：不在课程页却挂着pending超过60秒 → 清除（否则会堵住自动补给）
    if (pending && !/detail|play/.test(location.hash) && Date.now() - (pending.ts || 0) > 60000) {
      log('清理残留选课锁（' + (pending.sig || '') + '）');
      pending = null; sstore.set('pending', null);
    }
    renderPanel();
    heartbeat(); // 即使暂停也上报心跳，保持注册表准确
    // 学时API轮询（暂停时也轮询，保证面板数据新鲜）
    if (Date.now() - lastApiPoll > CFG.hoursPollMs) {
      lastApiPoll = Date.now();
      fetchPlatformHours();
    }
    if (!running) return;
    try {
      handlePopups();
      maybeReplenish(registry()); // 空闲标签自动补给窗口（待机中也补给，帮助脱困）
      if (Date.now() < idleUntil) return; // 待机中
      if (location.pathname.includes('/portal/')) readPlatformHoursFromDom(); // API失败时的回退
      const path = location.pathname + location.hash;
      if (path.includes('/workshop/')) {
        handleWorkshop().catch(e => log('专题班异常: ' + e.message)); // 专题班控制器（集中培训）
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

  /* ================= 节拍驱动 ================= */
  // 优先 Web Worker：后台静音标签的 setInterval 会被Chrome节流成1分钟一次，
  // Worker定时器不受此限制，保证"实时盯着视频有没有暂停"。CSP拦截时降级。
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
