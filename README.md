# 展厅播放器黑屏排查台（Flask + 极小极大推荐）

展厅播放器黑屏后，重启会清掉黑屏当下的面板代码、指示灯等现场读数。
本项目是一个数据驱动的 Flask 排查网页：载入 JSON 故障表（随附“展厅播放器
黑屏”样例，7 种故障、8 项检查），维修员录入实测读数、最多登记一次重启，
网页用极小极大决策 DP 推荐下一步，使**查明故障的最坏剩余耗时最短**。

## 功能与对应需求

| 需求 | 实现 |
| --- | --- |
| Flask 排查页 + 载入 JSON 故障表 + 黑屏样例 | 服务端从 `data/black_screen.json` 载入；页面可再上传自己的 JSON；`GET /api/table/sample` 下载样例 |
| 最多 8 故障 / 10 检查 | 载入时强校验数量上限、id 唯一、预期读数矩阵完整 |
| 各故障在每项检查的预期读数、检查耗时、阶段、重启耗时 | 页面矩阵逐格列出；检查带 `重启前/重启后` 徽标与耗时；顶部/侧栏显示重启耗时 |
| 录入实测读数 | 每行输入框 + 预期值 `datalist`，可自由输入；回车/失焦保存 |
| 最多登记一次重启 | `POST /api/restart` 第二次返回 `409 RESTART_LIMIT`，页面按钮随之消失 |
| 推荐下一步，最坏剩余耗时最短 | `app/planner.py` 在 `(候选故障集合, 已做检查掩码, 是否已重启)` 状态上做极小极大 DP；推荐卡可展开“不同读数后的下一步”预案，测试按推荐策略对每种故障仿真 |
| 后续检查随读数调整 | 录入/清空/重启/重置/换表都**只保存现场并立即确认**（异步模式毫秒级返回），推荐交由每会话唯一的后台 worker 另行计算；连续变更会合并为“只算最后保存的状态”，页面显示计算中，并用全局唯一 `state_token`/`epoch` 防止迟到旧结论（含换表后检查 id 相同的情况）；详见下文“异步推荐协议” |
| 重启也计时 | DP 把 `restart_seconds` 计入最坏耗时；侧栏有已发生耗时、最坏总耗时和重启正计时 |
| 重启后不能补做重启前检查 | 前端禁用未录入的 pre 行；后端对“重启后首次写入 pre 检查”返回 `409 PRE_CHECK_MISSED` |
| 更正旧读数保留重启状态和其他读数 | 读数按检查 id 局部 `PUT`，案例状态在服务端；清空/更正均不影响其他键与重启标记 |
| 只剩一种故障报结果 | 绿色结果卡，给出故障编号、名称与处置建议 |
| 读数与所有故障不符提示核对 | 红色提示卡，指出哪些取值不在任何故障预期中，或说明是组合矛盾；对应输入框标红 |
| 无法保证查明时列出分不清的故障组 | 按“当前仍可达的未做检查”的预期读数签名做等价分类，输出大小 ≥2 的组（样例中立刻重启会得到 3 组） |
| Docker Compose 启动 | `Dockerfile` + `docker-compose.yml` + `/healthz` 健康检查 |

## 快速开始

### 方式一：Docker Compose（推荐现场使用）

```bash
docker compose up --build
# 打开 http://localhost:8000
# 若 8000 被占用： HOST_PORT=8080 docker compose up
```

Compose 以只读方式挂载 `./data`。替换 `data/black_screen.json` 后
`docker compose restart`（或 `up --build`）即可换表。

### 方式二：本地 Python 运行

```bash
python3 -m pip install -r requirements.txt
python3 wsgi.py                 # 或 gunicorn -w 1 --threads 8 -b 0.0.0.0:8000 wsgi:application
```

运行测试：

```bash
python3 -m pip install pytest
python3 -m pytest               # 41 passed（含 8 个异步调度/合并/token/失败重试用例）
python3 scripts/smoke.py        # 需先在 8000 端口启动服务；22 项 HTTP 断言
```

真实浏览器核对（可选，需 Playwright/Chromium；脚本与同编号换表夹具在 `scripts/`）：

```bash
ANALYSIS_DELAY_MS=1800 gunicorn -w 1 --threads 8 -b 127.0.0.1:8001 wsgi:application
ANALYSIS_DELAY_MS=600 ANALYSIS_FAIL_TIMES=2 \
  gunicorn -w 1 --threads 8 -b 127.0.0.1:8002 wsgi:application
SLOW_BASE=http://127.0.0.1:8001 FAIL_BASE=http://127.0.0.1:8002 \
  node scripts/e2e_check.cjs     # 48 项浏览器断言；截图写入 /tmp/e2e-shots
```

## 异步推荐协议（保存立即确认，建议另行计算）

旧版每次录入都在 HTTP 请求内同步跑 `analyze()`，DP 变慢时维修员会觉得
“保存卡住”。改造后：

- **默认响应完全不变**：不带异步标记时，`PUT/DELETE /api/readings/<id>`、
  `POST /api/restart|reset|table/load` 仍在请求内同步计算并返回完整
  `analysis`（既有 33 个测试与 22 项 smoke 原样通过）。
- **排查页显式走异步模式**：请求带 `?mode=async`（或头
  `X-Response-Mode: async`，或 JSON 字段 `"background": true`）。服务端
  在会话锁内完成现场写入后**立即**返回，响应不含新分析（`analysis:null`、
  `analysis_status:"pending"`），实测 gunicorn 下确认耗时约 3–110 ms，
  与分析耗时解耦。
- **每会话一份计算、最后状态合并**：`app/jobs.py` 的 `AnalysisHub` 为每个
  `case_id` 维护一个守护 worker 与 `threading.Condition`。worker 被唤醒后
  总是快照“当前最新”状态；计算期间到达的任意多次保存只推进
  `revision/state_token/job_seq`，旧结果完成后按 token 判定过期并整体丢弃，
  随即只对最后保存的状态再算一次。测试断言了同会话 `max_active==1` 且
  5 次连续变更后只额外产生 1 次“最后状态”计算。
- **令牌防串台**：每个案例对象有 `epoch`（重置/换表即换新对象、新 epoch），
  每次保存有单调 `revision` 与全局唯一 `state_token`；分析结果带
  `analysis_token`，只有与当前 `state_token` 完全相等才允许发布/渲染。
  因此迟到的旧结论、旧推荐不会出现，**换表前后检查 id 恰好相同（C1/C2）
  也不受影响**；前端另有操作序号 + epoch/revision 两道应答乱序防护，且
  换表/重置时不会把旧表未提交的同 id 输入草稿带进新表。
- **轮询与重试**：`GET /api/analysis` 返回
  `{epoch,revision,state_token,analysis_status,analysis_token,
  analysis_error,analysis,spent_seconds,...}`；`analysis_status` 为
  `idle|pending|computing|ready|error`。`POST /api/analysis/retry` 为当前
  token 重新排队（不改变现场与 token）。计算抛错只置 `error` 与中文错误，
  readings/restarted/touched 原样保留；页面显示错误卡和“重试计算当前状态”，
  也可以直接继续录入（会自动改算最新状态）。
- **自检钩子（环境变量，默认关闭）**：`ANALYSIS_DELAY_MS` 让每次分析额外
  等待若干毫秒以模拟慢推荐；`ANALYSIS_FAIL_TIMES=N` 让进程内前 N 次分析
  抛错，用于复现失败/重试。生产不设置即无任何额外行为。

## JSON 故障表格式

```json
{
  "title": "展厅播放器黑屏故障排查表",
  "restart_seconds": 90,
  "faults": [
    {"id": "F1", "name": "系统存储松动", "hint": "重新插拔 SSD"}
  ],
  "checks": [
    {
      "id": "C5",
      "name": "重启前面板故障代码",
      "phase": "pre",
      "seconds": 30,
      "detail": "黑屏当下查看，重启后会被清掉",
      "options": ["E07", "E08", "无代码"],
      "expected": {"F1": "E07", "F2": "E08"}
    },
    {
      "id": "C6",
      "name": "重启后开机 Logo",
      "phase": "post",
      "seconds": 60,
      "expected": {"F1": "卡在Logo", "F2": "卡在Logo"}
    }
  ]
}
```

- `phase`：`pre`/`重启前` 或 `post`/`重启后`（也接受 `before`/`after` 等写法）。
- `expected` 必须覆盖每个故障；读数比较做 NFKC、去空白、英文大小写不敏感与
  纯数字等价（`12.0` 与 `12` 相同）。
- 兼容中文键名（`故障/检查/阶段/耗时/预期读数/重启耗时` 等）以及
  “故障为行、检查为列”的矩阵写法（`faults[].readings`）。
- 限制：故障 ≤ 8、检查 ≤ 10（校验报错会逐条中文列出）。

## 推荐算法说明

状态由“仍一致的候选故障 + 已完成检查掩码 + 是否已重启”唯一确定。每个状态的
合法动作：

1. 做一项当前阶段允许、且对候选集有区分度的未做检查，代价为其 `seconds`，
   随后按不同预期读数进入不同子状态，取各分支最坏值；
2. 未重启时可重启，代价 `restart_seconds`，之后未做的 pre 检查永久不可用、
   post 检查解锁；
3. 停止并接受当前歧义。

递推：`V(s)=min_a [cost(a)+max_o V(s_o)]`，单故障状态 `V=0`。状态空间至多
`2^8 × 2^10 × 2`，带记忆化后毫秒级完成。

为了在“无法保证查明”时仍给出合理的尽力推荐，停止动作的代价设为
`BIG·(|C|-1)`，其中 `BIG = 全部检查与重启耗时之和 + 1`，大于任何真实路径耗时。
因此：

- 只要存在保证唯一查明的策略，DP 选出的就是**最坏剩余耗时精确最小**的策略，
  此时 `guaranteed=true`、`worst_remaining_seconds` 即所求秒数；
- 不存在保证策略时，优化目标退化为“先最小化最坏情况下残留的分不清故障数，
  再优化耗时”，页面会明确警示并列出等价故障组，不谎称能查明。

“能否保证查明”与静态等价分类完全一致：未重启时所有未做检查仍可达
（pre 现在做、post 重启后做）；已重启时只剩未做的 post 检查。测试用 300 张
随机表校验了该不变量。

## HTTP API

页面使用有状态接口（签名 cookie 中的 `case_id` 关联服务端内存案例）：

- `GET  /api/state`：当前表、状态与完整分析（默认同步）；`?mode=async` 返回快速状态并确保后台首轮计算已排队
- `GET  /api/analysis`：异步模式的轻量轮询口，按 `state_token` 对号返回分析状态/结果
- `POST /api/analysis/retry`：计算失败（或需要时）为当前已保存状态重新排队计算
- `PUT  /api/readings/<check_id>`，body `{"value": "..."}`：录入/更正一条读数（加 `?mode=async` 快速确认）
- `DELETE /api/readings/<check_id>`：清空一条（`touched` 保留，仍可更正；支持 `?mode=async`）
- `POST /api/restart`：登记唯一一次重启（支持 `?mode=async`）
- `POST /api/reset`：清空本案例（保留故障表；新 epoch；支持 `?mode=async`）
- `POST /api/table/load`：载入自定义 JSON（JSON 对象或 multipart `file`；新 epoch；支持 `?mode=async`）
- `GET  /api/table/sample`：下载当前服务端表文件
- `POST /api/analyze`（别名 `/api/recommend`）：无状态分析，
  body `{"table": {...可选...}, "readings": {"C2": "..."}, "restarted": false}`

## 改造完工核对（改了什么 / 实测结果 / 未完成事项）

### 改了哪些文件

- `app/jobs.py`（新增）：`AnalysisHub`——每 `case_id` 一个守护 worker 的
  串行 latest-wins 调度、`state_token/epoch`、错误状态与重试、
  `ANALYSIS_DELAY_MS/ANALYSIS_FAIL_TIMES` 自检钩子。
- `app/__init__.py`：案例结构增加 `epoch/revision/state_token/job_seq/
  analysis_status/analysis_token/analysis_error`；新增
  `GET /api/analysis`、`POST /api/analysis/retry`；五个现场变更接口支持
  `?mode=async` 快速确认；**默认同步响应与原字段保持不变**。
- `static/app.js`：改为“快速确认 + 轮询对 token 渲染”；计算中卡片/侧栏/
  药丸状态；行内“保存中/✓ 已保存/✓ 已清空/失败”确认；过期应答与跨
  epoch 草稿防护；分析落地重绘时保护正在输入但未提交的焦点与文字。
- `static/styles.css`、`templates/index.html`：spinner、骨架条、状态药丸、
  行内保存状态、错误/重试卡样式与 `#analysis-pill-slot` 挂载点。
- `tests/test_async_analysis.py`（新增 8 例）：快速确认、连续变更合并、
  清空合并、计算中重置、同 id 换表丢弃旧分析、失败保留现场+重试恢复、
  retry 幂等排队、跨会话并行且同会话串行。
- `scripts/e2e_check.cjs`、`scripts/e2e_same_ids_table.json`（新增）：
  Playwright 真实浏览器核对脚本与“同 C1/C2 编号换表”夹具。
- `.dockerignore`/`.gitignore`：忽略本机自检用的 `.pylibs/` 等目录。
- `app/planner.py` **未改动**：推荐规则、DP、排序与输出完全沿用。

### 实测结果（2026-11-27，本沙箱）

- `python3 -m pytest`：**41 passed**（原 33 项全部仍通过 + 新增 8 项），
  连续重复 3 轮无并发抖动。
- `scripts/smoke.py` 对真实 gunicorn：**22/22 PASS**，证明默认 API 响应
  与推荐结果未变（初始推荐 C2、最坏 175s、三条歧义组等断言全过）。
- 以 Dockerfile/compose 中同一条命令
  `gunicorn -w 1 --threads 8 -b 0.0.0.0:8000 wsgi:application`
  在本机起服务（仅 Python 依赖装在用户目录 `.pylibs`），HTTP 实测：
  `ANALYSIS_DELAY_MS=1800` 时异步 PUT 确认 **约 2.5–3 ms**。
- Playwright + 真实 Chromium 145（本地补齐 Debian 运行库与中文字体）
  **48/48 项浏览器断言全部通过**，截图在 `/tmp/e2e-shots/`：
  - 慢计算下连续录入 C4/C5/清空/重填/重启，行内“已保存”实测约
    **51–112 ms**，均远低于 1.8s 计算；阶段卡立即切换、锁定规则不变；
  - 等待期稳定显示“正在计算推荐…”与“建议计算中”药丸；过期的中间推荐
    `C5` 在突发后从未回流，最终只出最后状态的 `C8`，录入 C8 正确报 F5；
  - 分析落地重绘瞬间，C4 中正在输入的 `OSD-x` 草稿与焦点不丢；
  - 计算中重置 <1s 生效并重新给出 C2；
  - 计算中换“检查 id 同样是 C1/C2”的新表：标题/故障列立即换新、旧 F1
    消失、同编号 C2 不残留旧草稿、旧表 C4 推荐不回流，最终按新表推荐 C1，
    录入 alpha 正确查明 G1；
  - `ANALYSIS_FAIL_TIMES=2` 服务：首次计算与保存后的计算均失败并显示
    错误卡，C2=蓝常亮 始终保留；点“重试”后当前 token 计算成功并给出 C4。

### 未完成 / 受限事项（如实说明）

- 本沙箱**没有 docker CLI/daemon，且进程 CapEff 为空、禁止 user namespace
  （`unshare -U` 被拒），无法运行 dockerd，因此没能在这里真正执行
  `docker compose up --build`**。已做的替代核对：PyYAML 解析
  `docker-compose.yml` 通过；按镜像同款 gunicorn 命令完成上述 HTTP/浏览器
  实测；依赖 `Flask`/`gunicorn` 在 Python 3.11 下可正常安装运行；
  `.dockerignore` 已排除 `.pylibs/`、`node_modules/` 等本机构建产物。
  Dockerfile/compose 本身保持标准单 worker 配置，未改启动命令。
- 案例状态与后台 worker 仍在**单进程内存**（compose 固定 1 worker），
  重启容器会丢失排查进度；多副本部署需共享存储或改用无状态 `/api/analyze`。
- 浏览器自动化在沙箱内用的是自行下载的 Chrome for Testing + 用户目录
  `.deb` 解包库；仓库/镜像不包含这些二进制，常规有 Docker 的环境可直接
  `docker compose up --build` 后从 http://localhost:8000 排查页操作，
  复现慢计算可在 compose `environment:` 临时加 `ANALYSIS_DELAY_MS`。
- 读数匹配仍为归一化精确匹配（含大小写/数字宽容），未实现模糊匹配与量纲换算。
