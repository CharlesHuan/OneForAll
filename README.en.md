<div align="center">

<img src="docs/oneforall.png" width="160" alt="OneForAll mascot, a pixel hamster holding a floppy disk and sitting on the letters OFA">

# OneForAll

**For brilliant coders who keep getting banned. This time, you get to keep what’s yours!**

[![GitHub stars](https://img.shields.io/github/stars/CharlesHuan/OneForAll?style=flat-square&logo=github&color=7044D8)](https://github.com/CharlesHuan/OneForAll)
[![Latest release](https://img.shields.io/github/v/release/CharlesHuan/OneForAll?style=flat-square&color=377EE3)](https://github.com/CharlesHuan/OneForAll/releases/latest)
[![Release asset downloads](https://img.shields.io/github/downloads/CharlesHuan/OneForAll/total?style=flat-square&color=26876B)](https://github.com/CharlesHuan/OneForAll/releases)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

<sub>[简体中文](README.md) · **English**</sub>

[Quick start](#quick-start) · [Downloads](https://github.com/CharlesHuan/OneForAll/releases/latest) · [Deployment guide](docs/DEPLOY.md) · [Report an issue](https://github.com/CharlesHuan/OneForAll/issues)

<a href="docs/chats.png"><img src="docs/chats.png" width="1000" alt="The OneForAll web console showing conversations from three computers and the full discussion about keyboard search"></a>

<sub>Shared chats in the web console, with sample data.</sub>

</div>

Save the AI conversations you choose on your own server. Pick them up on another computer, with another agent or from your phone. Even if you lose access to the original account, you can still read the messages you uploaded.

- **Archive conversations.** Upload local sessions from Codex, Claude Code, Antigravity and other tools on Windows. Find them by device, project or keyword.
- **Pick up where you left off.** Copy a handoff prompt, and an agent on another computer reads the context through MCP. From Android, connect to an online PC to continue a chat, open a workspace or answer an approval request.
- **Choose who gets access.** Grant each device separate permissions for conversations, remote control, the encrypted vault and an optional knowledge base.

<a id="quick-start"></a>
## Quick start

Use a Linux server or NAS that can run Docker Compose and has Git, Bash and Python 3.10+. Run these commands in a terminal:

```bash
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

The installer, the web console and the Windows client are in Chinese. The steps below include the Chinese labels.

1. **Set up the Hub.** Choose the full server (完整主服务器) and confirm the server addresses, the allowed networks, the relay and the optional knowledge base. Then set the console password and the phone account. The two passwords must differ and have at least 12 characters each.
2. **Get the apps.** Open the console address shown in the terminal, check the certificate fingerprint and sign in. Under **设备网络 → 客户端下载** (Devices → Client downloads), get the packages for Windows x64 and Android ARM64.
3. **Connect your PC.** Run `EVA-Hub-Connect.exe`, enter the Hub host and check the fingerprint. Click **一键配置并申请** (Configure and request access) for the agent you use. Back in the console, open **设备网络**, check the device, select its permissions and click **批准接入** (Approve). To control the PC from your phone, also select **远程控制授权** (Remote control), then click **安装并启用远控** (Install and enable) on the PC’s **手机远控** tab.
4. **Connect your phone.** Sign in to the console in the phone’s browser, install the APK, open **远程管理** (Remote management) and tap **导出手机线路** (Export mobile routes). In the app, open **Servers and routes**, tap **Import routes**, check the addresses and save. Then sign in with the phone account. Check the PC’s fingerprint on the first connection. Later route changes sync when the phone connects.

> Importing the route file needs a phone app newer than 0.6.9-clean.15. On older versions, open **Servers and routes** and enter the address that the terminal shows as “Android Remote 主地址”.

After you upload a conversation, open its full text under **共享对话** (Shared chats) in the console. A title or a summary alone can’t restore the conversation. [Back up](docs/DEPLOY.md#full-upgrade) the server regularly.

## Screenshots

<p align="center">
  <a href="docs/hub.png"><img src="docs/hub.png" width="39%" alt="Device permissions in the web console for memory, shared chats, credentials and remote control"></a>
  <a href="docs/windows.png"><img src="docs/windows.png" width="41%" alt="The Windows client with agent setup and chat upload tabs"></a>
  <a href="docs/android.png"><img src="docs/android.png" width="16%" alt="The pixel hamster, server routes and optional ZeroTier settings on the Android setup screen"></a>
</p>

<p align="center"><sub>The web console, the Windows client and the Android setup screen, with sample data or in preview mode. All three come in dark and light.</sub></p>

## Documentation

The deployment guide is in Chinese.

| Topic | Start here |
| --- | --- |
| Server setup, LAN and ZeroTier together | [Installation](docs/DEPLOY.md#linux-setup) · [Multiple addresses](docs/DEPLOY.md#multi-ip) · [Configuration folder](docs/DEPLOY.md#config-location) |
| More relay nodes and phone routes | [Pair a node](docs/DEPLOY.md#paired-node) · [Phone routes](docs/DEPLOY.md#mobile-options) · [Relay only](docs/DEPLOY.md#standalone) |
| Continue on another computer or agent | [Handoff](docs/DEPLOY.md#context-get) |
| Updates, backup and recovery | [Update the Hub](docs/DEPLOY.md#hub-updater) · [Update the apps](docs/DEPLOY.md#git-ota) · [Back up and migrate](docs/DEPLOY.md#full-upgrade) |
| No packages in the console, or it asks for a public key | [Release source](docs/DEPLOY.md#git-ota) · [Test the container network](docs/DEPLOY.md#container-check) |
| Build, test and publish from source | [Build Android](docs/DEPLOY.md#android-build) · [Run the tests](docs/DEPLOY.md#export) · [Your own release source](docs/DEPLOY.md#publish-clients) |
| Components | [Hub](apps/hub) · [Relay](apps/relay) · [Host](apps/host/README.md) · [Windows client](tools/windows_client) · [Android](apps/android) · [Shared packages](packages) · [Compose](deploy) |

When you [report an issue](https://github.com/CharlesHuan/OneForAll/issues), include the platform, version, steps to reproduce and screenshots without private data.

## License and acknowledgments

OneForAll keeps the [MIT license](LICENSE) of [DSH Remote](https://github.com/liguobao/ds-harness-remote). Line reviews and the task inbox in the phone app reuse [its code](https://github.com/liguobao/ds-harness-remote/tree/6824dfd150424836baed18084ff431b996478987/packages/app-core). Matching session edits to Git paths is adapted from [Happier](https://github.com/happier-dev/happier/blob/aff2074abfd0087ed3a3da953ccee0d265a194fc/packages/protocol/src/sessionChanges/reconcileWithScmSnapshot.ts) ([MIT](licenses/Happier.txt)). Most line icons come from [Pixelarticons](https://github.com/halfmage/pixelarticons) ([MIT](licenses/Pixelarticons.txt)), and titles use the [Ark Pixel Font](https://github.com/TakWolf/ark-pixel-font) ([OFL 1.1](licenses/Ark-Pixel-Font.txt)).

Further notices: [Host attribution](apps/host/LICENSE-remote), DS-Bot [license](packages/app-core/src/vendor/ds-bot/LICENSE) and [notice](packages/app-core/src/vendor/ds-bot/NOTICE), [ZeroTier plugin](apps/android/plugins/eva-zerotier/README.md) and [third-party licenses](licenses/).
