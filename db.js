// db.js - Supabase 数据层 + 离线同步
// ====== IndexedDB 本地缓存 ======
let idb = null;

function initOfflineDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('hamboo_offline', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('cache')) {
        db.createObjectStore('cache', { keyPath: 'module' });
      }
      if (!db.objectStoreNames.contains('queue')) {
        db.createObjectStore('queue', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = (e) => { idb = e.target.result; resolve(idb); };
    req.onerror = (e) => reject(e.target.error);
  });
}

function idbOp(storeName, mode, fn) {
  return new Promise((resolve, reject) => {
    if (!idb) { resolve(null); return; }
    try {
      const tx = idb.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      if (req) {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } else {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      }
    } catch(e) { resolve(null); }
  });
}

async function getCached(module) {
  try {
    const result = await idbOp('cache', 'readonly', s => s.get(module));
    return result ? result.data : null;
  } catch(e) { return null; }
}

async function setCached(module, value) {
  try {
    await idbOp('cache', 'readwrite', s => s.put({ module, data: value, ts: Date.now() }));
  } catch(e) { /* silent */ }
}

async function addToQueue(module, value) {
  try {
    // 按模块合并：同模块只保留最新一次写入，避免离线期积累多份全量副本
    const q = await getQueue();
    for (const it of q) {
      if (it.module === module) await clearQueueItem(it.id);
    }
    await idbOp('queue', 'readwrite', s => s.add({ module, value, ts: Date.now() }));
  } catch(e) { /* silent */ }
}

async function getQueue() {
  try {
    return await idbOp('queue', 'readonly', s => s.getAll()) || [];
  } catch(e) { return []; }
}

async function clearQueueItem(id) {
  try {
    await idbOp('queue', 'readwrite', s => s.delete(id));
  } catch(e) { /* silent */ }
}

// ====== 删除墓碑（随写入同步到另一端，90 天后裁剪）======
const TOMBSTONE_KEEP_MS = 90 * 24 * 3600 * 1000;
let tombstones = (() => {
  try { return JSON.parse(localStorage.getItem('wb_tombstones') || '{}') || {}; }
  catch (e) { return {}; }
})();
function saveTombstones() {
  try { localStorage.setItem('wb_tombstones', JSON.stringify(tombstones)); } catch (e) { /* silent */ }
}
function markTombstone(module, id) {
  (tombstones[module] = tombstones[module] || {})[id] = Date.now();
  saveTombstones();
}
// 撤销墓碑：确定性 id（如 weights 的 w:<date>）删除后重录同 id 时必须先清墓碑，
// 否则 buildPayload 会把新条目替换成删除标记（重录被吞）
function clearTombstone(module, id) {
  if (tombstones[module] && tombstones[module][id] !== undefined) {
    delete tombstones[module][id];
    if (!Object.keys(tombstones[module]).length) delete tombstones[module];
    saveTombstones();
  }
}
function pruneTombstones() {
  const cut = Date.now() - TOMBSTONE_KEEP_MS;
  let changed = false;
  for (const m in tombstones) {
    for (const id in tombstones[m]) {
      if (tombstones[m][id] < cut) { delete tombstones[m][id]; changed = true; }
    }
    if (!Object.keys(tombstones[m]).length) { delete tombstones[m]; changed = true; }
  }
  if (changed) saveTombstones();
}

// 本机快照备查（云端较新被拒写时保留本机版本，最多留 5 份）
function snapshotLocal(module, value) {
  try {
    const key = 'wbsnap:' + module + ':' + Date.now();
    localStorage.setItem(key, JSON.stringify({ module, value, ts: Date.now() }));
    const keys = Object.keys(localStorage).filter(k => k.indexOf('wbsnap:') === 0).sort();
    while (keys.length > 5) { localStorage.removeItem(keys.shift()); }
  } catch (e) { /* silent */ }
}

// 轻量 toast（底部提示，不打断操作；可带操作按钮与自定义时长）
function showToast(msg, actionLabel, actionFn, durationMs) {
  let box = document.getElementById('wb-toast');
  if (!box) {
    box = document.createElement('div');
    box.id = 'wb-toast';
    box.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;background:#000;color:#fff;padding:10px 18px;border-radius:10px;font-size:13px;max-width:80vw;opacity:0;transition:opacity .25s;pointer-events:none';
    document.body.appendChild(box);
  }
  const oldBtn = document.getElementById('wb-toast-btn');
  if (oldBtn) oldBtn.remove();
  box.textContent = msg;
  if (actionLabel) {
    const btn = document.createElement('span');
    btn.id = 'wb-toast-btn';
    btn.textContent = actionLabel;
    btn.style.cssText = 'margin-left:12px;color:var(--pink,#E9C5BC);cursor:pointer;text-decoration:underline;pointer-events:auto';
    btn.onclick = function () { box.style.opacity = '0'; if (actionFn) actionFn(); };
    box.appendChild(btn);
  }
  box.style.opacity = '1';
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { box.style.opacity = '0'; }, durationMs || 3500);
}

// ====== 在线状态 ======
function isOnline() { return navigator.onLine; }

// ====== 数据操作 ======
// 清除某模块的所有待同步队列条目
async function removeQueuedFor(module) {
  try {
    const queue = await getQueue();
    for (const item of queue) {
      if (item.module === module) await clearQueueItem(item.id);
    }
  } catch(e) { /* silent */ }
}

// ====== 统一写入路径（串行化 + 防抖 + 就绪守卫 + 条目合并 + 回声令牌）======
const SINGLETON_MODULES = ['heightCm', 'budget']; // 单值模块：整值 LWW；其余数组模块按 id 并集合并
const writeChains = {};     // module -> Promise（同模块串行，异模块并行）
const writeTimers = {};     // module -> 防抖定时器
const writePending = {};    // module -> 防抖窗口内最后一次待写值
const lastWriteAt = {};     // module -> 最近一次成功写入的服务端 updated_at（Realtime 回声消除）
const lastLocalWrite = {};  // module -> 本地写入时间基线（单值模块 LWW 判断）
const lastSnapshot = {};    // module -> 最近一次写入/加载的本地快照（变更打 _upd 戳用）

function cloudSave(module, value) {
  return enqueueWrite(module, value, false);
}

function enqueueWrite(module, value, fromQueue) {
  if (fromQueue) {
    // 队列重放：立即挂链执行
    writeChains[module] = (writeChains[module] || Promise.resolve())
      .then(() => doSyncModule(module, value, true))
      .catch(() => false);
    return writeChains[module];
  }
  // 直接保存：尾部防抖合并短时间内的连续写入
  writePending[module] = value;
  if (writeTimers[module]) clearTimeout(writeTimers[module]);
  writeTimers[module] = setTimeout(() => {
    delete writeTimers[module];
    const v = writePending[module];
    delete writePending[module];
    if (v !== undefined) runWrite(module, v);
  }, 180);
  return Promise.resolve();
}

function runWrite(module, value) {
  writeChains[module] = (writeChains[module] || Promise.resolve())
    .then(() => doSyncModule(module, value, false))
    .catch(() => false);
  return writeChains[module];
}

// 页面隐藏/关闭前 flush 防抖窗口内的待写内容
function flushPendingWrites() {
  for (const m in writeTimers) {
    clearTimeout(writeTimers[m]);
    delete writeTimers[m];
    const v = writePending[m];
    delete writePending[m];
    if (v !== undefined) {
      // 关页窗口网络提交大概率来不及：入队兜底 + 直写并行；直写成功后 removeQueuedFor 会清掉队列副本
      addToQueue(m, v);
      runWrite(m, v);
    }
  }
}
window.addEventListener('pagehide', flushPendingWrites);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingWrites();
});

// 为内容有变化/新增的条目打 _upd 戳（合并时判新旧）
function stampChanged(module, value) {
  const prev = lastSnapshot[module];
  if (!Array.isArray(value) || !Array.isArray(prev)) return;
  const prevMap = new Map(prev.filter(x => x && x.id).map(x => [x.id, x]));
  const now = Date.now();
  for (const x of value) {
    if (!x || !x.id) continue;
    const p = prevMap.get(x.id);
    if (!p || JSON.stringify(p) !== JSON.stringify(x)) x._upd = now;
  }
}

// 兼容归一化：weights 历史条目无 id，补确定性 id（w:<date>；date 唯一，双端收敛到同一 id）
function normalizeIds(module, arr) {
  if (module !== 'weights' || !Array.isArray(arr)) return arr;
  return arr.map(x => (x && !x.id && x.date) ? Object.assign({ id: 'w:' + x.date }, x) : x);
}

// 把本地墓碑并入待写数组（另一端据此学到删除）；已删除条目不携带旧内容，防止陈旧队列复活
function buildPayload(module, value) {
  if (!Array.isArray(value)) return value;
  value = normalizeIds(module, value);
  const t = tombstones[module] || {};
  const out = [];
  for (const x of value) {
    if (x && x.id && t[x.id] !== undefined) {
      out.push({ id: x.id, _del: true, _upd: t[x.id] });
      continue;
    }
    out.push(x);
  }
  for (const id in t) {
    if (!out.some(x => x && x.id === id)) out.push({ id, _del: true, _upd: t[id] });
  }
  return out;
}

// 从远端/缓存整包分离活条目与墓碑（墓碑并入本地登记表）；无 id 条目也保留，绝不静默丢弃
function splitPayload(module, payload) {
  if (!Array.isArray(payload)) return { live: payload };
  const live = [], tombs = {};
  for (const x of payload) {
    if (!x || typeof x !== 'object') continue;
    if (x._del) tombs[x.id] = Math.max(tombs[x.id] || 0, x._upd || 0);
    else live.push(x);
  }
  const local = tombstones[module] || {};
  for (const id in local) tombs[id] = Math.max(tombs[id] || 0, local[id]);
  tombstones[module] = tombs;
  saveTombstones();
  pruneTombstones();
  return { live };
}

// 按 id 并集合并：双方各自新增都保留；同 id 取 _upd 较新者（均无 _upd 且内容不同时保留本地）
// 无 id 条目不参与 id 合并，但双方都保留（按 JSON 去重），绝不静默丢弃
function mergeById(localArr, remoteArr) {
  const map = new Map();
  const noIdRemote = [];
  for (const x of (remoteArr || [])) {
    if (!x) continue;
    if (x.id) map.set(x.id, x);
    else noIdRemote.push(x);
  }
  const noIdLocal = [];
  for (const x of (localArr || [])) {
    if (!x) continue;
    if (!x.id) {
      const key = JSON.stringify(x);
      if (!noIdRemote.some(y => JSON.stringify(y) === key)) noIdLocal.push(x);
      continue;
    }
    const cur = map.get(x.id);
    if (!cur) { map.set(x.id, x); continue; }
    const su = x._upd || 0, ru = cur._upd || 0;
    if (su > ru) map.set(x.id, x);
    else if (su === ru && JSON.stringify(x) !== JSON.stringify(cur)) map.set(x.id, x);
  }
  return [...map.values(), ...noIdRemote, ...noIdLocal];
}

// fromQueue=true 表示来自队列重放（processQueue），失败时不重复入队
async function doSyncModule(module, value, fromQueue = false) {
  // 本地缓存存含墓碑的整包，保证离线期删除不丢
  await setCached(module, buildPayload(module, value));

  // 就绪守卫：初始化未完成（含降级模式）时只入队，绝不直接 upsert（防"空数组覆盖云端"）
  if (!cloudDataReady || !isOnline()) {
    if (!fromQueue) await addToQueue(module, value);
    updateOnlineStatus();
    return false;
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const user = session && session.user;
    if (!user) {
      if (!fromQueue) await addToQueue(module, value);
      updateOnlineStatus();
      return false;
    }

    stampChanged(module, value);
    const payload = buildPayload(module, value);

    // 读云端现值做条目级合并（替代整包覆盖，双设备各自新增都保留）
    let remote = null, remoteUpdated = null;
    try {
      const { data: existing, error: rErr } = await supabase
        .from('workspace_data')
        .select('data, updated_at')
        .eq('user_id', user.id)
        .eq('module', module)
        .maybeSingle();
      if (rErr) throw rErr;
      remote = existing ? existing.data : null;
      remoteUpdated = existing ? existing.updated_at : null;
    } catch (e) { /* 读失败按无远端处理，直接写本地值 */ }

    let merged = payload;
    let mergedLive;
    if (Array.isArray(payload)) {
      const r = splitPayload(module, remote);
      merged = mergeById(payload, r.live);
      const t = tombstones[module] || {};
      for (const id in t) {
        if (!merged.some(x => x && x.id === id)) merged.push({ id, _del: true, _upd: t[id] });
      }
      mergedLive = merged.filter(x => !(x && x._del));
    } else if (remote !== null && remoteUpdated && lastLocalWrite[module] &&
               new Date(remoteUpdated) > new Date(lastLocalWrite[module])) {
      // 单值模块 LWW：云端在本地基线之后被其他设备写过 → 保留云端
      merged = remote;
      mergedLive = remote;
      snapshotLocal(module, value);
      showToast('另一台设备已更新「' + module + '」，已保留云端版本，本机版本存于本地备查');
    }

    // supabase-js 不抛异常，必须显式解构检查 error；.select 取回服务端 updated_at 作回声令牌
    const { data: row, error } = await supabase
      .from('workspace_data')
      .upsert(
        { user_id: user.id, module, data: merged, updated_at: new Date().toISOString() },
        { onConflict: 'user_id,module' }
      )
      .select('updated_at')
      .single();

    if (error) {
      console.warn('syncModule failed, queuing:', module, error.message);
      if (!fromQueue) await addToQueue(module, value);
      updateOnlineStatus();
      return false;
    }

    lastWriteAt[module] = (row && row.updated_at) || new Date().toISOString();
    lastLocalWrite[module] = Date.parse(lastWriteAt[module]); // 服务端时钟，杜绝快钟设备反向覆盖
    lastSnapshot[module] = Array.isArray(mergedLive)
      ? mergedLive.map(x => JSON.parse(JSON.stringify(x)))
      : merged;

    // 合并可能带回其他设备的新条目，同步进内存并按模块刷新
    if (mergedLive !== undefined) {
      const cur = getLocalModule(module);
      if (JSON.stringify(cur) !== JSON.stringify(mergedLive)) {
        setLocalModule(module, mergedLive);
        if (!fromQueue && typeof renderAll === 'function') renderAll(module);
      }
    }

    if (!fromQueue) await removeQueuedFor(module);
    updateOnlineStatus();
    return true;
  } catch(e) {
    console.warn('syncModule exception, queuing:', module, e.message);
    if (!fromQueue) await addToQueue(module, value);
    updateOnlineStatus();
    return false;
  }
}

// ====== 同步队列处理（指数退避，失败不成请求风暴）======
let syncInProgress = false;
let backoffMs = 0;
let backoffTimer = null;

function scheduleRetry() {
  if (backoffTimer) return;
  backoffMs = backoffMs ? Math.min(backoffMs * 2, 60000) : 1000; // 1s→2s→…→60s
  backoffTimer = setTimeout(() => { backoffTimer = null; processQueue(); }, backoffMs);
}
function resetBackoff() {
  backoffMs = 0;
  if (backoffTimer) { clearTimeout(backoffTimer); backoffTimer = null; }
}

async function processQueue() {
  // 就绪守卫：初始化未完成不重放（防止空数据抢先覆盖云端）
  if (syncInProgress || !isOnline() || !cloudDataReady) return;
  syncInProgress = true;
  updateOnlineStatus();

  try {
    const queue = await getQueue();
    if (queue.length === 0) { resetBackoff(); return; }

    const { data: { session } } = await supabase.auth.getSession();
    const user = session && session.user;
    if (!user) return; // 未登录：暂停，不重试

    // 按入队时间升序重放，保证同模块最新值最后写入
    queue.sort((a, b) => (a.ts || 0) - (b.ts || 0));

    for (const item of queue) {
      // 单值模块止血：云端较新 → 本机快照另存 + 跳过（数组模块由条目合并兜底，不会丢新增）
      if (SINGLETON_MODULES.includes(item.module)) {
        try {
          const { data: existing } = await supabase
            .from('workspace_data')
            .select('updated_at')
            .eq('user_id', user.id)
            .eq('module', item.module)
            .maybeSingle();
          if (existing && existing.updated_at && item.ts &&
              new Date(existing.updated_at) > new Date(item.ts)) {
            snapshotLocal(item.module, item.value);
            showToast('另一台设备已更新，已保留云端版本，本机版本存于本地备查');
            await clearQueueItem(item.id);
            continue;
          }
        } catch(e) { /* 对比失败则继续尝试 */ }
      }

      const ok = await enqueueWrite(item.module, item.value, true);
      if (!ok) { scheduleRetry(); return; }
      await clearQueueItem(item.id);
    }
    resetBackoff();
  } catch(e) {
    scheduleRetry();
  } finally {
    syncInProgress = false;
    updateOnlineStatus();
  }
}

// ====== 状态指示器（只显示，不触发同步；点击可手动重试）======
function updateOnlineStatus() {
  const el = document.getElementById('sync-status');
  if (!el) return;
  el.style.cursor = 'pointer';

  if (cloudDegraded && isOnline()) {
    el.className = 'offline';
    el.textContent = '云端未连接 · 修改暂存本地，恢复后自动合并（点此重试）';
    return;
  }
  if (!isOnline()) {
    el.className = 'offline';
    el.textContent = '离线模式 · 数据暂存本地，联网后自动同步';
    return;
  }
  if (syncInProgress) {
    el.className = 'syncing';
    el.textContent = '同步中...';
    return;
  }
  getQueue().then(q => {
    if (q && q.length > 0) {
      el.className = 'syncing';
      el.textContent = `待同步 (${q.length} 条，点此重试)`;
    } else {
      el.className = '';
      el.textContent = '在线 · 数据已同步';
    }
  }).catch(() => {
    el.className = '';
    el.textContent = '在线 · 数据已同步';
  });
}

// 手动重试：降级/未初始化时重试初始化；否则重放队列
function retrySync() {
  if (cloudDegraded || !cloudDataReady) {
    cloudDataReady = false;
    initCloudData().then(() => enableRealtime());
    return;
  }
  processQueue();
}

// ====== 初始化：从云端加载所有数据 ======
// 去重标志：防止 auth.js 的 SIGNED_IN 路径与本文件 DOMContentLoaded 路径重复初始化（登出时在 resetCloudState 中重置）
let cloudDataReady = false;
let cloudDegraded = false; // 降级模式：加载失败时写入仅入队，界面明示"云端未连接"

// 三态加载：found=有行 / missing=无行 / failed=读取失败（回退缓存，不触播种）
async function loadModuleState(module, defaultVal = null) {
  if (isOnline()) {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const user = session && session.user;
      if (user) {
        const { data, error } = await supabase
          .from('workspace_data')
          .select('data, updated_at')
          .eq('user_id', user.id)
          .eq('module', module)
          .maybeSingle();

        if (!error) {
          if (data) {
            // 分离墓碑（学到其他设备的删除），本地缓存存整包
            const { live } = splitPayload(module, data.data);
            const val = normalizeIds(module, live);
            await setCached(module, data.data);
            // 单值模块 LWW 基线：取服务端时间
            lastLocalWrite[module] = data.updated_at ? new Date(data.updated_at).getTime() : Date.now();
            return { state: 'found', value: val };
          }
          return { state: 'missing', value: null };
        }
      }
    } catch(e) {
      console.warn('cloudLoad online failed, trying cache:', module, e && e.message);
    }
  }

  // 离线/失败回退：从 IndexedDB 缓存读取
  const cached = await getCached(module);
  if (cached !== null && cached !== undefined) {
    const { live } = splitPayload(module, cached);
    const val = (live === undefined) ? cached : normalizeIds(module, live);
    return { state: 'failed', value: val };
  }
  return { state: 'failed', value: defaultVal };
}

// 兼容旧签名的读取入口
async function cloudLoad(module, defaultVal = null) {
  const r = await loadModuleState(module, defaultVal);
  return (r.value === undefined || r.value === null) ? defaultVal : r.value;
}

// 进入降级模式：写入只入队，界面提示"云端未连接"
function enterCloudDegraded() {
  cloudDegraded = true;
  updateOnlineStatus();
}

async function initCloudData() {
  if (cloudDataReady) return;
  cloudDataReady = true;

  // getSession 本地读取，不触网（getUser 会打 /auth/v1/user）
  const { data: { session } } = await supabase.auth.getSession();
  const user = session && session.user;
  if (!user) { cloudDataReady = false; return; }

  // 单次查询取回全部模块（含 updated_at 基线）：冷启动 20+ 请求 → 2 次 API 调用
  const { data: rows, error } = await supabase
    .from('workspace_data')
    .select('module, data, updated_at')
    .eq('user_id', user.id);

  const specs = [
    ['todos', []], ['accounts', null], ['metrics', []], ['ideas', []], ['diets', []],
    ['ledger', []], ['weights', []], ['heightCm', { v: 160 }], ['budget', null], ['photos', []]
  ];
  const byModule = {};
  if (!error && Array.isArray(rows)) {
    for (const row of rows) byModule[row.module] = row;
  }
  const hadError = !!error;
  let anyFailed = hadError;
  for (const [m, def] of specs) {
    const row = byModule[m];
    if (row && row.data !== null && row.data !== undefined) {
      const { live } = splitPayload(m, row.data);
      setLocalModule(m, normalizeIds(m, live));
      await setCached(m, row.data); // 同步刷新本地缓存，保证单查询失败时的离线回退不是陈旧快照
      if (row.updated_at) lastLocalWrite[m] = Date.parse(row.updated_at);
    } else if (!hadError) {
      setLocalModule(m, def); // 确认无行 → 默认值
    } else {
      // 查询失败：回退 IndexedDB 缓存
      const cached = await getCached(m);
      if (cached !== null && cached !== undefined) {
        const { live } = splitPayload(m, cached);
        setLocalModule(m, normalizeIds(m, (live === undefined) ? cached : live));
      } else {
        setLocalModule(m, def);
      }
      anyFailed = true;
    }
  }

  // 账号种子：仅当在线且确认无行时播种一次；metrics 永不播种（无演示数据）
  if (!hadError && !byModule['accounts'] && isOnline()) {
    accounts = [
      {id:'xhs1',platform:'小红书',name:'米妮汉堡包',status:'更新中',url:'https://xhslink.cn/m/6bavfH4LXdF',note:'主力账号'},
      {id:'xhs2',platform:'小红书',name:'426266',status:'更新中',url:'https://xhslink.cn/m/6GCcpvyLrwK',note:'13.5K 赞藏'},
      {id:'dy1',platform:'抖音',name:'米妮汉堡包',status:'更新中',url:'https://v.douyin.com/D3DyGEKtlxU/',note:'短视频阵地'},
      {id:'xhs3',platform:'小红书',name:'用户426266',status:'更新中',url:'https://xhslink.cn/m/1j6bhCePQZG',note:'715 赞与收藏'}
    ];
    cloudSave('accounts', accounts);
  }

  if (anyFailed) enterCloudDegraded(); else cloudDegraded = false;

  // 加载就绪后补放队列：上次会话的离线编辑 / 降级期入队的写入此刻上云
  processQueue();
  updateOnlineStatus();

  if (typeof renderAll === 'function') renderAll();
  // 通知 index.html 解除启动加载锁（云数据已就绪，写操作可放开）
  if (typeof window.__onCloudReady === 'function') window.__onCloudReady();
}

// ====== 实时同步监听 ======
let realtimeChannel = null;

// 读取 index.html 侧的内存模块变量（db.js 与其共享全局词法作用域）
function getLocalModule(module) {
  switch (module) {
    case 'todos': return todos;
    case 'accounts': return accounts;
    case 'metrics': return metrics;
    case 'ideas': return ideas;
    case 'diets': return diets;
    case 'ledger': return ledger;
    case 'weights': return weights;
    case 'heightCm': return { v: heightCm };
    case 'budget': return budget;
    case 'photos': return photos;
  }
  return undefined;
}

function setLocalModule(module, value) {
  switch (module) {
    case 'todos': todos = value || []; break;
    case 'accounts': accounts = value; break;
    case 'metrics': metrics = value || []; break;
    case 'ideas': ideas = value || []; break;
    case 'diets': diets = value || []; break;
    case 'ledger': ledger = value || []; break;
    case 'weights': weights = value || []; break;
    case 'heightCm': heightCm = value?.v || 160; break;
    case 'budget': budget = value; break;
    case 'photos': photos = value || []; break;
  }
}

// 删除 → 墓碑（从内存移除 + 登记墓碑；写入时随 payload 同步到另一端。Wave D 升级为可撤销删除）
function markDeleted(module, id) {
  markTombstone(module, id);
  const arr = getLocalModule(module);
  if (Array.isArray(arr)) {
    setLocalModule(module, arr.filter(x => x && x.id !== id));
  }
}

function enableRealtime() {
  if (realtimeChannel) return; // 防止重复订阅
  supabase.auth.getSession().then(({ data: { session } }) => {
    const user = session && session.user;
    if (!user) return;

    realtimeChannel = supabase
      .channel('workspace-changes')
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'workspace_data',
        filter: `user_id=eq.${user.id}`
      }, async (payload) => {
        const module = payload.new?.module || payload.old?.module;
        if (!module) return;

        // 回声消除：事件时间戳不晚于最近一次本地写入令牌 → 自己保存触发的事件，跳过重载
        // （用数值比较容忍 PostgREST 与 Realtime 的序列化格式差异）
        if (payload.new && payload.new.updated_at && new Date(payload.new.updated_at) <= new Date(lastWriteAt[module] || 0)) return;

        // 撤销窗口内的他端推送：先把待提交删除落定（避免闪回/撤销回滚他端改动），再正常应用远端状态
        if (typeof pendingUndoModule === 'function' && pendingUndoModule() === module && typeof commitPendingUndo === 'function') commitPendingUndo();

        const fresh = await cloudLoad(module);
        setLocalModule(module, fresh);
        // 传模块名，index.html 侧 renderAll 支持可选 module 参数按模块分发（无参时全量）
        if (typeof renderAll === 'function') renderAll(module);
      })
      .subscribe();
  });
}

// 关闭实时同步（登出时调用）
function disableRealtime() {
  if (realtimeChannel) {
    const ch = realtimeChannel;
    realtimeChannel = null;
    try { supabase.removeChannel(ch); } catch(e) { /* silent */ }
  }
}

// 清空本地 IndexedDB（cache + queue 两个 objectStore）
async function clearLocalData() {
  try {
    if (!idb) await initOfflineDB();
    await idbOp('cache', 'readwrite', s => s.clear());
    await idbOp('queue', 'readwrite', s => s.clear());
  } catch(e) { /* silent */ }
}

// 登出清理钩子（auth.js 在 signOut 成功后调用）
// 注意：内存模块变量定义在 index.html，db.js 与 initCloudData 一样直接重置这些全局绑定；
// 若 index.html 新增模块，需同步维护 setLocalModule / getLocalModule / 此处的重置列表
async function resetCloudState() {
  cloudDataReady = false;
  cloudDegraded = false;
  disableRealtime();
  todos = []; accounts = null; metrics = null; ideas = []; diets = [];
  ledger = []; weights = []; heightCm = 160; budget = null; photos = [];
  tombstones = {}; saveTombstones(); // 墓碑按用户隔离，登出清空
  await clearLocalData();
}

// ====== 启动 ======
initOfflineDB().then(() => {
  // 监听网络状态变化：恢复在线时重试降级初始化 / 重放队列
  window.addEventListener('online', () => {
    updateOnlineStatus();
    if (cloudDegraded || !cloudDataReady) {
      cloudDataReady = false;
      initCloudData().then(() => enableRealtime());
    }
    processQueue();
  });
  window.addEventListener('offline', () => updateOnlineStatus());

  // 初始状态
  updateOnlineStatus();

  // 如果已登录，检查是否有待同步数据（重放有就绪守卫，未就绪时自动跳过）
  supabase.auth.getSession().then(({ data: { session } }) => {
    if (session) {
      processQueue();
    }
  });
});

// 初始化后开启实时同步
document.addEventListener('DOMContentLoaded', () => {
  // 状态条点击 = 手动重试（降级重试初始化 / 重放队列）
  const st = document.getElementById('sync-status');
  if (st) st.addEventListener('click', retrySync);

  supabase.auth.getSession().then(({ data: { session } }) => {
    if (session) {
      document.getElementById('auth-overlay').classList.add('hidden');
      document.getElementById('app-content').classList.remove('hidden');
      initCloudData().then(() => enableRealtime());
    }
  });
});
