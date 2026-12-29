# Pi^n 基准测试

[English](README.en.md)

以下命令均从仓库根目录执行。只想查看已有结果，直接用[离线复算](#离线复算)。

| 要做什么 | 入口 | 不调用模型的检查 |
| --- | --- | --- |
| 比较 Astra 在三套工具中的完整会话 | [四题实测](astra-low-sessions/README.md) · [pytest 功能回溯与盲评](astra-low-sessions/history/README.md) | [离线复算](astra-low-sessions/README.md#offline-reproduction) |
| 比较 Compile Planner 提示词 | [Astra 单条改写](planner/astra-rephrase.json) · [CARRY 选版](planner/carry/REPORT.md) · [Neon 双向盲评](planner/neon-pairs.json) | [方法与复算](#compile-planner) |
| 验证 Ambient Hook 从编写到实际交付 | [按问题选夹具、校准和采样](ambient-hook/PROTOCOL.md) · [20 题五版对照](ambient-hook/flex/REPORT.md) | [复算四组历史实验](#ambient-hook) |
| 比较不同仓库指令对同一修复任务的影响 | [清理与重启实验协议](cleanup-ablation/protocol.md) | [probe.py](cleanup-ablation/probe.py) 校准历史版本 |
| 在 Harbor 任务环境中运行 Pi^n | [PiNAgent](harbor_agent.py) | [test_adapter.py](test_adapter.py) 检查适配器契约 |

**部分协议也是实验输入。** Ambient Hook 各子目录的 `PROTOCOL.md` 已登记哈希；清理实验从 `cleanup-ablation/protocol.md` 提取任务原文。请在入口文档更新说明，不要改写冻结协议。

## 离线复算

### Compile Planner

[实验基线](planner/baseline.md)采用 **改写 C**。第 7 条说明各部分如何配合，发生冲突时哪种行为优先。**允许新增或改写规则，必须保留所有已有要求。** 历史删减版只用于复算。

1. 采样前冻结题目、判据、候选和入围条件。每版只改一个因素，用同一批输入。只评计划，关闭执行、自动批准和 Planner Review。
2. 整图独立评一次，单任务和行为问答各两遍。末端问答只提供无后继任务的原文，答对且能逐字引用才计分。整图达标率、单任务达标率和末端问答有据率按图等权，各占入围分的三分之一。
3. 复用前两版原图，隐藏版本和分数，同题并排评两次，交换位置并另开会话。两次同选才算稳定胜，同平记平，其余单列。分别核对单评打平与反转的题目。新题单独验证。

| 双向盲评 | 稳定胜数 | 两次都平 | 一胜一平 | 各选一版 |
| --- | --- | ---: | ---: | ---: |
| [Astra 原题](planner/astra-rephrase.json) | 改 C 3，原基线 0 | 12 | 5 | 0 |
| Astra 新题 | 改 C 2，原基线 0 | 6 | 0 | 0 |
| [Neon 首轮](planner/neon-pairs.json) | CARRY 6，ONLY_C 4 | 6 | 1 | 3 |

Astra 6.3 Medium 同时负责规划和评分。[原基线](planner/astra-base.md)与改写 C 同为 92.08%，改写 G 为 91.50%，改写第 3 条为 90.00%。改 C 没有达到预设的严格领先及新题至少胜 5/8 的条件。实验结束后，结合两组盲评结果，选定改 C 为新基线。

Neon 的 CARRY 比 ONLY_C 多一条要求 Planner 替下游解决难点的 G。单任务打平的 18 题有 9 题并排后分出稳定胜负，另两题中 1 题反转、1 题不稳定。早期[集成规则实验](planner/carry/REPORT.md)展示了怎样用具体冲突检验 C。

以下命令离线复算。

```sh
python -B benchmark/planner/rephrase.py
python -B benchmark/planner/pairwise.py
python -B benchmark/planner/carry/results.py
```

### Ambient Hook

最近一次 [21 题三版对照](ambient-hook/adaptive_round/REPORT.md) 测了跨次状态与交付意图两句。用 `python -B benchmark/ambient-hook/adaptive_round/results.py --check-inputs` 复算 63 份交付和 28 张盲评票。

新实验沿用 [21 题夹具](ambient-hook/PROTOCOL.md)，基线在 B 上补充处理、通知和结束条件。运行 `python -B benchmark/ambient-hook/adaptive/run_suite.py` 离线校准。[上一轮 60 份交付与盲评](ambient-hook/astra_low/REPORT.md)可用 `python -B benchmark/ambient-hook/astra_low/analyze.py --check-inputs` 核对。两轮离线复算共用采样时的[翻译快照](ambient-hook/frozen)。

以下命令只用 Python 标准库，依次复算[环境适应与盲评](ambient-hook/flex/REPORT.md)、[历史检索与目标选择](ambient-hook/history/REPORT.md)、[草稿生命周期选版](ambient-hook/final/REPORT.md)和[六项单因素消融](ambient-hook/ablation300/REPORT.md)。前三条还核对冻结输入。各批只代表采样时的产品，不能合并排名。验证当前版本见[实验指南](ambient-hook/PROTOCOL.md)。

```sh
python -B benchmark/ambient-hook/flex/results_flex.py --check-inputs
python -B benchmark/ambient-hook/history/results_history.py --check-inputs
python -B benchmark/ambient-hook/final/results_final.py --check-inputs
python -B benchmark/ambient-hook/ablation300/score.py
```

## Cleanup ablation：仓库指令对照

实验从 Git 导出 `ded95974`，用 `7c1be94d` 的回归测试评分，不测当前工作树。需要这两个提交、macOS、`/usr/bin/sandbox-exec`、`/opt/homebrew/bin/git`、离线 Cargo 依赖、`rg` 和已配置 ZICC 的 Pi CLI。

**以下两步都会调用付费模型。** [run.py](cleanup-ablation/run.py) 先校准旧版和修复版（应为 20/80、80/80），再运行三组共九次任务。[grade.py](cleanup-ablation/grade.py) 在同一目录校验登记信息、运行隐藏测试并匿名评审，生成 `scorecard.json`。目录含原始会话和补丁，请留在仓库外。

```sh
out=$(mktemp -d "$HOME/pi-n-cleanup.XXXXXXXX") &&
  python3 -B benchmark/cleanup-ablation/run.py "$out" &&
  python3 -B benchmark/cleanup-ablation/grade.py "$out"
```

## Harbor：任务环境适配器

在独立的 Harbor 环境中导入 `benchmark.harbor_agent:PiNAgent`，指定 `--model provider/model`。仓库的[导入契约测试](test_harbor_agent.py)使用 Python 3.12 和 Harbor 0.23。[run.py](run.py) 由适配器上传到任务环境执行，不是本地批量测试入口。

- [Dockerfile](Dockerfile) 按远端可检出的完整 `PI_N_COMMIT` 构建基础镜像，不包含任务本身。任务镜像须保留自身依赖，Linux 宿主须允许 `bubblewrap` 使用用户命名空间。
- 适配器默认检查 `/installed-agent/pi-n` 的工作树、Pi 基线和发布二进制的提交标识。实跑会调用模型；通过 Harbor 传递凭据，不要把 `.env` 放进镜像。
- 在任务日志的 `result.json` 中查看执行路径和 `runMetrics.totalUsage`。`observedTraceUsage` 只统计已记录的回复，不能替代正式用量。`trace/` 可能含会话原文，分享前请脱敏。
