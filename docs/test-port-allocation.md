# 测试端口分配约定（DEV-130，2026-12-01）

> 背景：多套件固定端口（8797/8813/8823/8941 等）并行夜跑互撞两晚实锤——同机多个
> agent worktree 并行自测时，`EADDRINUSE` 直接把首轮拉起打崩（或更糟：静默串台）。
> 本文件是测试面回环端口的唯一分配事实源；新增/改动绑定端口的测试一律先查本表。

## 约定（按优先级）

1. **能随机就随机（新套件首选）**：绑定口用 `18000 + Math.floor(Math.random() * 2000)`
   （18000-19999 段），URL 从变量推导。先例：`tests/test-awaituser.ts:148`（注释在案：
   「固定 8799 实测被前次子进程泄漏占用」）。随机口对「同套件跨 worktree 并行」是
   **概率性隔离**（~1/2000/对，非零——18000-19999 带内有在住绑定者，见下注记），
   固定口对该场景无解。较旧带的改善幅度按口径可推导（互审 A P3-4 修正，原「15-100
   倍」下界无出处已废）：同式窗宽比 **5×~50×**（旧随机窗 40-400 槽→新窗 2000 槽，
   2000/400～2000/40）；对固定口撞口概率约 **11.9×~13.8×**（旧带固定口地带 22/400=5.5%
   （表建时点 19/400=4.75%）→新带固定在住 8/2000=0.4%，r2 级联重算）；**聚合轴非
   改善轴**（在住者彼此全并行逐对求和 ≈13.4%/轮〔23 成员级联补算 2026-12-02；r2 20
   成员时点 10.4%、原 6.3% 低报〕，见下注记末段）。
   - 就绪探针必须验身份：spawn 子进程的套件，探活走 `GET /api/relay-name?token=<自家token>`
     （token 闸：错 token 401）——裸 TCP connect 验不了身份，口被他人持有时探针假绿、
     后续断言全打到别人的 relay 上（11-30 夜 272 实锤：8800+random(400) 抽中 8821 被
     bench-s3-r3-storm 持有，WS 连 soak relay 吃 401，审计红 1）。
   - 旧带迁移注记（2026-12-02 port-band-migrate）：`test-272-source-name.ts`
     （旧 `8800+random(400)`，与固定口地带重叠的肇事点）与 `test-lan-boot.ts`（旧
     `4200+random(3000)`，跨 4200-7199 未登记带）已迁入本段，探针同步改 token 握手。
   - 带内在住者注记（2026-12-02 port-band-88xx-sweep 实勘＋port-band-ledger-fix 补登＋
     r2 返修补登 18731-33，互审 B P2-①/A·B 双路 P1）：随机带非真空——**真绑定者 23**
     （绑定形态口径见约定 4；r2 时点 20，2026-12-02 xmsg-nonce-followup 增 xmsg-e2e 三口
     →23，聚合分解的时点口径见文末级联补算注记；逐条 file:line 复核于 2026-12-02/r2；
     2026-12-10 portwin 漂移收口批再增 7 口→**30**——test-wakeup B2/B3＋dev198 三口＋
     dev218 两口，见文末聚合轴增量补算注记；2026-12-11 portrec r3 全量重清点批再增
     5 口→**35**——dev205 三口＋dev216/dev219 各一，见 ②增记二与文末聚合轴增量补算
     注记二）：
     ①固定口 8：18787（test-m-graceful，本表登记）/18899（test-retired-live，
       本表登记——2026-12-07 DEV-250 补行）/
       18901（test-board-persist-channel，本表登记——2026-12-07 DEV-240 补行）/
       18923（scripts/diag-blank-webkit.mjs，本表登记——2026-12-07 DEV-250 补行）/
       18925（relay/scripts/diag-dev125-replay-ts.ts，本表登记——2026-12-07 DEV-250
       补行）/18731/18732/18733
       （scripts/test-patrol-standalone.sh:65/:100/:117 三腿 stub-bridge——:62
       `http.server.HTTPServer(("127.0.0.1", argv[1]))` 真绑定，同 diag 类手动脚本；
       9ebc25f2〔2026-11-28 #171〕入仓早于 sweep；r2 补登〔互审 A/B 双路 P1〕）；
     ②同带随机 7（原 8——`test-plugin-e2e.mjs` 化石件 2026-12-07 DEV-240 F 批删除退役，
       19400 窄窗口随删；下文 r2/级联时点算式仍含其「3 对随机×随机各 1/2000＋盖 0 口」
       贡献，保留作删前推导链，成员数以本行为准）：
       `relay/tests/test-watchagent.ts:169`（18790+(pid%500)，in-proc
       startServer；pid%500 均匀性注记〔r2 复审 P3·记录性〕：pid 分配非独立均匀源，
       跨 worktree 并行时模值分布无保证——下文 ~1/500 系单进程理想化口径）/
       `test-linkquality.ts:162-166`（18300+random(500)，startServer）/
       `test-dutywire.ts:190-192`（18400+random(400)，startServer）/
       `test-reviewfindings.ts:246`（18800+random(400)，startServer）/`relay/scripts/
       repro-alive.ts:16`（18820+random(400)，脚本起真 relay、REPRO_PORT 可覆写）/
       `scripts/test-release-supply.sh:51`（18000+random(2000)）/
       `deploy/ecs-cc-apk/test_serve.py:336`（18000+(pid+ts)%2000）——窄窗对 ①8 固定口
       逐套件对齐（r2，互审 A P3-2；每抽 1/窗宽 命中窗内各口）：watchagent[18790,19289]
       盖 18899/18901/18923/18925（4 口，~1/500）；linkquality[18300,18799] 盖 18731/
       18732/18733/18787（4 口，~1/500）；dutywire[18400,18799] 盖同 4 口（~1/400）；
       reviewfindings[18800,19199] 与 repro-alive[18820,19219] 各盖 18899/18901/18923/
       18925（4 口，~1/400）；plugin-e2e[19400,19489] 盖 0 口；全宽 6 者（release-supply/
       test_serve/awaituser/272/lan-boot/readonlykill；r2 时点口径——③ xmsg-e2e 三口入后
       全宽绑定口共 9，见文末级联补算注记）盖全部 8 口（各口 ~1/2000）；
       ②增记（2026-12-10 portwin 清偿批·FK-3 同型全仓复扫带出）：r2/级联清点（23 成员）
       **之后**入带未登记者 4——非漏扫系台账漂移（入库均晚于 2026-12-02 实勘与 12-03
       下划线式增补时点），聚合轴算式未随录（成员时点口径仍以上文为准，撞面增量留下次
       清点批收口——〔已销项 2026-12-10 夜班 coverage 批三：聚合轴增量补算注记（文末）
       收口，成员 23→30、链 268→410.5/2000≈20.5%/轮〕）：`test-wakeup.ts` B2 腿（DEV-178 池件②）:2317 `19_100+random(800)`
       →窗 [19100,19899]＋B3 腿（hygiene2/DEV-200 件②）:2367 `19_900+random(800)`→窗
       [19900,20699]，均 startServer 真绑定（:2322/:2372；npm 腿 test:wakeup＋ci.json
       matrix 层；同件 :896 `18100+random(800)` 系进程内 cfg 非绑定，③ 类）；B3 窗溢出
       本带上界 19999（100 口落 20000-20699 带外无主区——实况无害、式样失范），且两窗
       恒不相交疑为刻意避同件互撞，**不迁**（迁入带内反与 B2 交增添险）；对齐面：B2 盖
       0 固定口（8 固定口全≤18925），与 watchagent 窗交 190 口、reviewfindings 交 100
       口、repro-alive 交 120 口、全宽带者各交 800 口；B3 仅与全宽带者交 100 口
       （[19900,19999]）。另全带抽口 spawn 真绑定两处：`test-dev198-s3r1-proc.ts`（:38 起
       randPort 18000+random(2000) 三口 Set 去重——12-09 修⑥，npm 腿＋ci.json matrix）／
       `relay/tests/dev218-r2-realform.mjs`（:51-53 randPort 全带 EDGE/RELAY 两口——12-06
       一次性 harness 无注册，dev218-evidence 内 19236 系其历史抽取落档非口值常量）。
     ②增记二（2026-12-11 portrec r3 全量重清点批——12-02 清点后入带漂移第二批收口）：
     r2/级联（23）/portwin·cov3（→30）之后入带未登记者 **5 口**，三件均**自注「登记随机带
     （docs/test-port-allocation.md）」而台账成员面未回写**（作者按约定 1 选带、未登本表——
     12-10 portwin 批只扫 FK-3 同型探针口未扫新绑定者，漂移主因）：`test-dev205-cloud-probe.ts`
     （2026-12-07 入，矩阵键 test:dev205-cloud-probe）:90 randPort 全带**三口**——:108
     BRIDGE_PORT（startCloudServer 真绑定）＋:112 proxyPort／:165 proxy6Port（SwitchProxy
     listen 真绑定），三口**独立抽取无 Set 去重**（口内 C(3,2)=3 对自撞面 3/2000——dev218
     同形态、dev198 修⑥未复刻，撞口自红先例 r15；修⑥式去重留代码批候选，本批纯 docs 不动码）；
     `test-dev216-turnspool-isolation.ts`（2026-12-07 入，矩阵键 test:dev216-turnspool）:49
     randPort 全带一口（:117 spawnRelay 真绑定——CCR_PORT 注入 src/index.ts，约定 1 spawn
     形态）；`test-dev219-turnspool-env.ts`（2026-12-09 入，矩阵键 test:dev219-turnspool-env）
     :57 randPort 全带一口（:206 spawnRelay 同形态；:86 listen(0) OS 派生口不属登记口径）。
     聚合轴增量见文末聚合轴增量补算注记二。
     ⑥旧带补登记增记（2026-12-11 port-ledger-recount 批〔PR #446〕——8790-8899 段宽式
     复扫带出；与 r3 批〔PR #444〕同日平行件，②增记二/④类新归类/聚合轴注记二/行漂修正
     四组 r3 批已先行入账，本段仅录 r3 未及增量＋逐处核验）：
     **真绑定**——`8891/8892`：`test-cbs.ts:28` `PORTS={A:"8891",B:"8892"}`（:38/:80
     startRelay spawn 真 relay ×2 双实例——cbs 冷启动窗套件；2026-11-28 DEV-38 入库＝
     表建时点漏登，本批补表行）；`8819` 第二使用者：`test-clientsrc.ts:393`
     （`CCR_PORT=CCR_TEST_PORT||"8819"`＋:406 startServer 真绑定——2026-12-08 DEV-254
     入库＝12-02 后新入旧带真绑定，与 bench-s2b-resume 同口双绑定〔第二使用者注记挂单，
     哪方迁移后定；本地可 `CCR_TEST_PORT` 错开（约定 3 同族），CI 独立 runner 无互撞〕）。
     ④类未分类补登（r2 时点仅作类排除未逐处枚举，本批收口；逐处核验零 listen/spawn）：
     awaituser:491 cfg2 8811／pmseat:102/:146 mkCfg(8821)/mkCfg(8822)〔spawn 面＝sleep
     夹具〕／dutywire:112 mkCfg(8831)〔:198 startServer 用的是 ② 18400 随机口 cfgF〕／
     aggregatev2:86 8978／boardfix:86 8801／domstep1:121 8801／observe3:246 8801／
     planlane:114 8813／prchip:107 8814（均约定 4 cfg 非绑定字面量——8811 与 e2e-account
     真绑定同值不冲突：非绑定不占口）／bridge:1360 "8888"（fakeLog fixture 比较值）／
     doctor.mjs:280/:286 [8787,8788,8800]（生产探针目标非绑定）／bench baseline
     `mean:376.18555`（18555——小数位数值巧合，同 "kept=18930" 族）。
     ③同式约定-1 5（口数 7）：`test-awaituser.ts:148`（18000+random(2000)，startServer）——r3 行漂自 :132／
       `test-272-source-name.ts:73`（spawn 真 relay）/`test-lan-boot.ts:56`（spawn 真
       relay）/`test-readonlykill.ts:100`（CCR_PORT 随机＋startServer）/`test-xmsg-e2e.ts`
       （三子机口 Set 互错开，spawn 真 relay——2026-12-02 xmsg-nonce-followup 自 8871-8873
       固定口迁入，PR #222 互审B P2-①；token 同批掺 nonce＋就绪探针验身份＋活性断言）。
     互审清单中 18931 当前 tip 实勘未命中（18xxx 宽式全仓字面量唯一命中为本文件自身）；
     18731-33 系 r1 复扫宽式 `8[89][0-9][0-9]` 对 18xxx 带结构性失明所致漏网（r2 已补登
     于①，互审 A/B 双路 P1）。随机口与固定在住者互撞概率：全宽带者 ~1/2000/对口、窄窗
     带者对窗内口 ~1/400~1/500（见上逐套件对齐）——概率性隔离非免疫；**聚合轴（r2 重算＋
     2026-12-02 port-ledger-increment 23 成员级联补算，互审 A P1/B P2-1：原「(C(12,2)+
     12×5)/2000≈6.3%」按全带宽假设低报）**：随机绑定者两两＋对 8 固定口，按实际窗宽逐对
     求和（每对 P=overlap/(w₁·w₂)；随机×固定=口在窗内则 1/w）——r2 20 成员时点（12 个
     随机绑定者）≈**208/2000≈10.4%/轮**，xmsg 三口入（成员 20→23）级联补算后
     ≈**268/2000≈13.4%/轮**（算式见文末级联补算注记）——r2 分解推导：随机×固定 140/2000（窄窗 5 组
     92/2000〔watchagent 4 口/500＋linkquality 4 口/500＋dutywire 4 口/400＋
     reviewfindings 4 口/400＋repro-alive 4 口/400，折 16+16+20+20+20〕＋全宽 6 组
     6×8/2000=48＋plugin-e2e 0）；随机×随机 68/2000（全宽×全宽 15 对＋全宽×窄窗 36 对
     均恰 1/2000；窄窗×窄窗 ≈17/2000：linkquality×dutywire、watchagent×reviewfindings、
     watchagent×repro-alive 各 1/500，reviewfindings×repro-alive 380/(400·400)≈1/421，
     watchagent×linkquality 10/(500·500)=1/25000、watchagent×dutywire 10/(500·400)=
     1/20000，余 9 对窗不相交=0）。粗口径 C(20,2)/2000≈9.5% 仅量级参考（**取轴＝C(n,2)
     全成员全对**：含 28 对不可能互撞的固定-固定对、含 test_serve；23 成员级联后
     C(23,2)/2000≈12.7%）；test_serve 为 ECS 面不属本仓矩阵，剔除则 189/2000≈9.45%/轮
     （**取轴＝逐对精确求和、剔除 test_serve**——与 9.5% 非同轴不可直接比较，同轴对照
     为 10.4%〔精确求和·含 test_serve〕；其贡献 8+11=19/2000；23 成员时点剔除后 246/2000≈
     12.3%/轮，贡献 8+14=22/2000——见文末级联补算注记）。10.4%（23 成员 13.4%）≈旧带
     固定口地带撞口 5.5% 的 1.9×（23 成员 2.4×）——「在住者彼此」轴非改善反劣化（窄窗
     堆叠＋固定口增至 8＋随机绑定者 12→15）；新带的
     改善在「新来者 vs 稀疏在住」轴（8/2000=0.4% vs 旧带 22/400=5.5%），不在「在住者
     彼此」轴，带内真绑定者再增则聚合风险近似线性上升。在住者记账起单引用本注记。
     级联补算注记（2026-12-02 xmsg-nonce-followup 迁入＋port-ledger-increment 补算）：
     test-xmsg-e2e 三子机口自 8871-8873 固定口迁入本带（成员 20→23，见③；其 8871 原与
     test-tauritrust 双注册、8872/8873 零登记，登记表 8871 行已注迁出）——三口经 Set 自
     全带抽取且互错开（`relay/tests/test-xmsg-e2e.ts:60`，`while(s.size<3) s.add(18000+
     Math.floor(Math.random()*2000))`，三口恒不重），按 r2 同款逐对求和级联重算：随机×
     固定 +3 口×8 口/2000=24（各口全带盖满 8 固定口）→164/2000；随机×随机 +3 口×12 旧
     绑定者=36 对、每对恰 1/2000（全宽×任意窗宽：overlap=w，P=w/(2000·w)=1/2000；含
     plugin-e2e 3 对 90/(2000·90)=1/2000）→104/2000；口内 C(3,2)=3 对因 Set 互错开=0
     （套件内撞口源头排除——若按「~1/2000/对口」粗计会多报 3/2000，以实算为准）；合计
     **268/2000≈13.4%/轮**（r2 20 成员时点 208/2000≈10.4%，增量 +60/2000=+3.0 个百分点，
     ×1.29）。衔接校核：粗口径 C(23,2)/2000≈12.7%（仍含 28 对固定-固定不可能对）；剔
     test_serve（其贡献 8+14=22/2000）则 246/2000≈12.3%/轮。上文聚合轴两时点数字（r2
     10.4%／现 13.4%）与逐对分解的一致性以本补算为准绳。
     聚合轴增量补算注记（2026-12-10 portwin 漂移收口批·夜班 coverage 批三，承接 portwin 批
     〔PR #421〕②增记「撞面增量留下次清点批收口」挂账——本注记即收口件；漂移四件自含
     备忘：①`test-wakeup.ts:2317` B2 腿 `19_100+random(800)`→窗 [19100,19899]，:2322
     startServer 真绑定；②同件 :2367 B3 腿 `19_900+random(800)`→窗 [19900,20699]
     （带内实效 [19900,19999]），:2372 startServer 真绑定；③`test-dev198-s3r1-proc.ts:78-86`
     randPort 三口 18000+random(2000) Set 去重（spawn/进程内真绑定，12-09 修⑥）；
     ④`relay/tests/dev218-r2-realform.mjs:51-53` randPort 全带 EDGE/RELAY 两口独立抽取
     〔无 Set 去重〕，12-06 一次性 harness 无注册）：四漂移按 r2 同款逐对求和入链
     （成员 23→**30**，增 7 口；plugin-e2e 删件留链口径沿上文体例）。
     **增量合计 +142.575/2000≈+7.1 个百分点**：新×固定 40（B2/B3 窗均高于最高固定口
     18925＝各 0；dev198 3 口×8/2000=24＋
     dev218 2 口×8/2000=16）；新×旧随机 89.95（B2：全宽 9 口各 1/2000＋watchagent 190/
     (800·500)=0.95＋reviewfindings 100/(800·400)=0.625＋repro-alive 120/(800·400)=0.75＋
     plugin-e2e 90/(800·90)=1/800=2.5，小计 13.825；B3 带内实效窗 [19900,19999] 100 槽：
     全宽 9 口各 100/(800·2000)=0.125，小计 1.125；dev198 3 口对旧随机 15 口各 1/2000=45；
     dev218 2 口同式=30）；新×新 12.625（B2×B3 窗不相交=0〔刻意避同件互撞，portwin 批已核〕；
     B2×dev198/dev218 全宽 5 口各 1/2000=5；B3×同 5 口各 0.125=0.625；dev198×dev218
     3×2 对全宽全宽=6；dev198 三口 Set 去重口内 3 对=0；**dev218 两口独立抽取无去重，
     自对口 1/2000**——与 dev198（FLAKE-MATRIX 12-09 修⑥ Set 去重）同型不同命，一次性
     harness 未复刻修⑥，撞口自红形态与 r15 dev198 案同源）。**30 成员链合计
     ≈410.5/2000≈20.5%/轮**（粗口径 C(30,2)/2000≈21.8% 同轴量级对照）。剔轴（沿 test_serve
     先例）：剔 test_serve（ECS 面非本仓）−28.125→382.4/2000≈19.1%；剔 dev218（一次性
     harness 无注册·非矩阵面）−57.25→353.3/2000≈17.7%；剔 plugin-e2e（12-07 已删件，
     全贡献 16.5：旧对 9＋新对 7.5）→394.0/2000≈19.7%；三剔（矩阵活面，双扣对回补 5：
     pe×ts 1＋pe×dev218 1＋ts×dev218 2）≈313.6/2000≈15.7%/轮。增量主成因＝全带抽口者
     +5 口（dev198/dev218，对全体 30 成员近乎线性叠加）——「带内真绑定者再增则聚合风险
     近似线性上升」的上文预判在此兑现；B3 溢出带外 100 槽仅稀释自身撞面（窗宽 800 按
     全宽计会高报，本注记按带内实效 100 槽入算）。
     聚合轴增量补算注记二（2026-12-11 portrec r3 全量重清点批，承接 ②增记二五口——成员
     30→**35**，增 5 口均全宽带独立抽取）：**增量合计 +155.625/2000≈+7.8 个百分点**：
     新×固定 5×8/2000=40（五口全宽带各盖满 8 固定口）；新×旧随机 105.625（每口对 21 个
     全交窗旧随机各 1/2000＋B3 带内实效 100 槽者 100/800=0.125——21×5＋0.625）；新×新
     C(5,2)=10 对全宽带×全宽带各 1/2000（dev205 三口**无 Set 去重全对计入**——dev218 同
     形态，撞口自红先例 r15）。**35 成员链合计 ≈566.1/2000≈28.3%/轮**（粗口径
     C(35,2)/2000≈29.8% 同轴量级对照）。剔轴（沿 test_serve 先例，35 成员时点重算）：
     剔 test_serve（贡献 8＋25×1＋0.125=33.125）→533.0/2000≈26.7%；剔 dev218（16＋
     2×24.125＋1=65.25）→500.9/2000≈25.0%；剔 plugin-e2e（盖 0 固定口＋B2 2.5＋全宽带
     19 口各 1=21.5）→544.6/2000≈27.2%；三剔（双扣对回补 5：ts×dev218 2＋ts×pe 1＋
     dev218×pe 2）≈451.25/2000≈22.6%/轮（矩阵活面）。增量主因＝全带独立抽口者 +5 对
     全体成员近乎线性叠加（「带内真绑定者再增则聚合风险近似线性上升」预判二次兑现）；
     dev205 三口去重缺位与 dev218 同型——修⑥式 Set 去重留代码批候选，本批纯 docs 不动码。
2. **必须固定口（可复现/断言引用口值）**：在 8790-8899 段取**无主口**，在本表登记，
   一口一套件。同口第二使用者即互撞事故。
3. **8787 永远不占**：生产 relay 口。`loadConfig()` 缺省 `CCR_PORT ?? 8787`——未钉
   `CCR_PORT` 就 `startServer()` 的套件在开发机上会撞生产（CI runner 无生产不受影响）。
   开发机上 `~/.cc-deck/relay-env.json` 若带 `CCR_PORT` 会被 `loadConfig` 吃进（历史
   「test-bridge 默认 8798」 folklore 的真实来源；此为白名单前时点机制——今日该文件仅
   boot-env 五键灰度白名单经此通道〔`relay/src/boot-env.ts` GRAY_KEYS：READ_MODE/
   WRITE_MODE/SESSION_IMPORT/BOOT_FROM/EVENTS_ARCHIVE〕，`CCR_PORT` 置入只落未知键
   warn 被忽略、到不了 `loadConfig`，该 folklore 通道已断），套件自钉 env 才是确定性来源。
   **test-bridge 覆写键＝`CCR_TEST_PORT`（#220 迁移登记，2026-12-02）**：
   `test-bridge.ts:73` 强赋值
   `process.env.CCR_PORT = process.env.CCR_TEST_PORT || "8798"`（仓内自钉 8798，
   外部 `CCR_PORT` 不再穿透）；并行错开：`CCR_TEST_PORT=x npm run test:bridge-a`（须在
   `relay/` 目录下执行——bridge 族 script 挂 relay/package.json，仓根无此键。P1③
   2026-12-10 起 test:bridge 单键拆五段键 test:bridge-a/b/c/d/e——同一文件 `--seg=`
   段门、同钉 8798，五段本地并行同样要 CCR_TEST_PORT 错开；无参直跑
   `npx tsx tests/test-bridge.ts`＝全量回归口径不变）。
   原 `CCR_PORT` 覆写键已退役（强赋值吃掉外部值、仓内无调用方；test:75r 用
   env -u 免疫不受影响）——旧习惯 `CCR_PORT=x npm run test:bridge-*` 静默失效
   （仍落 8798），后来者勿再踩。
4. **cfg 字面量 `port:` ≠ 绑定**：`{ port: 8797, ... }` 只构造 `RelayConfig` 不监听；
   只有 `startServer()` / `startCloudServer()` / spawn 真 relay（`CCR_PORT` 注入子进程
   `src/index.ts`）才占口。排查互撞时只看绑定者。mock 字面量批已全量行尾标注
   「非绑定：mock 字面量」（2026-12-03 cfg-8797-sweep，18 处 cfg＋m1 CLI `CCR_PORT`
   一处）；**值保留 8797 勿改 0**——`SessionManager` 经 `resolveEnvScope(port)` 消费
   port（8787→production、其他正口→sandbox、`<=0`→unknown），改 0 会把权限审计
   environment 从 sandbox 翻成 unknown（语义变更）；grep 8797 命中＝真绑定
   （test-cloud）＋已标注 mock 面，噪音已自描述。**客户端定位 env（探针目标口）同须
   避窗**——探针口落进任何绑定窗即「连上活服务」型撞口（非 EADDRINUSE 形，静默
   改 curl 语义）：watchagent ⑤-d 探针口原 18995 落自家窗 [18790,19289] 内，
   pid%500==205 时 spawnSync 阻塞事件循环+curl 连自家 ws-server 无应答 → 15s
   timeout status=null 假红（CI run 48335478877 实红，2026-12-10 定性，flake
   台账 FK-3；迁 8898 无主口，登记表见下）。
5. **裸跑口径一律走 `scripts/cc-bare.sh`（ccrenv-bare-harden，2026-12-04）**：跑验/复现要
   「干净 env」时 `cd relay && ../scripts/cc-bare.sh npx tsx tests/<suite>.ts`——helper exec 前
   剥掉继承 env 里**全部** `CCR_*`（worker 会话 env 实测带 10+ 只外层泄漏，`CCR_DATA_DIR`
   等行为转向键被泄漏值命中即改测试所见行为）；确需外层键的场景用前导赋值显式设回：
   `../scripts/cc-bare.sh CCR_X=1 npx tsx …`。只用于一次性测试/跑验进程——长驻沙盒服务
   需自钉隔离键后再起，裸跑起 relay 会落缺省生产口/数据目录。替代旧 `env -u` 手写长串
   （历史形态 1~5 键不等，口径外键不覆盖，退役）。

## 当前固定口登记表（绑定者为准，2026-12-01 实勘）

| 端口 | 绑定者 | 层 | 备注 |
|---|---|---|---|
| 8787 | （保留生产） | — | `loadConfig` 缺省口；测试禁占 |
| 8792/8793 | test-delta-projection | matrix | 桥/relay |
| 8795 | test-relfix-s4 | watch | 桥（startCloudServer）；2026-12-07 DEV-259 迁口批注册入 watch（DEV-234 B2 池清偿）——LAN relay 腿原 8796 与 test-xmsg-e2e 同口双绑定（#225 回执发现＋互审B 亲核、2026-12-02 port-ledger-increment 登记），本批迁 8846（下行），桥腿不动；test-p81-wiring cfg 8795 非绑定字面量（DEV-246 注记：mkCfg port=8795 仅为 resolveEnvScope sandbox 判定，零 listen/spawn，同约定 4——勿因撞数改值） |
| 8796 | test-xmsg-e2e | watch | 桥腿真绑定（`test-xmsg-e2e.ts:50` `BRIDGE_PORT=8796`，startCloudServer——原注 :47 系行漂移，2026-12-07 DEV-259 迁口批复核修正）；2026-12-07 DEV-259 迁 relfix-s4 LAN relay 腿去 8846 后归本套件独占（原「同口两绑定者·是否迁口裁决留后续单」挂账销项）；test-pmwake-target cfg 8796 非绑定 mock 字面量（DEV-239 注记：零 startServer/spawn，port 仅经 resolveEnvScope 分 sandbox——勿因撞数改值）；cloud-bridge/scripts/test-cloud.ts:259 C3 腿 `startCloudServer(8796,…)` 手动件真绑定（:150 B 腿另绑 8799）——非套件无注册，登记备查（同 8819 bench 例，本批实勘新发现）；test-p9-killswitch 头注 8796 非绑定避让声明＋cfg 字面量（DEV-258 注记：零 listen/spawn，同约定 4）；test-notify2 cfg 8796 非绑定 mock 字面量（DEV-258 注记：同 pmwake-target 形态，零 startServer/spawn——勿因撞数改值） |
| 8797 | test-cloud | matrix | 桥；17+ 套件 cfg 字面量 8797 不绑定——已批行尾标注「非绑定：mock 字面量」（2026-12-03 cfg-8797-sweep；值保留勿改 0，见约定 4 resolveEnvScope 注记） |
| 8798 | test-005-cloud＋test-bridge-a/b/c/d/e | watch/matrix | 桥；**同口多绑定者**：bridge 族（P1③ 2026-12-10 拆五段键，同一 `test-bridge.ts:73` CCR_PORT 强赋值钉 8798——CI 五腿各在独立 runner 无互撞，本地并行须 CCR_TEST_PORT 错开；原 test:bridge 单键已随拆退役）——与 test-005-cloud（watch 层常驻口）本机并行即 EADDRINUSE，错开走 `CCR_TEST_PORT`（约定 3） |
| 8799 | test-ws | matrix | `CCR_PORT` 口；原 8799 五家互撞（account/approve-card/clidead/fb14/snapshot-parity），DEV-130 已迁出五家（snapshot-parity 的 8799 relay 腿同批迁 8842——DEV-130 审查 P3-1 记数笔误，DEV-136 改） |
| 8801/8802 | test-settings-ws | matrix | spawn 真 relay 四块之 A/B（startServer 进程退出即释放；D 块 8804 见下——2026-12-11 r3 补登）；DEV-136 实勘补登 |
| 8803 | test-settings-ws | matrix | C 块 spawn 真 relay（startServer 进程退出即释放）。原与 test-readonlykill（tmux 腿）同口两绑定者（DEV-136 实勘补登）——DEV-148 迁 readonlykill 去随机段（约定 1），复归一口一套件；boardlife cfg 字面量 8803 不绑定（约定 4，代码注记在案） |
| 8804 | test-settings-ws | matrix | D 块（W2-7 主题偏好全端同步真链路）spawn 真 relay（bootRelay 同 A/B/C 块：端口预检＋token 掺 nonce）；2026-11-30 借鉴批 A 入——晚于表建实勘口径、12-01 建表时表原记「三块」漏登 D 块，2026-12-11 r3 重清点补行（A/B 行「三块之 A/B」同批纠为四块） |
| 8811/8812 | e2e-account（手动 e2e 脚本） | diag | `relay/scripts/e2e-account.mjs:46-47` spawnRelay 双本地 relay 固定口（W-ACCOUNT 批 A：生产 CF Worker 真桥＋双 headless Chrome 真点击，须账号凭据手动跑）；2026-11-17 入仓早于建表——r1 宽式对 scripts/ 手动件甄别未及漏扫，2026-12-11 r3 重清点补登（非套件无注册，登记备查同 8819 bench／18923 diag 例） |
| 8813 | test-s2b-devwatchdog | matrix | 桥 |
| 8814 | test-delidem | matrix | 原行「无脚本直跑」过时——已注册且在 matrix 层（DEV-234 盘点纠行） |
| 8816 | test-s2b-resume-yield | watch | 桥 |
| 8819 | bench-s2b-resume＋test-clientsrc | bench/matrix | 桥（bench 非套件，登记备查）；**同口第二使用者**：test-clientsrc（matrix）`:393 CCR_PORT=CCR_TEST_PORT||"8819"`＋:406 startServer 真绑定（2026-12-08 DEV-254 入库——12-02 后新入旧带真绑定，2026-12-11 port-ledger-recount 批〔PR #446〕复扫带出；同机并行 bench＋矩阵腿才互撞，本地可 `CCR_TEST_PORT` 错开，CI 独立 runner 无互撞——同口双绑定挂单，哪方迁移后定） |
| 8823 | test-s3-r1-netfail | matrix | S3 链云桥；inject-revive 原此口互撞，DEV-130 迁 8847 |
| 8841/8842 | test-snapshot-parity | watch | 桥/LAN relay；原 8798/8799（DEV-130 迁） |
| 8843 | test-approve-card | matrix | 原 8799（DEV-130 迁） |
| 8844 | test-clidead | matrix | 原 8799（DEV-130 迁） |
| 8845 | test-fb14 | watch | 原 8799（DEV-130 迁）；DEV-239 修锚（缺 CCR_ARTIFACTS_DIR 钉致建团腿被 test-data-guard 拒，补钉 47/47）＋注册入 watch |
| 8846 | test-relfix-s4 | watch | LAN relay 腿（`CCR_PORT` 注入＋startServer）；迁自 8796（2026-12-07 DEV-259：与 test-xmsg-e2e 桥腿双绑定裁决件——8790-8899 段无主口实勘选定，全仓 grep 零命中）；桥腿 8795 见上两行 |
| 8847 | test-inject-revive | watch | 原 8823（DEV-130 迁，与 S3 云桥夜间互撞实锤口）；DEV-232 修锚（bootfast2 三行 runBootScan 锚＋#276 firstRead 接管帧生产序适配）65/65 后注册 npm 腿＋ci.json watch 层 |
| 8848 | test-t1a-relay-tenant | watch | 桥；原 8795 与 relfix-s4 互撞（DEV-130 迁）；DEV-234 裸件收编入 watch |
| 8851 | test-account | matrix | 桥；原 8799（DEV-130 迁） |
| 8871 | test-tauritrust | watch | xmsg-e2e 原同口第二绑定者（bootPeer 固定口，未登记）；2026-12-02 xmsg-nonce-followup 迁随机带（约定 1）后归 tauritrust 独占；DEV-234 裸件收编入 watch |
| 8891/8892 | test-cbs | matrix | 双 relay 实例沙盒（test-cbs.ts:28 `PORTS={A:"8891",B:"8892"}`，:38/:80 startRelay spawn 真 relay ×2——cbs 冷启动窗套件）；2026-11-28 DEV-38 入库——**表建时点漏登**（12-01 实勘未及），2026-12-11 port-ledger-recount 批〔PR #446〕补行 |
| 8893 | test-artifacts | watch | DEV-239 定性收编：DEV-234 直跑红经基线边界实证＝pre-#300 复现、#300-#302 单源收敛后自愈（38/0），注册入 watch |
| 8896 | test-artifact-view | watch | DEV-234 裸件收编入 watch |
| 8897 | test-subfanout | watch | 原行误标 matrix——实为无脚本裸件（三层皆无），DEV-234 收编入 watch 并纠行 |
| 8898 | test-watchagent | matrix | 非绑定：⑤-d CLI 探针**目标口**（客户端定位 env，约定 4 末段「同须避窗」）；2026-12-10 迁自 18995——原值落本件自家绑定窗 [18790,19289]（18790+(pid%500)），pid%500==205 即自撞：spawnSync 同步阻塞事件循环 → curl 连自家 ws-server（内核 backlog 收下）永无应答 → 15s timeout SIGTERM status=null 假红＝CI run 48335478877 实红（12-10 00:0x 段，rerun 绿；2026-12-10 定性，flake 台账 FK-3）；8898 系 8790-8899 段无主口实勘选定（全仓 grep 零命中——engine-brand:28/session-domain.js:1391 两处系 SVG fill-opacity 数值巧合非口值）；虽非绑定仍登记：防后续套件取此口真绑定后探针语义再翻 |
| 8941 | test-conn-stability | matrix | 原行「无脚本直跑」过时——已注册且在 matrix 层（DEV-234 盘点纠行）；spawn 真 relay；relayDir 直跑根修毕（2026-12-02 conn-stability-probe-fix：`fileURLToPath(new URL(".."))` 上溯式替换 `/scripts/` 残留正则，原 spawn ENOTDIR 直崩）；就绪/空口断言同批挂探针验身份三层腿（lock pid 活+pgid 自家组／lsof 持口者==lock pid／`/api/relay-name` 应答自家 token——约定 1 / PR #217；两轮对抗实证：竞态假绿窗与 macOS specific+wildcard 双 LISTEN 假绿面均被 token 应答腿封死） |
| 8942 | test-tauritrust | watch | 非绑定（约定 4）实证落定——原「是否绑定待修 conn-stability 时一并核」挂起项销项（2026-12-02 conn-stability-probe-fix 复核与 r2 亲核〔互审 A P2〕一致）：全文件唯一「8942」命中＝:1 单号注释 `t-8942b92a`（非口值），实际钉口 CCR_PORT=8871（:41 startServer）——行保留为表成员计数锚；层随 8871 行 DEV-234 收编同步标 watch |
| 18901 | test-board-persist-channel | matrix | 固定口落在随机带内（带内注记①同步列名）；原为带内注记挂名无表行——2026-12-07 DEV-240 C 批收编时补行（重件晋 matrix，登记表以绑定者为准补全）；`CCR_PORT` 缺省 18901（:17），startServer 真绑定 |
| 18787 | test-m-graceful | matrix | 原行「无脚本直跑」过时——已注册且在 matrix 层（DEV-234 盘点纠行）；固定口落在随机带内（port-band-88xx-sweep 互审A P3-2 登记起；行号互审A P3-1 修正）；真绑定=:137 `net.createServer().listen(18787)`（CLI 探活依赖），:76 为 mock 参数值 |
| 18899 | test-retired-live | quarantine | W-RETIRED 验收活 relay（常驻 fixture：沙盒造账＋`startServer` 真绑定，手动跑/CDP 驱动，跑法 `cd relay && env CCR_PORT=18899 npm run test:retired-live`——`test-retired-live.ts:34` CCR_PORT 缺省钉 18899）；npm 腿 test:retired-live（relay/package.json:111），ci.json quarantine 层（时限性·长周期设计态，矩阵本不含）；固定口落在随机带内（带内注记①同步列名）；原为带内注记①挂名无表行——2026-12-07 DEV-250 对账补行 |
| 18923 | diag-blank-webkit（手动诊断） | diag | W-BLK3B（#145）设置页空白·真 WebKit 复现诊断；绑定仅 `--http` 可选腿——spawn `python3 -m http.server 18923` 真绑定（`diag-blank-webkit.mjs:27`），缺省 file:// 形态零绑定；非套件无注册，登记备查（同 8819 bench 例）；固定口落在随机带内（带内注记①同步列名）；原为带内注记①挂名无表行——2026-12-07 DEV-250 对账补行 |
| 18925 | diag-dev125-replay-ts（手动诊断） | diag | DEV-125 诊断 harness（night-arch 只读诊断件）：沙盒种子＋spawn 子进程拉起 `src/index.ts` 真 boot 链（`diag-dev125-replay-ts.ts:28` `const PORT = 18925`、:102 注入 `CCR_PORT`）；`scripts/relay-sentinel.sh:26` 之 18925 为注释内历史哨兵口径非绑定；非套件无注册，登记备查；固定口落在随机带内（带内注记①同步列名）；原为带内注记①挂名无表行——2026-12-07 DEV-250 对账补行 |

表尾注记（零口形态，2026-12-03 stuck-window-branch）：`relay/tests/test-bridge-stuckwindow.ts`
为**零口**件——不 startServer/spawn 真 relay/无任何 listen（约定 4 之外的第三形态：纯
cast 直驱 `sweepStuckInputs()`，会话经 `mgr.ensureExternal` 进程内直建），不入登记表
（本表以绑定者为准）。`CCR_STUCK_AFTER_MS=11000` 组合旋钮自带给 env（与 test-bridge
顶层 2000 互不干扰的前提＝两文件各自进程跑）；运行腿 `npm run test:stuckwindow`
（scripts＋ci.json matrix 双注册，随反方审查 P1 补——裸文件无注册则 CI/本地 sweep
永不执行、覆盖休眠）。

零口形态追加（2026-12-07 DEV-234 裸件收编批）：`test-relfix-s1.ts`/`test-relfix-s3.ts`
同为零口件——进程内 SessionManager+EventBus 集成（无 startServer/listen/spawn），文件内
`CCR_PORT=8791/8794` 仅为 env 卫生钉（约定 4「非绑定：env 钉」类，不属登记口径）；
`test-lanip.mjs`/`test-scan-contract.mjs` 纯单测零口。四件均随批注册入 watch
（`npm run test:relfix-s1` 等），运行腿见 ci.json watch 层。

零口形态追加二（2026-12-07 DEV-240 裸件收编批二/C 批 56 件，清单＝DEV-234 回执 C 段）：
有口绑定件 2——`test-board-persist-channel`（18901 固定口，本批补表行）与
`test-readonlykill`（随机带约定-1 形态，③已注记，无表行；该件本批因 tmux 注入腿
首跑红剔除未注册，口面事实不变）。其余 55 件零固定口面：纯单测零口 48 件（无
startServer/listen/spawn 绑定）；`test-c1-cli`/`test-c3-cli`/`test-cli-scripts` 三件
桩服务走 `listen(0)` OS 派生临时口（无固定值不属登记口径，桩口经 env `CCR_PORT` 传
子进程作连接目标，无撞口面）；`test-c2-report`（T17 `port=1` 连接拒绝无网态，非绑定）；
`test-revexcl`（`CCR_PORT=8899` 客户端 env 钉＋`--dry-run`，非绑定约定 4 类）；
`test-collab-mode`（cfg mock 字面量 8797 已批标注＋8798）/`test-duty-r2`（cfg mock
字面量 8797）非绑定（约定 4）。运行腿见 ci.json（53 watch＋3 matrix 晋层）。

零口形态追加三（2026-12-07 DEV-259 b2-prereq 批）：`test-p1-build.ts` 零口件——纯产物
静态断言＋进程内连跑两次 build-plugin（execFile 子进程跑构建脚本，无 startServer/listen/
spawn 真 relay，不属登记口径）；npm 腿 `test:p1-build`＋ci.json **matrix** 层（#018-P1b
三产物统一生成校验，DEV-234 B2 池裁决）——**不入 watch**：本机 node 24 恒红＝
build-plugin.mjs ABI 闸设计态拒绝（`relay/scripts/build-plugin.mjs:181`，期望 ABI 127
＝node 22 族，App 内嵌 relay 运行时档），CI node 22 下绿（CI 目击留后续轮核）。

零口形态追加四（2026-12-07 DEV-258 裸件收编批三/B1-4 修红批，清单＝DEV-234 回执 B1 表
续批六件之二至六）：`test-updated-at-guard.ts`/`test-w2b-artifacts.ts`/`test-w3-domains.ts`/
`test-stream-delta.ts` 四件纯单测零口（无 startServer/listen/spawn 绑定——纯函数＋源码
静态锚形态）；p9-killswitch/notify2 两件 cfg 8796 非绑定字面量已并入上行 8796 注记。
六件均随批注册入 watch（`npm run test:p9-killswitch` 等），运行腿见 ci.json watch 层。

零口形态追加五（2026-12-08 DEV-263 b1-5 修红批）：`test-c3.ts`/`test-retired-causes.ts`/
`test-patrol.ts`/`test-src2.ts`/`test-005-leaderhide-web.ts`/`test-005-clouddead.ts`
六件零口件——进程内集成/纯静态锚+eval 直跑，无 startServer/listen/spawn 真 relay
（test-patrol 的 PatrolModule 定时器进程内自起自停；test-c3 的 CCR_PORT 仅 env 剥离
非绑定）；npm 腿六键＋ci.json watch 层（处置与锚迁移来历见各 watch 行）。同批
`test-c2.ts` 修锚后仍红 4（T3a/T3b/T3c/N1）＝org 投影刀 A 发散真产品回归（DEV-263
回执上报，产品修复单另立），**不入 watch**——〔已销项 2026-12-08 DEV-276：产品
修复单＝DEV-268（org-ckpt P0，PR #323 并集重放 dev@`2a12ee84`），修后 dev 基线
直跑 16/16×2，`test:c2` 随批注册入 watch（watch 127→128，npm 腿
`env -u CCR_ORG_DIR -u CCR_DATA_DIR -u CCR_PORT tsx`）；同件零口口径同 test-c3
（进程内集成，CCR_PORT 仅 env 剥离非绑定），night-reviewer P3-a json 档零建库
行为锁（D1b：json 档建组/切态后断言 dataDir 无 cc-deck.sqlite3）同批合流；
台账「追加五」段 c2 条目随批收口〕（段号随 DEV-272 理序，原序「追加四」）。

零口形态追加六（2026-12-08 DEV-269 B1 池收官批，清单＝DEV-234 回执 B1 表末两件）：
`test-m-observ.ts` 纯单测零口（归档链真函数直调＋源码静态锚，无 startServer/listen/
spawn 绑定）；`test-cmode-batch2.ts` 进程内 SessionManager 件（cfg 8797 非绑定 mock
字面量，resolveEnvScope sandbox 审计类同款——不属登记口径）。两件均随批注册入 watch
（`npm run test:cmode-batch2`/`npm run test:m-observ`），运行腿见 ci.json watch 层
（watch 119→121）。

段号理序注记（2026-12-08 DEV-272）：本组段号曾双「追加三」撞号（DEV-259 与 DEV-258，
2026-12-07 同日批各自追加所致），DEV-263/DEV-269 批沿用撞号后续号——本批理为连续序
一~六（DEV-258 段起顺位+1）。历史回执/commit message 中的旧段号以批单号（DEV-xxx）
对勘为准。

## 留单（改不动/待办）

- **test-conn-stability spawn 路径断（已销项，2026-12-02 conn-stability-probe-fix）**：
  原 `relayDir` 推导正则 `/\/scripts\/.*$/` 是 scripts/ 时代拷贝残留，文件在 tests/ 下
  永不匹配 → spawn ENOTDIR 直崩（DEV-130 起留单）——已改 `fileURLToPath(new URL(".."))`
  上溯式根修（test-awaituser.ts:430 同款仓库先例），tests/ 直跑全绿；就绪/空口断言同批
  挂探针验身份三层腿（见登记表 8941 行）。
- **cfg 字面量 8797 大扫除（已销项，2026-12-03 cfg-8797-sweep）**：原 17+ 套件 cfg
  `port: 8797` 不绑定但误导排障——逐处实勘后**全量保留值＋行尾标注**（非改 0）：
  `SessionManager` 经 `resolveEnvScope(port)` 真消费 port（非 8787 正口→sandbox
  审计类），改 0＝sandbox→unknown 语义变更，违反零语义口径；test-cloud.ts:43 真绑定
  与 test-005-cloud.ts:7 错开注释零触碰，specs/ 历史归档不改写（逐处决策表见回执
  w-cfg-8797-sweep.md）。
- **同套件跨 worktree 并行**：固定口对此无解（两 agent 各自 worktree 跑同一套件必撞）；
  随机口段是唯一概率性隔离形态（~1/2000/对，非免疫——见约定 1 带内在住者注记），
  新套件按约定 1 走。
- **88xx/89xx 未登记带随机口存量（已迁毕，2026-12-02 port-band-88xx-sweep 销项；
  口径与定量修正 2026-12-02 port-band-ledger-fix，互审 B P2-②/A P3-2·3；r2 返修
  2026-12-02——补登 18731-33＋级联重算＋18xxx 复扫式＋A P2 口径统一，互审 A/B P1·A P2）**：
  原 6 处——`8890+random(60)`（cardterm:34/cardlifer2:34/orphancard:149/dutybackoffr2:42）、
  `8930+random(40)`（seatlive:36）、`8950+random(40)`（cardterm-review3:45）——**经互审
  实勘均为非绑定者**：六文件无 startServer/.listen/startCloudServer，cfg.port 唯一消费点
  `resolveEnvScope`（permission-audit.ts:47）对 88xx 段与 18000 段同落 sandbox 分支
  （约定 4）。迁移搬的是惰性字面量，**价值＝式样统一＋防未来加绑定时引入真互撞面**
  （对 6 套件自身的现实互撞面为零）。原「撞固定口概率」句属「若绑定」的反事实口径，
  修正后留作对照锚：8890+random(60)∈[8890,8949] 对现行表覆盖 8893/8896/8897/**8941**/
  **8942**＝**5/60≈8.3%**〔2026-12-11 ⑥批补注：8891/8892 补登后该反事实锚现为 7/60≈11.7%——续记不改判，沿记录补注〕（r2 口径统一〔互审 A P2——r1 的 4/60≈6.7% 剔 8942 而同段 22
  计入，同段异口径〕：两数同取「现行表成员」口径方可复现；8942 虽经亲核非绑定（见登记
  表行），物理撞口面口径须再逐核 8893/8896/8897 绑定性，不取；原记 3/60=5% 低报漏 8941）；
  真绑定者实锤对照＝272 案：现行登记表 [8800,9200) 固定口实数 **22**（8801-8803
  为 DEV-136 补登，表建时点 19）→ **22/400=5.5%**（建表时点 19/400=4.75%；原句 20/400=5%
  建表时点口径但与现行表不符且不可复现，已废）。已全部迁入约定 1 的 18000-19999 段
  （在住者全景与聚合轴见约定 1 带内在住者注记）。
  复扫口径（互审 B P3-②＋r2 补 18xxx 宽式＋下划线式，可复现）：三模式全仓扫描＋逐条
  甄别——旧带 `8[89][0-9][0-9]`（88xx/89xx）＋新带 `\b1[89][0-9]{3}\b`（18000-19999；
  r1 旧宽式对 18xxx 结构性失明＝18731-33 漏网根因，r2 补）＋下划线式 `1[89]_[0-9]{3}`
  （TS 数值分隔符形态 18_000-19_999——宽式对其同样结构性失明，r2 复审 P3 增补；
  2026-12-03 misc-p3-sweep 实扫：两命中均④类非口值〔ctxwm:100 复现＋
  268-cloud-watchdog:394 假时钟毫秒新归类〕，旧带下划线式 `8[89]_[0-9][0-9]` 补扫
  零命中）。旧带甄别剔除项同前——mDNS feed 数据
  字段（`test-lan-peers.ts:378`，非绑定不动）、cfg 字面量非绑定（约定 4）、ECS 远端面、
  UUID/SHA 干扰——→ 88xx/89xx 随机绑定残留为零（r1 结论维持）。r2 新带重扫（代码面
  ts/tsx/mjs/js/sh/py/json/yml，排除 node_modules/.git/本文件；md 文档面命中仅审计/
  评审记录引用非代码，另计）：命中全部归类，**18xxx 带未登记真绑定残留为零**——
  ①已登记 20 全景成员（含各随机式内 18000/19999 带界字面量）；②迁移六套件表达式
  （18000+random(2000)，非绑定，上文已销项）；③cfg/env 字面量非绑定（约定 4：permerr:78
  18999／inject-probe:36 18996／gatefix:27 18997／273-askuser:86 18973／273-askuser-e2e:28
  18974／watchagent:207 8898（2026-12-10 FK-3 迁自 18995——客户端探针口落自家绑定窗
  [18790,19289] 即自撞，见约定 4 末段与登记表 8898 行）与 :317 18790 客户端定位 env／reviewfindings:237
  mkCfg(18855)／dutywire:304 mkCfg(18810)〔r3 行漂自 :298〕；三候选 FK-3 核毕（2026-12-10 portwin 批：permerr:83（原引 :78 行漂）／inject-probe:36／gatefix:31（原引 :27 行漂）均 cfg 字面量零网络语义——本件零绑定无自身窗、值仅经 resolveEnvScope 分审计域（src 消费点 session-manager :3435/:11684/:11699，网络味消费全在 index.ts spawn 入口三件不涉），dev tip b783b8b7 基线绿 24/0·14/0·9/0，行尾标注随批落地——安全档 flake 台账 FK-3 续记 2026-12-10 二批；首记「~1/2000/对口理论撞面」系「若为探针口」反事实口径，实况零撞面）；④数值巧合非口值（ctxwm:110 18_694 token
  水位断言、268-cloud-watchdog:394 19_999 假时钟毫秒〔下划线式 2026-12-03 新命中归类〕、
  bench-read-mode:27/:35/:208 19193 行数注释〔:208=eventsDesc 描述串第三处，r2 复审 P3
  补枚举；:202→:208 系 r3 行漂〕、engine-brand:28 与 session-domain.js:1391
  SVG 路径坐标内 19724、nacl.js 19914/18958 密码库常量）；⑤构建产物镜像（desktop-tauri
  resources/relay.mjs 同 nacl 两值，纯产物面）。
  r3 重扫（2026-12-11 portrec 全量重清点批，r2 三模式同款全仓复扫＋对账）：宽式/下划线式/
  旧带全量命中对账后**新登记 5 真绑定口**（dev205×3＋dev216＋dev219——②增记二，成员 30→35）；
  ③类新增 1：`test-v8-m2-s2.ts:42` cfg `port: 18000+random(2000)` 非绑定字面量（2026-12-05
  入，零 startServer/listen/spawn——resolveEnvScope 消费，wakeup :896 同形态）；④类新归类 3：
  `test-dutybackoff.ts:91-92` `18_000`（PR #432 A6 断言毫秒时间锚——18s 前，非口值）、
  `relay/scripts/sweep-watch.mjs:20` 注释内带界引文（①类带界字面量同款）、session-manager.ts:
  13362 与其 relay.mjs 镜像注释中 `:8920/:8977/:9000/:9119`（**行号引文**非口值——旧带数值
  巧合新亚型）；**登记表补行 2 组**：8804（test-settings-ws D 块，2026-11-30 入晚于 12-01
  建表实勘——表原「三块」漏 D 块）与 8811/8812（e2e-account.mjs 双 relay，2026-11-17 入早于
  建表——r1 宽式对 scripts/ 手动件漏扫）；18xxx 带固定口漂移零（8 固定口全景无增减）、旧带
  随机绑定残留维持为零；行漂引用修正 8 处（watchagent :166-170→:169／xmsg :56-57→:60／
  awaituser :132→:148〔约定 1 先例与③两处〕／dutybackoffr2 :37→:42／ctxwm :100→:110／
  bench-read-mode :202→:208／session-domain :1386→:1391／dutywire :298→:304）。
  留观（互审 B P3-④）：6 迁移套件无 port 断言——日后若加 startServer/spawn 绑定口，
  撞口仅以偶发 flaky（EADDRINUSE/静默串台）显影，改动前先查本表登记。
- **环境指纹哨兵防扩散护栏（local3red 互审 B 路 P3「哨兵对更敏感字段无防扩散栏」，2026-12-03
  orgdefects-cleanup 补栏；r2 措辞订正：r1 栏文「现只打键名不打值」与实况不符）**：
  `relay/tests/env-fingerprint.ts`（#220 哨兵，bridge/alivereclaim/org-defects 三键头部一行）
  的输出面**分两口径**：CCR_* 泄漏键与灰度键只打**键名**不打值（密钥纪律主口径——
  CCR_TOKEN 等值永不落输出）；TMPDIR/PWD/isSandboxCwd(PWD) 布尔三字段打**值**（路径与
  布尔判定——local3red 诊断的两大环境形态变量，打值才可回溯，且路径类无密钥面）。
  本栏即护栏约定，任何对哨兵输出面的扩展受三约束：
  ①**键名/值分口径沿用**（密钥纪律——CCR_*/灰度键等环境变量族只键名；新字段若非环境
  变量族，比照 TMPDIR/PWD 先问有无密钥面再定）；②新增指纹字段先过敏感性自问（token/
  secret 之外的会话环境数据即止步）；③GRAY_KEY_NAMES 系三处同步点镜像之一（`boot-env.ts
  GRAY_KEYS`／`relay/tests/gray-keys.ts GRAY_KEYS`／`env-fingerprint.ts GRAY_KEY_NAMES`，
  见 gray-keys.ts 头注），改一处必核其余两处。
  代码级强护栏（输出维度白名单化断言，越栏字段即红）为可能后续加固，另立单拍板。
