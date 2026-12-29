# DSH Auto Provision 0.2 Implementation Plan

**Goal** 让 DSH 按任务查找、安装和回收插件与技能。

**Architecture** 保持现有工具入口，分离资源管理、市场查询与来源校验。用宿主服务处理 bundle，用受限下载处理普通 GitHub 技能目录。

**Tech Stack** Node.js 22、ESM、node:test、DSH 0.2.2。

**Spec** [设计](../specs/2026-12-29-provision-design.md)

## Review Focus
- 多会话、已有安装、文件修改和路径替换。
- 搜索失败、伪造包名和无授权来源。
- 真实消息形状、重启提示和发布索引。

## Steps
1. 在 test/e2e.test.mjs 补复现，修正 index.mjs、lib/config.js 和共享资源的最后一次释放。
2. 为原生插件管理器编写生命周期测试，覆盖三种处理方式和预装保护。
3. 用模拟响应测试 lib/discovery.js 的顺序和失败隔离，并验证真实 API。验证技能的完整目录下载及边界。
4. 接入工具和自动匹配，测试关闭、预览、授权限制和错误反馈。
5. 运行两种 npm 测试、隔离宿主检查、打包检查和 DSH 索引校验。发布到原私有仓库后回读。
