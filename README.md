<div align="center">

<img src="docs/oneforall.png" width="188" alt="OneForAll 像素仓鼠，抱着软盘坐在 OFA 字母上">

# OneForAll

**适合封号斗罗体质的天才程序员，这一次，你可以留下属于你的一切！**

[![GitHub 星标](https://img.shields.io/github/stars/CharlesHuan/OneForAll?style=flat-square&logo=github&color=7044D8)](https://github.com/CharlesHuan/OneForAll/stargazers)
[![最新版本](https://img.shields.io/github/v/release/CharlesHuan/OneForAll?style=flat-square&color=377EE3)](https://github.com/CharlesHuan/OneForAll/releases/latest)
[![附件下载次数](https://img.shields.io/github/downloads/CharlesHuan/OneForAll/total?style=flat-square&color=26876B)](https://github.com/CharlesHuan/OneForAll/releases)
[![MIT 许可](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

<sub>**简体中文** · [English](README.en.md)</sub>

<a href="#quick-start"><img src="https://img.shields.io/badge/%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B-6638C5?style=for-the-badge" height="32" alt="快速开始"></a> <a href="https://github.com/CharlesHuan/OneForAll/releases/latest"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD%E5%AE%89%E8%A3%85%E5%8C%85-246BD6?style=for-the-badge" height="32" alt="下载安装包"></a> <a href="https://github.com/CharlesHuan/OneForAll/issues"><img src="https://img.shields.io/badge/%E5%8F%8D%E9%A6%88%E9%97%AE%E9%A2%98-292638?style=for-the-badge" height="32" alt="反馈问题"></a>

<br />

<a href="docs/chats.png"><img src="docs/chats.png" width="1000" alt="OneForAll 网页后台的共享对话，按设备和项目浏览，在右侧阅读《给文档站加上快捷搜索》的完整讨论"></a>

<sub>三台电脑，五个项目，十二条对话。选中一条，读原文，复制接手指令。图为网页后台实际界面，使用演示数据。</sub>

</div>

## OneForAll 能做什么

昨晚你和 Codex 商量好了搜索框怎么改。今天换了台电脑，只记得当时聊过“按 Esc 回到原来的位置”。

用 **OneForAll** 把选中的 AI 对话存到自己的服务器。搜“阅读位置”，就能翻到上图里的讨论。想换个 Agent 继续做，复制接手指令就行。即使原平台账号无法登录，已经上传的正文仍能从自己的网页后台里打开。

- **存对话**　从 Windows 上传 Codex、Claude Code、Antigravity 等工具的本地记录，按设备、项目或关键词找回。
- **接着做**　让另一台电脑上的 Agent 通过 MCP 读取进度。手机也能连回在线电脑，继续对话、查看工作区和处理审批。
- **管权限**　按设备分别授权对话、远控、加密凭据库和可选的 Basic Memory 知识库。

> **存档成功的标志是能打开正文。** 只有标题或摘要的记录无法还原全文。未上传的附件、只在原平台上的内容和工作区文件需要另行保存。请定期[备份配置和数据卷](docs/DEPLOY.md#full-upgrade)。

<a id="quick-start"></a>
## 快速开始

准备一台能运行 Docker Compose 的 Linux 服务器或 NAS。安装向导需要 Git、Bash 和 Python 3.10+。在服务器终端运行以下命令，无需指定分支。

```bash
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

从官方 GitHub 或 Gitee 仓库克隆时，安装器会自动选择对应平台的发布源和验签公钥。也可以在[正式发布页](https://github.com/CharlesHuan/OneForAll/releases/latest)下载并核对该版本的 `EVA-Install.sh`，在源码目录外运行 `bash EVA-Install.sh`。

<a id="client-check"></a>

1. **部署 Hub。** 在向导里选服务器地址、允许访问的网段和中继。为网页管理和手机远控设置不同的密码，各至少 12 位。暂时用不到知识库可以跳过。
2. **下载客户端。** 打开终端显示的 HTTPS 管理地址，核对证书指纹。进入「设备网络 → 客户端下载」，等 Windows x64 和 Android ARM64 安装包通过校验。
3. **接入电脑。** 运行 `EVA-Hub-Connect.exe`，填主机地址，核对指纹，选择要接入的 Agent。在后台批准设备，勾选共享对话读写权限。
4. **验证第一条存档。** 在「本地对话 · 上传」选一条容易辨认的对话，上传正文。在网页「共享对话」里搜一句原话，打开「对话正文」核对最后一条消息。

[完整部署指南](docs/DEPLOY.md#linux-setup) · [多地址与 ZeroTier](docs/DEPLOY.md#multi-ip) · [给已有 Hub 增加中继节点](docs/DEPLOY.md#paired-node) · [只装轻量中继](docs/DEPLOY.md#standalone)

## 实际用法

### 换台电脑，接着上次的对话

在「共享对话」选中要继续的记录，点 **复制接手指令**，粘贴到另一台已授权电脑的 Agent。只记得主题时，也可以这样问。

> 在「文档中心」找一下我们上次讨论快捷搜索的对话。按 Esc 以后焦点应该回到哪里？先引用当时的决定，暂时不要改代码。

Agent 可以用 `context_get` 找到相关摘要和最近消息，再用 `chat_get` 核对原文。要修改项目，还需要让新电脑能访问对应的代码。[了解跨设备接手](docs/DEPLOY.md#context-get)

### 离开电脑，用手机继续

在 Hub 为电脑允许远程控制，从 Windows 托盘启用远控，确认电脑在线。在手机或平板打开「服务器与线路」，填写向导给出的**中继地址**，用远控账号登录，选择电脑和工作区。

<p align="center">
  <a href="docs/windows.png"><img src="docs/windows.png" width="68%" alt="Windows 客户端的 Agent 接入、对话上传与远控入口"></a>
  <a href="docs/android.png"><img src="docs/android.png" width="28%" alt="Android 首次配置页上的像素仓鼠、服务器与线路和内置 ZeroTier 设置"></a>
</p>

<p align="center"><sub>左图为 Windows 客户端 2.5.10 的离线预览，右图为 Android 首次配置页的浏览器预览。<br />网页后台和两端都有深色、浅色两种外观，默认跟随系统，也可以手动切换。</sub></p>

### 让每台设备只拿到需要的权限

例如，给工作站开放对话上传和远控，给只用来查资料的电脑开放对话读取。密码库的目录检索、实时读取、写入更新可以单独授权。设备停用后，可在同一页暂停或撤销访问。

<p align="center"><a href="docs/hub.png"><img src="docs/hub.png" width="840" alt="网页后台的设备网络页，分别管理记忆、共享对话、密码库和远程控制权限"></a></p>
<p align="center"><sub>设备网络页实拍。设备、在线状态与调用次数均为演示数据。</sub></p>

## 常见问题

<details>
<summary><strong>安装时检测到局域网和 ZeroTier 两个 IP，选哪个？</strong></summary>

如果列表里只有这两个需要的地址，直接回车即可同时启用。核对允许的来源网段。管理后台默认使用 HTTPS 18096，MCP 使用 HTTPS 18095。手机登录要用中继地址。私网 HTTP 中继仅适用于隔离测试网或已加密的专网。[多地址配置](docs/DEPLOY.md#multi-ip)

</details>

<details>
<summary><strong>后台没有安装包，或者要求输入公钥，怎么办？</strong></summary>

从[正式发布页](https://github.com/CharlesHuan/OneForAll/releases/latest)下载并核对 [updates.json](https://github.com/CharlesHuan/OneForAll/releases/latest/download/updates.json)，在「客户端下载」中选择「从 Git 刷新 → 导入 updates.json → 保存并刷新」。外部 `config/settings/updates.json` 优先于后台设置。下载失败时先[检查容器网络](docs/DEPLOY.md#container-check)，已经校验的缓存仍可使用。

</details>

<details>
<summary><strong>安装中断了，数据和配置在哪里？</strong></summary>

新安装的配置默认在 `OneForAll/config/`。对话、设备记录和加密凭据等保存在 Docker 持久卷或指定的数据目录。保留两处数据，用原用户在原目录重跑安装命令，按提示继续初始化。可先运行 `bash scripts/install.sh --dry-run`。[配置位置](docs/DEPLOY.md#config-location) · [构建下载设置](docs/DEPLOY.md#build-downloads)

</details>

<details>
<summary><strong>后台、电脑和手机分别怎么更新？</strong></summary>

- **后台**　在使用 systemd 的 Linux 上，用 `sudo` 从 Git 安装 Hub 2.7.1 及以上版本会自动安装更新器。在「系统更新」核对仓库和指纹，确认信任后再检查更新。升级期间远控和同步会短暂中断。
- **Windows**　点「检查更新」，核对组件后点「一键更新」。
- **Android**　在「设置 → 检查更新」确认下载并安装。两端可直接访问发布仓库，首次下载后无需每次在后台刷新。

同一仓库、同一分支手动升级时，先[备份配置和数据卷](docs/DEPLOY.md#full-upgrade)，再在原目录执行下列命令。安装器默认只使用源码目录下的 `config/`。旧配置在 `~/.eva-remote/` 或其他目录时，给升级命令加上 `--home 原配置目录的绝对路径`。

```bash
git pull --ff-only
sudo bash scripts/install.sh upgrade
```

跨仓库迁移前请核对源码地址与信任配置。导入客户端的 `updates.json` 不会更改更新器固定的源码仓库。[服务端升级与回滚](docs/DEPLOY.md#hub-updater)

</details>

## 开发与文档

| 想了解什么 | 从这里开始 |
| --- | --- |
| 管理后台、统一 MCP 与中继 | [Hub](apps/hub) · [Relay](apps/relay) · [Docker Compose](deploy) |
| 电脑端权限、工作区与文件传输 | [Windows 客户端](tools/windows_client) · [Host](apps/host/README.md#local-policy) |
| 手机端构建与连接 | [Android](apps/android) · [共享模块](packages) · [构建指南](docs/DEPLOY.md#android-build) |
| 自建发布源、签名与发布前检查 | [GitHub / Gitee / Gitea](docs/DEPLOY.md#publish-clients) · [源码导出](docs/DEPLOY.md#export) |

在 Windows 构建机准备 Git、Python 3.11+、Node.js 24、pnpm 9.15.4 和 npm，从仓库根目录运行测试。

```powershell
python -m pip install -r apps/hub/requirements.txt
python -B scripts/verify.py
```

首次运行会安装锁定的依赖并重建 Host 依赖目录。已准备好依赖时可加 `--skip-install --offline`。提交 [Issue](https://github.com/CharlesHuan/OneForAll/issues) 时请附平台、版本、复现步骤和脱敏截图。

## 许可与致谢

手机端的行级审查和任务收件箱复用了 [DSH Remote](https://github.com/liguobao/ds-harness-remote/tree/6824dfd150424836baed18084ff431b996478987/packages/app-core) 的实现。会话编辑记录与 Git 文件的路径匹配改编自 [Happier](https://github.com/happier-dev/happier/blob/aff2074abfd0087ed3a3da953ccee0d265a194fc/packages/protocol/src/sessionChanges/reconcileWithScmSnapshot.ts)，保留其 [MIT 许可](licenses/Happier.txt)。

OneForAll 沿用 [DSH Remote](https://github.com/liguobao/ds-harness-remote) 的 [MIT 许可](LICENSE)。保留 [Host 上游声明](apps/host/LICENSE-remote)、[DS-Bot 许可](packages/app-core/src/vendor/ds-bot/LICENSE) 和 [NOTICE](packages/app-core/src/vendor/ds-bot/NOTICE)。第三方组件遵循各自许可，详见 [ZeroTier 插件说明](apps/android/plugins/eva-zerotier/README.md) 和 [第三方许可](licenses/)。

界面里的线条图标大多来自 [Pixelarticons](https://github.com/halfmage/pixelarticons)（[MIT 许可](licenses/Pixelarticons.txt)），标题字体是[方舟像素字体](https://github.com/TakWolf/ark-pixel-font)（[OFL 1.1](licenses/Ark-Pixel-Font.txt)）。
