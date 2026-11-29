<div align="center">

<img src="assets/bridge.svg" width="88" alt="Kiro Bridge">

# Kiro Bridge

**让 Kiro 模型进入 Cursor 原生聊天与 Agent 工作流。**

原生模型路由 · Cursor 原生工具 · 本地模型网关 · 可恢复的接入

[![Release](https://img.shields.io/github/v/release/rizetngan/kiro-cursor-bridge?include_prereleases&label=release)](https://github.com/rizetngan/kiro-cursor-bridge/releases)
[![License](https://img.shields.io/github/license/rizetngan/kiro-cursor-bridge)](LICENSE)
[![Tests](https://github.com/rizetngan/kiro-cursor-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/rizetngan/kiro-cursor-bridge/actions/workflows/test.yml)

简体中文 · [English](README.md)

[下载](#下载安装) · [核心能力](#核心能力) · [兼容性](#兼容性) · [快速开始](#快速开始) · [安全机制](#安全机制)

</div>

> **v0.4.3 兼容性预览版。** 0.4.x 开发记录中的历史基线为 Cursor 3.28.7。当前 Cursor 3.32.4 已缺失四处必要的内部接入锚点，Kiro Bridge 会识别并拒绝修改安装文件。暂时不要在 Cursor 3.32.4 上安装或启用 v0.4.3。

<p align="center">
<img src="docs/images/readme-hero.svg" width="100%" alt="Kiro Bridge 架构：Cursor 原生聊天与 Agent 经本地网关连接 Kiro API">
</p>

Kiro Bridge 是一款 Cursor 扩展，用于管理自己的 Kiro 账号，并将账号可用模型接入 Cursor 原生模型与 Agent 工作流。Cursor 继续承担编辑器和工具执行环境，Kiro 提供上游模型推理。

## 核心能力

<p align="center">
<img src="docs/images/account-panel.png" width="88%" alt="Kiro Bridge 账号管理面板预览">
<br><sub>使用合成测试数据生成，不包含真实 Kiro 凭据，也没有发起真实模型请求。</sub>
</p>


- **原生模型路由**：发现 Kiro 可用模型、维护本地模型目录、切换账号和刷新模型。
- **Cursor 原生 Agent 工作流**：在受支持的 Cursor 版本中保留原生文件、终端、审批和会话体验。
- **本地模型网关**：仅监听本机回环地址，支持 OpenAI Chat Completions，并可切换 Anthropic Messages 协议。
- **Agent 工具链**：文件读取/写入/编辑、目录列表、搜索、终端与后台命令、待办、Lint 诊断、子代理和网页工具。
- **思考与多模态上下文**：传递受支持的推理事件、摘要、图片输入和会话检查点。
- **账号管理**：多 Kiro 账号、Token 刷新、本地会话历史加密和连接测试。
- **诊断与规则包**：环境自检、脱敏诊断导出，以及可选的项目级 Cursor 规则包。
- **可恢复的原生接入**：修改前备份、哈希校验、冲突检测，并支持恢复原始 Cursor 文件。

<p align="center">
<img src="docs/images/model-catalog.png" width="88%" alt="Kiro Bridge 模型目录预览">
<br><sub>使用合成测试数据生成的模型目录预览图。</sub>
</p>

## 架构

~~~mermaid
flowchart LR
  C[Cursor Chat / Agent] -->|Kiro 模型请求| B[Kiro Bridge 扩展]
  B --> G[本地网关<br/>127.0.0.1:28742]
  G --> K[Kiro APIs]
  K -->|流式响应| G
  G --> B
  B -->|原生工具事件| C
  B --> S[Cursor SecretStorage]
  B --> H[加密的本地历史]
~~~

所有组件在本机运行，不依赖第三方托管中转服务。

## 下载安装

**v0.4.3 Preview** · VSIX 安装包 + 完整源码包

- [GitHub v0.4.4 发布页](https://github.com/rizetngan/kiro-cursor-bridge/releases/tag/v0.4.4)
- [全部版本](https://github.com/rizetngan/kiro-cursor-bridge/releases)
- [SHA-256 校验清单](https://github.com/rizetngan/kiro-cursor-bridge/releases/download/v0.4.4/SHA256SUMS.txt)

v0.4.3 标记为预览版：当前 Cursor 3.32.4 已不满足该版本的内部适配锚点要求。

## 兼容性

| 环境 | v0.4.3 状态 |
|---|---|
| Cursor 3.28.7 | 0.4.x 开发记录中的历史基线；本次发布未重新认证 |
| Cursor 3.32.4 | **不兼容**：预检发现客户端工厂、模型目录、Agent Host 和 Glass 白名单锚点缺失，停止写入 |
| 其他 Cursor 版本 | 启用前先执行只读兼容性检查 |
| Windows | 主要开发环境，包含 Windows 系统授权助手 |
| macOS / Linux | 尚未认证；需要 Cursor 安装目录可写 |

适配器会同时检查 <code>workbench.desktop.main.js</code> 和 <code>workbench.glass.main.js</code>。任意必要结构不符合预期，都会停止，不会尝试部分修改。

## 快速开始

1. 从 [GitHub Release](https://github.com/rizetngan/kiro-cursor-bridge/releases/tag/v0.4.4) 下载 <code>kiro-cursor-bridge-0.4.4.vsix</code>。
2. 在 Cursor 中打开 **扩展 → … → 从 VSIX 安装…**，选择安装包。
3. 重新加载 Cursor 窗口。
4. 从活动栏或命令面板打开 **Kiro Bridge**。
5. 导入自己的 Kiro 账号 JSON，刷新模型列表并测试账号。
6. 仅在兼容的 Cursor 版本上选择 **启用原生接入**，按提示完成备份和权限授权。
7. 重新加载 Cursor，在模型选择器中选择 <code>Kiro ·</code> 开头的模型或 Kiro Bridge 对应模型。

### PowerShell 安装脚本

在下载的源码包或克隆仓库目录中运行：

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Version 0.4.3
~~~

脚本会下载 VSIX，并根据 <code>SHA256SUMS.txt</code> 校验文件；检测到 Cursor CLI 后自动安装。若 CLI 不在 PATH 中，会保留校验通过的 VSIX，并提示通过 **从 VSIX 安装** 完成安装。

### 交给 Agent 安装

可以将下面的任务交给你的编码 Agent：

> 从 Kiro Bridge 官方 GitHub Release 下载 v0.4.3 VSIX，使用 Release 中的 <code>SHA256SUMS.txt</code> 校验 SHA-256；如果存在 Cursor CLI，使用 <code>cursor --install-extension &lt;文件&gt; --force</code> 安装到当前 Cursor 配置。不要导入账号凭据，不要启用原生接入，也不要修改 Cursor 应用文件。安装完成后提醒我手动打开 Kiro Bridge 面板并完成账号配置。

## 导入账号

导入从自己 Kiro 账号导出的 JSON。下面仅展示格式，所有占位内容都需要替换为自己的值。

~~~json
[
  {
    "email": "your-account@example.com",
    "accessToken": "YOUR_ACCESS_TOKEN",
    "refreshToken": "YOUR_REFRESH_TOKEN",
    "profileArn": "YOUR_PROFILE_ARN",
    "provider": "Github"
  }
]
~~~

凭据保存在用户自己的 Cursor SecretStorage。上面的账号数据仅为占位示例，测试使用虚构凭据。真实账号 JSON、Token 和诊断文件绝不能提交到 GitHub 或打入发布包。

## 恢复原始 Cursor

卸载或替换扩展前：

1. 打开 Kiro Bridge 面板。
2. 点击 **关闭并恢复原生接入**。
3. 等待恢复校验完成。
4. 重新加载 Cursor，再按需卸载扩展。

恢复时会校验当前文件哈希。如果目标文件已被其他程序修改，会停止恢复，避免覆盖其他修改。

## 设置项

| 设置 | 默认值 | 用途 |
|---|---:|---|
| <code>kiroBridge.port</code> | <code>28742</code> | 本机网关端口 |
| <code>kiroBridge.proxy</code> | 空 | Kiro 上游代理；留空时沿用 Cursor <code>http.proxy</code> |
| <code>kiroBridge.region</code> | <code>us-east-1</code> | 缺少区域信息时的默认区域 |
| <code>kiroBridge.nativeLoop</code> | <code>true</code> | 让 Kiro 模型使用 Cursor 本地 Agent 循环 |
| <code>kiroBridge.gateway.anthropicDialect</code> | <code>false</code> | 在 Anthropic Messages 与 OpenAI Chat Completions 之间切换 |
| <code>kiroBridge.webSearch.provider</code> | <code>engines</code> | <code>engines</code>、<code>brave</code>、<code>searxng</code> 或 <code>off</code> |
| <code>kiroBridge.web.requireApproval</code> | <code>false</code> | 网页搜索/抓取前使用 Cursor 原生审批 |

搜索词会发送给所选搜索服务。默认 <code>engines</code> 模式会查询公开搜索引擎；也可以关闭搜索、使用 Brave 或自建 SearXNG。

## 安全机制

- 用户自行导入的 Kiro 凭据只保存在本机 Cursor SecretStorage，不进入项目仓库或发布包。
- 本机网关只监听 <code>127.0.0.1</code>，并要求每次安装独立的 Bearer Token。
- 本地会话历史使用 AES-256-GCM 加密。
- 日志和诊断导出会脱敏凭据、邮箱和用户目录路径。
- Cursor 接入文件在替换前备份并校验哈希。
- 不安装系统证书，也不修改系统代理。

更多说明：[安全模型](docs/security.md) · [技术架构](docs/architecture.md) · [兼容性记录](docs/compatibility.md)

## 开发

~~~bash
npm ci --ignore-scripts
npm test
npm run check:cursor -- /path/to/Cursor/resources/app
npm run package
~~~

当 <code>CURSOR_APP_ROOT</code> 指向本机 Cursor 安装目录时，<code>npm test</code> 会执行协议结构往返验证；没有可用 Cursor 安装包时，会跳过对应的协议验证项。

本次 v0.4.3 的自动化测试和兼容性结果见 [验证报告](docs/validation.md)。

## 许可证

本项目原创软件源代码采用 [MPL-2.0](LICENSE)，原创文档文字与示意图采用 [CC BY 4.0](CONTENT-LICENSE)。产品截图、标识及第三方材料不在内容授权范围内，第三方依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本次调整之前的 Release 和 Tag 仍按原 MIT 条款授权。为保持既有扩展 ID 及用户本机 SecretStorage 命名空间，VS Code publisher 技术标识暂沿用原值；项目对外品牌、作者及版权署名统一为 Rizet Ngan。

> **?????? v0.4.4**???????? 6 ?????????????????????????????????????
