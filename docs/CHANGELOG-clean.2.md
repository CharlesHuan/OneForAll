# EVA 纯净版 0.6.9-clean.2 (`feat/clean-audit-v2`) 变更说明

基于 `main`（`0.6.9-clean.1`，`adb6e87`）拉取独立分支 `feat/clean-audit-v2`，聚焦修复审核阶段发现的 P1 运行期隐患与 P2 体验/命名空间细节，保留全部隐私清洗边界与家庭版共存隔离。

## 核心修复与增强

### 1. 原生 ZeroTier 转发循环与连接韧性（P1）
- **修复 `ZTS_POLLHUP` / `POLLHUP` 提前断开截断数据问题**（`apps/android/plugins/eva-zerotier/EvaZt.cpp`）：
  - 改为双向独立 EOF 与半关闭（`zts_bsd_shutdown(..., ZTS_SHUT_WR)` / `::shutdown(..., SHUT_WR)`）状态机，遇到 `ZTS_POLLHUP` / `POLLHUP` 时先将可读数据与 `up` / `down` 缓冲区完整排空后再关闭连接，彻底消除 `Connection: close` 场景下 HTTP 响应或 OTA 安装包末尾被截断的风险。
- **提升并发与弱网建链容错**：
  - `maxStreams` 从 `16` 提升至 `48`。
  - `joinWhenReady()` 超时放宽至 `30s` 并在窗口内对瞬时 `zts_net_join` 失败自动重试，不再首次失败即永久锁死 `Phase::Failed`。
  - `EvaZeroTier` 绑定 `:eva_zt` 进程时附加 `Context.BIND_IMPORTANT` 降低后台冻结风险，单次拨号等待上限放宽至 `15s`。

### 2. 备用 Remote 接入内置 ZeroTier + 多 `.moon` 支持（P1）
- **备用 Remote (`backupUrl`) IPv4 支持走 ZeroTier**（`EvaOrigins.kt`、`EvaZeroTierService.kt`、`network-editor.tsx`）：
  - `targets` 允许最多 3 个目标（主 Remote + OTA + 备用 Remote），域名与局域网别名仍走系统网络。
- **多 `.moon` 支持（最多 4 个）**（`EvaWorlds.hpp/.cpp`、`EvaZt.cpp`、`EvaZtProfile.kt`、`EvaZeroTier.kt`、`EvaZeroTierModule.kt`、`zero-tier.ts`、`network-editor.tsx`）：
  - 支持最多导入 4 个不同 World ID 的 `.moon` 文件（同 ID 覆盖更新、按 ID 单独移除或一键清空），启动前由 `Node::moons()` 逐一校验回读。
  - 配置序列化升级至 v2 格式，同时完整兼容 v1 单 moon 配置文件读取，并修复 `EvaZtProfile` 的 `ByteArray` 值相等比较。

### 3. `EvaSocket` 完整覆写与真实 Conscrypt TLS 握手验证（P1）
- **补齐 `EvaSocket` 接口**（`EvaSocket.kt`）：
  - 保留 `connect()` 前设置的 `setSoTimeout()` 并在绑定 `ParcelFileDescriptor` 后立即下发 `SO_RCVTIMEO`。
  - 补齐 `shutdownInput` / `shutdownOutput` / `isInputShutdown` / `isOutputShutdown` / `setTcpNoDelay` / `getTcpNoDelay` / `setKeepAlive` / `getLocalAddress` / `getLocalPort` / `getLocalSocketAddress` 等覆写，避免 Conscrypt/OkHttp 误触发未连接父类 `Socket` 异常。
- **新增真实 Conscrypt TLS 端到端冒烟测试**（`EvaSocketSmoke.kt`、`EvaSocketSmoke.ps1`）：
  - 在隔离 Android 模拟器上使用临时自签测试证书验证完整 TLS 握手 + 45KB 加密响应收发、备用线路 IPv4、`connect()` 前超时与 `shutdownOutput()` 半关闭。

### 4. OTA、用户 CA、UI 细节与旧包名彻底清理（P2）
- **OTA 超时优化**（`CleanUpdateNetwork.kt`）：`connectTimeout` 从 `3s` 调至 `8s`，清单检查总预算从 `8s` 调至 `15s`，适配 ZeroTier 冷启动建链。
- **支持手机系统「用户 CA 证书」**（`with-eva-updates.js`）：生成零内置私钥/证书的 `network_security_config.xml`，信任 `system` 与 `user` 锚点，方便自建 HTTPS 服务用户在手机端自行安装根证书。
- **修复弹窗底部文案裁切**（`network-editor.tsx`）：为 `Editor` 弹窗滚动区增加底部留白、常驻滚动条与底部分割线。
- **清理备份属性冲突**：`apps/android/app.json` 中 `expo-secure-store` 的 `configureAndroidBackup` 统一改为 `false`，与 `allowBackup: false` 保持一致。
- **彻底清除残余旧包名**：将 `apps/android/modules/remote-transport/` 与插件模板中残留的 `io.github.liguobao.dshremote` 全部迁移为 `app.eva.remote.clean` / `app.eva.remote.clean.transport`，APK（1,174 条目）与源码包（542 文件）扫描旧包名命中均为 0。
- **PowerShell 5.1 兼容**：`scripts/sign-local.ps1` 补全 `Add-Type -AssemblyName System.Security`。

## 验证记录
- `apps/android/tests/EvaProfileTest.ps1`：8/8 PASS（含多 moon、v1 兼容、备用 IPv4 ZeroTier 目标）
- `apps/android/tests/run-updates.ps1`：16/16 PASS
- `packages/app-core` Vitest 核心套件（7 文件 / 38 用例）与 `@dsh-remote/android check` (`tsc --noEmit`)：PASS
- 隔离模拟器 `ins_api_36_x86_64` 原生 `eva-zerotier/tests/run.ps1 -WithJni`（含 `multi-moon`）：14/14 PASS
- 隔离模拟器 `ins_api_36_x86_64` `EvaSocketSmoke.ps1`（含完整 Conscrypt TLS 握手与加密传输）：8/8 PASS
- `scripts/check-clean.py --apk output/EVA-0.6.9-clean.2-arm64-v8a.apk --abi arm64-v8a`：PASS
