# Python 共享内核

`harness-common` 提供系统描述、访问契约和执行证据，不依赖 toolbox、领域 SDK 或第三方运行库。
具体 HTTP、LLM、数据库与平台访问属于 toolbox；领域 Harness 拥有调度和判据。

```text
harness_common/
├── system/       # Repository/PullRequest/Component/Product、Service/Environment、资源、部署契约、Graph 拓扑
├── access/       # Client/DataSource、EnvironmentContext 与环境 Fixture 生命周期
├── execution/    # Experiment/Execution/Operation、Outcome/Artifact、Reducer/Verdict 与 run 布局
├── report_kit/   # 中立报告结构和 HTML 渲染，独立于执行生命周期
├── identity.py  # 身份协议
├── __init__.py  # 稳定包根导出
└── tests/       # 跨模块契约与 conformance 测试
```

`system` 描述目标，`access` 获取事实，`execution` 组织与解释证据。它们是包内职责分组，
不是独立分发包；跨组引用必须指向具体模块，避免依赖包根聚合导出造成循环。
包根保持既有符号和类型身份；深层导入迁移见 [0.6 升级说明](README.md)。
在本目录运行 `make format`、`make lint` 和 `make test`；环境、报告资源准备与统一构建见上层 AGENTS.md。

`HttpOperation` 声明普通 HTTP 响应（`response_mode=unary`）；`SSEOperation` 继承它并声明
`response_mode=sse`。两者沿用 Service + Operation name 身份，不以响应模式划分 ID；
HTTP 200、首个事件和业务终态是不同事实，成功判定与计时边界由领域/消费方拥有。

浏览器组件的唯一源在仓库 `report-kit/`；构建 hook 将其打入 wheel/sdist，包内 `assets/` 是生成目录。
Python 负责报告模型与 HTML 适配，布局和过滤测试归 `report-kit/tests/`。

报告 GraphView 的分组布局、视口适配与异步交互见 [Graph 渲染](../../../docs/common/evaluation.md#graph-呈现)。
