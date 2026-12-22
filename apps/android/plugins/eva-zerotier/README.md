# EVA 内置 ZeroTier

首次使用时填写自己的 16 位十六进制 Network ID 并启用。控制器如需批准成员，请核对 EVA 显示的 10 位节点 ID。显示「连接中」表示节点已启动，尚未确认上游可达。授权并取得虚拟 IPv4 后还需单独登录 Remote。开关关闭时不启动节点。

## 如何选用根节点

| 已导入文件 | 启动时使用的根 | 官方 TCP 回退 |
| --- | --- | --- |
| 无 | SDK 内置官方 planet | 允许 |
| 仅 moon | SDK 内置官方 planet 和选定的 moon | 允许 |
| 仅 planet | 选定的 planet | 关闭 |
| planet 和 moon | 自选 planet 和所有已导入的 moon | 关闭 |

没有自选 planet 时沿用 [ZeroTier 标准连接策略](https://docs.zerotier.com/protocol/)。节点通过根发现对端并尝试直连，无法直连时可经根转发。IPv4 公网 UDP 受阻时还允许 SDK 尝试[官方 TCP 中转](https://docs.zerotier.com/relay/)。不强制中转，不保证特定网络下必定成功。自选 planet 时关闭公共 TCP 回退，防止私有部署意外使用公共中转。

应用层只接受 Android 服务传入的已配置目标，使用进程内 socket，不建立系统 VPN 或本地代理监听。ZeroTier 协议自身仍需要与根、控制器和对等节点通信。关闭端口自动映射和根、网络、邻居缓存，仅在私有目录中保留独立节点身份。删除该应用数据会生成新身份。

### 导入约束

- 只接受可信管理员交付的公开二进制 World 文件。签名验证可检测损坏，不能证明文件来源可信。请通过独立渠道核对来源。不要选择配置 JSON、私钥或包含密钥的身份文件。
- 可导入一份 planet 和最多四份不同 ID 的 moon，每份最大 4096 字节。再次导入相同 ID 的 moon 会替换原有文件。可单独移除某个 moon，也可以清空全部 moon。
- 按固定版本的 World 格式校验类型、长度、完整反序列化、规范重编码、非零 ID 和时间戳、1 至 4 个不同根及其公钥身份，每根 1 至 32 个非回环单播 IP 端点，端口非零。
- 支持[官方工具默认生成](https://github.com/zerotier/ZeroTierOne/blob/c53c6bd9c320ea839c525972d8afba448a58606e/one.cpp#L1594-L1683)的自签定义。用文件内的更新公钥核验 World 签名。若文件由上一把密钥签发、下一把密钥与其不同，单文件无法建立前序信任关系，拒绝导入。
- 文件验证及 SDK 读回成功只说明根已正确载入。离线时无法判断自建根是否在线或是否批准了设备。

## 对官方 SDK 的核查和适配

构建固定使用 [libzt a707ea6](https://github.com/zerotier/libzt/tree/a707ea6ae0910efdc1125d04758c411e2e9ea4f9) 和其子模块 [ZeroTierOne 1.12.0](https://github.com/zerotier/ZeroTierOne/blob/c53c6bd9c320ea839c525972d8afba448a58606e/version.h)。第三方许可随库输出到 assets/licenses。

1. [libzt C 接口](https://github.com/zerotier/libzt/blob/a707ea6ae0910efdc1125d04758c411e2e9ea4f9/include/ZeroTierSockets.h#L1314-L1324) 支持在节点启动前通过 zts_init_set_roots 设置二进制 planet。未选择文件时不调用该接口，明确跳过旧磁盘根缓存，使用核心内置的官方 Earth 定义。
2. [zts_moon_orbit](https://github.com/zerotier/libzt/blob/a707ea6ae0910efdc1125d04758c411e2e9ea4f9/src/Controls.cpp#L648-L653) 只有 ID 和 seed 参数，[原版 NodeService](https://github.com/zerotier/libzt/blob/a707ea6ae0910efdc1125d04758c411e2e9ea4f9/src/NodeService.cpp#L1649-L1706) 的状态回调缺少 moon 读取分支。仅传 ID 不会加载文件中的稳定端点。
3. CMake 只在构建目录生成适配后的 NodeService.cpp。新增的 ZT_STATE_OBJECT_MOON 分支按 ID 读取验证过的内存数据，节点构造后立即调用 orbit，交由 [Topology::addMoon](https://github.com/zerotier/ZeroTierOne/blob/c53c6bd9c320ea839c525972d8afba448a58606e/node/Topology.cpp#L304-L327) 装入。开始网络 I/O 前用 Node::planet() 和 Node::moons() 回读比对。内容不符时终止启动，避免静默降级。
4. 每次变更以全新节点进程载入，默认与恢复模式都不读取磁盘中的旧根。暂存的输入文件只在应用私有存储内使用。测试目标与发布动态库分开链接。

## 构建和复验

在项目根目录使用 PowerShell 7、Git、Android SDK 和 JDK。安装 NDK 28.2.13676358 及 CMake 3.22.1。首次构建从公开仓库取得固定提交。可传入 `-Sdk` 指定 SDK 目录。已检出固定版本和全部子模块后，可用 `-Offline` 禁止构建脚本联网拉取源码。以下命令默认先构建 ARM64，再构建模拟器测试目标。

```powershell
./apps/android/plugins/eva-zerotier/build.ps1
./apps/android/plugins/eva-zerotier/build.ps1 -Abi x86_64 -BuildTests
./apps/android/plugins/eva-zerotier/tests/run.ps1 -Serial $env:EVA_TEST_AVD
```

最后一条命令需要将 EVA_TEST_AVD 设为已启动的隔离 x86_64 Android 模拟器序列号。测试会在模拟器临时目录生成独立身份和公开定义，使用保留的文档地址，实际启动 SDK，在打开网络端口前退出。覆盖默认官方、两种单文件、组合和恢复五次读回，核对切换后节点身份不变，并检查旧缓存、错误类型、签名和端点篡改、截断、超长、尾随数据与私钥。只取回三份公开样本到 .build/zt/samples，测试结束删除模拟器临时身份。测试不包含公网连通性和控制器授权。

如需连同最终动态库一起验证，在隔离模拟器打开飞行模式并确认无 IP 出口，再执行以下命令。需要 JDK 17 或更高版本及 Android Build Tools 36.0.0。

```powershell
./apps/android/plugins/eva-zerotier/tests/run.ps1 -Serial $env:EVA_TEST_AVD -WithJni
```

该选项额外通过 Android ART 加载生成的 x86_64 动态库，以一次性随机测试网络 ID 调用和正式服务相同的四个 JNI 接口。每组测试都启动新进程，验证默认、单文件、双文件、损坏配置及恢复，检查离线状态、身份复用和拨号拒绝。测试用 Java 类单独生成临时 DEX，不打入应用。
