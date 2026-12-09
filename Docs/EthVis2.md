# EthVis2 共识层浏览器

第一版展示采集网络中已核验的 canonical 区块和投票收录。链浏览服务用 Fastify 读取 PostgreSQL 和 ClickHouse，Vue 3 页面使用 Element Plus 组件和 D3 可视化。运行浏览器不会触发采集。

## 本机启动

前后端使用 Node.js 24 和 pnpm 10，各自有一份 `package.json` 和 `pnpm-lock.yaml`。打开两个终端，从仓库根目录分别进入对应目录。首次运行或锁文件更新后执行安装命令，日常启动只需在对应目录执行 `pnpm dev`。

**终端一 · 后端**

```bash
cd Backend
pnpm install --frozen-lockfile
pnpm dev
```

Fastify 默认监听 `127.0.0.1:3001`，从 `DataCollector/.env` 读取数据库配置。如果配置位于其他位置，可将 `ETHVIS_ENV_FILE` 设为文件的绝对路径。已有进程环境变量优先。

**终端二 · 前端**

```bash
cd Frontend
pnpm install --frozen-lockfile
pnpm dev
```

打开 [本机共识层浏览器](http://localhost:5173)。Vite 将同源的 `/api` 请求转到 Fastify。如果修改后端 `PORT`，在前端终端将 `ETHVIS_API_ORIGIN` 设为对应地址。在任一终端按 Ctrl+C 可单独停止该服务。

## 浏览数据

- **区间热力图**每格覆盖从 `floor(epoch / 100) × 100` 起算的 100 个 epoch。左轴标出每行的起始 epoch，上轴标出列偏移。两者相加即为格子的起始 epoch。色阶两端取当前网络中各区间的最小和最大空 slot 占比。右侧竖向色标给出各色阶的边界；悬停方格可查看范围与空 slot 占比，点击后，图下方显示选中的完整 epoch 范围，并更新同页的 Epoch View。
- **Epoch 矩阵**以 10 行 × 10 列展示选中区间的全部 100 个 epoch，每格对应一个 epoch。每行从左到右排列，点击任意格子后，页面下方的 Slot View 展开该 epoch 的 slot 和投票收录。未采集的 slot 标记为未覆盖。空 slot 占比等于「已覆盖 slots 减已出块数」除以已覆盖 slots。每个 epoch 使用同一组固定阈值；右侧为竖向色标，描边表示选中，斜纹表示未覆盖。支持方向键移动、Enter 或空格选取。
- **Slot 弧线图**按所选 epoch 的收录 slot 查询。投票 slot 在此前的弧线从左侧“前序”进入，点击可查看实际起点。弧线明细列出聚合索引、head、source/target checkpoint 与参与位数。计数单位是聚合收录次数。点选 slot 查看区块 root、proposer 与相连弧线。轴上圆点的大小表示该收录 slot 的参与位累计数，同一 Validator 可出现多次。编号条下每个点对应一次聚合收录，深蓝表示投票 slot 位于当前 epoch，浅蓝表示更早的 epoch。
- **覆盖口径**取 PostgreSQL 的 schema v3 已核验批次和 ClickHouse 的已发布视图。重叠批次按链上身份去重。覆盖表有行且 root 为空的 slot 计为空位；没有覆盖行的 slot 保持未知，包括两个批次之间缺少覆盖行的间隙。区间首尾可能只覆盖部分 epoch。
- **投票解释**展示已收录的投票内容。原 EthVis 的正确投票余额比例需另接历史余额和正确性数据。Validator 收益留待下一阶段。

## 后端测试与构建

| 运行目录 | 命令 | 检查内容 |
| --- | --- | --- |
| `Backend/` | `pnpm test` | 离线测试 API、100 格边界、跨 epoch 收录、覆盖状态、数据版本与 ClickHouse 参数绑定 |
| `Backend/` | `pnpm test:db` | 使用配置的两个真实数据库，仅执行读取。第一项从已核验网络逐级下钻，对账区间、epoch、slot 和弧线。第二项在 ClickHouse 查询内构造固定测试行，验证重采去重、网络隔离、空 slot 与冲突 root |
| `Backend/`、`Frontend/` 分别执行 | `pnpm typecheck` | 检查对应项目的类型 |
| `Frontend/` | `pnpm build` | 生成前端产物到 `Frontend/dist/` |

真实库测试需要至少一个有出块数据且已通过 Go verify 的 schema v3 批次。数据库无法连接或缺少这样的样本时会报告失败。连接所需变量为 `POSTGRESQL_API`、`CLICKHOUSE_API`（HTTP 地址）、`CLICKHOUSE_DATABASE`、`CLICKHOUSE_USER` 和 `CLICKHOUSE_PASSWORD`。

## 只读 API

先用 `GET /api/v1/networks` 获取可查网络、每个 epoch 的 slots 数及数据版本。其余接口传入 `network`；可同时传 `version` 固定采集批次集合。范围变化后服务返回 409，页面的 Reload 按钮会更新数据。

| GET 路径 | 结果 |
| --- | --- |
| `/api/v1/overview` | 各区间的起始 epoch、出块数、已覆盖 slots、首尾已覆盖 slot |
| `/api/v1/groups/{start}` | 从 100 的整数倍开始的 100 条 epoch 摘要，保留未知格的位置 |
| `/api/v1/epochs/{epoch}` | 所有 slot、收录弧线及其聚合明细。每条弧线保留实际投票 slot 和收录 slot |
