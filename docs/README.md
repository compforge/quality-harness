# Quality Harness 文档

从要回答的问题进入对应主题。领域 SDK 组织执行和评估，按需使用 Common 的公共模型和 Toolbox 的基础设施实现。
仓库管理或代码评审工具也可以单独使用 Common。

| 要解决的问题 | 阅读入口 |
|---|---|
| 如何描述代码仓、服务和运行现场 | [Common](common/README.md) · [系统描述](common/system.md) · [运行目标](common/runtime.md) |
| 如何区分数据源、复用客户端和管理通道 | [访问架构](common/access.md) · [Toolbox](toolbox/README.md) |
| 怎样从执行事实得到可复评的质量结论 | [执行](common/execution.md) · [评估与结果交付](common/evaluation.md) |
| 如何给具体协议或平台添加支持 | [连接与通道](toolbox/transport.md) · [Kubernetes](toolbox/kubernetes.md) · [数据库](toolbox/database.md) · [HTTP 与 S3](toolbox/http.md) |
| 如何排查采集耗时或读取目标日志和指标 | [可观测性](toolbox/observability.md) |

## 领域能力

- [E2E](domains/e2e.md) 使用[测试资产](domains/case.md)验证服务对外行为。
- [Eval](../sdks/python/eval_harness/README.md) 评估结果与实验差异。[Perf](../spec/perf-contract.md) 定义请求、时间窗口和运行级指标。
- [Trace](domains/trace.md) 分析调用链，[Trajectory](domains/trajectory.md) 分析 Agent 的行动和决策。[Session](domains/session.md) 解释两者如何组织会话视图。

## 设计中的能力

[Diagnosis Harness](domains/diagnosis.md) 探讨如何按服务组织诊断证据。
[项目级 Quality Harness](architecture/quality-harness.md) 描述自动发现与选择项目质量能力的设想。
