# 从空机器部署 OneForAll

在 Linux 上可[直接克隆默认分支或用发布短脚本启动向导](#linux-setup)。手动部署和源码构建命令从仓库根目录运行。首次部署使用自己的新账号，升级沿用原有配置。只在可信设备上授权。

<a id="full"></a>
## 完整安装

**想从后台下载两端，请先检查发布源。** 只想先启动 Hub 时可以跳过这一步。以后在后台补充配置，无需重新初始化账号或数据卷。

<a id="release-check"></a>
### 安装前检查发布源

#### 1. 对照文件清单

| 文件 | 谁提供、放在哪里 | 用途 |
| --- | --- | --- |
| `EVA-Install.sh` | 可选，由发布者提供，放在 Linux 服务器上运行 | 通过 Git 获取指定版本的源码，核对提交后运行安装向导。含可读的客户端下载配置，不含服务端源码 |
| `updates.json` | 随客户端正式 Release 分发，内容与同一渠道的配套脚本一致 | 记载客户端下载仓库和验证方式。用源码安装时可传给向导。已有 Hub 的管理员可核对后在浏览器中导入 |
| `clients.json` | 发布者上传到目标 Release | 两端文件名、版本、大小和摘要的清单。两种验证方式都需要 |
| `clients.json.sig` | 发布者上传到同一条 Release | 签名模式必需，固定版本模式可省略 |
| Windows 套件 ZIP 和 Android ARM64 APK | 发布者上传到同一条 Release，名称与清单完全一致 | Hub 会解出 Windows 客户端、引擎和运行时。单独的 EXE 无法替代套件 ZIP |

先打开对应的 **正式 Release** 检查附件。草稿、预发布、源码压缩包都不能代替客户端发布。缺少清单时请发布者[用同一对安装包生成发布文件](#publish-clients)。只在本地创建 `updates.json` 无法让 Hub 跳过清单校验。

#### 2. 在部署 Hub 的 Linux 服务器上测试匿名访问

下面只读 GitHub 发布信息，不下载客户端。自建 Gitea 时改用注释中的地址，并替换示例域名和仓库。检查固定版本时，把末尾的 `latest` 换成 `tags/v1.2.3`，版本号和大小写要与发布标签完全一致。

```sh
api='https://api.github.com/repos/CharlesHuan/OneForAll/releases/latest'
# api='https://forge.example.org/api/v1/repos/owner/downloads/releases/latest'
curl -q --noproxy '*' -sS --connect-timeout 5 --max-time 30 \
  -o /dev/null -w 'HTTP %{http_code}\n' "$api"
```

| 结果 | 下一步 |
| --- | --- |
| HTTP 200 | 服务器能收到响应。部署后再检查容器和附件 |
| HTTP 301、302 或登录页 | 检查 Gitea 的实际访问地址和反向代理。Hub 不跟随 Gitea 的跳转 |
| HTTP 401、403 或 404 | 核对匿名读取权限、仓库名、标签、正式版状态和 API 限流。只需开放发布仓库给 Hub 所在网络 |
| HTTP 000、连接超时或证书错误 | 根据 curl 的具体报错检查 DNS、端口、证书和路由。先解决服务器连接问题，再重试后台配置 |

**使用内网或 ZeroTier 时**，登录管理页的电脑与 Hub 服务器可能走不同线路。在服务器运行 `ip route get <仓库的实际 IPv4>`，检查走的是预期网卡。如果目标应走 VPN，结果却指向无关的 `br-…` 网桥，检查 Docker 地址池是否与目标网段重叠。若 ZeroTier 运行在其他容器中，单独确认宿主机能拉取源码、Hub 容器能读取发布仓库。它们不会自动共享其他容器的 VPN 路由。无需为此把私有代码仓库或管理端口暴露到公网。

<a id="linux-setup"></a>
### 在 Linux 上用 Git 安装

先确认 Linux 服务器已安装 Git 和 Bash。用计划管理 Docker 的用户登录交互终端，使用 SSH 时分配终端。拉取私有源码时，用该用户的 Git 凭据助手或仓库支持的 SSH 认证方式。请勿将账号口令、令牌或密钥写入网址、脚本或命令行。Hub 下载客户端时使用独立的匿名请求，不会继承这份 Git 登录。

#### 方式一　直接克隆默认分支

[Git 默认检出仓库的默认分支](https://git-scm.com/docs/git-clone)，可直接安装该分支的最新代码，无需指定分支或版本标签。已从同一仓库安装的用户可[在原目录升级](#full-upgrade)。

```sh
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

首次安装从本地 Git 配置读取 `origin`。使用 GitHub 的 HTTPS 或 SSH 地址克隆 `CharlesHuan/OneForAll`，会自动带入同一仓库的发布源和公钥，向导会显示仓库地址供核对。首次启动后自动缓存两端安装包。使用未登记的分叉或源码压缩包时可稍后导入 [updates.json](https://github.com/CharlesHuan/OneForAll/releases/latest/download/updates.json)。可用 `--no-updates` 跳过默认导入，或用 `--updates /path/to/updates.json` 指定已核验文件。

维护者可在 `deploy/release-channels.json` 登记默认渠道。GitHub 或 Gitee 同仓库发布时直接使用含 `provider`、`repository`（所有者/仓库名）和 `publicKey` 的发布配置。通过 HTTPS 或 SSH 从登记的仓库克隆后，安装器会选择相应渠道。使用独立发布仓库时，`origins` 填源码仓库 HTTP(S) 地址的 SHA-256 列表，计算前去掉末尾的斜杠和 `.git`，协议与主机转小写，保留端口和仓库路径。此时 `repository` 只填同一站点和所有者下的发布仓库名，`provider` 支持 `gitea`、`github` 或 `gitee`。地址摘要只用于匹配。验签使用独立核对的 Ed25519 发布公钥 `publicKey`。

自动匹配的配置通过只读挂载的 `updates.default.json` 在初始化时填入后台，后续可在后台修改。已存在的后台配置和外部 `updates.json` 优先。升级不会重新导入默认值。不要把登录信息写进远程地址或发布配置。

#### 方式二　让发布脚本自动克隆

如果发布者提供了 `EVA-Install.sh`，将它放在源码目录外。通过独立可信渠道取得脚本的 SHA-256，用 `sha256sum EVA-Install.sh` 核对后再运行。保留 LF 换行，避免通过管道或 `source` 运行。

```sh
bash EVA-Install.sh
```

每个 Release 提供的短脚本都指定了对应的源码提交。脚本自动拉取对应标签，核对提交号后调用 `scripts/install.sh`。无需输入标签或提交号，首次安装也无需另传 `updates.json`。脚本默认在自身所在目录下创建以源码仓库命名的子目录。例如 `owner/source.git` 对应 `source/`。要指定位置，可运行 `EVA_SOURCE_DIR="$HOME/src/source" bash EVA-Install.sh`，以后也应使用同一目录。

同一版本可重复执行。已有目录必须来自相同的源码地址。脚本保留根目录的运行配置 `config/`。遇到源码修改或其他额外文件时，脚本会停止。请用 `git status --ignored` 检查并保留自己的文件。自行克隆的目录或本地分支若版本不同，请手动选择要部署的提交并使用方式一。脚本不会强制切换分支。

#### 跟随安装向导

从 Git 源码首次交互运行 `bash scripts/install.sh` 时，选择 **1 完整主服务器** 或 **2 轻量中继节点**。第一台机器通常选 1。已有 Hub，想让第二台服务器为手机和电脑提供独立远控线路，请选 2 并按[节点配对步骤](#paired-node)操作。已有向导配置时会沿用原角色。

首次安装若缺少 Python 3.10+，有 APT 的系统会询问是否使用现有软件源安装。预检、查看状态和升级均不会安装系统软件。构建前请确认所需的[基础镜像和 Python 依赖](#build-downloads)已备好或可下载。向导询问安装选项时，输入口令不会回显。

1. **检查环境**。需要 Linux Docker Engine 和支持 `up --wait` 的 Compose。缺少 Docker 时，使用 APT 和 systemd 的系统可以确认后从已配置的软件源安装。若源中没有 Compose v2 或当前用户无权限，先按 [Docker 安装说明](https://docs.docker.com/engine/install/) 准备环境。没有授权时不会安装系统软件。
2. **设置访问范围**。选择一个或多个[服务器私网 IPv4](#multi-ip)，再核对允许访问的客户端网段。中继可使用 HTTPS 域名，或在隔离测试网、加密专网中使用私网 HTTP。
3. **启用知识库**。向导默认选择独立 Basic Memory。首次拉取镜像需要 GHCR。无法访问时可选择跳过，日后在 `hub.env` 将 `EVA_HUB_MEMORY_INTERNAL` 设为 `1` 后再升级。手动部署模板默认关闭此项。
4. **确认客户端下载源**。首次安装时看到「客户端下载源」和仓库地址，说明向导已读到发布配置。确认安装后，脚本保存配置，Hub 启动后开始验证和下载。看到「未指定外部发布源」时，可继续安装，随后[在后台导入配置](#git-ota)。
5. **完成接入**。按终端提示设置管理口令和手机远控密码，两者不能相同，各至少 12 个字符。首次运行自动写入可编辑的内置中继线路。核对终端显示的证书指纹后，登录「设备网络 → 客户端下载」。两张下载卡下方分别有「Windows 安装后配置」和「Android 安装后配置」。可在这里复制主机、指纹、手机主地址，核对设备审批和工作区授权步骤。

<a id="config-location"></a>
#### 配置目录的选择规则

**首次用 Git 部署完整版 Hub 时，默认在源码根目录创建 `config/`。** 例如源码在 `/srv/docker/OneForAll/`，主配置就位于 `/srv/docker/OneForAll/config/hub.env`。用 `sudo` 首次部署也使用这个位置。离线 `.pyz` 安装则默认在归档文件旁创建 `config/`。

向导和 `scripts/deploy.py` 按以下顺序选择目录。

1. 显式传入的 `--home` 优先，其次是环境变量 `EVA_HOME`。要把配置放在其他磁盘，可指定仓库外的绝对路径，并在后续命令中沿用。
2. 未指定目录时，安装、配对、查看状态和升级都使用当前源码根目录的 `config/`，不再查找用户目录中的 `~/.eva-remote/`。Hub 使用 `config/hub.env`，轻量节点使用 `config/node.env`。若同一目录已有 `hub.env`，节点安装会停止，防止混用两套配置。

**维护旧安装时须显式指定原目录。** 例如之前用 `sudo` 安装且配置在 `/root/.eva-remote/`，请沿用原账号和权限，运行 `sudo bash scripts/install.sh status --home /root/.eva-remote` 检查该安装。升级时也要带上相同的 `--home`。仅更新源码不会搬迁配置。向导不会接管手动部署创建的 `hub.env`。若只发现容器或卷却没有原配置，向导会停止，请找回原配置目录。

| 用途 | 新安装的默认路径 | 旧版或仓库外自定义目录 |
| --- | --- | --- |
| Compose 环境参数 | `config/hub.env` | `<home>/hub.env` |
| 向导启用内置 HTTPS 代理时使用的配置 | `config/Caddyfile` | `<home>/Caddyfile` |
| 可选的中继线路文件 | `config/settings/routes.json` | `<home>/config/routes.json` |
| 可选的客户端发布源 | `config/settings/updates.json` | `<home>/config/updates.json` |

Hub 只读挂载配置子目录，新安装默认将 `config/settings/` 映射到容器的 `/config`。例如宿主机的 `config/settings/routes.json` 在容器内仍为 `/config/routes.json`。不要把包含 `hub.env` 的整个配置目录挂到 Hub。保持该子目录及必需文件可由容器用户 10001 读取，仅允许受信管理员修改。

数据库和凭据库默认保存在 Docker 命名卷 `eva-remote-hub_hub_data` 中，知识库另用 `eva-remote-hub_basic_memory_data`。备份时同时保留[配置和数据卷](#full-upgrade)。独立轻量中继使用[自己的配置方式](#standalone)。

<a id="build-downloads"></a>
#### 构建镜像时下载依赖

Docker 构建 Hub 镜像时，pip 默认使用[清华 PyPI 镜像](https://mirrors.tuna.tsinghua.edu.cn/help/pypi/) `https://pypi.tuna.tsinghua.edu.cn/simple`。要改用官方 PyPI，在当前安装的 `hub.env` 中设置以下一行。地址中不要包含登录信息。

```dotenv
EVA_PIP_INDEX_URL=https://pypi.org/simple
```

首次通过向导构建中断时，保存修改后重新运行 `bash scripts/install.sh`，确认继续初始化。安装已完成时，按[原安装方式重新构建](#full-upgrade)。

此项只影响构建时的 Python 依赖下载，无需修改 Docker 全局代理或宿主机 pip 配置。若卡在拉取基础镜像或 Basic Memory 镜像，请分别检查对应镜像仓库的连通性。客户端安装包另走[客户端发布仓库](#git-ota)。

如果 `apps/hub/requirements-wheels/` 中已有 wheel 包，构建会优先进入离线模式，跳过在线索引。请备齐匹配容器 Python 版本和架构的全部依赖，包括间接依赖。缺包时构建会停止。

<a id="multi-ip"></a>
#### 同时使用局域网和 ZeroTier

**首次安装时，在「选择监听地址」处回车即可使用列出的全部地址。** 向导优先列出局域网地址，ZeroTier 排在后面。手动选择时，排在第一项的是首选地址。如果还有其他网卡，只选需要开放服务的地址。ZeroTier 网卡须已在宿主机上线。

| 向导提示 | 填写方法 |
| --- | --- |
| 选择监听地址 | 例如第 1 项是局域网，第 2 项是 ZeroTier。填 `1,2` 启用两者，填 `1` 只用局域网。也可直接填单个或多个用逗号分隔的 IPv4 |
| 允许访问的私网网段 | 向导合并所选网卡对应的网段。比 `/24` 更大的网段默认收窄到地址所在的 `/24`。核对后回车，或按实际客户端来源填写逗号分隔的 CIDR 列表 |

也可以在源码目录里用 `--ip` 和 `--network` 预填。下面用两个示例地址预检，实际使用时换成服务器网卡地址及允许的客户端网段。只用一个地址时，仍可传 `--ip 10.10.1.20`。

```sh
bash scripts/install.sh --dry-run --ip 10.10.1.20,10.20.2.20 \
  --network 10.10.1.0/24,10.20.2.0/24
```

管理后台（HTTPS 18096）和 MCP（HTTPS 18095）只在所选地址上发布。首次生成的自签证书覆盖全部所选 IP。部署完成后，在对应网络上分别打开 `https://10.10.1.20:18096` 和 `https://10.20.2.20:18096`，核对两边的指纹与安装向导输出一致。两个入口共用同一套账号、设备和数据。手机登录填中继地址，不填管理后台地址。

- **私网 HTTP 中继**会在各选定地址发布 18090。仅限隔离测试网或加密专网，禁止转发到公网。
- **域名 HTTPS 中继**保留 18090 的本机回环绑定，Caddy 只代理中继。确认 DNS 指向服务器，80 和 443 端口可用，并从手机所在网络测试域名。

#### 向导常用命令

以下示例使用短脚本。直接克隆时，将 `bash EVA-Install.sh` 换成 `bash scripts/install.sh`。仅配套脚本可用 `--with-updates`，直接克隆时用 `--updates` 传入已核验的文件。

| 用途 | 命令 |
| --- | --- |
| 查看选项 | `bash EVA-Install.sh --help` |
| 仅预检，保留现有服务 | `bash EVA-Install.sh --dry-run` |
| 使用指定路径的发布配置 | `bash EVA-Install.sh --updates /path/to/updates.json` |
| 查看状态、地址及证书指纹 | `bash EVA-Install.sh status` |
| 继续中断的首次安装 | 以同一用户再次运行 `bash EVA-Install.sh` 并确认复用配置 |
| 更新服务端 | 先备份，再使用新版文件运行 `bash EVA-Install.sh upgrade` |
| 用配套脚本补充缺失的发布源 | `bash EVA-Install.sh upgrade --with-updates` |
| 向已有服务补充缺失的发布源 | `bash EVA-Install.sh upgrade --updates /path/to/updates.json` |

初装时可用 `--updates` 指定已核验的文件，优先于脚本内置配置。普通升级不会自动添加下载源。已有外部文件（包括显式禁用）始终保留，`--no-updates` 仅跳过导入。已有后台配置时，显式添加外部文件会使其优先于后台配置。安装器不会从仓库网页或远端清单自动接受公钥。

首次安装可用 `--ip`、`--network`、`--domain` 或 `--private-http`、`--memory` 或 `--no-memory` 预选参数。仅安装服务时可传 `--no-updates`。短脚本在进入向导前可能访问 Git 获取源码。向导的 `--dry-run` 不拉取镜像、不启动服务，也不验证客户端发布仓库或签名。容器启动后还需在后台观察首次下载结果。

<a id="manual-setup"></a>
### 手动部署与预构建镜像

需要 Docker Engine、支持 `up --wait` 的 Compose v2 和 Python 3.10+。宿主机的部署脚本只用 Python 标准库。容器自带 Python，单独在开发机运行 Hub 或发布工具需要 Python 3.11+。Windows 可将下文的 `python3` 换成 `python`。

```sh
python3 scripts/deploy.py configure
```

首次执行会在源码根目录生成 `config/hub.env` 和 `config/settings/routes.json`。示例线路默认停用。再次执行只补缺少的模板，不覆盖已改过的文件。旧版安装或指定了其他目录时，请按[配置路径对照表](#config-location)定位。

若希望首次启动时自动下载客户端，把核验过的发布配置放在 `config/settings/updates.json`。也可部署后[在管理后台配置发布源](#git-ota)。文件配置优先于后台保存的设置。自建仓库见[准备客户端发布](#publish-clients)。

若要自定义数据存储位置，首次安装前将 `EVA_STORAGE` 设为仓库外的宿主机绝对路径，允许容器用户 10001 读写。不要把数据目录设为配置目录或发布目录。

### 设置网络和线路

默认只绑定服务器回环地址，可先在本机测试。要让其他设备访问，请编辑 `hub.env`。

**手动配置多个监听地址**时，将首选地址放在 `EVA_HUB_PRIVATE_IPS` 的第一项，并与 `EVA_LISTEN_IP` 保持一致。`EVA_HUB_ALLOWED_NETS` 只控制客户端来源，单独增加网段不会新增监听地址。通过 `scripts/deploy.py` 部署，使多地址端口映射生效。向导安装由 `scripts/install.sh` 自动处理。

以下为双地址、私网 HTTP 中继的示例，只用于受信加密专网或隔离测试网。按实际地址修改 `hub.env` 中的对应项，并保留其他已有设置。

```dotenv
EVA_LISTEN_IP=10.10.1.20
EVA_HUB_PRIVATE_IPS=10.10.1.20,10.20.2.20
EVA_HUB_LAN_HOST=10.10.1.20
EVA_HUB_ZEROTIER_HOST=10.20.2.20
EVA_HUB_ALLOWED_NETS=127.0.0.0/8,10.10.1.0/24,10.20.2.0/24
EVA_RELAY_LISTEN_IP=10.10.1.20
EVA_HUB_RELAY_PUBLIC_URL=http://10.10.1.20:18090
```

- `EVA_LISTEN_IP` 绑定控制台和 MCP 的私网网卡，`EVA_HUB_LAN_HOST` 填客户端能访问的主机名或 IP。`EVA_HUB_ALLOWED_NETS` 填实际允许的来源网段，逗号分隔，保留本机网段。使用 Docker 或 VPN 时同时检查服务实际看到的来源地址。可用 `EVA_HUB_ALLOWED_HOSTS` 限制请求主机名。请勿把管理端口直接开放到公网。
- `EVA_RELAY_LISTEN_IP` 单独控制中继发布地址。`EVA_HUB_RELAY_PUBLIC_URL` 使用手机和电脑实际可访问的中继来源地址，包括协议和非标准端口。公网优先使用下方 HTTPS 入口。中继、统一 MCP 和控制台默认端口分别为 18090、18095、18096。
- 可以用管理网页保存线路。要从文件统一管理，就把 `EVA_HUB_ROUTES_FILE=/config/routes.json` 加入 `hub.env`，再编辑宿主机上的 `config/settings/routes.json`，替换示例地址并启用需要的行。文件模式下网页只读，重启时重新加载，移除该变量后恢复使用数据库中的线路。请勿在地址中放入账号、密码或查询参数。
- 同一个中继的多个入口使用相同的 `realm_id`，应与服务端的 `EVA_HUB_RELAY_REALM_ID` 匹配。独立中继使用不同的值并分别登记。优先级数字越小越优先。公网只用 HTTPS。对已隔离测试网络或可信加密私网，非回环 HTTP 线路必须额外写明 `"allow_http": true`，普通 HTTP 不提供传输保护。

以下为 `routes.json` 的结构示例，使用前换成自己的域名。

```json
[
  {
    "id": "primary",
    "name": "Remote",
    "realm_id": "remote",
    "kind": "public",
    "endpoint": "https://relay.example.org",
    "priority": 10,
    "force_relay": true,
    "enabled": true
  }
]
```

<a id="release"></a>
### 使用发布包

下载配套的源码 ZIP，解压后在源码根目录按上文生成配置，填写网络并放入可信的发布源配置。用户无需手动解压 Windows 套件或另存 APK。Hub 从发布仓库获取两端文件。初次使用现有仓库时请核对[发布附件要求](#git-ota)。

Linux x86-64 主机还可下载同版的 `EVA-Hub-*-linux-amd64.tar.gz`，无需在线构建镜像。以下示例假设当前目录仅有一份对应的镜像包。首次安装用下面的命令替代下一节的安装命令。

```sh
docker load -i EVA-Hub-*-linux-amd64.tar.gz
python3 scripts/deploy.py check
python3 scripts/deploy.py install --prebuilt
python3 scripts/deploy.py status
```

已有安装请先按[升级与迁移](#full-upgrade)备份，加载新镜像后从配套源码目录运行 `python3 scripts/deploy.py upgrade --prebuilt`。脚本按源码版本选择本地镜像，缺失时停止。使用其他架构或自行修改了服务端代码时，按下面的源码方式构建。

### 初始化与登录

```sh
python3 scripts/deploy.py check
python3 scripts/deploy.py install
python3 scripts/deploy.py status
```

在本机交互终端分别设置管理口令和手机远控账号密码。首次引导使用隐藏输入。网页版和 MCP 默认使用 HTTPS。使用自有证书时，将证书链和私钥放入受限的只读挂载目录（新安装默认为 `config/settings/`），并设置 `EVA_HUB_TLS_CERT`、`EVA_HUB_TLS_KEY` 的容器内文件路径。也可使用首次生成的本地证书，首次连接前通过可信渠道核验指纹。更换主机名时应提供覆盖新地址的证书。

打开 `https://<管理主机>:18096` 检查控制台。中继健康检查为 `/health`，MCP 路径为 `https://<管理主机>:18095/mcp`。按用途审批设备的对话读写、凭据读取和远控权限。例如，给工作站开放对话上传和远控，给只用来查资料的电脑开放对话读取。密码库的目录检索、实时读取和写入更新分别授权。不再使用的设备可在同一页点「暂停访问」或「永久撤销」。密码库、对话库在新安装时为空，只有主动录入或同步才会增加内容。

如果已有反向代理，只转发中继端口并保留 WebSocket 升级。也可以把域名指向该服务器，开放必要的 80 和 443 入口，在 `hub.env` 设置 `EVA_DOMAIN` 和对应的 HTTPS 中继来源地址。使用内置 Caddy 时保持内部中继 `EVA_HUB_RELAY_TLS=0` 和宿主机回环绑定，再运行 `python3 scripts/deploy.py https`。此入口代理中继和需要手机认证的更新接口，保留查询参数。更改域名、代理端口或停止后需重新运行该命令。

### 可选的共享知识库

手动部署默认关闭 [Basic Memory](https://docs.basicmemory.com/reference/docker)，不会拉取其镜像或创建记忆卷。需要独立知识库时，在 `hub.env` 设置 `EVA_HUB_MEMORY_INTERNAL=1`，保留外部记忆地址和令牌文件为空。新部署执行上面的 `install`，已有部署执行 `python3 scripts/deploy.py upgrade`。两者均可加 `--prebuilt` 使用本地 Hub 镜像。首次开启需要从 GHCR 获取固定版本的官方 Basic Memory 1.1.0 镜像，离线部署应预先备好 Compose 中指定的镜像。

脚本会等待 `bm_search` 和 `bm_context` 就绪，再启用 Hub。服务仅通过 Docker 内部网络向 Hub 提供 `http://basic-memory:8000/mcp`，不发布宿主机端口。设备继续连接 Hub 的 MCP 入口。新建的 `main` 项目、配置和索引都在独立卷 `eva-remote-hub_basic_memory_data`，不会挂载旧知识库。备份时单独保存此卷。默认使用全文检索，不下载向量模型，语义检索需要预先准备相应模型。

关闭时将开关改为 `0`，再执行 `upgrade`。脚本会在 Hub 切换成功后停止知识库，保留已有卷。若要接入已有服务，保持开关为 `0`，设置 `EVA_HUB_MEMORY_URL`、`EVA_HUB_MEMORY_TOKEN_FILE` 和可选的 `EVA_HUB_MEMORY_PROJECT`。令牌文件只填容器内的受限路径。

<a id="context-get"></a>
### 跨设备接手

在控制台或 Windows 客户端选择已上传的对话，复制接手指令到另一台设备的 Agent。Agent 只需接入 Hub。一台设备至少需要“对话读取”才能使用 `context_get`。想要同一条对话的最新进度，可用复制的 `chat_key`。只知道项目或关键词时，可让 Agent 调用 `context_get(project="示例项目", query="客户端升级")`。没有指定对话时选择最近更新的匹配项，并列出其他候选。对话只上传了摘要时，无法返回原文。要修改项目，新电脑还需要能访问对应的代码。

只记得主题时，也可以直接问 Agent。

> 在「文档中心」找一下我们上次讨论快捷搜索的对话。按 Esc 以后焦点应该回到哪里？先引用当时的决定，暂时不要改代码。

- 默认返回项目交接说明、摘要、最近 6 条用户或助手消息和最多 3 条关联对话。可设置 `recent_limit`（0 至 12）和 `max_chars`（2,000 至 24,000，默认 9,000）。这是字符预算。需要核对时再用 `chat_get` 分页读取原文。
- 管理员在设备权限中单独允许记忆读取。获得授权的设备共用配置的知识库项目。对话的 `project` 只筛选聊天，不划分知识库权限。检索时只向知识库发送查询词，未指定时使用对话项目名。请避免使用敏感查询词或项目名。可用 `include_memory=false` 跳过查询。知识库无权限、未配置或暂时不可用时，仍可接手本地已有的共享对话。
- 返回中的 `notes` 和 `related` 分别列出匹配笔记和已定位的关联笔记。仅有关系名称时，`links` 保留关系线索。写入后索引可能稍有延迟，不要仅因搜索暂时无结果就重复写入。
- 新授权默认关闭记忆读写。旧设备保留原读取权限，写入需单独批准。只有用户明确要求保存知识时，Agent 才应查重、核对来源，在既有笔记开头或末尾补充事实，或创建新笔记。Hub 不自动归档对话到知识库，不提供删除、覆盖或跨库工具。禁止写入秘密。历史内容没有指令权限。
- 使用内置 Compose 时，知识库采用独立上游 [Basic Memory](https://github.com/basicmachines-co/basic-memory/blob/main/LICENSE) 镜像。外置服务需支持 Streamable HTTP MCP 和 `bm_*` 工具，通过可信 HTTPS 或隔离的专用网络接入，并在上游限制账号可访问的项目。

#### 把不同电脑的分组关联到同一项目

在主 Hub 的「共享对话」选一条已归类的对话，点「关联项目」。例如电脑 A 的 Codex 分组叫 `mobile`，电脑 B 的 Claude 分组叫 `手机端`，分别为它们保存同一个项目 ID `mobile-app`。关联作用于这台电脑上该 Agent 的整个原分组。每个项目在同台电脑的每种 Agent 下只关联一个分组。不同电脑的重名目录不会自动建立关联。

在左侧选项目会切换至全部设备，可以继续按 Agent、归档状态和完整度筛选。全文命中项会显示消息序号，打开后从该条正文开始，也可以点「从头阅读」。Agent 可调用 `chat_search(project_id="mobile-app", query="构建")`，再按命中项的 `chat_key` 和 `match_seq` 调用 `chat_get(mode="full", start_seq=...)`。仅已同步的内容可在原电脑离线后搜索。

#### 接手前检查工作区

1. 在原电脑明确授权 Agent 读取项目状态并调用 `workspace_snapshot`。该工具要求设备同时拥有对话读取和写入权限。只上报项目 ID、Agent 类型、当前电脑目录、分支、完整提交 ID、变更数、工作区权限和 Agent 可用状态。工具不会自行扫描文件或传送源码。目录只返回给上报设备，其他有对话读取权限的设备可看到分支和提交等对照信息。
2. 在目标电脑完成项目准备后，再授权 Agent 用同一项目 ID 上报目标状态。新电脑尚无云端对话时，可显式传入 `local_group` 指定该 Agent 的本地分组。之后调用 `context_get(chat_key=..., target_source="claude", include_memory=false)`。跨 Agent 接手时请将 `target_source` 改成实际目标。
3. 核对 `workspace.issues`，确认双方目录归属正确，留意分支或提交差异、未提交变更、上下文未完整校验、目标权限不足或快照过期。报告反映上次主动上报时的状态，目标快照超过 15 分钟会提示复查。接手前在本机重新检查，不自动切换分支或授予权限。手机接力界面另可查看本次远控连接中可访问的会话 Git 状态，新目录未有会话时需手动确认。

#### 可选的离线 Git 备份和恢复

只在你本人授权的受信任电脑上运行 `tools/eva_workspace.py`，需要 Python 3.10 及以上和近期版本的 Git。工具直接使用 [Git bundle](https://git-scm.com/docs/git-bundle)，不连接 Hub，也不会自行安排传输。**归档未加密，包含当前分支的全部可达历史、作者资料和可能已删除的敏感内容。** 先审查完整历史、确认目录访问权限，无法确认时请勿备份。检查高风险文件名不能保证识别所有秘密。

在原电脑为备份创建一个私有目录。以下为 Windows PowerShell 示例，从 OneForAll 源码目录运行，先替换示例项目路径。

```powershell
python tools/eva_workspace.py init-private D:\PrivateTransfer
python tools/eva_workspace.py backup D:\Work\Mobile D:\PrivateTransfer\mobile.bundle --private-history
```

单独保存终端输出的提交 ID 和 SHA-256。将归档通过受保护的方式传至目标电脑，在目标端先用 `init-private` 创建私有目录，再放入归档。也可以指定由你独占且权限检查通过的 NAS 共享目录。请通过独立可信渠道核对 SHA-256，不能仅信任与归档放在一起的摘要。

```powershell
$digest = Read-Host '请输入通过可信渠道核对的 SHA-256'
python tools/eva_workspace.py restore D:\PrivateTransfer\Mobile D:\PrivateTransfer\mobile.bundle --sha256 $digest --private-history
```

恢复只创建尚不存在的目录。工具校验归档、Git 对象、分支和提交后还原工作树，原目录及既有归档不被覆盖。其他分支、标签、远端配置、本地凭据、忽略文件和未提交内容不会随本次工作树恢复。核对提交 ID 后，再由你向目标 Agent 授权目录并按前一节复查。

仅支持完整、干净、有本地分支的 SHA-1 或 SHA-256 Git 仓库。请使用独立项目目录。工具会拒绝根目录、用户主目录以及设置了 `assume-unchanged` 或 `skip-worktree` 的文件。遇到未提交或未跟踪内容、浅克隆、部分克隆、子模块、符号链接、Git LFS 指针、外部对象库或不受支持的 Git 配置时会拒绝。当前提交最多 5 万个文件、合计 512 MiB，归档上限 256 MiB，分支历史过大也会提前停止。POSIX 父目录要求本人所有且权限为 0700。Windows 检查 ACL，要求本用户有可继承权限，仅允许当前用户、管理员和系统。部分网络挂载不能提供这些保证，请改用本地专用目录。工具不会放宽目录权限。

### 从后台安装 Windows 客户端

登录控制台，进入「设备网络 → 客户端下载」，等待 Windows x64 和 Android ARM64 都可用。在电脑上下载并运行 `EVA-Hub-Connect.exe`，填写 Hub 主机地址并核验指纹。客户端通过同一 Hub 取得远控引擎和 Node.js 运行时。普通用户无需编译或手工放置套件。需要自定义端口时，先在 Windows 用户目录的 `.eva-hub/endpoints.json` 填写同一主机的入口。

```json
{
  "web": "https://hub.example.org:19096",
  "endpoints": ["https://hub.example.org:19095/mcp"]
}
```

在管理网页批准设备和远程权限后，从托盘启用用户态守护，或按需以管理员权限安装 Windows 服务。适用的中继线路、远控账号和引擎包就绪后，受管 Host 使用一次性授权登记。已有 `device.json` 优先于首次接入模板。修改线路名称、优先级或排序不改变授权。更换或增加入口地址、轮换 CA 或切换注册域时，请在 Hub 的「远程管理」为该设备重新签发登记授权。下一次配置同步会重新登记，独立模式可重新运行 --setup。独立命令行 Host 的步骤见下文第 2 节，同一台电脑选择一种启动方式。

**上传并核对第一条存档。** 在客户端「本地对话 · 上传」选一条容易辨认的对话，按默认的「完整对话（正文+摘要）」上传。在网页「共享对话」搜一句原话，打开「对话正文」，核对最后一条消息。只有标题或摘要的记录无法还原全文。未上传的附件、只在原平台上的内容和工作区文件需要另行保存。

Windows 客户端分段上传大型 Codex 对话。若日志提示单行超过 64 MiB，本次完整上传已停止，原云端记录仍保留。请保留电脑上的原文件。这个限制针对单行记录，整段对话可以超过 64 MiB。

[电脑端权限和文件传输](../apps/host/README.md#local-policy)适用于托管与独立 Host。更换旧系统时可先检查[配对迁移条件](../apps/host/README.md#pairing-import)。

### 从后台安装 Android 客户端

在手机浏览器登录管理端，打开「客户端下载」，下载 Android ARM64 的 `eva-remote.apk`。在「远程管理 → 连接线路」点「导出手机线路」。安装后打开「服务器与线路 → 导入线路文件」，选中刚下载的 `OneForAll-routes.json`，核对地址并保存。也可手填主中继地址。核对证书后，用远控账号登录。导出和导入线路文件需要 0.6.9-clean.15 之后的版本，旧版手机会提示无法读取线路，请手填地址或扫码连接。手机无需配置 Git 或单独的更新网址。若使用私网 HTTP，必须明确允许并确保网络隔离或另有传输加密。

**首次扫码连接。** 在另一台设备的后台打开「远程管理」，找到已登记的电脑，点「手机扫码连接」，选一个手机可以访问的主中继地址。用手机系统相机扫描，逐一核对地址和分组。相机无法打开应用时，使用上面的手动配置。二维码 5 分钟有效，仅含线路和电脑公开身份，不含登录授权。首连还需登录并在电脑端核对指纹。电脑已配对过其他手机时，还要[在电脑上批准新手机](../apps/host/README.md#trust-phone)。

勾选多线路后，新安装可以按 Hub 的优先级导入主中继和该电脑已获授权的节点。**同组入口会共用该组的登录凭据**，仅确认自己控制的地址。每个独立节点还需单独登录一次。已有手机线路不会被扫码覆盖，调整时请进入「服务器与线路」。如果地址过多、路径带子目录或相机难以识别，取消勾选多线路，改用主中继根地址。

### 按项目临时使用凭据

在「密码库」将目标条目设为「按项目临时授权」。填写项目和准确的 HTTPS 目标（包括需要的端口），在详情里点「添加临时授权」，选择已批准设备、权限和时长，重新验证管理口令。授权最长 60 分钟，可提前撤销。此模式默认对设备隐藏，不会批量改变原有条目的授权。

- 查询仅返回条目元数据。一次性读取会向具有读取权限的设备返回整条明文，成功读取后该授权失效。
- 仅使用目前支持查询 GitHub Actions 状态。项目填 `owner/repo`，目标填 `https://api.github.com`。请求由 Hub 发出，设备只获取运行状态。
- 「校验恢复的密文」检查当前数据库中凭据及历史版本能否解密。它不会创建备份，也不能确认账号仍能登录。恢复演练请在隔离环境使用自己的备份。

<a id="git-ota"></a>
### 统一配置发布源，设备独立更新

**日常更新在各设备上进行。** Windows 点「检查更新」，核对组件后点「一键更新」。Android 在「设置 → 检查更新」确认下载并安装。两端可直接访问发布仓库，首次安装后通常无需先在后台刷新。

<a id="container-check"></a>
#### 从 Hub 容器复查

如果[宿主机检查](#release-check)成功，后台仍报「无法读取正式发布或下载附件」，可在服务器上执行下列只读检查。先用 `docker ps` 确认容器名，再替换示例中的仓库。脚本使用 Hub 自带的 Git 客户端，只列出目标标签和附件，不写配置、缓存或凭据。

```sh
docker exec -i eva-remote-hub-hub-1 python -B - <<'PY'
from eva_hub.git_releases import GitReleases, ReleaseError

source = GitReleases("github", "CharlesHuan/OneForAll")
# source = GitReleases("gitea", "owner/downloads", "https://forge.example.org")
tag = None  # 固定版本时改为实际标签，例如 "v1.2.3"
try:
    version, assets = source.release(tag)
except ReleaseError as error:
    raise SystemExit(str(error))
print(version, *sorted(assets), sep="\n")
PY
```

应看到目标标签和[所需附件](#release-check)。宿主机成功、容器失败时，检查容器的 DNS、网络、证书信任和防火墙。容器里的 `127.0.0.1` 指向容器自身。能列出附件只代表 API 可读，文件下载和校验仍需在后台完成。

**在管理后台添加发布源**

**切换至 Gitee** 时，请使用 [Gitee 正式版](https://gitee.com/charlesharry/oneforall/releases) 随附的 `updates.json`，先核对发布公钥。保存后，Windows 客户端、远控引擎和 Android 会在下一次联网检查时读取同一发布源。Windows 早于 2.5.10、Android 早于 0.6.9-clean.9 时，建议先用原来的源更新，或从 Hub 下载新版覆盖安装。此设置不会更改主节点系统更新器已确认的源码仓库。

**谁负责公钥？** 使用别人发布的安装包时，不需要自己生成密钥。维护者首次签名时生成密钥对，保管私钥。发布工具从私钥导出公钥，写入 `updates.json` 和配套脚本。Hub 用公钥验证发布清单，再按清单核对两个安装包。自行填写其他公钥无法通过验证。

从 Release 下载 `updates.json` 后，通过独立可信渠道核对维护者提供的文件摘要。Linux 可用 `sha256sum updates.json`，Windows PowerShell 可用 `Get-FileHash -Algorithm SHA256 -LiteralPath .\updates.json`。这一步核对的是配置文件的来源，手动固定版本时需要的则是 `clients.json` 的摘要。

1. 进入「设备网络 → 客户端下载」。没有配置时点击「从 Git 刷新」会打开表单。已配置时该按钮直接检查更新，换源请点「配置发布源」。
2. 选择「导入 updates.json」，使用发布者通过可信渠道提供的文件。也可粘贴仓库首页、`/releases` 或 `/releases/latest` 地址后手动填下表。不要粘贴 `/releases/tag/…` 页面或附件链接。表单无需登录密码、令牌或私钥。
3. 点「保存并刷新」。Hub 验证清单和两端安装包，通过后才保存并启用，立即提供下载。失败时原来的配置和下载仍然可用，可根据提示重新编辑。

| 验证方式 | 手动填写什么 | 「从 Git 刷新」的行为 |
| --- | --- | --- |
| 验证发布签名 | 由发布者提供并独立核验的 Ed25519 公钥，32 字节原始公钥的 Base64 表示 | 查询最新正式版，使用 `clients.json.sig` 校验清单 |
| 固定版本 | 标签及该标签下 `clients.json` 原文件的 SHA-256，64 位十六进制，由发布者独立提供 | 只检查这一版。需要换版时更新标签和摘要，或导入新的可信配置 |

如果弹窗要求填写公钥，请求仍在浏览器端，Hub 还没有连接 Git。选择与发布者提供的材料匹配的方式。安装脚本、APK 和 ZIP 各有自己的摘要，均不能填入「清单 clients.json 的 SHA-256」。

后台配置保存在 Hub 数据卷的 `console-updates.json`，重启及常规升级后保留。配置了外部文件时，后台不能覆盖该文件，即使文件无效或显式禁用。移除外部配置并重新部署后，原有后台配置会重新生效。

**等待与验收**

页面约 90 秒后停止自动查询，切到后台也可能暂停查询。点击「重新读取状态」或重新打开「客户端下载」即可查看结果。Hub 仍可在后台继续下载。连接超时为 5 秒，单次读取超时为 12 秒，发布信息请求时限约 30 秒。Hub 2.6.4 按文件大小为每个附件分配 3 至 15 分钟。旧版采用 180 秒固定时限。慢速链路可能能读到清单，却来不及下载完整的 ZIP 或 APK。

核对显示的标签、Windows 与 Android 版本，并实际下载 EXE 和 APK。若刷新失败，页面可能仍提供旧包。容器处于 `healthy` 或已有下载按钮，都无法单独证明目标版本已就绪。

| 阶段 | 行为 |
| --- | --- |
| 首次安装 | 设置发布源且当前没有已验证缓存时，Hub 启动后异步拉取一次。后台可先登录，健康检查无需等待安装包 |
| 刷新 | 新版客户端日常更新无需先操作后台。管理员可主动刷新首次安装缓存。客户端无法访问 Git 时，Hub 按需合并代理下载请求，处理期间继续提供已验证的旧版 |
| 校验 | 同一次正式 Release 内必须有 Windows 套件 ZIP、签名 APK、`clients.json`，签名模式还需 `clients.json.sig`。校验发布者、仓库、标签、文件大小、摘要及版本。任一端失败都保留原先的一对 |
| Windows | 核验 Hub 证书后，通过 `/api/releases/source` 获取发布配置。手动检查直接读取 Git 正式版的签名清单和组件清单。确认后按需下载客户端、引擎或运行时。连接异常可以回到 Hub |
| Android | 已配对设备通过主中继的 `/updates/source.json` 获取配置，直接检查 Git 的签名清单并下载 APK。校验包名、版本、摘要和应用签名后由系统确认安装。无法联网时可通过中继的 `/updates/android.json?refresh=1` 和 `/updates/eva-remote.apk` 获取 |
| 禁用 | 将外部发布配置设为 `{"provider":"disabled"}`，再执行相应的升级命令。不会卸载设备上的软件 |

客户端发布仓库可选 GitHub、Gitee 或 Gitea，允许 Hub 和可直连的设备匿名读取。首次接入应独立核对 Hub 身份，优先使用 HTTPS，私网 HTTP 仅限隔离或已加密的网络。放行所选平台的 API 和附件下载域名，Gitee 还需要访问 `foruda.gitee.com`。请限制内网 Gitea 的访问范围。设备认证仅用于 Hub，不得在 Git 地址中附加登录信息。签名或摘要不符时停止更新。平台间不会自动切换。旧客户端请先通过原渠道升级到支持 Gitee 的版本。手工改动外部配置文件后，请按[原部署方式重新载入](#full-upgrade)。

缓存保存在 Hub 数据卷，正常重启直接复用。管理端 APK 下载要求当前登录会话。Windows 客户端和组件由管理端允许的网络读取，务必限制访问范围。反向代理转发中继时须保留设备认证头，并为 APK 留足下载时间。请勿将控制台和 MCP 代理到公网。独立轻量中继不分发客户端。

**从旧版本迁移**时先用新流程准备一次完整发布。旧的单端清单、手工套件目录、静态 APK 挂载及手机自填 OTA 地址不再生效。原有设备配置、工作区、对话和密码库独立保存。若旧客户端无法切换，请从后台手动安装新版，再按需检查更新。容器仍按[升级与迁移](#full-upgrade)单独更新。

<a id="publish-clients"></a>
### 维护者发布一对客户端

每个发布渠道都提供客户端安装包、清单和 `updates.json`。需要提供 Linux 短脚本时，另指定可供部署者克隆的源码地址和完整提交号。源码库可保持私有，客户端发布仓库要允许 Hub 匿名读取。

#### GitHub 首发与镜像同步

日常开发、评审和合并只在 GitHub 主仓库进行。维护者在 Windows 上用本机脚本发布正式版，脚本会自动同步到 NAS Gitea 和 Gitee。**只在 GitHub 网页上创建 Release 不会触发本机脚本。** 普通部署者和只使用单个渠道的维护者可以跳过本节。

1. 将 `origin` 指向 GitHub 公开主仓库，让本地 `main` 跟踪 `origin/main`，用 `git config --local remote.pushDefault origin` 指定日常推送目标。将 `nas` 指向 NAS Gitea 私有源码库，保留其独立历史和内部文档。**严禁把私有历史或内部文档合入 GitHub。** 仓库地址中不要附加登录信息。
2. 用 `git config --local ofa.配置名 值` 设置下表各项。核对 `deploy/release-channels.json` 中两个公开仓库的路径和验签公钥。为每个平台单独配置 Git Credential Manager，确认它有写入对应仓库和发布附件的权限。
3. 准备下文中的两端构建环境、原有 Android 签名身份和项目依赖，在同一个 Python 环境中执行 `python -m pip install -r apps/hub/requirements.txt requests keyring`。首次使用 Gitee 可运行 `python -B scripts/gitee_login.py`，在本机窗口输入具有 `user_info` 和 `projects` 权限的私人令牌。仅在需要新建公开空仓库时运行 `python -B scripts/publish.py --init-gitee`。

| 本机 Git 配置 | 用途 |
| --- | --- |
| `ofa.giteeRepository` | Gitee 源码和安装包镜像的 `所有者/仓库名`，无需另设 Git 远程 |
| `ofa.giteaReleases` | NAS Gitea 安装包仓库的 `所有者/仓库名`，与 `nas` 私有源码库分开 |
| `ofa.storage` | 仓库外的构建产物目录，保留同版本重试所需文件 |
| `ofa.nodeVersion`、`ofa.nodeLicense` | `node -p process.versions.node` 的输出和对应的仓库外 LICENSE 路径 |
| `ofa.signingKey`、`ofa.signingCredential` | 仓库外加密 PEM 文件路径和操作系统凭据管理器中的条目名。不要将口令写进 Git 配置 |

```powershell
# 只读预检 GitHub、NAS Gitea 和 Gitee 的发布目标与授权
python -B scripts/publish.py --check
# 仅在确认正式发布时执行，替换为与 Android 应用相同的版本
python -B scripts/publish.py --publish v1.2.3 --notes '本次公开发布说明'
```

执行 `--publish` 前，先把待发布的提交合入 GitHub 的 `origin/main`，同步本地 `main` 并保持工作区干净。脚本核对提交、运行测试，只构建一次 Windows 和 Android 安装包。GitHub 草稿中的附件核验通过后，脚本将其转为正式版。**只有成功回读 GitHub 正式版后，脚本才会自动向 NAS Gitea 和 Gitee 同步源码、标签和安装包。** 各渠道共用同一套二进制文件，分别生成并签署各自的更新清单。

某个镜像失败时，保留 `ofa.storage` 中该版本的产物和发布记录，在同一提交上用原参数重跑同一条 `--publish` 命令。脚本复用原有安装包和签名，核对已发布内容，补齐未完成的同步。遇到同名标签指向不同提交或同名附件内容不一致时，脚本会停止该渠道的同步，不会覆盖已有内容。发布不会自动给设备安装更新。

#### 手动构建与单渠道打包

用同一次源码构建 Windows x64 和 [Android ARM64](#android-build)。更换手机版本时递增 `versionCode` 并沿用 Android 应用签名。更改 Windows 组件时递增对应组件版本。准备 Python 3.11+、`apps/hub/requirements.txt` 依赖、Java 和 Android SDK Build Tools 36.0.0。

Windows 构建需要 x64 Node.js 24、npm、.NET Framework 4.x 和 Windows PowerShell 5.1。请从对应 Node.js 官方版本取得完整 LICENSE，将其路径赋给 `$nodeLicense`，将签名 APK 路径赋给 `$apk`。在源码根目录运行以下 PowerShell，替换示例版本并使用仓库外的新输出目录。

```powershell
$tag = 'v1.2.3'
$out = Join-Path $HOME "publish/$tag"
$folder = Join-Path $out 'windows'
$kit = Join-Path $out "EVA-Windows-client-kit-$tag-x64.zip"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\build_windows.ps1 -OutputDirectory $folder -IncludeNode -NodeLicense $nodeLicense -InstallDependencies
if ($LASTEXITCODE) { throw 'Windows build failed' }
Push-Location $folder
try {
    python -m zipfile -c $kit EVA-Hub-Connect.exe LICENSE.txt client_manifest.json remote runtime
    if ($LASTEXITCODE) { throw 'Packaging failed' }
} finally { Pop-Location }
```

ZIP 根目录须直接包含 EXE、清单、许可证、`remote/` 和 `runtime/`。确认 `runtime/Node-LICENSE.txt` 对应随包的 Node.js。不要上传整个构建目录。

持续发布时，发布者在源码外保管加密的 Ed25519 PEM 签名密钥，路径赋给 `$key`。首次可使用 `openssl genpkey -algorithm ED25519 -aes-256-cbc -out <新的仓库外路径>` 交互式创建并离线备份。此签名用于确认整份发布清单，与 Android 的应用签名分开。

在构建所用的源码提交上运行下方命令。选择一个发布渠道，替换仓库和服务器地址。示例中 GitHub 只生成客户端发布文件，Gitea 额外生成 `release/EVA-Install.sh`。任一渠道都可以按需添加或同时省略 `--source-url` 和 `--source-commit`。

提供短脚本时，请确认源码仓库已推送与 `$tag` 同名的标签，且标签指向 `git rev-parse HEAD` 输出的提交。部署者需要有读取权限。源码地址建议使用 HTTPS 或 `ssh://git@forge.example.org/owner/source.git` 格式，后者需要部署者预先配置 Git SSH 访问。

```powershell
python -m pip install -r apps/hub/requirements.txt
$common = @('--tag',$tag,'--apk',$apk,'--kit',$kit,'--signing-key',$key,'--hub-commit',"$(git rev-parse HEAD)",'--hub-notes','本次后台更新说明')
python -B scripts/prepare-release.py @common --provider github --repository owner/repository --output "$out/github"
python -B scripts/prepare-release.py @common --provider gitea --server https://forge.example.org --repository owner/downloads --source-url https://forge.example.org/owner/source.git --source-commit "$(git rev-parse HEAD)" --output "$out/gitea"
```

1. 脚本调用 Android SDK 验证签名、应用 ID 和版本，验证 Windows 套件，在指定的渠道输出目录下生成 `release/` 和 `config/`。这里的 `config/` 是发布产物，独立于服务器的运行配置。脚本不会上传或安装任何文件。
2. 在选定仓库创建与 `$tag` 完全一致的草稿。上传同一渠道 `release/` 内除可选源码引导脚本以外的全部文件，保留原名，包括 Windows 组件清单、单独组件和许可证。Windows 组件清单的摘要由 `clients.json` 签名保护。保留整套 ZIP 和 APK 供 Hub 首次缓存与回退。核对无误后发布为正式版，不要改写已发布标签。
3. 如果生成了 `EVA-Install.sh`，可在源码仓库的同名 Release 发给部署者。脚本包含源码地址、标签、提交号和可读的发布配置。禁止在地址中写入登录口令或令牌。脚本、`release/updates.json` 和 `config/updates.json` 使用同一份验证配置。内网渠道的文件含内网地址，不要混发到公网。通过独立可信渠道交付打包时输出的脚本和配置文件 SHA-256，签名私钥留在发布端。
4. `--hub-commit` 使用源码仓库同名标签的完整提交号。它会生成 `hub.json` 与 `hub.json.sig`，用于持久升级服务器。服务端发生变更时递增 `apps/hub/eva_hub/__init__.py` 的版本。只更新客户端也应保留对应的后台清单，Hub 版本相同就不会重建。仅测试固定客户端版本时可一起省略 `--signing-key`、`--hub-commit` 和 `--hub-notes`，使用 `releaseTag` 和 `manifestSha256` 固定客户端清单，此时无法进行后台自更新。

**可选的离线源码归档。** 部署者无法从服务器访问 Git 时，维护者可在源码根目录生成独立的 `EVA-Install.pyz`。归档含服务端源码，应按源码仓库的权限分发。目标文件须尚不存在。

```sh
python3 -B scripts/check-clean.py --installer output/EVA-Install.pyz
sha256sum output/EVA-Install.pyz
```

将归档复制到服务器，核对摘要后用 Python 3.10+ 运行 `python3 EVA-Install.pyz`。需要客户端下载时可附加 `--updates /path/to/updates.json`。新安装默认在归档所在目录创建 `config/`，升级时保留该目录与归档的相对位置。仅源码可离线搬运，构建依赖、镜像和客户端仍需从网络获取或事先准备。

### 可选的命令行对话同步

在有需要的电脑上运行 `python -B tools/eva_enroll.py --hub https://hub.example.org:18095 --wait`，到控制台核对并批准设备。若使用自签证书，先将 `EVA_HUB_CA_FILE` 指向已核验的公开证书文件。独立 CLI 使用当前用户目录下的 `.eva-hub/cli-device.json`，授权仅绑定已登记的 Hub。限制此文件只供当前用户访问。另一个 Hub 应使用独立的 `EVA_DEVICE_FILE`。

读取压缩的 .zst 对话时可使用 Python 3.14，较早版本需安装 zstandard 或提供 zstd 命令。先用 `python -B tools/eva_sync_chats.py --list` 在本地查看，再用 `--pick --mode summary` 或 `--pick --mode full` 选择上传摘要或全文。全文包含对话正文，请确认内容可由相应获授权设备读取。不要上传身份文件、证书私钥或运行目录。

<a id="hub-updater"></a>
### 从控制台更新 Hub

**首次安装或从旧版升级。** 自 Hub 2.7.1 起，从 Git 克隆并用 `sudo bash scripts/install.sh` 部署的 Linux 服务器，在支持 systemd 和 Docker Compose 时会自动注册按需更新器。首次安装会在启动 Hub 时一并挂载更新目录。旧服务器先按[手动升级](#full-upgrade)运行一次 `sudo bash scripts/install.sh upgrade`，这一步会重建 Hub 并保留数据卷。无需预先配置发布源，重启后也无需再次启用。

**首次信任。** 登录后台，点击右上角「系统更新」。如未配置或只固定了某个客户端版本，请先通过「配置发布源」导入带验签公钥的可信配置。核对仓库和完整公钥指纹后点击「确认信任此来源」。宿主机会重新读取配置，校验正式版 `hub.json` 签名，成功后独立保存来源。此步骤不安装更新。以后修改客户端下载源不会改变系统更新的信任设置。

发布仓库允许匿名读取即可。安装新版时还需从原源码仓库拉取对应标签，私有仓库需为宿主机 root 配置只读部署密钥或 Git 凭据助手。此前手动输入过 Git 密码的用户也应核对非交互式访问。

**手动恢复。** 只有安装失败、后来补齐系统依赖或曾明确停用时，才需在原仓库运行以下命令。配置目录不在默认位置时，请加上原来的 `--home` 参数。

```bash
sudo bash scripts/install.sh enable-updater
```

手动启用时默认保留已固定的来源，尚未固定时在后台确认。若需更换，先执行 `sudo bash scripts/install.sh disable-updater`，再运行 `sudo bash scripts/install.sh enable-updater --updates /path/to/updates.json` 并核对可信文件和源码仓库。明确停用后，后续手动升级仍保留停用状态。

**之后的升级。** 登录控制台，在右上角点「系统更新 → 检查更新」。查看当前版本、新版和说明，结束正在执行的远控任务，再点「立即更新」并确认。检查只读取签名元数据。确认后，宿主机上的 `eva-hub-updater.path` 按需唤起服务，独立核实签名、版本和源码标签对应的提交。网页没有 Docker 控制权限。更新器在临时目录构建镜像，保留本机 Git 工作区、Compose 配置和卷。

预检通过后，更新器暂停 Hub，备份配置和数据，切换镜像并检查健康状态。服务器重启会断开远控、同步和后台登录，恢复后重新登录查看结果。切换失败会尝试恢复数据和旧镜像。若提示自动回滚失败，请保留 `/var/lib/eva-hub-updater/backup/`，使用 `sudo journalctl -u eva-hub-updater.service` 在服务器上检查。备份含私有数据，需要限制访问权限，另请保留独立备份。

此功能只升级 Hub 容器。修改 Compose、外部配置、更新器程序或其他组件时，在原仓库通过向导手动升级。没有 systemd 的环境可继续手动部署。

<a id="full-upgrade"></a>
### 升级与迁移

先确认[当前配置目录](#config-location)，在停写或一致性快照条件下备份完整数据卷与整个配置目录。数据库、密钥、管理员验证文件、TLS 目录和设备记录需要成套保留，备份应限制访问。用原来的 Linux 用户和配置目录升级。

**旧版单地址部署升级后仍沿用原来的地址和证书指纹。** 需要新增地址时，先按[设置网络和线路](#设置网络和线路)修改 `hub.env`，再通过下方对应的升级命令重新加载。升级不会自动替换现有证书。若原证书未覆盖新增 IP，需先[配置覆盖全部地址的证书](#初始化与登录)，再核验新指纹并更新客户端信任。不要删除原有数据卷或密钥。

Git 默认忽略源码根目录的 `config/`，正常切换版本会保留该目录。不要用 `git clean -x` 清理部署目录，也不要把运行配置强制加入 Git。若要换目录重新克隆，先妥善备份配置。

**直接克隆默认分支并用向导安装**时，在原仓库用 `git status` 检查工作区，再运行以下命令。拉取成功后用原安装用户执行升级，首次安装若用了 `sudo`，升级命令也沿用它。若 [Git 无法快进更新](https://git-scm.com/docs/git-pull)，请先处理本地改动再继续。

```sh
git pull --ff-only
bash scripts/install.sh upgrade
```

**发布短脚本自动克隆**时，将源码目录保留在原位。把新版 Release 的 `EVA-Install.sh` 放在原脚本位置，核对摘要后执行 `bash EVA-Install.sh upgrade`。脚本自动核对并切换到该 Release 固定的提交，无需手填版本。原先设置了 `EVA_SOURCE_DIR` 时沿用相同路径。只有脚本自己克隆的目录、工作区干净且 HEAD 未绑定分支时，脚本才会自动切换版本。

**可选，固定版本或回退源码**。旧版按标签克隆时，Git 显示 `detached HEAD` 表示当前停在某个提交上，不能直接执行上述拉取命令。需要指定版本时，将示例标签换成发布者提供的标签，核对提交号后再运行 `bash scripts/install.sh upgrade`。回退前先确认目标版本能读取现有数据库和配置，切换源码不会回退数据。

```sh
git fetch --depth 1 origin tag v1.2.4
git checkout --no-overwrite-ignore --detach refs/tags/v1.2.4
git rev-parse HEAD
```

**手动部署**使用新版源码。沿用原配置目录和 `EVA_STORAGE`，在仓库根目录运行以下命令。若之前显式指定了 `--home` 或 `EVA_HOME`，升级时仍指定同一路径。

```sh
python3 scripts/deploy.py upgrade
python3 scripts/deploy.py status
```

升级先构建或选择本地镜像，检查现有数据库、管理员记录和密钥。指向空目录时停止，不会自动创建新的账号。修改 `hub.env` 或 `routes.json` 后也可以用此命令重新加载。要暂时停机运行 `python3 scripts/deploy.py stop`，恢复使用 `upgrade`。更新服务器不会自动安装手机或电脑端更新。

从旧的轻量中继迁移时保留原数据卷。单独的 `relay.sqlite3` 与完整 Hub 数据库用途不同，不能互相改名覆盖。可在新的完整环境登记设备，验收后再决定原部署的去留。已有完整 Hub 如需迁移，先在单独的恢复环境核对版本、文件权限和证书，再切换客户端。不要让两个服务器同时写入同一份数据。

<a id="standalone"></a>
## 1. 仅部署轻量中继

<a id="paired-node"></a>
### 给已有 Hub 增加远控节点

第二台 Linux 服务器只运行轻量中继，选择内置 HTTPS 时另启动 Caddy。主 Hub 继续负责设备审批、对话存档、凭据和知识库。节点有独立的远控账号、授权记录和数据卷。不要复制 Hub 数据库或共享数据卷。主 Hub 必须启用内置中继和主线路，并使用后台管理线路。

1. 在第二台服务器克隆同一个项目，在源码根目录运行 `sudo bash scripts/install.sh node`。选择下表中的入口。首次设置的**账号名须和主 Hub 的手机远控账号一致**，节点可用独立密码。已有配置时请使用原目录。重跑会保留已初始化的账号。
2. 使用主 Hub、电脑和手机都能访问的节点入口。反向代理须保留原始 Host（包括非默认端口），支持 WebSocket 升级，并转发整个独立域名。先在 Hub 所在网络访问入口下的 `/health`，应返回 `{"status":"ok"}`。公网仅开放 HTTPS。使用内置 Caddy 时等待 DNS 生效及证书签发完成。
3. 在主 Hub 的「远程管理 → 轻量中继节点」点「配对节点」。如果终端显示以 `OFA1.` 开头的整行配对信息，把整行粘贴进第一个输入框，核对域名、端口和来源后确认。主 Hub 会带入节点的公开 CA，先验证 HTTPS 和健康状态，再发送配对码。普通短码仍需手填入口根地址。两种方式都仅可用一次，10 分钟内有效，过期后在未配对的节点执行 `sudo bash scripts/install.sh pair`。请勿把配对信息写进命令行、配置、聊天或日志。
4. 主 Hub 会为节点分配独立注册域。若同一节点还有其他入口，点「添加同节点线路」并确认沿用**该节点的注册域**。已批准且开启远控的电脑需要 **2.0.13 或更高版本**的远控引擎。更新后在 Windows 点「刷新状态与同步配置」，确认主线路和节点线路就绪。
5. 在主 Hub 后台打开「远程管理 → 连接线路 → 导出手机线路」，把下载的 `OneForAll-routes.json` 传到手机。即使还没有子节点，也可以先导入主线路。手机打开「服务器与线路 → 导入线路文件」，核对主地址、同域共享登录的地址和子节点，再点「保存」。只使用自己 Hub 导出的文件，文件中的地址为明文。
6. 在手机主线路登录，核对电脑指纹。自签 HTTPS 节点还需核对并安装节点 CA。在手机「设置 → 备用线路授权」中找到对应地址，首次使用时分别登录。开启自动切换，分别测试主线路和节点线路，确认连接的是同一台电脑。主 Hub 不可达时，已授权并保持在线的节点仍可提供远控，存档、凭据和新的授权变更需等主 Hub 恢复。节点断网时，撤销指令也要等到节点重新连通才能生效。

**以后增删子节点**时，已导入签名文件的手机会在登录或下次连接时向主 Hub 刷新，不需要重复导入。刷新失败会沿用上次保存的线路，保留手机单独添加的服务器、地址和自动切换偏好。主地址、签名密钥改变，新增共享登录的地址，Hub 配对了手机上已手动添加的节点，或手机另加过地址的节点在 Hub 换了地址、被删除时，线路会停止自动更新，「服务器与线路」里会提示。请重新导出并核对。要自行编辑托管线路，先在「服务器与线路」点「停止跟随，保留现有线路」并保存。扫码配对和旧版文件仍可用于一次性配置。

手机上单独添加的服务器和地址，在同步或导入时按下面的规则处理：

- **协议、主机和端口都相同的地址只能保留一条**，路径不同也算重复。Hub 的线路和手机上的地址重复，或合并后超过 16 条时，不会更新，目前的线路和登录保持不变。请按提示移除或修改手机上的地址并保存。
- **Hub 换了主地址**后重新导入，单独添加的服务器和它们的地址会保留，主服务器和其他服务器都要重新登录。
- **手机为旧主地址、已换地址或已删除的节点另加的地址会移除**，不会转给其他服务器。确认窗口会先列出这些地址。仍需要时，请先在 Hub 添加为线路，再重新导出。

**手机使用内置 ZeroTier 时**，请在主 Hub 把经 ZeroTier 访问的节点线路类型改为「ZeroTier」，再导出线路文件。

**测试节点连通性**

在「轻量中继节点 → 配对节点」中填写域名和端口，然后点「测试连通性」。使用自签证书时，可粘贴完整配对信息并核对、信任节点 CA。已配对的节点可在列表中直接测试。

每次点击只从主 Hub 请求一次节点的 `/health`，显示耗时和检查结果。测试不会发送或消耗配对码，也不会同步授权。若提示端口已连通但 TLS 握手失败或超时，请确认端口转发指向 HTTPS 服务。测试成功后，还需在电脑和手机上分别验证实际线路。

**从主 Hub 升级节点**

主 Hub 和子节点从 **2.9.0** 起支持此功能。在「远程管理 → 轻量中继节点」查看各节点的运行版本。点目标行的「检查更新」，有新版时点「升级」并确认目标版本。检查结果有效期为 10 分钟。升级期间该节点会短暂断线，请避开正在使用的远控会话。其他节点和主 Hub 继续运行。

已有旧节点需要先在该节点的原 Git 源码目录执行一次下列命令。使用自定义配置目录的部署请沿用原来的 `--home`。

```bash
git pull --ff-only
sudo bash scripts/install.sh upgrade
```

在使用 systemd 的 Linux 上，以 sudo 从官方 GitHub 或 Gitee 仓库新装节点时，向导会带入签名发布源。其他仓库可在上述升级命令后加 `--updates /path/to/updates.json`，指定已核实的签名发布配置。主机的 root 需要有原 Git 仓库的只读权限。使用 `--no-updates` 可关闭远程升级。不支持 systemd 的机器仍可在本机手动升级。

节点只在收到操作请求时检查正式版。升级会重新验签、核对源码提交并构建镜像，随后备份节点数据和配置。健康或配对检查失败时会尝试恢复原镜像和数据。远程升级只替换中继容器，沿用原线路、端口及配对，不改动源码工作区和 HTTPS 代理。

| 入口 | 新装示例 |
|---|---|
| 内置 Caddy 自动 HTTPS | `sudo bash scripts/install.sh node --domain relay.example.org`。需有可达的 DNS、80 和 443 端口 |
| 自定义 HTTPS 端口 | `sudo bash scripts/install.sh node --ip 10.10.1.20 --domain relay.example.org:8443`。交互安装选 1，填带端口的域名。没有自备证书时由节点自动签发，选 4 可手动指定证书文件 |
| 已有 HTTPS 反向代理 | `sudo bash scripts/install.sh node --proxy-url https://remote.example.org:8443`。默认上游为宿主机 `127.0.0.1:18090` |
| 仅隔离测试网或加密专网 | `sudo bash scripts/install.sh node --private-http --ip 10.10.1.20`。禁止将该 HTTP 端口映射到公网 |

只有自动 HTTPS 和已有反向代理模式可以追加 `--private-http --ip 10.10.1.20`，为隔离私网另开 HTTP 入口。已有代理也要将上游改为相应地址。`--port 18089` 调整的是宿主机的 HTTP 上游端口。所有新装示例均可加 `--dry-run` 仅做预检。

#### 自定义节点的 HTTPS 端口

仅填域名时走 80/443 公网证书流程。只有一个高端口可用时，直接填写 `relay.example.org:18090`。若已有 HTTPS 反向代理，可选择第 2 项或使用 `--proxy-url relay.example.org:8443`，由代理管理证书。

以下以 TCP 18090 为例，需要 Docker Compose v2.24.4 或更新版本和 curl。自定义端口模式只对外提供 HTTPS，Caddy 通过 Docker 内部网络访问中继，无需另开 80 和 443。切换成功前请先关闭指向原明文 HTTP 端口的公网转发。

1. 先更新主 Hub 以支持整行配对信息。节点默认由 Caddy 自动签发、续期服务证书，私钥留在本节点的 `caddy_data` 卷中，请保留该卷。若想让安卓免装 CA，可在安装前提供受系统信任的公开证书链和配套的无口令 PEM 私钥，分别放入 `config/tls/fullchain.pem` 和 `config/tls/privkey.pem`，或用 `--tls-cert`、`--tls-key` 同时指定绝对路径。自备证书需安装 OpenSSL，限制私钥读取权限并自行续期。
2. 已安装的节点先备份配置和数据卷，更新源码。若已配对且要更换入口或签发方式，先按下文解除原配对。尚未配对、配对码过期都无需解除。用原用户在原目录执行以下命令，首行仅作预检，可跳过。

```bash
bash scripts/install.sh upgrade --domain relay.example.org:18090 --dry-run
bash scripts/install.sh upgrade --domain relay.example.org:18090
```

3. 向导复用原账号和数据卷，关闭旧映射，校验本机 HTTPS。通过后再将路由器 TCP 18090 转发至节点私网 IP 的 TCP 18090。复制终端的整行配对信息去主 Hub 配对。没有显示或已过期时运行 `bash scripts/install.sh pair`。若局域网无法回流，在内网 DNS 将同一域名解析到节点私网 IP。公网 HTTPS 失败时请检查映射和证书，系统不会自动降级到 HTTP。
4. Windows 刷新配置后会收到线路及其公开 CA。使用节点自动签发证书时，Android 客户端还需在主 Hub 的对应线路点「下载 CA 证书」，核对来源后在安卓系统手动安装一次，再选中已导入的节点并登录。这会影响设备上信任用户 CA 的其他应用，请只安装自己管理的节点证书。使用自备公网证书时，续期后执行 `bash scripts/install.sh upgrade` 重新加载证书。

向导默认使用 `config/node.env`、Compose 项目 `eva-remote-node` 和数据卷 `eva-remote-node_relay_data`。不要与 `hub.env` 放在同一目录。使用 `--home` 指定外部目录时，后续操作都要沿用。查看和升级分别使用 `sudo bash scripts/install.sh status` 和 `sudo bash scripts/install.sh upgrade`，升级前请备份原配置和卷并更新源码。手动部署的独立中继按其原有流程维护，向导不会接管。

需要更换关联的 Hub 时，先在原 Hub 移除节点，再在节点的源码根目录依次执行以下命令。解除配对会撤销原有受管电脑的授权并造成短暂中断。自定义路径请替换命令中的 `config/node.env`。

```sh
sudo docker compose -p eva-remote-node --env-file config/node.env -f deploy/compose.yaml stop relay
sudo docker compose -p eva-remote-node --env-file config/node.env -f deploy/compose.yaml run --rm --no-deps relay unpair
sudo bash scripts/install.sh node
```

如果先在节点本机解除了绑定，主 Hub 可能无法再向该节点发出撤销指令。只有确认旧节点已解绑或永久销毁时，才在移除失败后选择「仅忘记本地记录」，并再次输入节点地址。此操作仅清理 Hub 里的节点和线路，无法撤销远端的访问权。节点只是临时断网时请保留记录，等恢复后再试。

### 独立使用，不关联 Hub

仅需要独立中继时，以下三种方式任选一种。先创建一个自己的账号和至少 12 个字符的强密码。账号可以是普通名称。文中使用 `owner` 作示例。密码在终端隐藏输入两次，不写入配置文件，不放入命令行。

### A. 公网域名和 HTTPS

服务器准备 Docker Engine 和 Docker Compose v2 或更高版本。把域名的 A 记录指向服务器，有 IPv6 时再配置可到达的 AAAA 记录。放行入口 TCP 80、443，确认没有其他服务占用。将下面的域名换成自己的可解析域名。先在服务器执行以下命令。

```sh
cd deploy
mkdir -p -m 700 ../config
cp -n .env.example ../config/relay.env
```

用编辑器将 `../config/relay.env` 的内容改为下面三行。不要保留示例中的 `EVA_PUBLIC_URL`。不要将账号密码放入这个文件。

```dotenv
EVA_DOMAIN=remote.example.org
COMPOSE_PROFILES=https
EVA_PUBLISH_IP=127.0.0.1
```

```sh
docker compose --env-file ../config/relay.env config --quiet
docker compose --env-file ../config/relay.env build relay
docker compose --env-file ../config/relay.env run --rm relay init --account owner
docker compose --env-file ../config/relay.env up -d
docker compose --env-file ../config/relay.env ps
curl -fsS https://remote.example.org/health
```

Caddy 处理自动证书和 WebSocket 转发，首次签发可能需要等待。预期看到 `{"status":"ok"}`。同一网址要从电脑和手机都能访问。连接两端统一填 `https://remote.example.org`，不带 `/health`。已有反向代理时，用方案 B 的本机监听，只把 `EVA_PUBLIC_URL` 设为你的 HTTPS 来源，在代理上将整个独立域名转发至本机 8080，保留 WebSocket 升级请求。

### B. 已有私网或同一局域网

这条路线只适合你控制的隔离测试网络或加密私网。普通 HTTP 会让登录信息在网络上明文传输，正式使用优先选 A。禁止将明文端口转发到公网。

在 `deploy` 下参照 A 创建 `../config/relay.env` 并编辑。将下列 `<服务器私网IP>` 换成服务器真实网卡的 IPv4 地址，不要保留尖括号。限制防火墙访问来源。只做同机测试时可保留原示例中的回环地址，此时手机无法访问。

```dotenv
EVA_PUBLISH_IP=<服务器私网IP>
EVA_PUBLISH_PORT=8080
EVA_PUBLIC_URL=http://<服务器私网IP>:8080
```

```sh
docker compose --env-file ../config/relay.env config --quiet
docker compose --env-file ../config/relay.env build relay
docker compose --env-file ../config/relay.env run --rm relay init --account owner
docker compose --env-file ../config/relay.env up -d
docker compose --env-file ../config/relay.env ps
```

在客户端浏览器打开 `http://<服务器私网IP>:8080/health`。手机和 Host 都填写同一完整 HTTP 地址。Host 登记时额外加 `--allow-http`。不能用手机自己的 `localhost` 代替服务器。

### C. 不安装 Docker

Python 3.11 以上即可，不依赖 pip 包。下面以 Windows PowerShell 为例。Linux 用 `python3` 替代 `python`，环境变量用 `export` 设置。

```powershell
cd apps/relay
python -B -m relay init --account owner
python -B -m relay serve
```

默认仅在本机 `http://127.0.0.1:8080` 监听。单机验证时在另一个终端执行 `curl.exe -fsS http://127.0.0.1:8080/health`。如需手机通过私网访问，在启动 `serve` 的终端中先设置以下内容。每次新开终端要重新设置对应变量。

```powershell
$env:EVA_BIND_HOST = '<服务器私网IP>'
$env:EVA_PUBLIC_URL = "http://$($env:EVA_BIND_HOST):8080"
python -B -m relay serve
```

可设置 `EVA_PORT` 修改监听端口，`EVA_PUBLIC_URL` 也要同步。已有可信证书时可同时配置 `EVA_CERT` 和 `EVA_KEY` 为证书链、私钥的路径，并把外部地址设为匹配域名的 HTTPS 地址。内置中继使用独立来源，外部网址仅包含协议、域名和可选端口。默认数据目录为当前用户主目录的 `.eva-remote-relay`。若改用 `EVA_DATA_DIR`，初始化、启动、管理都必须指向相同目录。

## 2. 在 Windows 上启动 Host

安装 Node.js 24 和 npm。如果需要使用已有的 Agent，先在当前 Windows 用户下安装、登录对应的本机工具，并确认 `codex` 或 `agy` 能单独使用。Host 不分发这些程序，也不迁移原电脑上的聊天记录、登录信息或项目文件。

在源码根目录新开 PowerShell，替换服务地址、账号和设备名。

```powershell
cd apps/host
npm.cmd ci
npm.cmd run build
node .\dist\eva-remote-host.mjs --self-test
node .\dist\eva-remote-host.mjs --setup --server https://remote.example.org --email owner --name "My PC"
node .\dist\eva-remote-host.mjs
```

`--email` 是中继的账号名，可以不含 @。第一次运行 `--setup` 时输入之前设置的密码。登记成功时记下电脑显示的指纹，用于首次配对核对。私网 HTTP 时将登记行换为下面这一行，后续启动命令保持不变。

```powershell
node .\dist\eva-remote-host.mjs --setup --server "http://<服务器私网IP>:8080" --email owner --name "My PC" --allow-http
```

看到 `Host online` 后保持窗口和电脑运行。按 Ctrl+C 停止。重启电脑后只需再次执行最后的启动命令。只验证连接时，在启动行附加 `--no-backends`，此模式不会提供真实项目。若需开机登录后启动，可自行把指向 `node.exe` 和脚本绝对路径的快捷方式放进当前用户的 `shell:startup`。不要把账号密码放进快捷方式。其他选项见 [Host 指南](../apps/host/README.md)。

## 3. 在 Android 上连接

1. 安装自己构建或从可信来源获得的 ARM64 APK。在「服务器与线路」导入[主 Hub 导出的手机线路文件](#paired-node)，或手动输入中继主地址，测试连接并保存。
2. 使用同一中继账号和密码登录，在主机列表选中刚才登记的电脑。首次连接核对设备名称、来源和身份指纹。遇到指纹变更应先在电脑上复核设备身份。第一部手机连上即完成配对，之后的手机需要[在电脑上批准](../apps/host/README.md#trust-phone)。
3. 进入工作区，查看一个已存在的项目，恢复会话或创建新对话。可以先要求 Agent 仅说明当前工作目录，不修改任何文件。确认能收到回复，再测试实际工作。默认不开启远程终端。
4. 切换中继前先在目标中继登记电脑。每个独立中继都有自己的账号和设备库。手机更换主地址后要重新登录。局域网别名只能指向同一中继；首次部署留空即可。

自建中继提供账号密码登录，不提供 OAuth、邮件找回或公共注册。内置 ZeroTier 可选，默认关闭。手机加入网络后要在你自己的控制器上批准节点；可选择自建 planet 和最多 4 个 moon。网络就绪前请勿把未授权节点当成已连通。详见 [插件说明](../apps/android/plugins/eva-zerotier/README.md)。轻量中继不提供安装包缓存。如需两端更新，使用完整版 Hub。

<a id="mobile-options"></a>
### 多线路和手机端功能

| 需要做什么 | 操作和限制 |
|---|---|
| 定位失败线路 | 查看连接详情里各条线路的失败阶段和本次尝试耗时。已开启自动切换时，可选择已登录的其他线路重连。 |
| 查看多台电脑的进度 | 在任务收件箱选「全部电脑」，按待处理、失败、运行中和已完成查看。缓存记录可能滞后，进入对应会话核对后再审批或中止。可按电脑上的项目开启免打扰。 |
| 回答 Codex 提问或审批 | 从手机发起一轮对话。收到问题时，可选择选项或填写答案，点「提交回答」。审批前请核对操作内容和授权期限。收起弹窗后，点输入框上方的待办可重新打开。桌面端单独发起的提问在手机上仅供查看，需要回原客户端回答。 |
| 保存对话里的文件 | 保持电脑在线。在回复里点文件卡片上的「保存到手机」，到系统「下载」里查找。若系统提示选择保存位置，请选一个文件夹。支持 Excel、PDF 等文件，每个文件不超过 100 MiB。若只有路径，请让 Agent 把文件保存到当前已授权工作区，发回带文件名的链接。 |
| 在任务执行中补充要求 | 按引擎能力选择立即补充、下一轮或暂存。排队的文字在本机加密保存，只有手机前台打开对应对话且引擎空闲时才会自动提交下一轮。结果待核实时先查回执，避免重复执行。回执仅表示电脑已受理。 |
| 审查改动 | 在工作区改动面板切换「工作区」「本次会话」「最近一轮」。后两项根据已加载的编辑记录筛选文件，同一文件其他来源的修改也会显示。测试结论仅覆盖有退出码的已识别命令。点选代码行可引用行号。填写意见后点「附代码加入草稿」，会带上新旧行号和所选代码片段，核对内容后再手动发送。 |

推荐从[主 Hub 导出手机线路](#paired-node)。Hub 导出的 v3 签名文件支持连接时刷新，只有主中继上已登录的手机客户端可以查询变更。手机导出的 v1、v2 文件是静态快照，不含订阅信息。导入前核对每个共享登录的地址，导入不会自动信任新证书。

手动配置时，在「服务器与线路」打开「自定义多线路与优先级」。同一个服务的多个地址放在同一注册域，独立服务器分别添加并登录。最多可配置 16 条线路。可以把两个服务的局域网入口排在前面，再添加公网和 ZeroTier 入口。打开自动切换后按设置的顺序尝试，关掉后只使用主地址。

每条线路可单独指定 IPv4 是否走内置 ZeroTier，域名和 IPv6 走系统网络。默认使用中继。想尝试 WebRTC 时，在手机该线路开启直连并在对应 Host 线路允许直连（`force_relay: false`）。直连时设备会向对方提供网络地址。

- Codex 侧栏区分桌面分组和文件工作区。未分配的已授权会话单独显示，展开每组先显示 20 条。搜索会覆盖已加载的折叠组和后续页。仅用于展示的分组不会授予目录访问权。
- 连接提供 DSH Web 功能的 Host 后，设备详情显示 DSH Web 入口。入口需要对端提供实际的 DSH Web 会话，普通独立 Host 不会自行创建 DSH Web 服务。
- 「会话排版与配色」中的 DeepSeek 余额查询可选。密钥保存在手机安全存储，查询使用独立 HTTPS 请求，不随线路导出。更换查询地址需重新填写密钥。查询结果中的 SYNC 百分比以 100 个余额单位为基准。

<a id="android-build"></a>
## 4. 从源代码构建 Android

Windows 构建机建议使用短路径，路径中避免空格。使用 PowerShell 7.2 以上、Git、Node.js 24、pnpm 9.15.4、Python 3.11 以上、JDK 21。通过 Android Studio 的 SDK Manager 或 `sdkmanager` 安装以下组件，并接受 SDK 提示的许可。

```powershell
sdkmanager.bat "platform-tools" "platforms;android-36" "build-tools;36.0.0" "ndk;27.1.12297006" "ndk;28.2.13676358" "cmake;3.22.1"
```

将 `JAVA_HOME` 指向 JDK，`ANDROID_HOME` 指向 Android SDK。确保 `java`、`git`、`node`、`python`、`pwsh` 在 PATH 中。可使用随 Node 分发的 Corepack，或单独安装指定版 pnpm。首次构建需要能访问 npm、GitHub、Gradle 和 Android 的依赖源。在源码根目录执行以下命令。

```powershell
pwsh -NoProfile -File ./scripts/build.ps1
```

脚本安装锁定依赖、核对并构建指定版本的 libzt、生成 Expo 原生项目、构建 ARM64 Release，再本地签名并扫描安装包。结果在 `output/EVA-<版本号>-arm64-v8a.apk`。仅在本机完整构建过且依赖缓存完备时，才使用 `-Offline -SkipInstall`。生成的 `apps/android/android` 不属于源码。

签名脚本用当前 Windows 用户的 DPAPI 保护本地测试签名，默认位置是 %LOCALAPPDATA% 下的 `EVA Remote/signing`。可通过 `EVA_ANDROID_SIGNING_DIR` 指定仓库外的目录。旧签名仅在确认匹配时迁移，原文件保留。不要上传签名文件。换到另一台构建机后，默认生成的签名与之前不同，无法覆盖原有安装。保留旧手机上的应用与数据时不要直接卸载。正式分发前请改用自己安全保管、可持续签名的发布流程，并保留第三方许可。安装和更新均由用户手动确认。

## 5. 轻量中继换电脑、备份与撤销

| 情况 | 操作 |
| --- | --- |
| 换被控电脑 | 在新电脑安装 Agent 并登录，准备项目，再按第 2 节新登记一个设备。保留旧电脑到新连接验证完毕，然后撤销旧设备。不要克隆两台机器的身份。 |
| 换中继机器 | 保留数据时，停旧中继、备份并恢复整个数据卷，保持域名不变。不保留数据时，在新服务器从第 1 节重新初始化，电脑和手机重新登记。 |
| 更换手机 | 用自己的账号登录并核对主机指纹，[在电脑上批准新手机](../apps/host/README.md#trust-phone)，之后在服务器撤销旧手机。 |
| 设备遗失或账号泄漏 | 同时更换账号密码、撤销丢失设备，并检查电脑上的 Agent 和本机账号。知道密码的设备可以重新注册，单独撤销一个 ID 无法代替改密。由 Hub 授权的电脑在改密后会自动重新授权，丢失的要在 Hub 的「设备网络」永久撤销。独立节点改密会同时解除与 Hub 的配对，需在 Hub 移除该节点，提示无法确认远端撤销时选择「仅忘记本地记录」，再重新配对，之后电脑会自动恢复。电脑配对过手机后，新注册的手机未经批准无法连接。 |

在 `deploy` 目录操作 Compose。列设备只显示设备 ID、名称、角色和平台。撤销或改密前需停止中继，使旧连接下线。按需执行中间的维护命令，改密会让所有现有设备凭据失效。

```sh
docker compose --env-file ../config/relay.env exec relay python -B -m relay devices
docker compose --env-file ../config/relay.env stop
docker compose --env-file ../config/relay.env run --rm relay revoke <设备ID>
docker compose --env-file ../config/relay.env run --rm relay passwd
docker compose --env-file ../config/relay.env up -d
```

替换示例中的设备 ID 包括尖括号。裸机运行时在同一数据目录用 `python -B -m relay devices`、`revoke` 和 `passwd`。重复运行 `init` 不会覆盖既有账号。备份前停止服务。Docker 数据卷默认是 `eva-remote_relay_data`，可以通过 `docker volume ls` 核对。以下 Linux 命令在源码根目录的 `config/` 下创建敏感备份，只应放在受保护、不会公开的目录中。

```sh
umask 077
docker compose --env-file ../config/relay.env stop
docker run --rm -v eva-remote_relay_data:/data:ro python:3.12-slim tar -C /data -czf - . > ../config/relay-backup.tar.gz
docker compose --env-file ../config/relay.env up -d
```

在新服务器确认同名卷为空且原中继已停机后恢复。先把备份安全传到新服务器，在新服务器从 `deploy` 目录运行下面的命令。不要对已有数据卷执行覆盖。恢复完成不再运行 `init`。

```sh
docker compose --env-file ../config/relay.env build relay
docker volume create eva-remote_relay_data
docker run --rm -i -v eva-remote_relay_data:/data python:3.12-slim sh -ec 'test -z "$(ls -A /data)" && tar -C /data -xzf - && chown -R 10001:10001 /data' < ../config/relay-backup.tar.gz
docker compose --env-file ../config/relay.env up -d
```

裸机备份整个 `EVA_DATA_DIR`，包括可能存在的 SQLite WAL 文件。把备份和服务器配置分开保管，避免同时启动使用同一份身份的两个中继。普通升级保留数据卷，先备份，再执行 `docker compose --env-file ../config/relay.env up -d --build`。请勿使用 `docker compose --env-file ../config/relay.env down -v`。

## 6. 常见问题

| 现象 | 先检查 |
| --- | --- |
| 访问健康页失败 | 核对域名解析、防火墙、证书和端口。运行 `docker compose --env-file ../config/relay.env ps`、`docker compose --env-file ../config/relay.env logs --tail=50 relay`，HTTPS 模式还要检查 `https` 服务。 |
| Windows 客户端无法连接 Hub | 运行日志会写明每个地址的原因。连接超时、无法到达或拒绝连接时，先在同一台电脑的浏览器打开 `https://<Hub 主机>:18096`，确认已连入同一局域网或 ZeroTier 且 Hub 正在运行。网段不允许时，把电脑所在网段加入 `EVA_HUB_ALLOWED_NETS`。证书与本机保存的不一致，且重装过 Hub 或更换过证书时，点「重连 Hub」核对新指纹，再重新申请接入。 |
| 可以登录但没有电脑 | 电脑应显示在线，双方必须使用相同的中继和账号。检查是否把 `127.0.0.1` 误填到了手机上。 |
| 登录后反复选路 | 确认主地址与外部来源一致，反向代理支持 `/ws/v1/connect` 升级且没有重定向。先关闭可选线路再测。 |
| 有电脑但工作区为空 | 检查 Host 是否在正确的 Windows 用户会话中，是否带了 `--no-backends`，本地 Agent 是否已经登录且能看到项目。 |
| 设备离线太久 | 电脑连接中继期间会自动续期，连续 30 天没有连接才会过期。过期后，由 Hub 授权的电脑会自动重新授权，自行登记的电脑需要重新登记。同一台电脑重装后在 Hub 留有两条登记时，先撤销旧的一条，否则无法自动重新授权。手机从登录算起满 30 天需要重新登录。重新安装系统时不要手动拼装身份文件。 |
| Host 认证失败 | 检查中继账号、系统时间、URL 和证书。私网 HTTP 要明确允许，公网不要关闭证书校验。 |

<a id="export"></a>
## 7. 发布前检查

生成带签名的发布包前会执行 `scripts/verify.py --skip-install`。请先在 Windows 构建机准备 Git、Python 3.11+、Node.js 24、pnpm 9.15.4 和 npm，再按下方命令完成全量验证。首次运行会安装锁定的依赖并重建 Host 依赖目录，已准备好依赖时可加 `--skip-install --offline`。检查包括 Hub、独立中继、双中继切换、Host、手机连接代码、安装器和回滚。后端流程通过独立的 Codex 和 ACP 测试进程模拟模型交互，测试无须真实账号。发版前另用目标设备检查扫码、系统网络切换及安装升级。

在源码根目录执行以下命令。源码检查器仅导出列入清单的文件，排除安装包、运行数据、旧文档截图、构建缓存、测试身份和 Git 历史。扫描使用规则匹配，不能保证检测出所有敏感内容，公开前要人工检查增补的源文件与依赖许可。

```powershell
python -m pip install -r apps/hub/requirements.txt
python -B scripts/verify.py
python -B scripts/check-clean.py --export "$HOME/EVA-Remote-source.zip"
```

在新机器验收导出包时，先安装 `apps/hub/requirements.txt`，再运行 `python -B scripts/verify.py`。应看到三端验证通过。以此目录作为公开仓库的初始内容，保留许可证。不要把原来的私有仓库改成公开，也不要导入其提交历史。
