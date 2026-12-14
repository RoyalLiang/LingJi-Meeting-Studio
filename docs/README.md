# 使用与维护聆记

聆记把录音、转录、纪要和原文引用放在同一工作台。桌面安装包提供本地转录；源码也可启动浏览器工作台。

## 开始使用

- [安装测试版](releases/github-client.md)：支持平台、安装条件和验证边界。
- [本地转录与模型配置](engineering/funasr.md)、[模型窗口与预算](engineering/model-context.md)：本地模型、云端服务和密钥配置。
- [工作目录](engineering/workspaces.md)、[目录知识与声纹](engineering/knowledge-and-voiceprints.md)、[翻译与词表](engineering/multilingual-vocabulary.md)。
- [整理纪要与核对来源](engineering/intelligent-minutes.md)、[Git 项目同步](engineering/git-project-sync.md)。
- [内置 Skill 与样例门禁](engineering/builtin-skills.md)。
- [飞书与扩展](engineering/feishu-and-remote-extensions.md)、[加密分享](engineering/encrypted-sharing.md)。

## 运行和开发

- [系统架构与能力分层](engineering/system-architecture.md)、[功能泳道与状态流转](engineering/system-workflows.md)：从客户端入口追踪录音、转录、纪要、存储和跨设备交接。
- [当前能力与边界](engineering/current-state.md)：区分源码行为、验证层和仍需现场确认的项目。
- [运行手册](engineering/runbook.md)、[接口](engineering/api.md)、[Record 传输协议](engineering/record-transport.md)。
- [存储与性能边界](engineering/storage-and-performance.md)、[飞书与 Git 连接器协议](engineering/connectors.md)。
- [实现约定](engineering/practices.md)、[前端 Liquid Glass 代码与渲染规范](engineering/liquid-glass-frontend-spec.md)、[桌面运行](engineering/native-client.md)、[更新机制](engineering/client-updates.md)。
- [功能与发布回归](engineering/release-regressions.md)、[构建和发布](engineering/local-release-options.md)、[应用签名](engineering/application-signing.md)、[微软商店分发](engineering/microsoft-store.md)、[官网下载运维](engineering/website-downloads.md)。
- [网络代理](engineering/network-proxy.md)、[macOS TestFlight](engineering/macos-testflight.md)、[iOS TestFlight 构建](engineering/ios-testflight.md)。

产品说明只记录当前行为。设计探索、一次性实施过程、评审原始输出和构建回执留在本地 `.agent-runtime/`，不作为产品版本说明或已上线事实。
