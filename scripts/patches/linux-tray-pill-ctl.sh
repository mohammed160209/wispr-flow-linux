#!/usr/bin/env bash
#===============================================================================
# linux-tray-pill-ctl.sh -- customize the Linux system tray menu (remove Help
# center / Talk to support / Share feedback) and add global Show/Hide Status
# Pill toggle + configurable timer & daily quiet-hours schedule in
# .webpack/main/index.js.
#
# Usage: linux-tray-pill-ctl.sh <path-to-.webpack/main/index.js>
#===============================================================================
set -euo pipefail

# shellcheck source=scripts/patches/_lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
patch_begin "WISPR_LINUX_TRAY_PILL_CTL" "${1:-}"

SHIM="$PATCH_LIB_DIR/linux-tray-pill-ctl.js"

python3 - "$BUNDLE" "$MARKER" "$SHIM" <<'PY'
import io, sys

path, marker, shim_path = sys.argv[1], sys.argv[2], sys.argv[3]
with io.open(path, "r", encoding="utf-8", errors="surrogateescape") as f:
	src = f.read()
with io.open(shim_path, "r", encoding="utf-8", errors="surrogateescape") as f:
	shim = f.read()

if not shim.startswith("/*" + marker + "*/"):
	sys.exit(f"ERROR: {shim_path} must open with the {marker} marker.")
if not shim.endswith("\n"):
	shim += "\n"

first, nl, rest = src.partition("\n")
if first.startswith("/*!") and first.rstrip().endswith("*/") and nl:
	src = first + "\n" + shim + rest
else:
	src = shim + src

with io.open(path, "w", encoding="utf-8", errors="surrogateescape") as f:
	f.write(src)
print(f"OK: Linux tray cleanup and status-pill visibility/timer shim inserted ({len(shim)} bytes).")
PY

patch_verify_marker
patch_expect_shape -qF "status-pill-visibility.json" \
	-- 'status-pill visibility config path not found after injection.'

patch_finish "Linux tray cleanup and status-pill visibility/timer control enabled in $BUNDLE"
