# EthVis2 共识层可视分析与 Validator 收益分析方案

讨论稿 · 2026-12-02

> 首版实现采用后续确定的三级交互：总览每格 100 个 epoch，点击后展开对应的 10×10 矩阵，再点击单个 epoch 查看横轴收录弧线。下文保留前期方案比较，收益属于后续设计。启动、数据口径和测试见[第一版运行说明](共识层浏览器运行说明.md)。

建议用两个入口串起同一批数据。**从链出发**，看哪些时段出现空 slot，进入 epoch，查看具体区块收录了哪些票，再点到投票人。**从人出发**，输入 validator index，查看已采范围内的提议和投票，回到原区块核对，再按 epoch 看对应的共识层收益。两个入口共享时间范围，用户可以随时把单个 Validator 的视野扩展到全部已采历史。

## 一、先复现 EthVis 的哪一部分

| 旧 EthVis 中的操作 | 新版用现有数据可以做到 | 精确复现还需要什么 |
| --- | --- | --- |
| Overview 按月、日排列色块，点击日期进入 EpochView，格内还有 deposit 曲线 | 保留按日入口。每个 UTC 日展示实际出块数、已确认的空 slot 数和覆盖范围。另提供按 epoch 排列的区块总览，适合目前几天量级的数据 | 若复现旧曲线，需从区块的 `eth1_data.deposit_count` 对齐旧采样规则，并说明累计值的含义。新版先用有明确定义的出块指标 |
| EpochView 用 15×15 格展示连续 225 个 epoch，可切换 GHOST / Casper 投票指标 | 保留按 epoch 选取、按 head root 看分布、按 source → target 看检查点投票，以及点选后进入 SlotView 的交互 | 原图的正确 head / target 比例按余额加权。复现须补历史有效余额、原指标分母及相应分叉的正确性判定。首版给图例取名“已观察到的票数”，单位为票 |
| SlotView 排出一个 epoch 的 32 个 slot，以弧线连接投票位置和收录位置 | 复现 slot 顺序、空位、弧线和跨 epoch 的收录。点击区块展示 proposer，点击弧线展示聚合及成员 | 原图中候选 head 的余额、正确性配色和实时 reorg 等指标依赖额外状态或监测数据。仅在数据齐备时开放对应图层 |
| 后端有 `/validator/<index>` | 新版建立按 validator index 搜索的独立页面，可从任一区块或聚合成员列表进入 | 旧接口参数实际是 epoch，它先挑出该 epoch 的部分 Validator 再回看七个 epoch。新版需要按人检索整段已采历史 |

旧版有两处值得在复现时单独核对。Overview 接口返回名为 `canonical` 的数值，但仓库中的聚合脚本把 header 请求失败次数写入对应数组。EpochView 标为 “Justification Delay” 的字段在该接口中取自 deposits 数组。新版的空 slot 取自已核验的 canonical 覆盖，投票收录延迟直接用两个 slot 相减；若分析 justification delay，另行接入 checkpoint 状态。这样可以复现探索过程，也能说明每个数的来历。[旧版总览](../../Archived/EthVis/Frontend/src/components/Overview.vue) · [EpochView](../../Archived/EthVis/Frontend/src/components/Epoch.vue) · [SlotView](../../Archived/EthVis/Frontend/src/components/Slot.vue) · [Flask 接口](../../Archived/EthVis/Backend/flask1.py) · [旧版聚合](../../Archived/EthVis/Database/Postgresql/overview.js)

## 二、区块总览如何聚合

**首版建议每格一个 epoch，点击展开为 32 个 slot。** 以连续且没有空 slot 的 50,000 个块估算，约有 1,563 个 epoch 的数据量，一屏先找异常区间，再在局部看块。实际格数由起止 slot、epoch 边界和批次间的缺口决定。固定的是协议安排的 slot 间隔，主网这些参数下为 12 秒／slot、32 slots／epoch。空 slot 会拉长相邻两个实际区块的间隔。225 **个 epoch** 对应 7,200 个 slot、历时 24 小时，按 epoch 编号切出的这段时间可以跨 UTC 午夜。225 **个实际块**即使连续出块也只覆盖约 45 分钟的 slot 容量。[以太坊 PoS 时间单位](https://ethereum.org/en/developers/docs/consensus-mechanisms/pos/)

| 方案 | 每格含义 | 适合回答的问题及代价 |
| --- | --- | --- |
| 每 225 个实际块聚合 | 选定 canonical 序列中相邻的 225 块 | 适合比较“每处理相同数量的块，收录了多少聚合”。各格历时不同，必须显示首尾 slot、UTC 时间和跨度；批次断档处另起一组。若主要找出块空缺，这种划分会把空缺藏在格内 |
| 100×100 矩阵 | 这是显示容量。一格一实际块时，一页 10,000 块；一格一 slot 时，一页 10,000 个出块机会 | 适合局部密集浏览。按块排列会压去空 slot，按 slot 排列可保留空位。两者都需缩放或分页，矩阵本身没有降低统计粒度 |
| **按 epoch 聚合，按 slot 下钻** | 每格一个对齐协议边界的 epoch；远距离缩放可合并连续多个 epoch | 同一格能与 Validator 的 attestation 奖励按 epoch 对齐。单击即可查看究竟是哪几个 slot 为空，或哪一个块收录了异常多的聚合 |
| UTC 日历 | 每格为 UTC 午夜到次日午夜 | 用于回答“哪一天”。按 slot 的协议时间分日，点日期后显示当天涉及的 epoch；跨午夜的 epoch 在当天只计落入当天的 slots |

**图的读法。** 按先左到右、再上到下排格，行首标出起始 epoch。默认用单向色阶表示“空 slot 占已覆盖 slot 的比例”，越深代表空位越多。例如某个完整 epoch 有 30 个块、2 个空位，提示框写“30 块 · 2 空 · 覆盖 32/32 · 空 slot 占比 6.25%”。这样相邻的深色格有直接可查的含义。第二个可选颜色指标是“每个已出区块平均收录的 attestation 聚合数”，分母为该格实际块数；零块时显示无可用值。稀疏的出块缺口和频繁变化的投票负载各有自己的色标。

**覆盖与交互。** 无覆盖用灰色纹理，部分覆盖加边框并列出未知 slot 数，已确认空 slot 在展开图中用空心方格。跨格汇总时先合并分子和分母，再算比例。图例常驻“每格 1 epoch / 32 slots”或实际粒度。悬停显示 slot 区间、UTC 范围、出块与覆盖计数；点击打开所选 epoch，拖选连续区间可放大。若窗口太窄，依次选可读的 1、4、16…个对齐 epoch／格，保留选区和跳转入口。100×100 可作为之后验证的密集模式，默认列数由可用宽度和最小可选格宽决定。

时间换算使用采集网络对应的 genesis time 与 spec；当前样本按固定 slot 时长以 genesis time 加 slot 偏移计算。后台从冻结清单引用的 genesis/spec 归档读取参数，页面注明 UTC 和“slot 计划时间”。实际网络传播或首次看到区块的时刻需要旁路观测。[采集时读取的网络参数](../DataCollector/internal/beacon/network.go)

## 三、从一个区块追到一个 Validator

**区块页提供两个入口。** 区块标题旁的 proposer index 打开提议者历史。下方按 attestation 聚合列出投票 slot、所投 head、source 和 target、参与成员数。点击聚合才加载成员，选中成员即打开其历史。SlotView 的弧线从投票 slot 指向收录 slot；相同两个端点可合并，线宽表示聚合收录次数，提示框给出单位。遇到跨视窗的线，边缘显示可点击的实际 slot 编号。所投 head 用 root 定位，早于投票 slot 的 head 也能正确显示。

**Validator 页默认能回答三个问题。**

| 问题 | 视图和计数口径 |
| --- | --- |
| 它投了什么，谁把票收进链里？ | 一行代表一张逻辑票，显示 attestation slot、head root、source/target 的 epoch 与 root、已观察到的首次收录和总收录次数。展开列出每次收录的 slot、block root、aggregate index、committee index/position，可逐个跳转 |
| 它提议过哪些块？ | 独立的 proposal 轨道按 slot 标点，显示 block root、proposer index 和该块收录的聚合数。来源是已发布区块正文的 `data.message.proposer_index`。没有提议记录时显示所查覆盖范围；判定“被分配却漏提议”还需历史 proposer duties |
| 同一时期它获得了哪些收益？ | 时间轴下方对齐 epoch 的收益分解。点击收益柱高亮该 epoch 的动作；提议或同步委员会收益可以回到相应的区块。Attestation 收益定位到结算对应的 epoch，保留同 epoch 的所有投票记录 |

举例（示意）：Validator V 在 slot 100 对 head H 投票，块 B102、B103 先后收录了相同的 attestation data。V 的历史显示 **1 张票、2 次收录**，两条明细各保留自己的收录延迟（2 和 3 slots）。如果 V 同时是 B103 的 proposer，还会有 **1 次提议**。点 B103 能同时看到 V 的两个角色。按“动作发生”筛选以 slot 100 为准，切到“在哪些块中被收录”则以 102、103 为准。

逻辑票键用 `network + validator_index + attestation_data_root`，每次成员收录用 `network + block_root + attestation_index + aggregation_position` 定位。遇到同一 Validator 同一 epoch 的不同投票内容要分别保留。范围页显示“已采区间内的链上动作”，并区分“本区间未观察到收录”“映射未覆盖”和“有记录”。靠近边界的票可能在后续未采的块中被收录。仅在 gossip 传播的签名无法从这批链上数据还原。[成员投票查询](../DataCollector/analysis/sql/validator_votes.sql) · [Slot 弧线查询](../DataCollector/analysis/sql/slot_arcs.sql)

后续可加按成员解析的同步委员会签名、主动退出、被 slash 或提款记录。每种事件都标角色，例如“提款接收方”“被罚者”。同步签名需按历史委员会的有序成员解析 sync bits，区块正文中的退出与 slashing 需分别解析消息签署者和受影响者。收益记录与签名记录保留各自的证据来源。

## 四、收益从哪里来，怎样与动作对应

现行采集器的 `blocks` 和 `blocks_votes` 均未请求奖励接口。用户报告的 5 万多个块作为容量设计依据；具体网络、每批 profile、已核验区间和行数在接库时确认。本稿核对了活动 schema 和解码路径。仓库中旧 `internal/collector` 和 `analysis/rewards` 可借鉴，活动 schema v3 另有自己的表和发布流程。[采集器说明](../DataCollector/README.md) · [当前 ClickHouse 定义](../DataCollector/internal/storage/clickhouse/schema/001_facts.sql)

建议参考 ETH2.0-reward 的三类奖励，增加独立、可恢复的历史收益回填。先取一段完整 epoch 和选定 Validator 对账，再决定全 Validator 覆盖的范围。保存网络、fork、epoch 或 block root、Validator、原始分项与响应来源；按类型和请求覆盖的 Validator 集合记录成功、缺失或失败，允许重试。块级调用固定到已冻结的 root，epoch 级响应保留对应 finalized 链上下文。优先复用既有区块和 manifest。[参考仓库的 epoch 聚合](../../Archived/ETH2.0-reward/code/data_collection/aggregated_epoch_reward.py) · [日聚合](../../Archived/ETH2.0-reward/code/data_collection/aggregated_daily_reward.py)

| 收益类型 | 建议数据源与粒度 | 页面上的解释 |
| --- | --- | --- |
| Attestation | Beacon API 的 `POST /eth/v1/beacon/rewards/attestations/{epoch}`；取 `total_rewards` 中该 Validator 的实际分项，每人每 epoch 一行 | 展示 head、source、target、inactivity 和适用 fork 的 inclusion_delay。保留符号。一次 epoch 奖励对应一根分项柱，多次收录只关联到这根柱 |
| Proposal | `GET /eth/v1/beacon/rewards/blocks/{block_id}`；按 block root 与收款 proposer 记录 | 计入返回的 total 一次。详情展示由 attestations、sync aggregate 和两类 slashings 产生的 proposer 分项；这些分项已包含在 total 中 |
| Sync committee | `POST /eth/v1/beacon/rewards/sync_committee/{block_id}`；按区块记录成员的 reward | 可逐块看正负变化，再按区块所在 epoch 求和。区块提议者获得的 sync aggregate 分项仍归 proposal |

页面把三项之和命名为“共识层三类奖励净额”，单位默认 Gwei，可切换 ETH。统计以有符号整数累加，JSON 以十进制字符串传递金额。参考脚本中 attestation 主和只加 head、target、source；做复现对比时可单列这个小计。正式净额使用对应 fork 的适用分项，执行层小费、MEV、提款和余额变动另有口径。奖励柱以上下零线展示收入和扣减。[Beacon 奖励字段和单位](https://github.com/ethereum/beacon-APIs/blob/master/types/rewards.yaml)

汇总前先将三类事实分别归到 `network × validator × epoch`，再按键并集拼接，防止一个 epoch 的多条收录或多条同步奖励放大金额。完整覆盖且能确认没有相应收入时才记 0；未回填、请求失败或选定 Validator 不在采集范围时显示缺失。部分覆盖可显示已知分项及其小计，总净额留空。日视图若采用参考仓库按 epoch 归日的思路，明确标注“按 epoch 起始 UTC 日归属”，使跨午夜的奖励仍可对回原 epoch；这与区块日历按每个 slot 分日有独立定义。

## 五、前后端怎样分工

**前端建议 Vue 3 + TypeScript + Vite + D3.js；后端建议 Node.js + TypeScript + Fastify，pnpm 管理前后端依赖。** 交互服务的主要工作是接收选区、查询 ClickHouse 并返回有界结果。Fastify 的路由 schema 可统一校验 slot 范围、指标枚举及分页，并给两个前端入口提供相同的数据契约。Go DataCollector 继续负责采集与核验，前端打开页面只访问分析 API。[Fastify 路由校验与响应契约](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/)

### 页面与联动

借用 foodVis 的白色通栏、深蓝标题、横向筛选器，以及“选中对象后，其余图保留背景并联动更新”的做法。顶栏放数据范围、着色指标、Validator 搜索；主区上方放热力图，下方放选中 epoch 的 SlotView 和右侧区块明细。进入 Validator 页后，主区替换为动作时间轴、收益分项和可展开的收录表。窄屏把明细放到图下方。选中状态统一用描边，与指标的颜色分开。[foodVis 顶栏](../../Archived/foodVis/html/header.html) · [样式](../../Archived/foodVis/css/styles.css) · [选择与联动](../../Archived/foodVis/js/main.js)

Vue 持有 network、数据版本、区间、颜色指标、选中 epoch/block/validator 和时间口径；可分享的选择写进路由，返回上一级恢复原选区。D3 管比例尺、色标、坐标轴、弧线和刷选。32-slot 图用 SVG，密集热力图可用 Canvas 绘格、SVG 叠加坐标和选区；实际以格子数与交互测量决定。鼠标悬停只读取已返回的格摘要，点击才请求明细。快速切换对象时取消旧请求，避免旧数据覆盖当前选择。

### 数据读取与 API 草案

PostgreSQL 提供 run、manifest、profile、核验状态。ClickHouse 提供 `*_published` 事实。后端将同一网络已核验的批次组合为一个带版本的可查范围，以 manifest hash 和封存的 publication 标识固定版本。跨 run 的相同 block root、聚合或成员收录按链上身份合并；同一 slot 出现冲突 root 时保留来源，待确认后纳入统一总览。`slot_coverage_published` 有行且 root 为空表示区间内已知空 slot；无覆盖行保留未知。相邻回填批次之间若隔着空位，可在校验两端 parent root 直接相连后补出对应空位，并记录推断依据。[覆盖行的生成](../DataCollector/internal/pipeline/handlers.go) · [PG 控制表](../DataCollector/internal/storage/postgres/schema/001_control.sql)

| 建议的只读接口 | 返回的最小数据 |
| --- | --- |
| `GET /api/v1/coverage` | 网络、数据版本、核验批次和各能力的覆盖区间，区分区块、成员映射及各类收益 |
| `GET /api/v1/overview` | 按请求的 slot 范围、指标与格数预算，返回实际粒度、各格边界、出块/空位/未知数、指标分子与分母；支持 UTC 日或 epoch |
| `GET /api/v1/epochs/{epoch}/slots` | slot 序列、块摘要、所投 head 或检查点分布、按端点合并的收录弧线和窗外端点 |
| `GET /api/v1/blocks/{root}`；`…/attestations/{index}/members` | 区块身份、proposer、聚合及分项摘要；成员另行分页，提供 Validator 跳转键 |
| `GET /api/v1/validators/{id}/actions`；`…/votes/{dataRoot}/inclusions` | 混合提议与逻辑票的有序记录；展开单票获取每次收录，支持按投票或收录时间筛选 |
| `GET /api/v1/validators/{id}/rewards` | epoch 或 UTC 日、三类净额和覆盖、可定位的相关区块；未采的分项返回 null 和原因 |

所有明细查询固定网络、数据版本，时间范围统一为左闭右开。成员和动作列表采用稳定游标（时间键、类型、唯一身份），限制单页行数。查询单个 Validator 优先复用现有按 run、validator、attestation slot 排序的投票表，通过已发布视图绑定参数读取。总览从 slot 覆盖和块级聚合计算，避免每次扫描成员长表或传送完整区块 JSON。提议者位于原始 payload 内，建议在构建分析摘要时每块解析一次，保留 proposer 到 slot/root 的索引。先测真实批次，再决定是否按已核验版本持久化 epoch 摘要或热点区间缓存。[区块解码](../DataCollector/internal/decode/block.go) · [现有投票查询](../DataCollector/analysis/sql/validator_votes.sql)

## 六、建议实施顺序与验收

1. **先复现链的浏览。** 盘点已核验批次，用同一批数据打通日历／epoch 总览 → SlotView → 区块。任选一个完整 epoch，应有“实际块数 + 已知空 slot 数 = 32”；部分区间还应能逐格对回未知数。用一个跨午夜、一个跨 run 的窗口检查范围与重复计数。
2. **再贯通 Validator。** 选一位出现过 proposal 的 Validator，从区块点进个人历史，再从某张票回到收录块，和 published 明细逐项对应。选一张重复收录的票验证两种计数，再选一位在当前区间没有提议的 Validator，检查页面如何表达覆盖。
3. **最后接入收益。** 选择包含提议者和同步委员会成员的短窗口，逐类与原始 API 响应对账，覆盖正值、零值、扣减和缺项。验证 epoch 汇总与每项明细相符，重复收录不改变金额。全量回填前测量每 epoch 数据量、查询时间和磁盘增量。

首轮原型最值得比较的是两项任务：让用户从全局找到一个空 slot 并定位相邻块，以及从一个块追到某位 Validator 的投票和所有已知收录。分别记录在默认 epoch 热力图和 100×100 密集布局中的定位耗时、误选次数，以及用户能否说清“一格代表什么”。再据此决定密集布局是否值得作为常驻入口。
