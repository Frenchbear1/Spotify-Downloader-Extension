"""
Lets the Crate extension start the helper from its dashboard.
Registers crate_host.py as a Chrome "native messaging host" (current user only,
no admin needed) for Chrome, Edge and Brave. setup.bat runs this for you.
"""
import json
import sys
from pathlib import Path

NAME = "com.crate.helper"
EXTENSION_ID = "afiphehihnjmlkihbffaeiekpcflkocb"  # fixed by the "key" in extension/manifest.json
HERE = Path(__file__).resolve().parent

BROWSER_KEYS = [
    r"Software\Google\Chrome\NativeMessagingHosts",
    r"Software\Microsoft\Edge\NativeMessagingHosts",
    r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
    r"Software\Chromium\NativeMessagingHosts",
]


def main():
    # The launcher .bat points at this exact Python so it works even if PATH changes.
    bat = HERE / "crate_host.bat"
    bat.write_text(f'@echo off\r\n"{sys.executable}" -u "%~dp0crate_host.py" %*\r\n', encoding="utf-8")

    manifest = HERE / f"{NAME}.json"
    manifest.write_text(json.dumps({
        "name": NAME,
        "description": "Crate launcher (starts the Crate helper)",
        "path": str(bat),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{EXTENSION_ID}/"],
    }, indent=2), encoding="utf-8")

    import winreg
    for key in BROWSER_KEYS:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key + "\\" + NAME) as k:
            winreg.SetValueEx(k, "", 0, winreg.REG_SZ, str(manifest))
    print(f"Registered the Crate launcher for extension {EXTENSION_ID}")


if __name__ == "__main__":
    main()
