# EthVis2 Collector v0.3.2

Go **1.27.3** 采集，Node.js **24.22.1** 独立核验。默认采集完整共识层区块及 validator 的 attestation 包含明细；不请求奖励接口或全量 validator 注册表，不计算收益。ClickHouse 保存 typed facts，PostgreSQL 管理任务、依赖和 attempt，本地 gzip 保存完整原始响应。

## 构建与配置

```bash
source /home/chen/.g/env
nvm use
make build
./bin/ethvis-collector version
# ethvis-collector v0.3.2 go1.27.3 schema=3
```

现有 `.env` 保留使用，模板见 [.env.example](.env.example)。Teku 填 REST URL，PostgreSQL 填已有数据库 DSN，ClickHouse 填 HTTP URL（通常 8123，9000 通常是 native TCP）。程序自行解析 `.env`，不执行 shell 展开；已有进程环境变量优先。不需要 Docker 或 Python。

```bash
scripts/check_connections.sh
```

连接检查只请求 Teku node/version 和两个数据库 SELECT 1，不建表、不采集、不归档，每个服务限时 10 秒。502/503/504 不能证明密码错误，应检查代理、服务端监听和 HTTP 端口。

## 清理旧测试数据后重新跑 100 块

v0.3 schema 与旧版不同，不迁移旧 `smoke_100`。先停止旧采集进程，在仓库根目录查看并执行项目测试清理：

```bash
./bin/ethvis-collector reset
./bin/ethvis-collector reset --execute
```

`reset` 默认只列清单，`--execute` 才实际删除。仅清理列出的 EthVis2 PG 表、配置的 CH 数据库内本项目对象，以及 ARCHIVE_DIR/RUNS_DIR；保留 `.env`，不触碰 Teku/Geth 链数据库。自动文件清理要求两个目录均位于本仓库 `var/` 下且不含符号链接；外部自定义归档目录需要单独处理。不会删除整个 PostgreSQL/ClickHouse 数据库，也不会在 collect 启动时自动清理。

清理后手动初始化新表：

```bash
./bin/ethvis-collector init
```

## 从 Plan 开始手动执行

以下每一步单独执行，确认结果后再进入下一步；在仓库根目录运行，已填写 `.env` 并完成 schema v3 的 init。

**1. Plan：冻结 100 个实际区块的范围。**

```bash
./bin/ethvis-collector plan --run smoke_votes_100 --blocks 100 --profile blocks_votes
```

读取 Teku 的网络、spec、finalized 信息，从 finalized anchor 沿 parent headers 回溯 100 个实际 canonical blocks。生成 RUNS_DIR 下的 `smoke_votes_100.json`（默认 `var/runs/smoke_votes_100.json`），记录固定 roots、slots 和 profile。空 slot 不计入 100。这一步会归档元数据响应，但不采集完整区块正文，不向两个数据库写入任务或区块数据；不会调用奖励/全量 validators 接口。同名同参数再次 plan 读取已冻结清单，不移动范围。

**2. Collect：采集正文、入库并展开成员投票。**

```bash
WORKERS=1 STATE_WORKERS=1 HTTP_TIMEOUT_SECONDS=7200 \
  ./bin/ethvis-collector collect --run smoke_votes_100
```

读取刚才的固定清单，将任务登记到 PG，归档完整区块，拆解写入 CH；根据实际 attestations 获取对应历史委员会，再展开 validator 成员、所投内容及包含位置。此命令内部会完成这些采集阶段，不计算收益。三个行内环境变量只覆盖本次命令，不修改 `.env`。失败后重跑同一条 collect，可复用成功任务和归档，不要重新 plan 改范围。

**3. Status：查看任务进度。**

```bash
./bin/ethvis-collector status --run smoke_votes_100
```

读取 PG 任务状态，分别显示区块/投票任务完成情况以及失败、blocked 数量；不重新采集。可以在 collect 结束后查看，也可以从另一个终端观察。collect 完成后尚未 verify 时，`profile_complete` 仍可能为 false。

**4. Verify：检查数据库中的覆盖和发布一致性。**

```bash
./bin/ethvis-collector verify --run smoke_votes_100
```

检查 required tasks、封存的 attempt、100 个冻结区块和 slot 覆盖、逐 aggregate 成员数量及唯一性。通过后写入本地报告并将 PG run 标记为 verified；不重新从 Teku 采集，也不计算收益。

**5. Export：准备 Node.js 独立核验所需的完整数据包。**

```bash
./bin/ethvis-collector export --kind votes --run smoke_votes_100 \
  --output var/verification/smoke_votes_100
```

先再次确认当前发布结果可核验，再导出 manifest、publication、原始区块/委员会、CH 已发布成员行和 checksum。按块完整导出，无默认行数截断，不启动新一轮采集。输出目录必须不存在；重复导出可指定新的目录名。

**6. Node.js：从原始输入独立重算并比对投票映射。**

```bash
node analysis/verify-votes.mjs --input var/verification/smoke_votes_100
```

使用 Node.js 24.22.1 离线读取第 5 步导出的目录，独立解码 bits、映射成员与位置、计算 AttestationData SSZ root，并逐条比对；不连接 Teku、PG 或 CH，不计算收益。成功输出 `votes_verified: true`，失败返回非 0。

本次文档调整未执行上述真实清理或采集命令。

## 已有批次之前继续回填

v0.3.1 新增 `plan --before-run`。例如已完成 `test_votes_10000`，再取它之前的 10000 个实际区块，逐条执行：

```bash
./bin/ethvis-collector plan --run test_votes_10000_prev_01 \
  --blocks 10000 --profile blocks_votes --before-run test_votes_10000
```

此模式读取 RUNS_DIR 中前批 manifest，找到最小 slot 的区块，从它的 **parent root** 开始回溯。新批次最大块正好是前批最小块的父块，正确跨过空 slots；核心区块不重叠。前批文件保持不变，新 manifest 保存前批 run/hash 来源。同名重新 plan 必须保留相同 `--before-run`；恢复 collect 只需要新 run 名。

```bash
WORKERS=1 STATE_WORKERS=1 HTTP_TIMEOUT_SECONDS=10000 \
  ./bin/ethvis-collector collect --run test_votes_10000_prev_01
```

```bash
./bin/ethvis-collector verify --run test_votes_10000_prev_01
```

不需要 reset/init，不合并或覆盖前批 publication。再往前一批时，使用另一个新 run 名，并把 `--before-run` 指向 `test_votes_10000_prev_01`。未指定 `--before-run` 时依然从当前最新 finalized 锚点规划。

Go `verify` 应用于每个批次。Export 是创建离线核验副本，不是把数据正式写入数据库所必需的步骤；Node verifier 用另一份实现重算 bits/成员位置/SSZ data root，能发现行数校验发现不了的映射错误。Export + Node 不影响下一批采集，适合首轮、新 fork、解析逻辑变化时完整执行；大批次会产生额外磁盘与扫描成本，需按实际核验要求安排。现有 verifier 是完整核验，尚无“随机抽样核验”开关。

## 本地 var / manifest 误删后的恢复

`load --before-run: open var/runs/votes_pre8.json: no such file or directory` 表示当前配置的 RUNS_DIR 中找不到前批 frozen manifest，也可能是目录/工作目录改变。先确认在正确的采集器目录，使用原来的 `.env` 和 RUNS_DIR，不要 reset/init，也不要以同名重新从最新 finalized 规划旧批次。

已登记的 run 在 PG `public.ethvis_runs` 中保存了完整 manifest 和 hash。v0.3.2 新增显式恢复命令；更新源码并 make build 后，可先只恢复一批：

```bash
./bin/ethvis-collector restore-manifest --run votes_pre8 | jq .
```

如果整个 runs 目录都丢了，恢复全部 PG 已登记清单更合适：

```bash
./bin/ethvis-collector restore-manifest --all | jq .
```

命令使用 `.env` 的 POSTGRESQL_API，仅对 PG 执行 SELECT，不连接 Teku/CH，不修改任何数据库行。它校验 run ID、schema、parent chain 和原 manifest_hash，然后以原子且不覆盖已有文件的方式写到当前 RUNS_DIR。已有文件 hash 相同则保留；不同或损坏则报错，不自动覆盖。批量恢复遇到冲突会停止，此前恢复成功的文件保留。

恢复后，先查询原批次状态：

```bash
./bin/ethvis-collector status --run votes_pre8 | jq .
```

若 votes_pre8 已完成，可从新批次 votes_pre9 继续，例如 `bash scripts/backfill.sh --start 9 --end 20`。无需重新采集前 8 批，仅凭前批完整清单就能确定新批次边界。若 PG 没有对应 run，命令会明确报错；可能是连错控制数据库、run 名不符、仅 Plan 但未开始 Collect，或控制数据也丢失，需要寻找服务器/备份中的原 manifest。

**恢复范围仅限 `<run>.json`。** 整个 var 被删时，还可能丢失原始响应 archive、checkpoint、spool、publication/report 和日志，它们不会由此自动恢复：

| 内容 | 当前处理 |
| --- | --- |
| PG 控制记录、CH 已发布事实 | 本地删 var 本身不删除数据库中的行；用 status/查询确认实际状态 |
| RUNS_DIR 的 frozen manifest | 可从已登记 PG 记录校验恢复 |
| ARCHIVE_DIR 原始 gzip | PG 只有路径/hash 等引用，不是正文；应从备份恢复，或另行设计按原 roots 补采，不能假称已经恢复 |
| publication.json、报告和检查点 | 不在 restore-manifest 恢复范围，旧 run 的 Go verify/export 仍可能因此报缺文件 |

因此：继续规划新的更早批次可以在清单恢复后进行，但若要恢复未完成旧批次或导出旧原始核验包，必须另外检查原始归档是否存在。不删除 complete 任务状态，也不为了补文件重置数据库。未来应将 ARCHIVE_DIR/RUNS_DIR 放在持久数据盘并备份；改变路径时要保留原 RawRef 指向的文件位置或单独处理路径迁移。

## 多批次自动回填

已完成 `votes_pre8` 后，可用新脚本继续到指定编号。先预览，再执行：

```bash
bash scripts/backfill.sh --start 9 --end 20 --dry-run
```

```bash
bash scripts/backfill.sh --start 9 --end 20
```

如果第 8 批还没完成，用 `--start 8` 恢复它。默认每批 10000 块，依次 Plan → Collect → Status → Go Verify，Verify 完整成功才增加编号。默认 WORKERS=1、STATE_WORKERS=1、HTTP_TIMEOUT_SECONDS=10000；瞬态 Collect 错误最多尝试 3 次、间隔 300 秒；磁盘满、权限、配置/校验错误立即停止。不会 reset/init/export，也不会启动 Node 核验。

日志在 `var/backfill/latest/`，最新状态见 `progress.json`；失败见 `failure.json`，其 resume_start 指明恢复编号。更改 prefix/blocks/env 后不能直接当成原批次恢复。脚本已有假采集器故障注入测试。

### 后台运行方式：当前推荐 tmux

| 方式 | SSH 断开后继续 | 服务器重启后启动 | 监控方式 | 本项目建议 |
| --- | --- | --- | --- | --- |
| tmux | 是，保留会话 | 否 | 重新连接原终端，直接看输出 | 当前有限批次采集首选 |
| systemd | 是 | enable 服务后支持 | status、journal、进程组资源 | 长期无人值守或需开机启动时使用 |
| PM2 | 是 | 需额外配置 startup/save | list、logs、monit | 已在使用 PM2 时可选 |
| nohup | 是 | 否 | PID、文件日志 | 简单备选 |

当前任务是有明确结束编号的批处理，脚本已管理重试和断点，推荐先用 tmux，方便随时回到现场看输出。需要系统级托管时再用 systemd。PM2 也能管理 Bash，但需要关闭自动重启，防止批次正常完成或遇到磁盘满等错误后反复执行；PM2 默认会对退出的进程执行自动重启。[tmux 官方说明](https://github.com/tmux/tmux/wiki/Getting-Started)、[PM2 重启策略](https://pm2.keymetrics.io/docs/usage/restart-strategies/)。

### tmux：启动、断开、重新连接和停止

如果旧的 nohup 任务已经在运行，不要再次启动同一段采集。tmux 新会话不会自动接管已有进程；可以先在 tmux 中 tail 旧日志进行监控，等原任务完成，或正常停止后按实际编号恢复，再改用 tmux 启动。

以下在包含 `.env`、`bin/` 和 `scripts/` 的采集器目录执行（本地为 `DataCollector/`，服务器以实际目录为准）。如果尚未安装 tmux，可在 Ubuntu 上执行 `sudo apt install tmux`。

创建并进入一个命名会话：

```bash
tmux new-session -s ethvis-backfill -c "$PWD"
```

进入 tmux 后，直接在前台运行，不加 nohup 或 `&`：

```bash
bash scripts/backfill.sh --start 9 --end 20
```

按 **Ctrl+b，松开后再按 d**，只脱离会话，采集继续。之后可以关闭 SSH。重新登录服务器后：

```bash
tmux ls
tmux attach-session -t ethvis-backfill
```

停止采集时，重新 attach，在正在采集的窗格按 **Ctrl+C**。脚本会转发停止信号、记录中断，之后可从同一编号恢复。不要用 `exit`、关闭窗格或 kill-session 代替正常停止。任务完成或失败后会回到 tmux 内的 shell；**会话仍存在不代表采集仍在运行**。

从另一个 SSH 终端进入采集器目录，可持续观察当前批次与阶段：

```bash
watch -n 5 'jq . var/backfill/latest/progress.json'
```

查看阶段开始/结束、重试和失败原因：

```bash
tail -f var/backfill/latest/runner.log
```

查看实时逐任务日志最直接的方法是 attach 原采集窗格；progress.json 的 log 字段也指向当前阶段日志。它在阶段变化时会更新，单次 tail 命令不会自动切换到下个文件。失败后：

```bash
jq . var/backfill/latest/failure.json
```

例如 resume_start 为 12，修复原因后在 tmux 内继续：

```bash
bash scripts/backfill.sh --start 12 --end 20
```

### PM2 或 systemd

如果服务器已经用 PM2 管理任务，也可以在采集器目录执行：

```bash
pm2 start "$PWD/scripts/backfill.sh" \
  --name ethvis-backfill \
  --interpreter /usr/bin/bash \
  --no-autorestart \
  --kill-timeout 120000 \
  -- --start 9 --end 20
```

查看和停止：

```bash
pm2 list
pm2 logs ethvis-backfill --lines 100
pm2 monit
```

```bash
pm2 stop ethvis-backfill
```

`--no-autorestart` 保留脚本“错误需处理后再继续”的行为；`--kill-timeout 120000` 给退出和状态记录最多 120 秒，单位为毫秒。[PM2 停止说明](https://pm2.keymetrics.io/docs/usage/signals-clean-restart/)。PM2 的 online/monit 说明进程存活和资源使用，不能证明区块采集在推进；具体进度和验证结果仍查看 progress.json、runner.log、failure.json。`pm2 logs` 内按 Ctrl+C 只退出日志查看，停止任务应使用 pm2 stop。

需要改成从第 12 批继续时，先 `pm2 delete ethvis-backfill`，再用上面的启动命令把 start 改为 12；不会删除链上采集数据，只移除 PM2 的进程登记。不要给该任务启用 watch、定时 restart 或 cluster 多实例。

systemd 的完整 unit、开机启动、状态检查和停止命令，以及 nohup 备选方式见 [连续回填说明](docs/BACKFILL_AUTOMATION.md#3-后台执行与停止)。systemd 保持 `Restart=no`，让脚本内部仅重试允许的瞬态错误。tmux、PM2、systemd、nohup 四种方式选一种，不同时启动多份任务。上述方式都不会把历史进度只保存在终端中；恢复依据仍是数据库、原始归档和 frozen manifest。


## 两个 profile 与完成语义

| profile | 必需数据 | 不包含 |
| --- | --- | --- |
| `blocks` | 原始区块、完整字段拆解、空 slot 时间轴及覆盖 | 委员会映射、奖励、余额、Geth receipts |
| `blocks_votes`（默认） | blocks 全部 + 历史委员会 + 每个 aggregate 的 validator 成员包含长表 | 奖励、全量 validator 注册表/余额、Geth receipts |

plan 冻结 finalized anchor 及从它沿 parent 链回溯的 **N 个实际 canonical blocks**，空 slot 不计入 N，不等待额外奖励结算窗口。同 run resume 不移动范围。旧版 `--subset`、`--limit`、默认奖励 export 和未实现的 `--from-run` 不属于新 CLI。

队列按 raw → decode/slots → 发现委员会需求并封口 → committees → attestation_map 执行。区块事实独立发布；委员会失败不会撤销区块，但 votes profile 不能标为完整。status 分别显示区块/投票任务完成及 verified 状态；Go verify 成功才将 profile 标为 verified，Node 独立核验报告另行输出。失败 task 可以重跑同一 collect 命令恢复，已完成 task 不重复累计。

委员会按实际 attestation slot 的 epoch 获取，使用冻结 canonical 分支上某包含块的 state root（适用于该 state 的当前/前一 epoch），请求明确 `?epoch=`。无需全量 validator registry，但历史委员会仍可能触发节点状态恢复；服务端 Request Timeout 与客户端 HTTP_TIMEOUT_SECONDS 是不同预算。

## 保存的数据与投票查询

完整 HTTP 响应保存在 ARCHIVE_DIR，数据库保存 typed 查询字段及原始对象/归档 hash：

- beacon_blocks、block_operations：签名、body 字段、slashings、deposits、exits、sync aggregate、blob commitments、execution requests 等。未知字段保留。
- execution_payloads、execution_transactions、withdrawals：完整 payload、按原数组位置保存交易字节和提款；不代表取得 receipts/trace/blob sidecars。
- attestation_inclusions：投票 slot、包含 slot/root/index、head/source/target、原始 bits、签名、SSZ AttestationData root、参与位数量。
- beacon_committees：有序成员及历史 state/context、原始响应。
- validator_attestation_inclusions：validator index、投票内容、包含位置、真实 committee index/position、aggregation position、输入 attempt 与原始证据。
- slot_coverage、attestation_mapping_coverage：空 slots、零 attestation 区块、逐 aggregate 映射覆盖。

读取 `*_published` 视图，不直接聚合物理表。视图以 `(run, task)` 选中的唯一 attempt 过滤并逻辑去重；collect 最后封存 selection，verify/export 确认其与 PG 和本地 publication 相同。查询同时限定 run/network；同一事实在不同 run 重采不会自动成为新的链上投票。

查询例子见 [validator_votes.sql](analysis/sql/validator_votes.sql)、[slot_arcs.sql](analysis/sql/slot_arcs.sql) 和 [coverage.sql](analysis/sql/coverage.sql)。SQL 默认数据库名 ethvis；其他库名应按实际配置修改。

SSZ bitlist 按 LSB 顺序排除终止位；Electra/Fulu 用 committee_bits 选择委员会并按 index 顺序拼接。旧 fork 使用 data.index。支持 phase0、altair、bellatrix、capella、deneb、electra、fulu；版本与冻结 spec 不符或未知 fork 会阻止解码，原始响应仍保留。

同一投票被多个 aggregate/区块包含时，基础表保留每次包含。逻辑投票可后续按 network + validator + attestation_data_root 去重；不要直接按 validator + epoch 覆盖。bit=0、未采到或窗口截断都不等于证明 validator 没投票。链上包含记录不能恢复仅在 gossip 中传播的投票。

## 独立核验与已知边界

Go verify 检查 required tasks、封口 publication、冻结区块/slot 覆盖、逐 aggregate 成员行数及唯一性。Node 从导出包中的完整原始 block/committee 重新解码并逐条比较成员、位置和 SSZ data root，同时检查文件 hash、精确大整数、重复身份和零行覆盖。完整 votes export **没有默认行数截断**，按块导出和核验；每次内存规模受单块数据约束。

不在本版计算收益、余额权重、head/source/target 正确性分类，不重放全部状态转换，不重新验证聚合 BLS 签名，也不本地重算完整 block SSZ root。区块身份基于受信任节点的 frozen canonical headers 与正文 slot/parent/state 对应检查。

## 代码与测试

入口为 `cmd/ethvis-collector` → `internal/app`；活动代码分为 config/domain/beacon/archive/decode/pipeline/storage。`internal/collector` 旧包暂作为参考和原测试保留，新 CLI 不依赖它。旧奖励研究脚本隔离在 `analysis/rewards/`。设计细节见 [代码设计](docs/COLLECTOR_CODE_DESIGN.md)。

```bash
make test
# 可选：仅在专用、空的测试数据库运行真实数据库集成测试。
# PostgreSQL 数据库名必须以 ethvis_test_ 开头；测试会清理其测试表。
ETHVIS_TEST_PG_DSN='postgresql://…/ethvis_test_empty' \
ETHVIS_TEST_CH_URL='http://127.0.0.1:8123' \
  go test -run TestDatabaseBlocksVotesRoundTrip -v ./internal/pipeline
```

常规测试不读取 `.env`。真实数据库集成测试在没有显式测试连接变量时跳过；不能把本地 mock/离线核验通过当成已完成真实 Teku/数据库的 100 块验收。首轮通过后再新建 `--blocks 1000`、`--blocks 100000` 的 run。

| 环境变量 | 含义 |
| --- | --- |
| ARCHIVE_DIR / RUNS_DIR | 原始响应/spool 与冻结清单/检查点/报告目录 |
| BLOCK_COUNT | plan 未传 --blocks 时的默认实际块数 |
| WORKERS / STATE_WORKERS | 普通任务并发 / 委员会并发上限 |
| HTTP_TIMEOUT_SECONDS / HTTP_ATTEMPTS | Teku 每次请求总预算 / 尝试次数 |
| BATCH_ROWS / BATCH_BYTES | CH 有界写入批次的行数/字节阈值；单个大行独立写入 |

旧 `.env` 中的 COLLECT_SSZ、VALIDATOR_BATCH_SIZE 在 v0.3 不生效，不会因此开启全量 state/validators 请求。真实 `.env` 没有被模板覆盖。
