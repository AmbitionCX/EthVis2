# 连续历史回填与故障定位

日期：2026-12-08。采集器代码已移至 `DataCollector/`；以下在采集器目录运行。如果服务器仍采用旧布局，进入包含 `.env`、`bin/`、`scripts/` 的目录即可。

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

有限批次只需要一个常驻 Bash 进程，不必每隔几分钟再调度一次。

```bash
mkdir -p var
nohup bash scripts/backfill.sh --start 9 --end 20 > var/backfill-launch.log 2>&1 &
```

紧接着保存上条命令的 PID：

```bash
echo $! > var/backfill.pid
```

关闭 SSH 不会结束 nohup 进程。它不会在服务器重启后自动恢复。查看启动日志：

```bash
tail -f var/backfill-launch.log
```

需要停止时，先确认 PID 对应本次脚本，避免旧 pid 文件被复用：

```bash
ps -p "$(cat var/backfill.pid)" -o pid,lstart,args
kill -TERM "$(cat var/backfill.pid)"
```

脚本将 TERM 转发给当前 collector，等待其退出并写 interrupted 报告。不要优先使用 `kill -9`；中断后按同一 run 恢复，不重做 Plan 或清库。

如需开机自动启动，可将脚本交给 systemd；以下为单独创建的服务示例（将 `/ABS/PATH/DataCollector` 改成服务器真实路径）：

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

将其保存为 `/etc/systemd/system/ethvis-backfill.service` 后，手动执行 daemon-reload、enable、start。查看状态用 `systemctl status ethvis-backfill`，查看日志用 `journalctl -u ethvis-backfill -f`，停止用 `systemctl stop ethvis-backfill`。不要同时用 nohup 和 systemd 启动。`Restart=no` 是有意设置：空间不足、配置或校验失败后先排查，不无限自动重启；正常完成有限范围后也不重复启动。重新开机启动该服务会从配置的 start 编号再检查，已有完整批次可恢复但不免除重读核验开销；建议根据实际进度修改 start。

以上服务仅是操作示例，本轮没有写入系统目录或启动任何采集服务。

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
