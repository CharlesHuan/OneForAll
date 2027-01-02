# EVA Remote 电脑端

电脑端运行在要连接的 Windows 用户会话中，主动连接自建中继。独立命令行和 Hub 托管两种方式使用同一个引擎。独立模式使用中继账号直接登记，无需管理员权限。

## 通过 Hub 托管

按[部署指南](../../docs/DEPLOY.md#windows-客户端)构建、安装和审批托盘客户端。可选择用户态守护，或经管理员授权安装 Windows 服务。受管引擎的配置、身份和手机配对保存在当前用户的 `.eva-hub` 目录中。不要把它纳入源码或发布包。升级时保留此目录，程序重启会重新读取配置。独立模式默认用单独的 `.eva-remote-clean` 目录。

修改线路名称、优先级或顺序后原授权仍有效。更改同一个注册域的可用地址集合或 CA 需要重新授权。管理员在 Hub 控制台为这台电脑签发一次性注册授权后，下一次配置同步会重新登记。单次授权在成功使用或到期后会从配置中清除。独立模式可重新运行 `--setup`。

安装 Hub 的 Python 依赖后，可从仓库根目录运行 `python -B tools/windows_client/tests/test_windows_client.py`，使用回环 HTTPS 测试分批同步和中断续传。在没有运行用户态守护进程的 Windows x64 测试账户下，运行 `python -B tools/windows_service/tests/test_managed_host.py` 可验证外部发布目录、引擎安装、一次性授权和重启。测试使用临时数据目录，无需注册系统服务。

## 分发包和依赖声明

引擎构建时按 esbuild 的实际输入收集第三方许可，随单文件模块一并分发。npm 包缺少声明时使用对应源码提交的副本，见 [xterm.js](https://github.com/xtermjs/xterm.js/blob/f447274f430fd22513f6adbf9862d19524471c04/LICENSE) 和 [werift](https://github.com/shinyoshiaki/werift-webrtc/blob/d67314bddfae08c3b980fd6a9b2977a306a6841c/LICENSE)。更改依赖版本后重新核对这些副本。

Windows 安装套件包含项目许可证。使用 -IncludeNode 分发运行时时，另传 -NodeLicense 指定该版本的完整 Node.js LICENSE。可从 Node.js 官方仓库与本机 node --version 一致的发布标签获取。请保留生成目录中的 runtime/Node-LICENSE.txt，并将其随运行时提供给使用者。

## 在 Windows 上构建

在本目录打开 PowerShell。建议使用 Node.js 24 和随附的 npm。单文件运行时最低支持 Node.js 20，源码测试使用 Node.js 24 的内置 SQLite。构建和日常使用均无需 Python。

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd run build
node .\dist\eva-remote-host.mjs --self-test
```

出现 `self-test OK` 表示已完成离线自检。要在另一台电脑使用，可把 `dist\eva-remote-host.mjs` 和许可证文件带到装有 Node.js 的电脑，在目标电脑上重新登记设备。构建输入限定在本目录中，运行时的 WebRTC 和 SQLite 已包含在单文件里。

## 登记并连接

先在自己的中继上设置账号。将下方示例地址和邮箱换成实际值，设备名可自行指定。

```powershell
node .\dist\eva-remote-host.mjs --setup --server https://relay.example.invalid --email owner@example.invalid --name "Office PC"
node .\dist\eva-remote-host.mjs
```

1. 第一条命令提示输入中继密码，键入时屏幕没有回显。成功后会显示设备指纹并退出。密码只用于本次登录，登记后会向中继请求注销临时登录会话。电脑端只保存设备凭据和本地身份。
2. 第二条命令启动电脑端。等到出现 `Host online`，再在 Android 端填写同一中继地址和账号，选择这台电脑。首次连接依赖你信任的中继核对同账号设备，随后电脑端固定该手机的公钥和账号成员标识。若同一设备标识对应的公钥变了，连接会被拒绝。只有第一部手机会这样自动配对，之后的手机需要[在电脑上批准](#trust-phone)。
3. 保持窗口打开。按 Ctrl+C 可断开连接并退出。下次运行只需第二条命令。

默认会尝试启动本机已安装的 Codex 和 Antigravity。需要相应功能时，请先在 Windows 当前用户下完成对应 CLI 的安装与登录，并确认 `codex` 或 `agy` 能正常运行。电脑端会向获准连接的设备提供该用户的项目、会话和可用工作区操作。请只让可信设备登录此中继。测试连通性时可用 `--no-backends`。

## 常用参数

| 参数 | 用途 |
| --- | --- |
| `--data-dir DIR` | 隔离设备身份、信任列表、配置和本地控制文件。登记和启动都须传相同目录，默认使用当前用户主目录下的 `.eva-remote-clean`。 |
| `--name NAME` | 首次登记时的设备名，默认 `EVA Remote`。重复登记同一身份会沿用原名称。 |
| `--ca-file FILE` | 登记时指定用于这个中继的自建 CA 根证书，格式为 PEM。仅传公有证书，手机也必须信任相应证书链。 |
| `--allow-http` | 仅限受信任的隔离测试网，登记时允许使用私网 IP 的 HTTP 地址。回环地址可直接使用 HTTP。明文传输会暴露密码和设备凭据，日常使用请配置 HTTPS。 |
| `--no-backends` | 启动时禁用 Codex、Antigravity 和远程终端，可验证中继、手机握手与加密通道。 |
| `--enable-terminal` | 在电脑上明确允许本次运行使用工作区终端。终端命令按当前系统用户权限执行，默认关闭。 |
| `--trust-phone=list`、`--trust-phone=密钥 --request=编号` | 查看并[批准新手机](#trust-phone)。查看时加 `--json` 可供程序读取。 |
| `--version`、`--help` | 显示版本或命令帮助。 |

默认使用中继线路，电脑端无需开放入站端口。管理接口只监听本机 IPv4 回环地址，并要求随机令牌。Windows 使用当前用户专属文件权限保存设备私钥、设备凭据、配置和本地控制文件。请把数据目录保存在个人账户下的本地 NTFS 目录，避免同步或分享其中内容。不要把密码放在命令行、脚本或日志中。自动化可通过标准输入提供一行 UTF-8 密码。

<a id="trust-phone"></a>
## 批准新手机

电脑配对过一部手机后，其他手机即使用正确的账号密码登录，也要先在这台电脑上批准才能连接。重装 App、清除数据或在 App 里退出登录后，手机会生成新的安全密钥，需要重新批准。登录过期后重新登录则不需要。

先在新手机上登录并连接一次，看到「电脑尚未批准这部手机」后，回到这台电脑。

**托管模式**在 Windows 客户端打开「手机远控」，点「批准新手机」。选中等待的手机，把窗口里的密钥与手机上「设置 → 网络详情 → 安全密钥」完整核对。一致时勾选确认，点「批准这部手机」，再到手机上重试。客户端和引擎都要更新到支持此功能的版本。

**独立模式**用命令批准。用这台电脑的登录用户打开 PowerShell，在 `apps/host` 下运行下面的命令，登记时指定过 `--data-dir` 的要传同一目录。

```powershell
node .\dist\eva-remote-host.mjs --trust-phone=list
```

托管模式也可以用命令批准，使用已安装的引擎。

```powershell
$root = "$env:LOCALAPPDATA\EVAHub\remote", "$env:ProgramData\EVAHub\remote" |
    Where-Object { Test-Path "$_\current.json" } | Select-Object -First 1
$version = (Get-Content "$root\current.json" -Raw | ConvertFrom-Json).version
$node = "$root\runtime\node\node.exe"
if (!(Test-Path $node)) { $node = 'node' }
& $node "$root\versions\$version\eva-remote-host.mjs" --data-dir "$HOME\.eva-hub\remote-host" --trust-phone=list
```

命令会列出等待批准的手机、它们所在的注册域、经过的中继，以及密钥和申请编号。在手机上打开「设置 → 网络详情」，点开「安全密钥」完整核对。一致时，把命令末尾的 `--trust-phone=list` 换成列表中对应的那一整行再运行一次，然后在手机上重试。密钥说明是哪部手机，`--request` 编号说明是它的哪一个申请，两者都要对上才会批准。手机反复重试时编号不变。提示申请不存在时，请重新列出并核对。

两种方式都无需重启引擎。手机名称由对方填写，不能当作依据。同一部手机在多个独立注册域等待时会列出多行，中继地址可能相同，请按注册域分别批准，每次只对所选的那一个生效。注册域与 Hub 后台「线路」中显示的一致，独立模式下是自动生成的一串字符。

列表里有不认识的手机，说明有人知道远控密码，请按[设备遗失或账号泄漏](../../docs/DEPLOY.md#5-轻量中继换电脑备份与撤销)处理。批准只能在电脑上完成，出门前请先批准备用手机。

<a id="local-policy"></a>
## 电脑端权限和文件传输

在电脑端构建完成后，用电脑当前登录用户打开 PowerShell，在 `apps/host` 下运行命令。权限开关缺省全部关闭。独立模式使用登记时指定的目录，托管模式使用 `$HOME\.eva-hub\remote-host`。设置只写入该用户本机的 `host-policy.json`，重启引擎后生效。

```powershell
$profileDir = Join-Path $HOME '.eva-hub\remote-host'
node .\dist\eva-remote-host.mjs --data-dir $profileDir --set-host-policy remote_terminal
```

每次写入完整的开关列表，多项用逗号分隔并用引号括起来。未列出的开关会关闭。用 `--set-host-policy off` 关闭全部开关。请按需单独开启。

| 开关 | 启用后的行为 |
| --- | --- |
| `codex_full_access` | 允许手机为 Codex 会话选完全访问。默认仍请求工作区写入并按需审批。完全访问可越过工作区边界执行操作。 |
| `acp_auto_approve` | 允许在 ACP 会话里选自动审批。只对当前持有会话的连接生效，按单次允许答复，断线撤销。 |
| `remote_terminal` | 在受管服务或独立 Host 提供远程终端。终端命令可以使用当前电脑用户的系统权限。 |

上传默认按电脑剩余空间、并发预留量和 32 MiB 空间余量判断。可将电脑的 `EVA_WORKSPACE_UPLOAD_MAX_BYTES` 设为单文件上限，值为十进制正整数字节数。托管模式需设置当前 Windows 用户的持久环境变量并重启服务，临时 PowerShell 变量仅对该进程的子进程生效。非法上限会阻止新上传。电脑和手机均允许直连且支持该通道时，手机优先尝试局域网加密上传。手机保存文件保留每个文件 100 MiB 的限制，可在进度栏取消、重试和打开已保存的文件。

### 手机下载 Codex 生成的工作区外文件

手机和电脑端引擎都支持这项功能时，在 Codex 回复下方点文件卡片或下载按钮。核对完整路径后点「下载」。原件保留在电脑上，手机只取这一个文件。每次重试都需要重新确认。

电脑会核对本地 Codex 会话记录：本对话某次已完成的最终回复给出过这个文件，并且文件的创建和最后写入时间都在本对话已结束的轮次内。生成、修改和发出链接可以在不同轮次，中途停止的轮次也算；两轮之间在别处改过的文件不能下载。文件夹浏览、预览和写入权限保持不变。授权在本次下载结束、连接断开或空闲两分钟后失效。

目前支持常用文档、图片、音视频和压缩包，单个文件上限仍为 100 MiB。若缺少本地会话记录、文件后来在其他地方改过，或路径涉及受保护目录、网络共享、符号链接或硬链接，请让助手在本对话的工作区内另存副本并提供新链接。发出链接后文件改过名，或在 Mac 上打开过，请让助手再发一次链接。从其他对话分叉出来时，分叉前生成的文件请回原对话下载。

<a id="pairing-import"></a>
## 从旧 Host 迁移配对

只在需要继承旧 Host 身份时操作。先备份旧资料和当前配置，停止使用这两份资料的引擎。目标注册域应当已经配置线路，尚未生成新身份。下例在 `apps/host` 下使用受管目录。将 `$oldHome` 指向旧的 DSH 数据目录，其中应有 `eva-remote-host` 子目录。将 `$realm` 设为旧的 `realm_id`。

```powershell
$profileDir = Join-Path $HOME '.eva-hub\remote-host'
$config = Join-Path $HOME '.eva-hub\remote-config.json'
node .\dist\eva-remote-host.mjs --import-pairing $oldHome --realm $realm --config $config --data-dir $profileDir
```

命令核对旧域、原端点、身份和配对记录，保留旧目录，拒绝覆盖目标身份。只支持单一已启用地址、系统信任的 HTTPS 或本机回环 HTTP。若存在跨域共用身份、多个端点、自定义 CA、设备公钥变化等情况，走正常登记和配对流程。不要手工复制登录凭据。导入后，托管模式在 Hub 重新批准，独立模式使用实际的独立目录与配置文件运行 `--setup --realm $realm --config $config --data-dir $profileDir --server $server --email $account` 重新授权。

## 故障排查与测试

- `Host offline` 时检查中继是否可达、证书域名是否匹配，以及反向代理是否同时转发中继的 HTTP 接口与 WebSocket 升级请求。设备授权过期后，先退出电脑端再执行登记命令。
- 如果提示已经运行，请先关闭占用该配置目录的实例。测试第二个独立身份可以另传 `--data-dir`。更换中继地址或账号也会生成独立身份。
- 登记和启动的预期行为可用 `npm.cmd test` 验证。测试使用回环服务器、临时身份和模拟后端。额外的 TLS 证书测试需要 Python 及 `cryptography`，缺少它们时会明确跳过该项。

## 来源与许可

传输、终端、工作区、Codex 和 ACP 实现改编自 MIT 授权的 ds-harness-remote 0.6.9。`src/vendor` 内的协议、加密、客户端投影与 WebRTC 代码来自该上游版本分发包附带的源码映射。保留的上游许可见 [LICENSE-remote](LICENSE-remote)。npm 依赖版本和许可信息见 [package-lock.json](package-lock.json)，分发编译产物时请一并保留相关第三方许可和版权声明。
