"""Authorize the Gitee publisher from a local, masked prompt. No browser session is imported."""
import os
import re
import subprocess
import tkinter as tk
import webbrowser
from tkinter import messagebox, simpledialog

import requests


def authorize(token: str) -> str:
    if not token or not token.isascii() or any(ord(c) < 33 or ord(c) > 126 for c in token):
        raise ValueError("Invalid input")
    with requests.Session() as session:
        session.trust_env = False
        result = session.get("https://gitee.com/api/v5/user", timeout=15, allow_redirects=False,
                             headers={"Authorization": "Bearer " + token})
        if result.status_code != 200:
            raise ValueError("Authentication failed")
        account = result.json()["login"]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", account):
        raise ValueError("Unexpected account")
    return account


def save(account: str, token: str) -> None:
    # Bypass repository-defined helpers. Only the OS credential manager receives this input.
    record = f"protocol=https\nhost=gitee.com\nusername={account}\npassword={token}\n\n"
    subprocess.run(["git", "credential-manager", "store"], input=record.encode(),
                   capture_output=True, timeout=30, check=True,
                   env={**os.environ, "GCM_INTERACTIVE": "never", "GIT_TERMINAL_PROMPT": "0"})


def main() -> None:
    root = tk.Tk()
    root.title("OneForAll · Gitee 发布授权")
    root.resizable(False, False)
    tk.Label(root, justify="left", padx=24, pady=16, text=(
        "用 GitHub 登录 Gitee 后，创建仅供发布使用的私人令牌。\n"
        "选择 user_info 和 projects，用于识别账号和管理仓库发行版。\n"
        "令牌只交给 Gitee 验证，确认账号后存入本机 Git Credential Manager。\n"
        "此步骤不会建仓、推送代码或发布版本。")).pack()
    tk.Button(root, text="打开 Gitee 令牌管理页", command=lambda: webbrowser.open(
        "https://gitee.com/profile/personal_access_tokens")).pack()

    def login() -> None:
        token = simpledialog.askstring("Gitee", "粘贴 Gitee 私人令牌（输入已隐藏）", show="*", parent=root)
        if not token:
            return
        try:
            account = authorize(token)
            if not messagebox.askokcancel("确认账号", f"将 {account} 的 Gitee 发布授权保存到本机？", parent=root):
                return
            save(account, token)
        except Exception:
            messagebox.showerror("未完成授权", "请核对令牌、权限、网络和本机 Git Credential Manager。", parent=root)
            return
        messagebox.showinfo("已授权", "已保存 Gitee 发布凭据。可以关闭此窗口。", parent=root)
        root.destroy()

    tk.Button(root, text="输入令牌并验证账号", command=login).pack(pady=14)
    root.mainloop()


if __name__ == "__main__":
    main()
