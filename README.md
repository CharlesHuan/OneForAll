<div align="center">

<img src="docs/oneforall.png" width="160" alt="OneForAll 像素仓鼠，抱着软盘坐在 OFA 字母上">

# OneForAll

**适合封号斗罗体质的天才程序员，这一次，你可以留下属于你的一切！**

[![GitHub 星标](https://img.shields.io/github/stars/CharlesHuan/OneForAll?style=flat-square&logo=github&color=7044D8)](https://github.com/CharlesHuan/OneForAll)
[![最新版本](https://img.shields.io/github/v/release/CharlesHuan/OneForAll?style=flat-square&color=377EE3)](https://github.com/CharlesHuan/OneForAll/releases/latest)
[![附件下载次数](https://img.shields.io/github/downloads/CharlesHuan/OneForAll/total?style=flat-square&color=26876B)](https://github.com/CharlesHuan/OneForAll/releases)
[![MIT 许可](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

<sub>**简体中文** · [English](README.en.md)</sub>

[快速开始](#quick-start) · [下载安装包](https://github.com/CharlesHuan/OneForAll/releases/latest) · [部署指南](docs/DEPLOY.md) · [反馈问题](https://github.com/CharlesHuan/OneForAll/issues)

<a href="docs/chats.png"><img src="docs/chats.png" width="1000" alt="OneForAll 网页后台的共享对话，按设备和项目浏览，在右侧阅读《给文档站加上快捷搜索》的完整讨论"></a>

<sub>网页后台的共享对话，图中为演示数据。</sub>

</div>

把选中的 AI 对话存到自己的服务器，换台电脑、换个 Agent 或拿起手机都能接着做。即使原平台账号无法登录，已经上传的正文仍能打开。

- **存对话**　从 Windows 上传 Codex、Claude Code、Antigravity 等工具的本地记录，按设备、项目或关键词找回。
- **接着做**　复制接手指令，让另一台电脑上的 Agent 通过 MCP 读取进度。也能用手机连回在线电脑，继续对话、查看工作区和处理审批。
- **管权限**　按设备分别授权对话、远控、加密密码库和可选的知识库。

<a id="quick-start"></a>
## 快速开始

准备一台能运行 Docker Compose 的 Linux 服务器或 NAS，装好 Git、Bash 和 Python 3.10+，在终端运行：

```bash
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

1. **部署 Hub。** 在向导里选「完整主服务器」，按提示确认服务器地址、允许访问的网段、中继和可选的知识库。再设置管理口令和手机远控账号，两个密码不能相同，各至少 12 位。
2. **下载客户端。** 打开终端显示的管理后台地址，核对证书指纹后登录。在「设备网络 → 客户端下载」获取 Windows x64 和 Android ARM64 安装包。
3. **接入电脑。** 运行 `EVA-Hub-Connect.exe`，填主机地址并核对指纹，为要用的 Agent 点「一键配置并申请」。回到后台「设备网络」核对设备，勾选权限后点「批准接入」。要用手机远控，请一并勾选「远程控制授权」，再到电脑的「手机远控」点「安装并启用远控」。
4. **接入手机。** 用手机浏览器登录后台，安装 APK，并在「远程管理」点「导出手机线路」。打开应用，在「服务器与线路」点「导入线路文件」，核对地址并保存，再用手机远控账号登录。首次连接电脑时核对指纹。以后线路有增减，连接时会自动刷新。

> 导入线路文件需要 0.6.9-clean.15 之后的手机版本。旧版请在「服务器与线路」手动填写终端显示的 Android Remote 主地址。

上传对话后，请在网页的「共享对话」里打开「对话正文」核对。只有标题或摘要的记录无法还原全文。服务器上的数据请定期[备份](docs/DEPLOY.md#full-upgrade)。

## 界面

<p align="center">
  <a href="docs/hub.png"><img src="docs/hub.png" width="39%" alt="网页后台的设备网络页，分别管理记忆、共享对话、密码库和远程控制权限"></a>
  <a href="docs/windows.png"><img src="docs/windows.png" width="41%" alt="Windows 客户端的 Agent 接入、对话上传与远控入口"></a>
  <a href="docs/android.png"><img src="docs/android.png" width="16%" alt="Android 首次配置页上的像素仓鼠、服务器与线路和内置 ZeroTier 设置"></a>
</p>

<p align="center"><sub>网页后台、Windows 客户端和 Android 首次配置页，均为演示数据或离线预览。三端都有深色和浅色外观。</sub></p>

## 文档

| 想做什么 | 看这里 |
| --- | --- |
| 安装服务器，同时使用局域网和 ZeroTier | [安装步骤](docs/DEPLOY.md#linux-setup) · [多个地址](docs/DEPLOY.md#multi-ip) · [配置目录](docs/DEPLOY.md#config-location) |
| 增加中继节点，管理手机线路 | [配对节点](docs/DEPLOY.md#paired-node) · [手机多线路](docs/DEPLOY.md#mobile-options) · [只装轻量中继](docs/DEPLOY.md#standalone) |
| 换电脑或换 Agent 接手 | [跨设备接手](docs/DEPLOY.md#context-get) |
| 更新、备份和恢复 | [更新 Hub](docs/DEPLOY.md#hub-updater) · [更新客户端](docs/DEPLOY.md#git-ota) · [备份与迁移](docs/DEPLOY.md#full-upgrade) |
| 后台没有安装包，或要求填写公钥 | [配置发布源](docs/DEPLOY.md#git-ota) · [检查容器网络](docs/DEPLOY.md#container-check) |
| 从源码构建、测试和发布 | [构建 Android](docs/DEPLOY.md#android-build) · [运行测试](docs/DEPLOY.md#export) · [自建发布源](docs/DEPLOY.md#publish-clients) |
| 了解各个组件 | [Hub](apps/hub) · [Relay](apps/relay) · [Host](apps/host/README.md) · [Windows 客户端](tools/windows_client) · [Android](apps/android) · [共享模块](packages) · [Compose](deploy) |

提交 [Issue](https://github.com/CharlesHuan/OneForAll/issues) 时，请附平台、版本、复现步骤和脱敏截图。

## 许可与致谢

OneForAll 沿用 [DSH Remote](https://github.com/liguobao/ds-harness-remote) 的 [MIT 许可](LICENSE)，手机端的行级审查和任务收件箱复用了[它的实现](https://github.com/liguobao/ds-harness-remote/tree/6824dfd150424836baed18084ff431b996478987/packages/app-core)。会话编辑记录与 Git 文件的路径匹配改编自 [Happier](https://github.com/happier-dev/happier/blob/aff2074abfd0087ed3a3da953ccee0d265a194fc/packages/protocol/src/sessionChanges/reconcileWithScmSnapshot.ts)（[MIT](licenses/Happier.txt)）。线条图标大多来自 [Pixelarticons](https://github.com/halfmage/pixelarticons)（[MIT](licenses/Pixelarticons.txt)），标题字体是[方舟像素字体](https://github.com/TakWolf/ark-pixel-font)（[OFL 1.1](licenses/Ark-Pixel-Font.txt)）。

其余声明见 [Host 上游声明](apps/host/LICENSE-remote)、DS-Bot 的[许可](packages/app-core/src/vendor/ds-bot/LICENSE)和 [NOTICE](packages/app-core/src/vendor/ds-bot/NOTICE)、[ZeroTier 插件说明](apps/android/plugins/eva-zerotier/README.md)以及[第三方许可](licenses/)。
