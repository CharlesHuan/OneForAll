# OneForAll

把不同 AI 工具的对话存到自己的服务器上。即使原账号无法登录，也能在获授权的设备上查阅已同步到 EVA Hub 的内容。

**先存档，再验证。** 在 Windows 客户端选择需要保留的对话并上传，换一台已授权设备搜索标题、打开正文，再为服务器数据卷做独立备份。未上传的对话、未同步的附件和仅保存在原平台的记录不在存档范围内。

用一个仓库部署自己的远程控制服务。在 Android 上连接 Windows 电脑，打开 Codex 或 Antigravity 工作区、恢复对话、发送消息并处理审批。Windows 主动连接中继，无需对外开放端口。

完整版还提供网页管理、设备授权、加密共享凭据库、对话检索和统一 MCP。中继转发远控会话的加密消息。主动同步到 Hub 的对话另存为可检索的服务端数据，按设备权限开放。工作区文件留在电脑上，项目分组和对话同步不等于跨电脑复制整个目录。

跨设备[接手对话](docs/DEPLOY.md#context-get)可通过同一个 MCP 入口获取摘要、最近消息及已授权的关联笔记。独立 Basic Memory 知识库可选，Linux 向导默认勾选，手动部署模板默认关闭。

## 从零安装

在 Linux 上从本仓库克隆，安装向导会自动带入 [GitHub Releases](https://github.com/CharlesHuan/OneForAll/releases/latest) 和验签公钥，无需手填。其他仓库也可以先安装，稍后[在后台导入](#client-check)。

### 安装前检查

| 用途 | 谁需要访问 | 安装前确认 |
| --- | --- | --- |
| 拉取服务端源码 | Linux 上运行 Git 的用户 | 源码仓库地址和读取权限。私有仓库使用本机 Git 认证，网址中不要放密码或令牌 |
| 下载客户端 | Hub 容器 | 客户端发布仓库需允许 Hub 匿名读取正式 Release。先从服务器[测试发布 API](docs/DEPLOY.md#release-check)，部署后从 [Hub 容器复查](docs/DEPLOY.md#container-check) |

源码和客户端可以分别发布。部署私有源码时，只需对 Hub 开放客户端发布仓库的匿名读取权限。自建发布源请先[准备正式发布](docs/DEPLOY.md#publish-clients)。

### 1. 选择一种方式启动安装向导

**直接克隆。** 无需指定分支或版本标签。

```sh
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

核对向导显示的仓库。匹配默认发布源后，Hub 首次启动会拉取 Windows 和 Android 安装包。加 `--no-updates` 可跳过导入，或用 `--updates /path/to/updates.json` 指定独立核验过的文件。非 root 用户有 Docker 权限时也可运行向导，但安装系统更新器需要 root 和 systemd。

**使用 [EVA-Install.sh](https://github.com/CharlesHuan/OneForAll/releases/latest/download/EVA-Install.sh)。** 先核对脚本来源和 SHA-256，然后在 Linux 交互终端执行以下命令。

```sh
bash EVA-Install.sh
```

短脚本自动拉取并核对该 Release 固定的源码提交，运行同一向导。无需输入版本号或另传 `updates.json`。两种方式都需要 Git、Bash 和 Python 3.10+。首次安装缺少 Python 时，支持 APT 的系统会询问是否安装。详见 [Linux 安装选项](docs/DEPLOY.md#linux-setup)。

### 2. 跟着向导完成设置

1. **选择服务器地址**。如果列表中只有要用的局域网和 ZeroTier 地址，**直接回车即可同时启用两者**。只用其中一项就填序号。也可以输入用逗号分隔的序号或私网 IPv4。每个选中的地址都能访问同一个管理后台（HTTPS 18096）和 MCP（HTTPS 18095）。
2. **核对访问范围和中继**。确认向导建议的客户端来源网段，按需修改。提供已指向本机的域名可启用 HTTPS 中继。仅在隔离测试网或加密专网中使用私网 HTTP 中继。详见[多地址设置](docs/DEPLOY.md#multi-ip)。
3. **知识库**。默认启用独立 Basic Memory，首次需能访问 GHCR。可跳过，远控、对话同步和共享凭据仍可使用。
4. **客户端下载**。核对向导显示的仓库以及「验证发布签名」或「固定版本」。未指定发布源时，安装完成后可在后台补充。
5. **账号**。先设置管理口令（12 至 256 个字符），再输入手机远控用户名或邮箱，设置另一组密码（12 至 1024 个字符）。密码输入时不显示。两次输入不一致、长度不符或两组密码相同时，向导会提示原因并允许当场重试。首次生成的自签证书覆盖所有选中的地址。核对终端输出的管理地址和证书指纹后，用管理员口令登录。

**首次安装中断时**，回到原目录，用同一用户重新执行原安装命令，看到「继续首次安装或恢复中断的初始化？」时输入 `y`。已保存的管理口令和远控账号会跳过。保留原配置和数据卷，首次安装完成后再使用 `upgrade`。

**新安装默认把配置保存在源码根目录的 `config/` 下**，使用 `sudo` 也一样。例如在 `OneForAll/` 中运行向导，安装后可直接编辑 `OneForAll/config/hub.env`。如果已有旧配置，先看[配置目录的选择规则](docs/DEPLOY.md#config-location)。

构建 Hub 镜像时优先使用已准备的离线 wheel 包，在线安装 Python 依赖默认用清华 PyPI 镜像。要改用官方源，在 `hub.env` 中设置 `EVA_PIP_INDEX_URL=https://pypi.org/simple`，下次构建生效。无需修改 Docker 全局代理。详见[构建下载设置](docs/DEPLOY.md#build-downloads)。

在源码目录运行 `bash scripts/install.sh --dry-run` 可预检本机环境和部署配置。短脚本执行预检前仍需准备源码。预检不验证客户端安装包。需要调整 Docker 端口、数据目录或使用预构建镜像时，参照[手动部署](docs/DEPLOY.md#manual-setup)。

<a id="client-check"></a>
### 3. 下载并连接两端

1. 登录 **设备网络 → 客户端下载**。首次启动已配置发布源时，Hub 自动拉取。显示「未指定发布源」时，下载并核对 [updates.json](https://github.com/CharlesHuan/OneForAll/releases/latest/download/updates.json)，点 **从 Git 刷新 → 导入 updates.json → 保存并刷新**。只有校验通过才会保存后台配置。

   **验收标准**是页面显示预期的发布标签，且「下载 EXE」和「下载 APK」都能下载对应文件。容器显示 `healthy` 时，安装包可能还在拉取。刷新失败时旧缓存仍可用，务必核对标签。

2. Linux 向导已设置内置线路。在 **远程管理** 核对地址，只有手动部署或线路缺失时才需添加。使用私网 HTTP 时，手机也需明确允许。
3. 在电脑上从下载页获取 **Windows x64** 的 EXE，运行后填写 Hub 主机地址、核验指纹。在网页批准设备和所需权限，再从托盘启用远控。安装器会核对引擎和 Node.js 运行时。
4. 在手机浏览器登录同一个后台，下载 **Android ARM64** 的 APK 并安装。在「服务器与线路」填中继地址，用远控账号登录，选择已上线的电脑和工作区。
5. 用一条测试对话确认能收发消息，关闭再打开 App 检查恢复情况。需要共享对话时，在电脑上主动上传并用获授权设备检索。需要长期记忆时，单独授予记忆权限，再用 [`context_get`](docs/DEPLOY.md#context-get) 核对测试笔记。

### 4. 更新和故障排查

**日常升级只在要更新的设备上操作。** Windows 点「检查更新」，核对组件后点「一键更新」。手机在「设置 → 检查更新」确认下载，再按 Android 提示安装。两端从已接入的 Hub 获取发布源，优先访问对应的 GitHub 或 Gitea 正式版，网络不通时可让 Hub 代取。后台「从 Git 刷新」保留给首次下载、维护缓存和旧版过渡。没有定时检查或强制安装。

从旧版本迁移时，先按下文升级一次 Hub，再在后台「客户端下载」点一次「从 Git 刷新」，在各端手动升级到支持直连的版本。已安装的旧 Windows 服务可能另需一次本机管理员确认。固定版本的部署只跟随管理员指定的标签。

| 情况 | 怎么做 |
| --- | --- |
| 局域网能登录，ZeroTier 打不开 | 确认服务器选中了两个监听地址，允许的来源网段包含客户端的 ZeroTier 地址。旧版单地址安装升级后仍沿用原配置，见[新增地址](docs/DEPLOY.md#full-upgrade) |
| 弹窗要求填写发布验签公钥 | 表单尚未提交。导入核验过的 `updates.json` 即可自动填写。手动配置时用发布者的验签公钥，切勿填写密码、SSH 密钥或登录令牌 |
| 选择「固定版本」 | 填发布标签及该版 **`clients.json` 文件本身**的 SHA-256。用发布者独立提供的摘要核对，不能填 APK、ZIP 或安装脚本的摘要 |
| 提示缺少清单或签名 | 检查目标标签下的附件。缺少 `clients.json` 时两种方式都无法使用，需发布者处理 |
| 无法读取正式发布或下载附件 | 按[网络排查步骤](docs/DEPLOY.md#release-check)检查 Hub 容器的访问权限、路由和下载耗时。页面约 90 秒后停止自动查询，可点「重新读取状态」 |
| 后台不能修改发布源 | 若服务器指定了发布配置文件，该文件优先。新安装默认检查 `config/settings/updates.json` 的内容、读取权限和禁用设置 |
| 发布了新版本 | 签名模式点「从 Git 刷新」获取最新正式版。固定模式只查指定标签，换版需更新可信配置。各端手动确认安装 |
| 刷新失败或 Git 暂时离线 | 已验证的一对安装包继续可用。重启时优先使用缓存 |
| 只需轻量远控 | 参考[轻量中继与独立 Host](docs/DEPLOY.md#standalone)。客户端下载和共享数据功能由完整版 Hub 提供 |

更多细节见[安装、发布和迁移指南](docs/DEPLOY.md#full)。

## 配置和数据放在哪里

下表使用 Git 首次安装的默认路径。Git 忽略仓库根目录的 `config/`，更新代码时会保留它。请单独备份该目录，勿强制提交或用 `git clean -x` 清理。

| 内容 | 保存位置 |
| --- | --- |
| 服务器监听地址、允许网段、端口、可选服务 | `config/hub.env`。向导启用内置 HTTPS 代理时另有 `config/Caddyfile` |
| 线路与优先级 | 控制台管理的持久数据，或启用文件管理后使用的 `config/settings/routes.json` |
| 管理员验证信息、设备记录、对话库、加密凭据及密钥 | Docker 持久卷或自选的仓库外数据目录 |
| Windows 设备配置、用户授权和工作区 | 当前用户配置目录和实际项目所在电脑 |
| 手机线路、升级地址与登录身份 | 应用私有存储。可导出不含身份的线路设置 |
| 发布源、信任配置 | 后台配置保存在 Hub 数据卷，`config/settings/updates.json` 优先。支持 [GitHub 或 Gitea Releases](docs/DEPLOY.md#git-ota) |
| 客户端安装包和组件缓存 | Hub 数据卷。管理后台和两端使用同一份已校验的发布内容 |

### 如何升级服务端

**从其他源码仓库迁入时**，请先备份配置和数据卷。客户端发布源和服务端更新器固定的源码地址分别管理。仅导入 `updates.json` 不会改写已有的 Git 远端和系统更新信任。下方的 `git pull` 仅用于同一仓库、同一分支的升级。

**Hub 2.7.1 起**，在使用 systemd 的 Linux 服务器上，从 Git 克隆并用 `sudo` 运行安装或升级向导，会自动安装按需更新器。没有发布源也能完成安装。已手动停用的设置会保留。

首次打开右上角 **系统更新**，如有提示先配置发布源，核对仓库和公钥指纹后点击 **确认信任此来源**。这一步只验证并固定来源。私有源码仓库需要宿主机 root 能以只读方式免交互拉取 Git 标签，才能实际安装新版本。

启用后，登录后台，在右上角点 **系统更新 → 检查更新 → 立即更新**。更新期间远控和同步会短暂中断，服务恢复后重新登录查看结果。详见[更新、备份与回滚](docs/DEPLOY.md#hub-updater)。

**第一次从旧版升级或手动升级**时，先[备份配置和数据卷](docs/DEPLOY.md#full-upgrade)。在原 Git 仓库目录拉取更新，沿用原配置目录。原先指定过 `--home` 时请继续指定。

```sh
git pull --ff-only
sudo bash scripts/install.sh upgrade
```

使用发布短脚本安装时，下载新版脚本并核对后运行 `bash EVA-Install.sh upgrade`。旧版按标签克隆或手动部署时，请参照[升级与迁移](docs/DEPLOY.md#full-upgrade)。

## 在本地验证

Windows 构建机需要 Git、Python 3.11+、Node.js 24、pnpm 9.15.4 和 npm。安装 Python 依赖后，从仓库根目录执行以下命令。首次运行会安装锁定的依赖，`npm ci` 会重建 Host 的依赖目录。

```powershell
python -m pip install -r apps/hub/requirements.txt
python -B scripts/verify.py
```

验证会使用临时目录、测试身份和回环地址，覆盖初始化、重启、权限、加密凭据、对话续传、两种中继模式和三端连接。手机连接代码由 Node.js 执行。实机安装、原生签名和系统服务需要在相应平台另验。已有依赖时可加 `--skip-install --offline`。

## 目录

| 路径 | 内容 |
| --- | --- |
| `apps/hub` | 统一 MCP、管理网页、设备管理、共享对话和密码库 |
| `apps/relay` | Hub 和轻量部署共用的 Python 中继 |
| `apps/host` | Windows 主机引擎、工作区和会话桥接 |
| `apps/android`、`packages` | Android 应用、公共界面、协议、加密和传输 |
| `tools` | Windows 托盘、常驻服务、构建脚本、可选的 Python 登记和对话同步命令 |
| `deploy`、`scripts`、`tests` | Docker Compose、反向代理、无凭据示例、构建、导出和回归测试 |

## 发布与许可

只发布导出包中的源文件。打包命令及验证步骤见 [发布前检查](docs/DEPLOY.md#export)。不要把工作目录、历史提交、设备数据或签名材料直接上传。

本项目沿用 [DSH Remote](https://github.com/liguobao/ds-harness-remote) 的 [MIT 许可](LICENSE)，保留 [Host 上游声明](apps/host/LICENSE-remote)、[DS-Bot 许可](packages/app-core/src/vendor/ds-bot/LICENSE) 和 [NOTICE](packages/app-core/src/vendor/ds-bot/NOTICE)。第三方组件依据各自许可分发。内置 ZeroTier 的固定源码版本、构建依据及限制见 [插件说明](apps/android/plugins/eva-zerotier/README.md) 和 [许可文本](licenses/)。分发 APK 或打包后的电脑端时还需核对相应二进制依赖的声明。
