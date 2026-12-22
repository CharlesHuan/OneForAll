import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

// Windows file scanners may briefly hold an existing destination open.
// Keep the original in place and retry only the atomic replacement.
export async function replaceFile(temp: string, destination: string) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(temp, destination); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 6 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) {
        throw error;
      }
      await sleep(15 * (2 ** attempt));
    }
  }
}

// Node's POSIX mode is ignored by Windows. Create an empty file with a protected
// DACL in one NTFS operation, before writing any sensitive data. Only the path
// reaches PowerShell. A failure to set permissions must prevent publication.
const createPrivateFile = `
$ErrorActionPreference = 'Stop'
$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.Security.AccessControl.FileSecurity]::new()
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'Allow'))
$stream = [IO.FileStream]::new($env:EVA_PRIVATE_TEMP, [IO.FileMode]::CreateNew,
    [System.Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None,
    4096, [IO.FileOptions]::None, $acl)
$stream.Dispose()
`;

export async function writePrivateFile(
  path: string, contents: string, beforeCommit?: () => Promise<void>, exclusive = false,
): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.eva-${randomUUID()}.tmp`);
  const windows = process.platform === "win32";
  try {
    if (windows) {
      const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      await promisify(execFile)(shell, ["-NoProfile", "-NonInteractive", "-Command", createPrivateFile], {
        windowsHide: true, env: { ...process.env, EVA_PRIVATE_TEMP: temp }, timeout: 15_000,
      });
    }
    const handle = await open(temp, windows ? "r+" : "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await beforeCommit?.();
    if (exclusive) await link(temp, path);
    else await replaceFile(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
