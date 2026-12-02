# Changelog

All notable changes to **Plugin Installer for Antigravity** are documented in this file.

## v1.2.0 (2026-12-02)

### Added
- 新增跨平台自动热更新与热重载引擎（`server/hot-reload.mjs`）：在 Windows、macOS、Linux 上更新已启用的全局插件时，自动执行原子化的 `config.json` 禁用 → 缓冲等待 → 备份替换（或 Windows 监听目录原地同步）→ 原子化重新启用流程，无需手动预禁用或重启 Antigravity 即可立即生效。
- 在安装与重装接口（`install_plugin`、`app_install_plugin`、`app_reinstall_plugin`）中新增结构化 `hotReload` 结果元数据（含 `method`、`reason`、`reloaded`、`manualActionRequired`、`manualHint`、`customizationUri`），并在 MCP App 前端面板中展示中英双语热重载状态与手动回退引导。
- 新增 `tests/tier5-hardening.test.mjs` 安全与边界加固测试，并全面扩展单元测试（43 项）与 4 层级 E2E 测试套件，覆盖并发串行锁、符号链接自覆盖防护、热重载完整状态机、Windows 文件锁及回滚一致性验证。

### Changed
- 升级 `scripts/install-local.mjs` 本地部署脚本，复用 `installPlugin({ hotReload: true })` 流程实现自动热更新。
- 同步更新 `README.md`、`README.zh-CN.md` 与 `skills/install-plugin/SKILL.md`，补充自动热更新/热重载流程与手动回退场景说明。
- 同步 MCP Server 与 MCP App 客户端版本号至 `1.2.0`。

### Fixed
- 修复多个安全与跨平台边界问题：阻止指向目标目录或其祖先的符号链接/Junction 覆盖安装；序列化并发 `config.json`、同插件更新与 `InstallRegistry` 写入防止互相覆盖；修复 `~/` 路径展开尾部斜杠及 Windows 下工作区路径大小写不一致导致的匹配失败。
- 修复 `collectSkills` 的同级目录前缀绕过风险、`extractTarGz` 对超长路径（GNU LongLink / PAX）与 npm semver 范围解析的支持、`normalizeRegistryUrl` 命令注入防护，以及 `InstallRegistry` 面对非对象损坏数据的容错。
- 强化 Windows 文件锁处理与测试稳定性：支持外部备份目录、未变更原生二进制跳过、锁感知卸载、原地同步剪枝阶段锁回滚及只读文件覆写，并在测试辅助脚本中优先使用 PowerShell 7（`pwsh`）避免 Windows PowerShell 5.1 管道挂起。

## v1.1.1 (2026-11-26)

### Changed
- 对齐只读配置规范：停止直接修改 `~/.gemini/config/config.json`（移除 `app_set_plugin_enabled` 与更新时自动禁用写入逻辑），改为只读读取插件启用状态，并提供 Antigravity 原生 Customizations（`customization://<dir>`）操作引导与直达链接。
- 更新单元测试与 4 层级端到端（E2E）测试套件（17 项单元测试 + 66 项 E2E 测试），覆盖只读配置引导、Windows 原地同步回滚及已禁用插件锁错误场景。

### Fixed
- 修复 Windows 环境下更新已禁用插件仍报资源锁定的问题：当 `language_server.exe` 目录监听器阻止 `fs.rename` 时，自动降级为安全的原地同步策略（`synchronizeDirInPlace`），在 `os.tmpdir()` 中保存备份并在失败时回滚，同时为辅助重命名操作增加 `renameWithRetry` 退避重试。
- 改进前后端文件锁错误处理：透传 `alreadyDisabled` 标记，对已禁用插件触发的锁冲突单独展示 `errFilesLockedDisabled` 及诊断详情，避免错误提示用户禁用本已禁用的插件。

## v1.1.0 (2026-11-26)

### Added
- 插件管理页面新增禁用 / 启用插件切换按钮（`role="switch"`），支持 `global`、`workspace` 与 `builtin` 作用域插件状态实时切换与中英双语显示。
- 新增仅 UI 可见的 MCP 工具 `app_set_plugin_enabled`，按插件目录名（`dir`）以串行原子写入方式同步 `~/.gemini/config/config.json`，完整保留 `userSettings`、`sidecars` 及其他插件配置项。
- 对齐 Antigravity v2.35.1 插件规范：支持 `.gemini-plugin/plugin.json`、`category` / `extensions` 清单字段、`sidecars` 组件识别、`ANTIGRAVITY_APP_DATA_DIR` 环境变量及 `agy` CLI 路径自动发现。
- 新增 4 层级端到端（E2E）自动化测试套件（`tests/e2e/`）与安全自保护测试。

### Fixed
- 修复插件在启用状态下点击更新报错“资源被锁定”的问题：更新前先拉取并校验候选版本，再自动禁用已启用插件并带 `EBUSY`/`EPERM` 退避重试完成原子备份替换；更新成功后，原本启用的插件自动恢复启用，原本禁用的插件保持禁用。
- 修复 `parseJsonc()` 未剥离 UTF-8 BOM（`\uFEFF`）导致无法解析带 BOM 的 `config.json` / `plugin.json` 的问题。
- 新增针对自身运行目录（`PLUGIN_ROOT`）的 `SELF_DISABLE_BLOCKED`、`SELF_UPDATE_BLOCKED`、`SELF_UNINSTALL_BLOCKED` 保护（兼容符号链接/Junction 与 Windows 盘符大小写）。
- 修复 `360px`–`440px` 窄侧边栏（`aux_pane`）与弹窗长名称/长链接下的横向溢出问题。
- 停止 Git 跟踪根目录开发规则文件 `AGENTS.md`（纳入 `.gitignore`），确保仓库发布版与本地安装副本通过 `agy plugin validate --strict` 严格校验。

## v1.0.0

antigrvity v1.0.0 正式发布
