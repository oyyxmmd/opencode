# OpenCode 自定义改动

本仓库是 [anomalyco/opencode](https://github.com/anomalyco/opencode) 的 Fork，基于 `dev-1608`（`f42d8a81`），仅包含以下桌面端个性化改动。

## 改动列表

### 1. 对话底部指标
- 每条回复底部显示：**TTFT、输入 token、输出 token、缓存命中率**
- TTFT 由 Rust 侧按轮次计算后透传到插件，结果更准确
- 输入 token 包含 `input + cacheRead + cacheWrite`

### 2. 计划进度小窗
- 固定在对话右上角的计划进度卡片，读取当前会话最新 `todowrite` 列表
- 显示完成数 / 总数、百分比、当前进行项和完整清单
- 支持点击收起/展开；超过 6 条在列表内滚动显示全部
- 拉取计划数据做了 700ms 节流，避免频繁请求

### 3. 对话右上角工具栏
- **终端按钮**：打开/收起当前项目终端（默认从窗口底部打开）；再次点击可收起
- **编辑器下拉**：显示当前默认编辑器图标和下拉箭头
  - 点击图标直接用默认编辑器打开当前项目目录
  - 点击箭头展开编辑器列表，每行右侧有「设为默认」按钮（当前默认项显示 ✓）
  - 支持从系统应用列表添加自定义编辑器
- **项目动作按钮**：打开项目动作面板

### 4. 项目动作面板
- 读取工作区 `.opencode/actions.json` 或 `opencode.actions.json`，支持配置：
  - 单命令 `command`
  - 组合动作 `sequence`
  - `once` / `background` 执行模式
  - `cwd`、`env`、`timeout`
- 未配置时自动发现子项目（Node / Python / Go / Rust / Docker Compose / Makefile）
- 支持安装、构建、打包、启动、停止、重启、测试等动作
- 显示运行状态、退出码和最近输出日志
- 支持手动刷新配置

### 5. 多项目 Git 变更面板
- 聚合多个项目文件夹的 Git 工作区变更
- 按文件夹展示文件状态（A/M/D/R）及增删行数
- 显示每个文件夹的变更数量和错误信息

### 6. 浏览器固定视口快捷按钮
- 浏览器面板地址栏右侧新增桌面端 / 移动端视口快捷按钮
- 一键切换到固定视口预设；桌面端 1440×900，移动端 402×874
- 当前生效按钮高亮显示

### 7. 侧边栏运行中动效增强
- 运行中会话的 5×5 点阵（Soft Radar）改为**炫彩色**：按位置分配红、橙、黄、绿、青、紫色相
- 运行中会话标题使用**彩色高亮**，与点阵颜色相呼应
- 保留原有扫光动画节奏，静态降级模式下也能保持彩色

### 8. 构建与打包
- 自定义版使用 `release-quick` 配置构建，插件通过 `embed-plugins` 嵌入二进制
- 安装包位置：`~/Applications/OpenCodeCustom.app`

## 自动构建与发布

- 推送到 `custom/dev-1608` 后，GitHub Actions 自动构建 **macOS（Apple Silicon）/ Windows x64 / Linux x64** 三端并发布到 [Releases](https://github.com/oyyxmmd/opencode/releases)
- 也可在 Actions 页面的 `custom-release` 工作流中手动触发
- 工作流文件：`.github/workflows/custom-release.yml`
- 产物：`OpenCodeCustom-macos-arm64.zip`、`OpenCodeCustom-windows-x64.zip`、`OpenCodeCustom-linux-x64.AppImage` / `.deb` / `.rpm` / `.tar.zst`、`SHA256SUMS.txt`
- macOS 版为 ad-hoc 签名，首次打开如被拦截可执行 `xattr -dr com.apple.quarantine "OpenCode Custom.app"`
