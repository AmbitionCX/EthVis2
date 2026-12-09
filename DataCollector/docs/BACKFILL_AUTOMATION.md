# 连续历史回填与故障定位

日期：2026-12-09。采集器代码已移至 `DataCollector/`；以下在采集器目录运行。如果服务器仍采用旧布局，进入包含 `.env`、`bin/`、`scripts/` 的目录即可。

用户现在已明确需要批次自动化，新增 `scripts/backfill.sh`。它不执行 reset/init/export/Node 核验，只将已经跑通的 Plan → Collect → Status → Go Verify 按编号串行执行。

## 1. 编号与启动

假设 `votes_pre8` 已完成并通过 Verify，下一批从 9 开始：

```bash
bash scripts/backfill.sh --start 9 --end 20 --dry-run
```

只打印命令，不读 `.env`、不运行采集器、不创建文件。确认后：

```bash
bash scripts/backfill.sh --start 9 --end 20
```

依次生成 `votes_pre9`（before-run `votes_pre8`）、`votes_pre10`（before-run `votes_pre9`），直到 `votes_pre20` 验证完成后正常退出。`--end` 是最后一个编号，不是执行次数。若第 8 批还没有完成，可用 `--start 8 --end 20`，先恢复第 8 批。

默认参数：

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--prefix` | `votes_pre` | run 名为 prefix + 编号，before-run 为 prefix + 前一编号 |
| `--blocks` | `10000` | 每批实际区块数 |
| `--collect-attempts` | `3` | 每批最多调用 Collect 的次数（包括首次） |
| `--retry-delay` | `300` | 瞬态失败后的等待秒数 |
| `--env` | `.env` | 交给 Go 安全解析；脚本不 source 此文件 |
| `--collector` | `bin/ethvis-collector` | 已构建的可执行文件，不自动编译 |
| `--log-dir` | `var/backfill` | 每次启动的独立日志目录 |

所有相对路径均以采集器项目目录为基准，脚本不修改 `.env`。默认导出 `WORKERS=1 STATE_WORKERS=1 HTTP_TIMEOUT_SECONDS=10000` 给子进程；可在运行脚本前用环境变量覆盖。Go 自身的 `HTTP_ATTEMPTS` 仍然生效，脚本的 collect-attempts 是在整个 Collect 命令层重试，不是 HTTP 请求次数。因此一个请求可能长时间无新日志，不能据此认定进程死锁。

同一个采集器目录同时只允许一个自动化脚本；手动启动的 collector 仍由采集器自身的 PG run lock 保护。不要手动并行采集脚本正在操作的同一 run。

## 2. 为什么不会因 jq 掩盖失败而错误递增

脚本分别捕获采集器退出码和日志写入结果，再独立解析原始 JSON。不是依赖 `collector verify | jq .` 的最后一个进程退出码。

每批必须满足：

- Plan 和 Collect 成功退出。
- Status 返回且仅返回一份合法 JSON，run/profile 正确，blocks/votes tasks complete 为 true，required_failed/blocked 为 0。
- Verify 返回合法 JSON，run/profile 正确，blocks/votes/profile complete 为 true，core_blocks 等于本批要求，且存在 publication_id。

Status 在 Verify 之前返回 `profile_complete: false` 是正常状态，脚本不因此报错。只有 Verify 检查通过后才写 `complete.json` 并增加编号。旧完成标记只作为日志，不被用作跳过数据库核验的依据。

## 3. 后台执行与停止

当前推荐 **tmux**：直接看原始终端，适合仍在观察错误、每次限定结束编号的采集。需要开机启动和系统级状态管理时用 **systemd**；已有 PM2 环境时也可以用 **PM2**，但要禁用其默认自动重启。nohup 保留为简单备选。四种方式只选一种；本项目的 flock 会拒绝重复脚本，但不应依赖互斥锁反复试启动。

### 3.1 tmux：推荐用于当前采集

已有 nohup 任务不会因为新建 tmux 会话而自动进入会话。先监控原日志即可；需要切换启动方式时，等待原任务完成或正常停止后，从实际未完成编号恢复，不并行启动第二份。

在采集器目录创建会话，再在会话内启动脚本：

```bash
tmux new-session -s ethvis-backfill -c "$PWD"
```

```bash
bash scripts/backfill.sh --start 9 --end 20
```

按 Ctrl+b，松开后再按 d，脱离会话；SSH 断开后脚本仍运行。重新登录后执行 `tmux attach-session -t ethvis-backfill`。已有会话时直接 attach，不再 new 同名会话。tmux 不会在服务器重启后恢复进程。[官方说明](https://github.com/tmux/tmux/wiki/Getting-Started)

需要停止时，在采集窗格按 Ctrl+C，等待脚本写中断报告并回到 shell，再决定是否关闭会话。任务完成或失败后 shell 保留，不能仅凭 tmux ls 看到会话就认为采集仍在运行。失败后根据 failure.json 中的 resume_start 重跑脚本，不新建范围或清库。

### 3.2 PM2：已有 PM2 环境时可选

PM2 支持 Bash 程序。以绝对脚本路径启动，避免当前目录歧义；脚本自行切换到采集器目录：

```bash
pm2 start "$PWD/scripts/backfill.sh" \
  --name ethvis-backfill \
  --interpreter /usr/bin/bash \
  --no-autorestart \
  --kill-timeout 120000 \
  -- --start 9 --end 20
```

管理命令：

```bash
pm2 list
pm2 logs ethvis-backfill --lines 100
pm2 monit
```

```bash
pm2 stop ethvis-backfill
```

PM2 默认会重启退出的程序，本任务应关闭自动重启，将瞬态重试交给脚本，避免已完成范围或存储/校验错误被外层无限重新启动。kill-timeout 单位毫秒，此处给正常退出最多 120 秒。详情见 [Restart Strategies](https://pm2.keymetrics.io/docs/usage/restart-strategies/)、[Graceful Stop](https://pm2.keymetrics.io/docs/usage/signals-clean-restart/)。

PM2 的 online/monit 是进程状态/资源视图，不是数据库采集进度；同时查看第 4 节中的 JSON 和日志。观察 pm2 logs 时 Ctrl+C 只退出日志查看。改变 start/end 时先删除这一个 PM2 登记再带新参数启动：例如先 `pm2 delete ethvis-backfill`，再用上述命令传 `--start 12 --end 20`。删除 PM2 登记不会删数据库或归档。

PM2 开机恢复另需 startup/save 配置，不是执行 start 后自动具备；有限任务不默认保存为开机反复执行。此类系统级托管优先采用下一节的 systemd。不要开启 watch、定时 restart 或 cluster 多实例。

### 3.3 systemd：长期无人值守与开机启动

将 `/ABS/PATH/DataCollector` 替换成真实采集器绝对路径，将 User 改成拥有归档/日志目录和 .env 读取权限的用户：

```ini
[Unit]
Description=EthVis historical backfill batches
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=chen
WorkingDirectory=/ABS/PATH/DataCollector
Environment=WORKERS=1
Environment=STATE_WORKERS=1
Environment=HTTP_TIMEOUT_SECONDS=10000
ExecStart=/usr/bin/bash /ABS/PATH/DataCollector/scripts/backfill.sh --start 9 --end 20
Restart=no
KillMode=control-group
TimeoutStopSec=120

[Install]
WantedBy=multi-user.target
```

手动保存为 `/etc/systemd/system/ethvis-backfill.service` 后：

```bash
sudo systemctl daemon-reload
sudo systemctl enable ethvis-backfill.service
sudo systemctl start ethvis-backfill.service
```

查看状态和日志：

```bash
systemctl status ethvis-backfill.service --no-pager
journalctl -u ethvis-backfill.service -f
```

停止：

```bash
sudo systemctl stop ethvis-backfill.service
```

若以后不再需要开机启动：

```bash
sudo systemctl disable ethvis-backfill.service
```

enable 管开机启动，start 管立即启动；disable 不会停止正在运行的进程。Restart=no 是有意设置：空间不足、配置或校验失败后先排查，不无限自动重启，正常完成有限范围后也不重复执行。[官方服务说明](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html#Restart=)

服务器重启后，已 enable 的服务会从 ExecStart 指定的 start 编号重新检查，不会自动把 start 改成 failure.json 的 resume_start。完成的数据可恢复，但重读和核验仍有开销；根据实际进度修改 unit 中的 start，执行 daemon-reload 后再 start。网络在线也不等于 Teku/数据库已经就绪，服务失败时先看日志和依赖服务状态。本轮只提供配置示例，没有创建或启动系统服务。

### 3.4 nohup：简单备选

注意以下是两条独立命令，不能写成 `mkdir -p var nohup ...`：

```bash
mkdir -p var
nohup bash scripts/backfill.sh --start 9 --end 20 > var/backfill-launch.log 2>&1 &
```

紧接着保存 PID：

```bash
echo $! > var/backfill.pid
```

关闭 SSH 后继续运行，不会在服务器重启后自动恢复。查看输出：

```bash
tail -f var/backfill-launch.log
```

停止前确认 pid 对应此次脚本，避免旧 pid 文件被复用：

```bash
ps -p "$(cat var/backfill.pid)" -o pid,lstart,args
kill -TERM "$(cat var/backfill.pid)"
```

脚本会转发 TERM、等待当前 collector 退出并写中断报告。

## 4. 日志目录与排查顺序

每次启动使用时间戳 + PID 的独立 session：

```text
var/backfill/
  latest -> 20261208T..._12345
  20261208T..._12345/
    session.json                    # 范围/路径/预算，不保存凭据
    runner.log                      # 每个阶段的开始、结束、退出码和重试
    events.jsonl                    # 结构化事件时间线，UTC
    progress.json                   # 最新事件，含当前 run/stage/log/child_pid
    failure.json                    # 最终失败时才生成，含分类和 resume_start
    version.log
    votes_pre9/
      plan.log
      collect.attempt-1.log          # 完整 stdout + stderr
      collect.attempt-2.log          # 若发生重试
      status.json                   # 原始 stdout
      status.stderr.log
      status.pretty.json
      verify.json
      verify.stderr.log
      verify.pretty.json
      complete.json                 # Go Verify 完成后才有
      status_after_failure.json      # Collect 失败后的尽力状态快照
      status_after_failure.stderr.log
      local-disk.txt                # 仅是脚本所在机器的磁盘快照
      error-excerpt.log              # Collect 最近 50 条错误匹配
```

观察当前进度：

```bash
jq . var/backfill/latest/progress.json
tail -f var/backfill/latest/runner.log
```

需要看当前 collector 的逐任务日志，读取 progress.json 的 log 字段指定文件；它是绝对路径：

```bash
tail -f "$(jq -r .log var/backfill/latest/progress.json)"
```

出错后先看：

```bash
jq . var/backfill/latest/failure.json
cat var/backfill/latest/votes_pre9/error-excerpt.log
```

将例子中的 `votes_pre9` 换成 failure.json 的 run。随后检查对应 `collect.attempt-N.log`，或 `status.stderr.log` / `verify.stderr.log`。保留错误中的 task ID、state/block root、epoch、响应 SHA 和时间，才能与 Teku 服务端日志中的同一个请求对齐；不同 root 的错误不能直接视为同一请求。

| 分类 | 脚本行为 | 定位方向 |
| --- | --- | --- |
| `transient` | 有限重试同一 run，耗尽则停止 | Teku Request Timeout、HTTP 429/5xx、连接中断；检查服务端对应 root/时间、节点资源和超时配置 |
| `storage_full` | 立即停止，不用 500 规则盲目重试 | CH 的 NOT_ENOUGH_SPACE、磁盘配额；在 CH 主机检查实际数据盘空间/预留，local-disk.txt 不代表远程数据库 |
| `auth_or_permission` | 立即停止 | 凭据、HTTP 401/403、文件/数据库权限 |
| `config_or_integrity` | 立即停止 | schema/manifest/fork 不匹配、位映射长度或一致性错误、租约冲突 |
| `unknown` | 停止，保留完整错误 | 未识别错误人工判断，不猜测为网络问题 |
| `status_incomplete` / `verify_incomplete` | 停止，不推进编号 | JSON 不合法、字段/计数不符、部分完成；Go Verify stdout 与 stderr 一起检查 |
| `verify` / `plan` / `status` | 保留原始非 0 退出码并停止 | 对应阶段日志 |
| `interrupted` / `logging` / `script_error` | 停止 | 操作者停止、日志写失败、脚本运行错误 |

分类是文本匹配的自动化决策，不等于查明根因。计划和 Verify 不自动循环重试；修复原因后重跑同一范围即可。Collect 失败时本批后的 run 不会被规划，也不会删除 manifest、归档或数据库结果。

## 5. 从失败批次继续

如果错误为 `load --before-run ... no such file or directory`，先确认工作目录与 RUNS_DIR；若本地 var/runs 被误删，更新并构建 v0.3.2 后运行 `./bin/ethvis-collector restore-manifest --all`，从 PG 保存的完整 manifest/hash 恢复已登记清单，再重新启动脚本。命令只恢复 frozen JSON，不恢复 archive/publication/checkpoint。整个 var 被删且旧批次尚未完成时，需要先检查原始归档，不能仅凭 manifest 恢复就宣称旧批次可直接续跑；详见 [README 的恢复说明](../README.md#本地-var--manifest-误删后的恢复)。


例如 failure.json 显示 run=`votes_pre12`、resume_start=`12`：

```bash
bash scripts/backfill.sh --start 12 --end 20
```

原来的 prefix、blocks、env、collector 若有自定义，恢复时保持相同。脚本重新 Plan 会校验已有 frozen manifest，然后 Collect 跳过完整任务、恢复失败任务。整个过程不执行 reset，不需要导出核验包，也不跳过每批 Go Verify。

## 6. 脚本自测

```bash
bash scripts/test_backfill.sh
```

使用临时项目目录和假 collector，验证成功链、瞬态重试/耗尽、磁盘满、Status/Verify 非 0、JSON/完成字段/数量错误、dry-run、互斥和 TERM 转发。不读取真实 `.env`，不访问节点或数据库。
