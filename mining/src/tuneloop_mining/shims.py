"""The commands the host puts first on the replay driver's PATH (driver.py, docs/internal/session-analytics.md, E5).

Sessions are recorded on developers' Macs, with BSD tools and Mac-only commands; the sandbox is Linux, with GNU
tools. Without these, a recorded `sed -i '' …` fails where it succeeded, and `open` or `pbcopy` fails where it
did nothing that matters to the tree:

  sed       BSD `sed -i ''` / `sed -i .bak` (the suffix a separate argument) -> GNU `sed -i` / `sed -i.bak`
  stat      BSD `stat -f <format>` -> GNU `stat -c <format>`, for the common codes
  python    `python3`, for an image that has no `python`
  open, pbcopy, pbpaste, osascript, say, afplay, terminal-notifier
            succeed and do nothing

The host writes each as /rerun/shims/<name>, executable, before it runs the driver. The sed and stat shims hand
over to the system's own, so on a Mac (BSD sed and stat) they do not work: they are for the sandbox only.
"""

SHIMS = {
    # BSD `sed -i ''` / `sed -i .bak` (the suffix a separate argument) -> GNU `sed -i` / `sed -i.bak`
    "sed": """#!/usr/bin/env python3
import os, sys
args, out, i = sys.argv[1:], [], 0
while i < len(args):
    a = args[i]
    if a == "-i" and i + 1 < len(args) and (args[i + 1] == "" or (args[i + 1].startswith(".") and "/" not in args[i + 1]
                                                                    and len(args[i + 1]) <= 8)):
        out.append("-i" + args[i + 1])
        i += 2
        continue
    out.append(a)
    i += 1
real = next(p for p in ("/usr/bin/sed", "/bin/sed") if os.path.exists(p))
os.execv(real, ["sed", *out])
""",
    # BSD `stat -f <format>` -> GNU `stat -c <format>` for the common codes
    "stat": """#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if len(args) >= 2 and args[0] == "-f" and "%" in args[1]:
    fmt = args[1]
    for a, b in (("%Sm", "%y"), ("%z", "%s"), ("%m", "%Y"), ("%N", "%n"), ("%Sp", "%A"), ("%Su", "%U"), ("%Sg", "%G")):
        fmt = fmt.replace(a, b)
    args = ["-c", fmt, *args[2:]]
real = next(p for p in ("/usr/bin/stat", "/bin/stat") if os.path.exists(p))
os.execv(real, ["stat", *args])
""",
    "python": '#!/bin/sh\nexec python3 "$@"\n',
    **{name: "#!/bin/sh\nexit 0\n" for name in ("open", "pbcopy", "osascript", "say", "afplay", "terminal-notifier")},
    "pbpaste": "#!/bin/sh\nexit 0\n",
}
