// auth.js - 登录逻辑（单用户自用：注册已移除，新账号由 Supabase Dashboard 手动创建）
async function authSubmit() {
  const email = document.getElementById('authEmail').value.trim();
  const password = document.getElementById('authPassword').value;
  const errEl = document.getElementById('authErr');

  if (!email || !password) {
    errEl.textContent = '请填写邮箱和密码';
    return;
  }

  const btn = document.getElementById('authBtn');
  btn.textContent = '处理中...';
  btn.disabled = true;
  errEl.textContent = '';

  try {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      errEl.textContent = error.message === 'Invalid login credentials'
        ? '邮箱或密码错误，请重试'
        : error.message;
      resetBtn();
      return;
    }
    // 登录成功，onAuthStateChange 自动触发
  } catch (e) {
    if (e.message && (e.message.includes('fetch failed') || e.message.includes('NetworkError') || e.message.includes('network'))) {
      errEl.textContent = '网络连接失败，请检查网络后重试';
    } else {
      errEl.textContent = '服务连接异常，请检查配置或稍后重试（' + (e.message || '未知错误') + '）';
    }
    resetBtn();
  }
}

function resetBtn() {
  const btn = document.getElementById('authBtn');
  btn.textContent = '登录';
  btn.disabled = false;
}

// 监听认证状态：仅处理 SIGNED_IN（全新登录）。
// INITIAL_SESSION（页面加载时已有会话）由 db.js 的 DOMContentLoaded 路径处理；
// TOKEN_REFRESHED 等事件直接忽略，避免每小时全量 initCloudData。
supabase.auth.onAuthStateChange((event, session) => {
  if (event !== 'SIGNED_IN' || !session) return;
  if (cloudDataReady) return; // 去重：标志在 db.js，防止与 DOMContentLoaded 路径重复初始化

  document.getElementById('auth-overlay').classList.add('hidden');
  document.getElementById('app-content').classList.remove('hidden');
  initCloudData().then(() => enableRealtime());
});

// 登出：signOut 成功后先执行清理（关 Realtime、清本地缓存/队列/墓碑、重置内存数据），再回到登录页
async function logout() {
  try {
    await supabase.auth.signOut();
  } catch (e) { /* 即使接口失败也执行本地清理 */ }
  if (typeof commitPendingUndo === 'function') commitPendingUndo(); // 撤销窗口内删除在登出清理前落定
  await resetCloudState(); // db.js 提供的清理钩子

  document.getElementById('auth-overlay').classList.remove('hidden'); // 显示登录框
  document.getElementById('app-content').classList.add('hidden');
}
