"""The Windows join script writes into a file that belongs to Codex and its user."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "eva_hub/client_kit/join.ps1"
POWERSHELL = shutil.which("powershell") or shutil.which("pwsh")
# Only this function is loaded. The script itself would enroll the computer.
RUN = """param([string]$Script, [string]$Cases, [string]$Results)
$ErrorActionPreference = 'Stop'
$tree = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)
$code = $tree.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -eq 'Merge-CodexConfig' }, $true)
. ([ScriptBlock]::Create($code.Extent.Text))
$table = "[mcp_servers.eva-hub]`n" + 'command = "new"'
$texts = Get-Content -LiteralPath $Cases -Raw -Encoding UTF8 | ConvertFrom-Json
$done = foreach ($text in $texts) {
    $once = Merge-CodexConfig -Content $text -Table $table
    $once
    Merge-CodexConfig -Content $once -Table $table
}
[IO.File]::WriteAllText($Results, (ConvertTo-Json -InputObject @($done)))
"""
OWN = '# BEGIN EVA-HUB-MCP\n[mcp_servers.eva-hub]\ncommand = "new"\n# END EVA-HUB-MCP\n'
OLD = '# BEGIN EVA-HUB-MCP\n[mcp_servers.eva-hub]\n# old\ncommand = "old"\nargs = []\n\n'
# Codex adds an approval, a server and a feature in front of the comment at the end.
ADDED = """[mcp_servers.eva-hub.tools.vault_get]
approval_mode = "approve"

# 我的
[mcp_servers.github]
command = "npx"

[features]
undo = true
"""


@unittest.skipUnless(POWERSHELL, "requires PowerShell")
class JoinScriptTests(unittest.TestCase):
    def test_codex_settings_of_the_user_survive_another_setup(self):
        cases = {
            "": OWN,
            'model = "a"\r\n': 'model = "a"\n\n' + OWN,
            'model = "a"\n\n' + OLD + ADDED + "# END EVA-HUB-MCP\n": 'model = "a"\n\n' + OWN + "\n" + ADDED,
            # Without the markers the table must not be defined twice. Codex refuses such a file.
            '[mcp_servers."eva-hub"]\ncommand = "old"\n\n[features]\nundo = true': OWN + "\n[features]\nundo = true\n",
        }
        with tempfile.TemporaryDirectory() as temp:
            run, texts, results = (Path(temp) / name for name in ("run.ps1", "cases.json", "results.json"))
            run.write_text(RUN, encoding="ascii")
            texts.write_text(json.dumps(list(cases)), encoding="ascii")
            subprocess.run([POWERSHELL, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", run,
                            SCRIPT, texts, results], check=True, capture_output=True, timeout=60)
            done = json.loads(results.read_text(encoding="utf-8"))
        # Every second result is the setup after the setup.
        self.assertEqual(done, [text for text in cases.values() for _ in range(2)])


if __name__ == "__main__":
    unittest.main()
