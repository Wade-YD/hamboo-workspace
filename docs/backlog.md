# Backlog（未闭合缺陷与待办）

来源：Oracle 对 `workbench-hardening-upgrade` 波次 A 的验收审查（2026-11-30，基线 c4cb942 之上的工作树改动）。行号为审查时点，可能漂移。

## P2（可带入后续波次）

- [ ] `db.js` `cloudDataReady` 兼任"初始化进行中"标志：30s 超时解锁后 init 仍在跑的窗口，写入可绕过队列直写（有条目合并兜底不会覆盖云端，但 init 完成时 `setLocalModule` 可能覆盖用户未落库的输入）。建议拆成 `initStarted`（防重入）+ `cloudDataReady`（加载完成才置 true）。（Oracle A 波审查 P2-1）
- [ ] `supabase/functions/fans-sync/index.ts:143-160` fans-sync 读→抓取→整包写窗口：窗口内客户端新增的 metrics 条目会被旧列表覆盖（该端内存仍在，下次写并集带回）、窗口内的删除会被复活（墓碑下次写时再压掉）。单用户低频可接受；D 波收敛：写前重读 / 按 `_del` 过滤。另 CORS `Allow-Methods` 仍列 GET（纯装饰）。（Oracle A 波审查 P2-3）
- [ ] `db.js` `addToQueue` 删旧+插新跨事务非原子：中间关页 → 该模块待同步值整段丢失。修法：单 readwrite 事务内删+put。（Oracle A 波审查 P2-4）
- [ ] `db.js` `resetCloudState` 登出清墓碑+清队列：离线删除未上云时登出 → 删除丢失、条目在他端复活。单用户自用可接受，遇到再修。（Oracle A 波审查 P2-6）
- [ ] 云端 payload 内 `_del` 墓碑云端永不清（90 天裁剪只在合并端进行），删除史缓慢累积。量级小；如做：合并时把超龄墓碑从 payload 一并剔除。（Oracle A 波审查 P2-7）
- [ ] **D 波顺带**：Storage 孤儿对账——addDiet 先传图后建条目、迁移中断/竞态都会产生无引用文件；做一次「JSONB 引用集 vs Storage listing」对账清理（手动/边车脚本）。（Oracle B 波审查 P2-1）
- [ ] 迁移期逐张写的全量序列化开销（stampChanged+快照比对 2 次 JSON.stringify + 整包 IDB 写）：一次性成本随迁移递减，不修；实测卡顿则把进度 toast 降到每 10 张。（Oracle B 波审查 P2-2）
- [ ] 会话中途联网不触发饮食迁移：离线记的 base64 条目要等下次启动 `__onCloudReady` 才转 Storage；如需即时收敛，在 `online` 监听队列排空后补调 `migrateDietImages()`。（Oracle B 波审查 P3-2）
- [ ] 导入前快照的失败警告是死代码：exportBackup 自吞异常，importBackup 的 catch 永不触发；修=preimport 分支 rethrow 或文案合一。（Oracle D 波审查 P2-1）
- [ ] 导入汇总口径虚高：`await cloudSave` 实为防抖入队，alert 统计的是入队数非落库数；文案宜改「已开始导入，数据稍候自动刷新」。（Oracle D 波审查 P2-2）
- [ ] 在线导出可能漏未同步改动且刷新备份时钟：降级态下队列里的本地编辑不进备份，摘要无标注，14 天提醒被假备份哑掉；修=导出前查 `getQueue().length`/`cloudDegraded` 并标注。（Oracle D 波审查 P2-3）
- [ ] 导出类型校验对新库误报：fromCloud 下从未写过的模块 `v===undefined` 记入 bad 触发「类型异常」虚警；修=undefined 且 fromCloud 视为空模块。（Oracle D 波审查 P2-4）
- [ ] delPhoto commit 的 async 形态脆弱（try/catch 只捕获同步抛错）：固化「commit 同步、异步自带 catch」或 `Promise.resolve(j.commit()).catch(...)`。（Oracle D 波审查 P2-6）
- [ ] preimport 文件名用 UTC 口径与常规备份本地日期不一（UTC+8 晨间差一天）；统一本地时间。（Oracle D 波审查 P2-7）
- [ ] 净增粉 0 显示"-"把合法 0 增与无数据混同（月/季表与 CSV）：0 显示 `±0`。（Oracle D 波审查 P2-8）
- [ ] delDiet 不清理 Storage 文件（delPhoto 删、饮食只墓碑元数据）：B 波起即如此，孤儿对象；与 Storage 对账项一并处理。（Oracle D 波审查 P2-9）
- [ ] toast 淡出后按钮 pointer-events 仍 auto 可点（无害但有卫生问题）：showToast 超时里顺带 remove 按钮。（Oracle D 波审查 P2-10）
- [ ] 撤销窗口内他端 Realtime 推送：删除先落定后仍有 ~0.5-1s 闪回（commit 走 180ms 防抖未上云，cloudLoad 立即拉回旧远端）；终态正确，可选优化=pending 模块的 cloudLoad 结果延迟到窗口结束后应用。（Oracle D 波复审新发现 1）
- [ ] 登出前 5s 窗口内的删除传播丢失：commit 防抖未落时 resetCloudState 已清墓碑/队列，下次登录 mergeById 并回（数据不丢，重删即可）；根治=logout 绕过防抖同步落定，或 resetCloudState 保留本会话新增墓碑跨登录重放。（Oracle D 波复审新发现 2）
- [ ] onclick 内插约束（备忘）：`onclick="f('${id}')"` 中 id 必须永远是 uid() 字母数字——esc() 的 &#39; 在 JS 字符串上下文会先实体解码，用户自由文本塞进去仍可闭合字符串注入；远期迁 data-* + 事件委托。（Oracle E 波审查 P2-3）
- [ ] pgLimit 不随登出重置：登出→同页登录后上一会话「加载更多」展开量保留（纯外观）；可在登录完成路径加 `pgLimit=PG_PAGE`。（Oracle E 波审查 P2-4）
- [ ] **下次改 db.js 前必做**：契约自检——SW 未变时 SWR 会命中缓存里的旧 db.js，而 index.html 是 network-first，会重现「新 HTML + 旧 js」错配（controllerchange 不触发）。方案：启动区检查 `typeof window.cloudSave!=='function' || typeof window.markDeleted!=='function'` → sessionStorage 一次性守卫 → `caches.keys()` 全删 → reload。（Oracle 热修复复核建议；需单独验证后上线）
- [ ] SWR 下静态资源无版本戳：长期方案可给 `<script src="db.js?v=...">` 加构建/发布戳，或回归「cache-first + 每次改 js 必 bump」，二选一需决策。（同上，来源 Oracle 热修复复核）

## 待用户操作（无人值守无法完成）

- [x] ~~部署 fans-sync~~ → **2026-12-01 已通过 Dashboard Code 页完成部署**（Monaco `setValue` 注入，逐字校验 6585 字符；Last deployed a few seconds ago）。无需 CLI/access token。
- [x] ~~三态验证~~ → 线上实测：无令牌 **401** / 非所有者（hamboo.test.v2 会话）GET+POST 均 **403**，旧 GET 分支已消失（若未部署会返回账号列表）。**所有者 200 待真实账号点一次同步确认**。
- [ ] 登录回归（tasks 1.8.3）与 A 波真机验收（tasks 1.9.x）仍需用户双设备执行。
