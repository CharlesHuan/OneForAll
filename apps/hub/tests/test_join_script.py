"""The Windows join script writes into a file that belongs to Codex and its user."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "eva_hub/client_kit/join.ps1"
POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")
# Only these functions are loaded. The script itself would enroll the computer.
RUN = r"""param([string]$Script, [string]$Homes)
$ErrorActionPreference = 'Stop'
$tree = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)
foreach ($name in 'Write-Utf8NoBom', 'Backup-IfExists', 'Merge-CodexConfig', 'Install-CodexMcp') {
    $code = $tree.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $n.Name -eq $name }, $true)
    . ([ScriptBlock]::Create($code.Extent.Text))
}
$bridgePath = 'C:\Users\$1\bridge.ps1'
foreach ($folder in Get-ChildItem -LiteralPath $Homes) {
    Set-Variable HOME $folder.FullName -Force
    try { $null = Install-CodexMcp }
    catch { [IO.File]::WriteAllText((Join-Path $HOME 'error.txt'), $_.Exception.Message) }
}
"""
COMMAND = '"powershell.exe"'
ARGS = r'["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "C:\\Users\\$1\\bridge.ps1", "-Agent", "codex"]'
LAUNCH = f"command = {COMMAND}\nargs = {ARGS}\n"
OWN = f"# BEGIN EVA-HUB-MCP\n[mcp_servers.eva-hub]\n{LAUNCH}# END EVA-HUB-MCP\n"
# Only the two launch fields change. Everything else belongs to the user, also in this table, and
# Codex itself adds tables in front of the comment at the end.
SETTINGS = """model = "a"

# BEGIN EVA-HUB-MCP
%s # 我的
enabled = false
command = %s # path
disabled_tools = ["vault_get"]
args = %s
tool_timeout_sec = 30

[mcp_servers.eva-hub.tools.vault_get]
approval_mode = "approve"

# 我的
[mcp_servers.github]
command = "npx"
# END EVA-HUB-MCP

[features]
undo = true"""
# A text that looks like the table is not the table.
TEXT = '''developer_instructions = """
Write:
[mcp_servers.eva-hub]
command = "x"
"""
note = \'\'\'
[mcp_servers.eva-hub]\'\'\'
list = [
  "[mcp_servers.eva-hub]", # [mcp_servers.eva-hub]
]
'''


@unittest.skipUnless(POWERSHELL, "requires PowerShell")
class JoinScriptTests(unittest.TestCase):
    def install(self, files):
        """Sets up Codex in a home folder for each file: the file afterwards, its backups, whether it was refused."""
        with tempfile.TemporaryDirectory() as temp:
            run, homes = Path(temp, "run.ps1"), Path(temp, "homes")
            run.write_text(RUN, encoding="ascii")
            configs = [homes / str(index) / ".codex/config.toml" for index in range(len(files))]
            for config, content in zip(configs, files):
                config.parents[1].mkdir(parents=True)
                if content is not None:
                    config.parent.mkdir()
                    config.write_bytes(content)
            subprocess.run([POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", run,
                            SCRIPT, homes], check=True, capture_output=True, timeout=60)
            return [(config.read_bytes(), [path.read_bytes() for path in config.parent.glob("config.toml.bak-*")],
                     config.parent.with_name("error.txt").exists()) for config in configs]

    def test_only_the_launch_fields_of_the_codex_settings_change(self):
        cases = {
            'model = "a"\r\n': 'model = "a"\r\n\r\n' + OWN.replace("\n", "\r\n"),
            TEXT: TEXT + "\n" + OWN,
            # The web page of the Hub suggests a direct connection. Codex does not start with a command and a URL.
            '[mcp_servers.eva-hub]\nurl = "https://hub.example.invalid/mcp"\nhttp_headers = { A = "b" }\nenabled = false\n':
                f"[mcp_servers.eva-hub]\n{LAUNCH}enabled = false\n",
        }
        for header in "[mcp_servers.eva-hub]", "[ mcp_servers . 'eva-hub' ]", '["mcp_servers"."eva-hub"]':
            cases[SETTINGS % (header, r"'C:\old'", '[\n  "a]", # "b"\n]')] = SETTINGS % (header, COMMAND, ARGS)
            cases[f"{header}\nenabled = false\n"] = f"{header}\n{LAUNCH}enabled = false\n"
        before = [None, *(text.encode() for text in cases)]
        after = [text.encode() for text in (OWN, *cases.values())]
        backups = [[] if text is None else [text] for text in before]
        self.assertEqual(self.install(before), [(text, copy, False) for text, copy in zip(after, backups)])
        # Nothing is left to do for another setup.
        self.assertEqual(self.install(after), [(text, [], False) for text in after])

    def test_codex_settings_that_cannot_be_rewritten_safely_are_left_alone(self):
        files = [
            # Other ways to write the table.
            b'[mcp_servers]\neva-hub = { command = "old", enabled = false }\n',
            b'[mcp_servers]\neva-hub.command = "old"\n',
            b'mcp_servers = { github = { command = "npx" } }\n',
            b'[[mcp_servers.eva-hub]]\ncommand = "old"\n',
            b'[mcp_servers.eva-hub]\ncommand = "a"\n\n[mcp_servers."eva-hub"]\nenabled = false\n',
            # Codex cannot read these either.
            b'[mcp_servers.eva-hub]\ncommand = "old\nenabled = false\n',
            b'note = """\n[mcp_servers.eva-hub]\n',
            b"list = [\n[mcp_servers.eva-hub]\n",
            "# 你好\n".encode("gbk"),
        ]
        self.assertEqual(self.install(files), [(text, [], True) for text in files])


if __name__ == "__main__":
    unittest.main()
