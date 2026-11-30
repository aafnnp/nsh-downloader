#!/usr/bin/env python3
"""Adds the capabilities the engine end-to-end tests need, around one `nsh test`.

The app ships without `capabilities` (a standalone download manager may write
wherever its user says and reach whatever host a link names). A headless test
engine grants no file system at all, so the e2e run grants the roots the
fixtures use, and `tools/run-e2e.sh` (or the Windows CI step) puts `nsh.json`
back afterwards.

    tools/e2e_capabilities.py nsh.json                 # /tmp on macOS and Linux
    tools/e2e_capabilities.py nsh.json 'C:\\nshdl-out' 'C:\\nshdl-e2e'
"""

import json
import sys

EXECUTE = ["curl", "aria2c", "sh", "cmd", "cmd.exe", "open", "explorer.exe", "xdg-open", "powershell.exe"]


def capabilities(roots: list[str]) -> dict:
    # `aria2c` runs in the app's data directory (`process.dataDir`), which the
    # test engine makes anew for each run, so it is granted by name.
    allowed = ["${dataDir}", *roots]
    return {
        # The real manifest grants this; without it the window is not the app's.
        "application": True,
        "network": {"hosts": ["*"]},
        "clipboard": True,
        "openUrl": {"schemes": ["http", "https"]},
        "process": {"execute": EXECUTE, "exit": False},
        "fs": {"read": allowed, "write": allowed},
    }


def main() -> None:
    path = sys.argv[1] if len(sys.argv) > 1 else "nsh.json"
    # macOS resolves /tmp to /private/tmp, and a grant names the canonical path.
    roots = sys.argv[2:] or ["/tmp", "/private/tmp"]
    with open(path, encoding="utf-8") as handle:
        manifest = json.load(handle)
    manifest["capabilities"] = capabilities(roots)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    main()
