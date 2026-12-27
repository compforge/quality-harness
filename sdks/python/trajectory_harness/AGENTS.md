# trajectory_harness

## 项目定位与边界

trajectory_harness 评估 agent/workflow 的**决策与行动序列**：是否反复调用同一工具、绕路、
遗漏必要步骤，或在某一步做了错误决定。一条 Trajectory 可以是单个 agent loop，也可以是多个
loop 与确定性操作构成的 pipeline。它不替代 eval_harness 的最终回答质量评分，也不替代
trace_harness 对物理 span、耗时与错误传播的归因。

外部 session / trace 先由 `RecordingSource` 发现和读取，再经 `TrajectoryLoader` 转为业界
ATIF v2.0 `Trajectory`，再从中确定性派生 `Measurements`。Trajectory 与 Measurements 共同作为
Detector、Evaluator 的输入；原生 ATIF 不需要再投影为一套 Harness 私有格式。轨迹事实、
评估结论、批量指标和报告逐层分离：Failure 不是低分，Measurement 也不是 Dataset 级 Metric。

## 代码地图与核心模块

```text
trajectory_harness/
├── observation/      # ATIF、Source/Loader、SessionView、Measurement、Metric、Detector、Smell
│   ├── measurers/    # 从轨迹派生事实
│   └── detectors/    # 从观测产出 Finding
├── evaluation/       # Evaluator、EvaluationResult、领域 Policy 与 Verdict
│   └── evaluators/   # 显式判据和评分
├── diagnosis/        # 按轨迹与 step 定位 Finding 和 Failure 证据
├── intervention/     # 按实际生成配置分组，项目负责实施干预
├── verification/     # 指定效果和成本指标，跨 Run 做 Pareto 比较
├── build.py          # Source + Loader → Dataset
├── dataset.py        # TrajectoryDataset 与标注
├── runner.py         # 固定 Dataset → Measurement → Detection / Evaluation → Metric
├── run.py            # TrajectoryAnalysisRun 与 Worksheet
├── runio.py          # dataset.json (schema 5) 与 run.json (schema 6)
├── report/           # 消费 Run 生成报告与 HTML
├── pipeline.py       # Builder + Runner + Reporter 编排门面
└── tests/            # 阶段契约与运行产物测试
```

根包导出 Dataset、Run、持久化及编排入口。阶段能力从各自的包导入。各阶段可按需扩展领域逻辑，
验证行为变化需要重新执行任务。报告消费阶段结果，阶段逻辑不依赖 HTML。

## 关键约定

- **ATIF v2.0** 采用 Harbor RFC 0004 草案的 consolidated trajectories NDJSON。原始事件流需先归并。
  一个文件可以包含多条独立路径。保留 session、manifest、扩展和媒体引用，不自动读取外部文件。
  旧版单文档 ATIF 与 Dataset schema 4 输入需重新导出。
- **Source 只负责选择和读取**：Source 返回轻量 `RecordingRef` 和原始 `Recording`，不解析为
  `Trajectory`，也不执行判定；领域标签作为 `TrajectoryAnnotation` 与 Dataset 组合，不塞进 Source 契约。
- **证据与复评**：Trajectory 是 Observation，`trajectory_id` 定义 Unit grain；`TrajectoryDataset` 固定 Case + Trajectory Unit 与 `TrajectoryAnnotation`。每次 `TrajectoryAnalysisRun` 记录实际选择的 Detector / Evaluator / Measurer / Policy，并只填充自己的 Worksheet；同一 Dataset 可按成本或效果反复分析，详见 [`../../../docs/common/evaluation.md`](../../../docs/common/evaluation.md#dataset-与反复评估)。
- **两个正交维度**：Detector 与 Evaluator 的 `category` 只表达关注面 `cost / effect`，`rule_type` 只表达规则形态 `hard / soft`；两者不可互相推导。`target` 另行表达一行当前分析谁，如 CCR 的 Review 1 / Review 2。
- **框架转换归 Agent Ledger**。Harness 的 `ATIFJsonLoader` 读取已归并的标准记录，`OTelJsonLoader`
  接入已有 OTLP 数据。Step 的 `content / actions / metrics` 和路径的 `parent_trajectory_id` 遵循 v2。
  Delta 路径保留原编号，读取时验证同文件父路径可提供缺失前缀。分析结果独立保存在 Run。
- **Failure 是可选执行事实扩展**：ATIF 尚未定义统一失败 taxonomy 时，Loader 可在
  `extensions["org.compforge.quality-harness"]` 中保留 `Failure / ExecutionResult`；分类使用 `kind / phase / error_type` 三个
  正交维度，不改变 ATIF 顶层与 Step 契约。
- **Detector Finding 不回填 Failure**：`DetectionResult` 是 Detector 的执行结果，诊断发现写入
  `findings`，并用 `hypotheses` 表达可能原因；业务契约不合格由 Evaluator 使用 `verdict=fail`，
  各组件的 `status=error` 只表示自身异常。
- **职责由输出语义区分**：Detector 做数据挖掘和发现，只输出 Finding；Evaluator 按显式判据评估，
  输出可选 `verdict` 和/或 `score`。两者都可度量成本或效果，也都可使用硬规则或软规则。Measurer
  只是派生 Measurement 的实现机制；无法适用和插件自身报错通过各自 `status` 表达，不能伪装为
  0 分或 0 成本。
- **Detector 从观测证据产出 Finding**：`DetectorSpec.smells` 可为部分发现补充模式描述与合理反例。
  `Finding.code` 独立标识发现类型，同一 Detector 可同时报告已知模式和其他发现。
- **Finding 属于观测**：Finding 表示 Detector 解释出的具体问题模式，用 `step_ids` 锚定证据并用
  `hypotheses` 记录可能原因；可直接计数、求和的 token、调用次数和耗时仍是 Measurement。
- **通用 Detector 沉淀 Finding**：围绕 system prompt、tool set 和 loop mechanism 积累可复用
  的行为发现，但不把发现直接归因到某一组成；业务契约和跨 loop 编排由 domain Evaluator 负责。
- **Harness 与 trajectory skill 分工**：ATIF 拥有轨迹格式；本包沉淀 Measurements、通用规则和
  执行流程，不承担业务归因与改造。trajectory skill 驱动消费项目取数、结合业务上下文判断问题
  源于个体使用、agent、集成/基础设施还是知识/组织缺口，并推动项目实现和注册业务专属的
  Measurer / Detector / Evaluator 子类，完成最后一跳。
- **Metric 只表示批量聚合**：单轨迹的派生值叫 Measurement；Metric 从某个 AnalysisRun 的
  Worksheet 聚合，并携带 Dataset version、组件 spec、run、target、category 等比较维度。
- **HTML 由 trajectory_harness 对外提供**：本包决定 Dataset、Failure、Evaluator、Metric
  与趋势章节，再投影到中立的 `harness_common.report_kit`；effect-cost Pareto 必须由业务显式选择
  两条 Metric 轴，Harness 不猜 effect。业务消费者不自行拼 HTML。
- **三段式生命周期**：`TrajectoryDatasetBuilder` 从 Source/Loader 构建带 annotation 的
  版本化 Dataset；`TrajectoryAnalysisRunner` 以实际选择的 Detector / Evaluator / Measurer / Policy 消费固定 Dataset；`TrajectoryReportBuilder`
  只消费已持久化 Run artifact。`TrajectoryHarness` 只是编排门面，不吸收领域逻辑。
- **Dataset 先于 Run，Run 先于视图**：`dataset.json` 索引 ATIF 文件和标注，
  `run.json` 只保存本次评价并引用 Dataset 中的 trajectory id，`report.html` 是纯下游视图。
  历史 run 由 Reporter 外部加载，不复制进新 `run.json`；重渲染不能重新抓 Source 或运行插件。
- **Finding 不自动决定 Verdict**：没有领域 `TrajectoryVerdictPolicy` 时 run 为 `skipped`
  但仍产出分析产物；Dataset 构建或 Detector/Evaluator/Measurer 插件异常为 `error`。
- 不默认合成跨 Evaluator 综合分；需要门禁或总分时由业务显式定义 Policy。

## References

- 设计与外部实现取舍：[`../../../docs/domains/trajectory.md`](../../../docs/domains/trajectory.md)
- ATIF v2.0：<https://github.com/harbor-framework/harbor/blob/main/rfcs/0004-trajectory-format-v2.md>
- OTel GenAI 语义约定：<https://opentelemetry.io/docs/specs/semconv/gen-ai/>

## 总纲与职责

同一份执行事实分别支撑人的监督和评估改进。Job / Session / Prompt View 主要服务渲染与人的
观察、监督；Good / Fast / Cheap 分别关注质量或效果、速度、成本，独立评估结果通过证据引用
关联视图。低分只是选择待优化样本的手段之一；归因、优化和同任务同标准的新执行复评构成闭环。
Trajectory skill 持有整体指导，本 SDK 提供工程机制，CCR 等项目持有领域数据、判据和实践结果。
Agent 执行框架与 Trajectory Harness 质量分析 SDK 不混同。详见 `docs/domains/trajectory.md`。

## Session observation

ATIF Trajectory is the standardized execution fact and evaluation input. SessionView is a projected
observation read model; TUI/Web render it. Actual request messages feed Prompt View; loop execution
feeds Trajectory and SessionView; business work across loops/operations feeds JobView through explicit
call attribution. Multiple loop trajectories may share a Session. Scores are separate results that
reference trajectory/step evidence; view rendering does not rewrite facts or rerun evaluation.
See `docs/domains/trajectory.md` for the fact-to-view boundaries.

`session_views` exports ATIF evidence through Agent Ledger's `observation.SessionView`.
Each view contains one explicitly attributed Session. Trace uses the same model directly through
its extractors. Missing identity stays unassigned; never infer it from a business Unit. Preserve
action outputs and evidence issues. See repository `docs/domains/session.md`.

Measurement 展示复用 `MeasurementSpec` 与 `aggregate_measurements`，不按指标名维护 UI 清单。
`measurement_views` 只读取固定 Run：Session 按显式 session_id 关联，Global 按 Trajectory 身份聚合一次，
不因共享 Session 或子轨迹视图展开重复计数。`summary_aggregation` 必须属于已声明的 aggregations；省略时使用其第一项。
导出的 `measurement-views.json` 与原生 SessionView 分开保存，通过 session-views/index.json 关联，不把派生结果回写到原始事实。
