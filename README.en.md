<div align="center">

<img src="docs/oneforall.png" width="188" alt="OneForAll mascot, a pixel hamster holding a floppy disk and sitting on the letters OFA">

# OneForAll

**For brilliant coders who keep getting banned. This time, you get to keep what’s yours!**

[![GitHub stars](https://img.shields.io/github/stars/CharlesHuan/OneForAll?style=flat-square&logo=github&color=7044D8)](https://github.com/CharlesHuan/OneForAll/stargazers)
[![Latest release](https://img.shields.io/github/v/release/CharlesHuan/OneForAll?style=flat-square&color=377EE3)](https://github.com/CharlesHuan/OneForAll/releases/latest)
[![Release asset downloads](https://img.shields.io/github/downloads/CharlesHuan/OneForAll/total?style=flat-square&color=26876B)](https://github.com/CharlesHuan/OneForAll/releases)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)

<sub>[简体中文](README.md) · **English**</sub>

<a href="#quick-start"><img src="https://img.shields.io/badge/Quick%20start-6638C5?style=for-the-badge" height="32" alt="Quick start"></a> <a href="https://github.com/CharlesHuan/OneForAll/releases/latest"><img src="https://img.shields.io/badge/Downloads-246BD6?style=for-the-badge" height="32" alt="Downloads"></a> <a href="https://github.com/CharlesHuan/OneForAll/issues"><img src="https://img.shields.io/badge/Report%20an%20issue-292638?style=for-the-badge" height="32" alt="Report an issue"></a>

<br />

<a href="docs/chats.png"><img src="docs/chats.png" width="1000" alt="The OneForAll web console showing conversations from three computers and the full discussion about keyboard search"></a>

<sub>Three computers, five projects, twelve conversations. Find a thread and copy its handoff prompt. Live web console with sample data.</sub>

</div>

## What OneForAll does

Last night you and Codex figured out how keyboard search should work. Today you’re on a different computer. All you remember is that pressing Esc was supposed to take you back to where you were reading.

**OneForAll** saves the AI conversations you choose on your own server. Search for “reading position” to find the discussion above. Copy the handoff prompt to pick it up with another agent. Even if you lose access to the original account, the messages you uploaded are still there to read in your own web console.

- **Archive conversations.** Upload local sessions from Codex, Claude Code, Antigravity and other supported tools on Windows. Find them by device, project or keyword.
- **Pick up where you left off.** Give another agent the context through MCP. From Android, connect to an online PC to open a workspace, continue a chat or respond to an approval request.
- **Choose who gets access.** Grant each device separate permissions for conversations, remote control, the encrypted credential vault and an optional Basic Memory knowledge base.

> **Check that you can open the messages.** An index entry or a summary can’t reconstruct the full conversation. Save any missing attachments, provider-only content and workspace files separately. [Back up the configuration and data volumes](docs/DEPLOY.md#full-upgrade) regularly.

<a id="quick-start"></a>
## Quick start

Use a Linux server or NAS that can run Docker Compose. The installer needs Git, Bash and Python 3.10+. Run these commands on the server to install the default branch.

```bash
git clone https://github.com/CharlesHuan/OneForAll.git
cd OneForAll
sudo bash scripts/install.sh
```

When you clone from the official GitHub or Gitee repository, the installer selects the matching feed and verification key. You can also download and verify `EVA-Install.sh` from the [release page](https://github.com/CharlesHuan/OneForAll/releases/latest) for your chosen version and run `bash EVA-Install.sh` outside the source directory.

<a id="client-check"></a>

1. **Set up the Hub.** Choose the server addresses, allowed networks and relay. Set separate passwords for the web administrator and the mobile remote account, each at least 12 characters long. You can skip the knowledge base.
2. **Get the clients.** Open the HTTPS console URL printed by the installer and check the certificate fingerprint. In **Device network → Client downloads**, wait for the Windows x64 and Android ARM64 packages to pass verification.
3. **Connect your PC.** Run `EVA-Hub-Connect.exe`, enter the Hub host, verify its fingerprint and choose an agent. Approve the device in the console and grant read and write access to shared chats.
4. **Verify your first archive.** In **Local chats → Upload**, pick a conversation you recognize and upload the full text. Search for a phrase in **Shared chats** on the web and check the last message against the original.

[Deployment guide](docs/DEPLOY.md#linux-setup) · [Multiple addresses and ZeroTier](docs/DEPLOY.md#multi-ip) · [Pair a relay with an existing Hub](docs/DEPLOY.md#paired-node) · [Relay-only setup](docs/DEPLOY.md#standalone) · Detailed guides are in Chinese.

## See it in action

### Continue a conversation on another computer

Select a thread in **Shared chats**, click **Copy handoff prompt** and paste it into an agent on another authorized computer. If you remember only the topic, try a question like this.

> Find the conversation about keyboard search in the documentation project. Where should focus go when I press Esc? Quote the decision we made before changing any code.

The agent can use `context_get` to find summaries and recent messages, then `chat_get` to check the original wording. To edit the project, the new computer also needs access to the code. [How handoff works](docs/DEPLOY.md#context-get)

### Step away from your PC and continue on Android

Grant the PC remote control permission in the Hub. Enable remote access from the Windows tray and wait for the PC to come online. In **Servers and routes** on Android, enter the **relay address** from the installer. Sign in with your remote account and choose the PC and workspace.

<p align="center">
  <a href="docs/windows.png"><img src="docs/windows.png" width="68%" alt="The Windows client with agent setup and chat upload tabs"></a>
  <a href="docs/android.png"><img src="docs/android.png" width="28%" alt="The pixel hamster, server routes and optional ZeroTier settings on the Android setup screen"></a>
</p>

<p align="center"><sub>Windows client 2.5.10 in offline preview mode (left) and the Android setup screen in a browser preview (right).<br />The web console and both apps come in dark and light. They follow the system unless you choose one.</sub></p>

### Give each device only the permissions it needs

A workstation can upload chats and accept remote connections. A second computer used for research might need only read access to chats. Vault search, live credential access and writes are separate permissions. Pause or revoke a device from the same page.

<p align="center"><a href="docs/hub.png"><img src="docs/hub.png" width="840" alt="Device permissions in the web console for memory, shared chats, credentials and remote control"></a></p>
<p align="center"><sub>The running Hub console with sample devices, connection states and usage counts.</sub></p>

## Frequently asked questions

<details>
<summary><strong>The installer found both LAN and ZeroTier addresses. Which should I use?</strong></summary>

If those are the only addresses listed and you want both, press Enter. Check the allowed client networks. The web console defaults to HTTPS on port 18096 and MCP to HTTPS on port 18095. The Android sign-in screen uses the relay address. Use private HTTP relay mode only on an isolated test network or an encrypted private network. [Network setup](docs/DEPLOY.md#multi-ip)

</details>

<details>
<summary><strong>Why are the packages missing, or why am I being asked for a public key?</strong></summary>

Download and verify [updates.json](https://github.com/CharlesHuan/OneForAll/releases/latest/download/updates.json) from the [release page](https://github.com/CharlesHuan/OneForAll/releases/latest). In **Client downloads**, choose **Refresh from Git → Import updates.json → Save and refresh**. An external `config/settings/updates.json` takes precedence. If downloads fail, [test access from the container](docs/DEPLOY.md#container-check). Previously verified packages remain available.

</details>

<details>
<summary><strong>Setup stopped halfway through. Where is my data?</strong></summary>

Fresh installs keep settings in `OneForAll/config/` by default. Chats, device records and encrypted credentials live in a Docker volume or the data directory you selected. Keep both locations intact. Rerun the original command as the same user in the same directory and choose to resume. Use `bash scripts/install.sh --dry-run` for a preflight check. [Configuration locations](docs/DEPLOY.md#config-location) · [Build downloads](docs/DEPLOY.md#build-downloads)

</details>

<details>
<summary><strong>How do I update the Hub, Windows and Android?</strong></summary>

- **Hub** installs the updater automatically on systemd-based Linux when you run the Git installer with `sudo` on Hub 2.7.1 or later. Open **System update**, check the repository and fingerprint, confirm trust and check for updates. Remote control and sync pause briefly during an upgrade.
- **Windows** users can choose **Check for updates**, review the components and update them together.
- **Android** users can confirm the download and installation from **Settings → Check for updates**. Both clients can fetch releases directly after setup, so a manual Hub refresh is optional.

To upgrade manually on the same branch of the same repository, [back up the configuration and volumes](docs/DEPLOY.md#full-upgrade), then run these commands from the original checkout. The installer defaults to the checkout’s `config/` directory. If your existing settings are in `~/.eva-remote/` or another location, append `--home /absolute/path/to/settings` to the upgrade command.

```bash
git pull --ff-only
sudo bash scripts/install.sh upgrade
```

When moving between repositories, check the source and trust settings first. Importing a client `updates.json` leaves the updater’s pinned source repository intact. [Hub updates and rollback](docs/DEPLOY.md#hub-updater)

</details>

## Development and documentation

| Topic | Start here |
| --- | --- |
| Web console, unified MCP endpoint and relay | [Hub](apps/hub) · [Relay](apps/relay) · [Docker Compose](deploy) |
| PC permissions, workspaces and file transfers | [Windows client](tools/windows_client) · [Host](apps/host/README.md#local-policy) |
| Android builds and connectivity | [Android](apps/android) · [Shared packages](packages) · [Build guide](docs/DEPLOY.md#android-build) |
| Custom feeds, signing and release checks | [GitHub / Gitee / Gitea](docs/DEPLOY.md#publish-clients) · [Source export](docs/DEPLOY.md#export) |

On a Windows build machine with Git, Python 3.11+, Node.js 24, pnpm 9.15.4 and npm, run the following from the repository root.

```powershell
python -m pip install -r apps/hub/requirements.txt
python -B scripts/verify.py
```

The first run installs locked dependencies and rebuilds the Host dependency directory. With dependencies in place, add `--skip-install --offline`. When [reporting an issue](https://github.com/CharlesHuan/OneForAll/issues), include the platform, version, steps to reproduce and screenshots with sensitive information removed.

## License and acknowledgments

Mobile line reviews and inbox logic use [DSH Remote](https://github.com/liguobao/ds-harness-remote/tree/6824dfd150424836baed18084ff431b996478987/packages/app-core). Matching session edits to Git paths adapts [Happier’s repository reconciliation](https://github.com/happier-dev/happier/blob/aff2074abfd0087ed3a3da953ccee0d265a194fc/packages/protocol/src/sessionChanges/reconcileWithScmSnapshot.ts) under its [MIT license](licenses/Happier.txt).

OneForAll retains the [MIT license](LICENSE) from [DSH Remote](https://github.com/liguobao/ds-harness-remote), the [Host attribution](apps/host/LICENSE-remote), and the DS-Bot [license](packages/app-core/src/vendor/ds-bot/LICENSE) and [notice](packages/app-core/src/vendor/ds-bot/NOTICE). Third-party components have their own terms. See the [ZeroTier plugin notes](apps/android/plugins/eva-zerotier/README.md) and [third-party licenses](licenses/).

Most line icons come from [Pixelarticons](https://github.com/halfmage/pixelarticons) ([MIT](licenses/Pixelarticons.txt)). Titles use the [Ark Pixel Font](https://github.com/TakWolf/ark-pixel-font) ([OFL 1.1](licenses/Ark-Pixel-Font.txt)).
