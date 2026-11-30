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

## 待用户操作（无人值守无法完成）

- [ ] **部署 fans-sync**（tasks 1.7.4）：`npx supabase functions deploy fans-sync --project-ref qcrgrgiyqxaqzzqrauzl`。阻塞原因：CLI 3.4.0 本机静默无输出、2.117.0 依赖解析失败（@ecies/ciphers ETARGET）、无 access token（旧 token 已撤销）。源码已含 GET 分支删除 + OWNER_EMAIL 校验；secret `OWNER_EMAIL` 已配置。
- [ ] 部署后执行三态验证（tasks 1.7.5：本人 200 / 他人 403 / 匿名 401）、登录回归（tasks 1.8.3）与 A 波线上验收（tasks 1.9.x）。
