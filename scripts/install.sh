#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
case "$(uname -s)" in
    Linux) default_install="${XDG_DATA_HOME:-$HOME/.local/share}/gemini-bridge" ;;
    Darwin) default_install="$HOME/Library/Application Support/Gemini Bridge/install" ;;
    *) echo "Gemini Bridge supports Linux and macOS." >&2; exit 1 ;;
esac

destination=${GEMINI_BRIDGE_INSTALL_DIR:-$default_install}
bin_dir=${GEMINI_BRIDGE_BIN_DIR:-$HOME/.local/bin}
venv="$destination/venv"
install_godot=false
install_web=false
host_args=(install-host)
while (($# > 0)); do
    case "$1" in
        --godot) install_godot=true; shift ;;
        --web) install_web=true; shift ;;
        --chrome-id)
            if (($# < 2)); then echo "--chrome-id requires an ID." >&2; exit 1; fi
            host_args+=("$1" "$2")
            shift 2 ;;
        --help)
            printf 'Usage: bash scripts/install.sh [--godot] [--web] [--chrome-id EXTENSION_ID]\n'
            exit ;;
        *) echo "Unknown argument: $1" >&2; exit 1 ;;
    esac
done

python=${PYTHON:-python3}
"$python" -c 'import sys; sys.exit("Python 3.11 or later is required.") if sys.version_info < (3, 11) else None'
mkdir -p -- "$destination" "$bin_dir"
packages=("$repo/backend")
if $install_godot; then
    packages+=("$repo/plugins/godot")
fi
if $install_web; then
    packages+=("$repo/plugins/web")
fi
if command -v uv >/dev/null 2>&1; then
    if [[ ! -x "$venv/bin/python" ]]; then
        uv venv --python "$python" "$venv"
    fi
    uv pip install --python "$venv/bin/python" "${packages[@]}"
else
    if [[ ! -x "$venv/bin/python" ]]; then
        "$python" -m venv "$venv"
    fi
    "$venv/bin/python" -m pip install "${packages[@]}"
fi

if $install_web && [[ -z "${GEMINI_BRIDGE_WEB_BROWSER_BIN:-}" ]]; then
    "$venv/bin/python" -m playwright install chromium --only-shell
fi

command_path="$bin_dir/gemini-bridge"
if [[ -e "$command_path" || -L "$command_path" ]]; then
    if [[ "$(readlink "$command_path" || true)" != "$venv/bin/gemini-bridge" ]]; then
        echo "Another command already exists at $command_path." >&2
        exit 1
    fi
else
    ln -s -- "$venv/bin/gemini-bridge" "$command_path"
fi
"$command_path" init
default_chrome_id="$("$venv/bin/python" - "$repo/extension/manifest.chromium.json" <<'PY'
import base64, hashlib, json, sys
fallback = "emacdnjklablpggjeffmmnmjpfdjieal"
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    key = (data.get("key") or "").strip()
    if key:
        digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
        print("".join(chr(ord("a") + int(c, 16)) for c in digest))
    else:
        print(fallback)
except Exception:
    print(fallback)
PY
)"
if [[ -n "$default_chrome_id" ]]; then
    host_args+=(--chrome-id "$default_chrome_id")
fi
"$command_path" "${host_args[@]}"
printf 'Installed %s\n' "$command_path"
if [[ ":$PATH:" != *":$bin_dir:"* ]]; then
    printf 'Add %s to your PATH to call gemini-bridge by name.\n' "$bin_dir"
fi
if ! command -v cloudflared >/dev/null 2>&1; then
    echo "Install cloudflared separately to use gemini-bridge tunnel."
fi
