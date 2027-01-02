#!/usr/bin/env bash
set -euo pipefail

TARGET="$PWD"
REF="main"
REPO="xiang9916/opencode-router"
FORCE_CONFIG=0
NO_OPENCODE=0
NO_GEMINI=0
NO_ENV=0
NO_HOOKS=0

usage() {
  cat <<'EOF'
Usage: install-remote.sh [options]

One-click idempotent installer for opencode-router Remote Agents support.

Options:
  --target <dir>      Target project root (default: $PWD)
  --ref <ref>         Git branch/tag when downloading (default: main)
  --repo <owner/repo> GitHub repo (default: xiang9916/opencode-router)
  --force-config      Overwrite existing target router-config.json
  --no-opencode       Skip installing opencode CLI & ~/.config/opencode/opencode.json
  --no-gemini         Skip updating target GEMINI.md
  --no-env            Skip updating target .agents/environment.json
  --no-hooks          Skip updating target .agents/hooks.json
  --skill-only        Same as --no-opencode --no-gemini --no-env --no-hooks
  -h, --help          Print usage and exit 0
EOF
}

need_value() {
  if [ "$#" -lt 2 ]; then
    echo "error: $1 requires a value" >&2
    usage >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target)
      need_value "$@"
      TARGET="$2"
      shift 2
      ;;
    --target=*)
      TARGET="${1#*=}"
      shift
      ;;
    --ref)
      need_value "$@"
      REF="$2"
      shift 2
      ;;
    --ref=*)
      REF="${1#*=}"
      shift
      ;;
    --repo)
      need_value "$@"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#*=}"
      shift
      ;;
    --force-config)
      FORCE_CONFIG=1
      shift
      ;;
    --no-opencode)
      NO_OPENCODE=1
      shift
      ;;
    --no-gemini)
      NO_GEMINI=1
      shift
      ;;
    --no-env)
      NO_ENV=1
      shift
      ;;
    --no-hooks)
      NO_HOOKS=1
      shift
      ;;
    --skill-only)
      NO_OPENCODE=1
      NO_GEMINI=1
      NO_ENV=1
      NO_HOOKS=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

mkdir -p "$TARGET"
TARGET="$(cd -- "$TARGET" && pwd)"

TMP_DIR=""
cleanup() {
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")" >/dev/null 2>&1 && pwd)"
fi

SRC_ROOT=""
SOURCE_KIND=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/router_core.mjs" ] && [ -f "$SCRIPT_DIR/../remote-skill/opencode-router/SKILL.md" ]; then
  SRC_ROOT="$(cd -- "$SCRIPT_DIR/.." >/dev/null 2>&1 && pwd)"
  SOURCE_KIND="local repo"
else
  TMP_DIR="$(mktemp -d)"
  TARBALL_URL="https://github.com/${REPO}/archive/${REF}.tar.gz"
  if curl -fsSL "$TARBALL_URL" -o "$TMP_DIR/repo.tar.gz" && tar -xzf "$TMP_DIR/repo.tar.gz" -C "$TMP_DIR"; then
    for candidate in "$TMP_DIR"/*; do
      if [ -d "$candidate" ]; then
        SRC_ROOT="$candidate"
        break
      fi
    done
    SOURCE_KIND="downloaded tarball (${REPO}@${REF})"
  fi
  if [ -z "$SRC_ROOT" ] || [ ! -d "$SRC_ROOT" ]; then
    rm -rf "$TMP_DIR"/* "$TMP_DIR"/.[!.]* "$TMP_DIR"/..?* 2>/dev/null || true
    SRC_ROOT="$TMP_DIR/repo"
    git clone --depth 1 --branch "$REF" "https://github.com/${REPO}.git" "$SRC_ROOT"
    SOURCE_KIND="git clone (${REPO}@${REF})"
  fi
fi

BUNDLE_SRC="$SRC_ROOT/remote-skill/opencode-router"
if [ ! -f "$BUNDLE_SRC/SKILL.md" ] || [ ! -f "$BUNDLE_SRC/scripts/router_core.mjs" ] || [ ! -f "$BUNDLE_SRC/scripts/router_blackboard.mjs" ] || [ ! -f "$BUNDLE_SRC/scripts/router_workflow.mjs" ] || [ ! -f "$BUNDLE_SRC/scripts/router_cli.mjs" ]; then
  echo "error: source bundle is incomplete at $BUNDLE_SRC" >&2
  exit 1
fi

SKILL_DEST="$TARGET/.agents/skills/opencode-router"
mkdir -p "$SKILL_DEST/scripts" "$SKILL_DEST/references"

cp "$BUNDLE_SRC/SKILL.md" "$SKILL_DEST/SKILL.md"
cp "$BUNDLE_SRC/scripts/router_core.mjs" "$SKILL_DEST/scripts/router_core.mjs"
if [ -f "$BUNDLE_SRC/scripts/router_state.mjs" ]; then
  cp "$BUNDLE_SRC/scripts/router_state.mjs" "$SKILL_DEST/scripts/router_state.mjs"
fi
cp "$BUNDLE_SRC/scripts/router_blackboard.mjs" "$SKILL_DEST/scripts/router_blackboard.mjs"
cp "$BUNDLE_SRC/scripts/router_workflow.mjs" "$SKILL_DEST/scripts/router_workflow.mjs"
cp "$BUNDLE_SRC/scripts/router_cli.mjs" "$SKILL_DEST/scripts/router_cli.mjs"
chmod 755 "$SKILL_DEST/scripts/router_cli.mjs"
if [ -f "$BUNDLE_SRC/scripts/enforce_routing_hook.mjs" ]; then
  cp "$BUNDLE_SRC/scripts/enforce_routing_hook.mjs" "$SKILL_DEST/scripts/enforce_routing_hook.mjs"
  chmod 755 "$SKILL_DEST/scripts/enforce_routing_hook.mjs"
fi
cp "$BUNDLE_SRC/scripts/setup-opencode.sh" "$SKILL_DEST/scripts/setup-opencode.sh"
chmod 755 "$SKILL_DEST/scripts/setup-opencode.sh"
cp "$BUNDLE_SRC/references/GEMINI.template.md" "$SKILL_DEST/references/GEMINI.template.md"

CONFIG_STATUS=""
if [ -f "$BUNDLE_SRC/router-config.json" ]; then
  if [ ! -f "$SKILL_DEST/router-config.json" ] || [ "$FORCE_CONFIG" -eq 1 ]; then
    cp "$BUNDLE_SRC/router-config.json" "$SKILL_DEST/router-config.json"
    CONFIG_STATUS="installed"
  else
    CONFIG_STATUS="preserved existing"
  fi
else
  CONFIG_STATUS="missing in source"
fi

# Global fallback runtime
mkdir -p "$HOME/.opencode-router/scripts" "$HOME/.opencode/bin"
cp "$SKILL_DEST/scripts/router_core.mjs" "$HOME/.opencode-router/scripts/router_core.mjs"
if [ -f "$SKILL_DEST/scripts/router_state.mjs" ]; then
  cp "$SKILL_DEST/scripts/router_state.mjs" "$HOME/.opencode-router/scripts/router_state.mjs"
fi
cp "$SKILL_DEST/scripts/router_blackboard.mjs" "$HOME/.opencode-router/scripts/router_blackboard.mjs"
cp "$SKILL_DEST/scripts/router_workflow.mjs" "$HOME/.opencode-router/scripts/router_workflow.mjs"
cp "$SKILL_DEST/scripts/router_cli.mjs" "$HOME/.opencode-router/scripts/router_cli.mjs"
chmod 755 "$HOME/.opencode-router/scripts/router_cli.mjs"
if [ -f "$SKILL_DEST/scripts/enforce_routing_hook.mjs" ]; then
  cp "$SKILL_DEST/scripts/enforce_routing_hook.mjs" "$HOME/.opencode-router/scripts/enforce_routing_hook.mjs"
  chmod 755 "$HOME/.opencode-router/scripts/enforce_routing_hook.mjs"
fi
if [ -f "$SKILL_DEST/router-config.json" ]; then
  cp "$SKILL_DEST/router-config.json" "$HOME/.opencode-router/router-config.json"
fi

cat > "$HOME/.opencode/bin/opencode-router" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

if [ -f "$PWD/.agents/skills/opencode-router/scripts/router_cli.mjs" ]; then
  CLI_PATH="$PWD/.agents/skills/opencode-router/scripts/router_cli.mjs"
elif [ -f "$HOME/.opencode-router/scripts/router_cli.mjs" ]; then
  CLI_PATH="$HOME/.opencode-router/scripts/router_cli.mjs"
else
  echo "opencode-router: router_cli.mjs not found" >&2
  exit 1
fi

exec node "$CLI_PATH" "$@"
EOF
chmod 755 "$HOME/.opencode/bin/opencode-router"

OPENCODE_STATUS="skipped (--no-opencode)"
if [ "$NO_OPENCODE" -eq 0 ]; then
  bash "$SKILL_DEST/scripts/setup-opencode.sh"
  OPENCODE_STATUS="configured"
fi

GEMINI_STATUS="skipped (--no-gemini)"
if [ "$NO_GEMINI" -eq 0 ]; then
  if [ -f "$SRC_ROOT/templates/REMOTE_GEMINI.md" ]; then
    GEMINI_TEMPLATE="$SRC_ROOT/templates/REMOTE_GEMINI.md"
  else
    GEMINI_TEMPLATE="$SKILL_DEST/references/GEMINI.template.md"
  fi
  TARGET="$TARGET" TEMPLATE="$GEMINI_TEMPLATE" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const targetRoot = process.env.TARGET;
const templatePath = process.env.TEMPLATE;
const geminiPath = path.join(targetRoot, 'GEMINI.md');
const startMarker = '<!-- opencode-router:start -->';
const endMarker = '<!-- opencode-router:end -->';
const template = fs.readFileSync(templatePath, 'utf8').trim();
const block = `${startMarker}\n${template}\n${endMarker}`;

let existing = '';
if (fs.existsSync(geminiPath)) existing = fs.readFileSync(geminiPath, 'utf8');

let updated;
const startIdx = existing.indexOf(startMarker);
const endIdx = startIdx >= 0 ? existing.indexOf(endMarker, startIdx + startMarker.length) : -1;
if (startIdx >= 0 && endIdx > startIdx) {
  updated = existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length);
} else if (!existing) {
  updated = `${block}\n`;
} else {
  let base = existing;
  if (!base.endsWith('\n')) base += '\n';
  if (!base.endsWith('\n\n')) base += '\n';
  updated = `${base}${block}\n`;
}

if (updated !== existing) {
  fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
  fs.writeFileSync(geminiPath, updated, 'utf8');
}
NODE
  GEMINI_STATUS="updated (${TARGET}/GEMINI.md)"
fi

ENV_STATUS="skipped (--no-env)"
if [ "$NO_ENV" -eq 0 ]; then
  TARGET="$TARGET" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const targetRoot = process.env.TARGET;
const envPath = path.join(targetRoot, '.agents', 'environment.json');
const installCmd = 'bash .agents/skills/opencode-router/scripts/setup-opencode.sh';

let data = {};
let existingRaw = null;
let changed = false;
if (fs.existsSync(envPath)) {
  existingRaw = fs.readFileSync(envPath, 'utf8');
  const parsed = JSON.parse(existingRaw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${envPath} must contain a JSON object`);
  }
  data = parsed;
} else {
  changed = true;
}

const currentInstall = typeof data.install === 'string' ? data.install.trimEnd() : '';
if (!currentInstall) {
  data.install = installCmd;
  changed = true;
} else if (!currentInstall.includes('setup-opencode.sh')) {
  data.install = `${currentInstall} && ${installCmd}`;
  changed = true;
}

if (changed) {
  const updated = `${JSON.stringify(data, null, 2)}\n`;
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, updated, 'utf8');
}
NODE
  ENV_STATUS="updated (${TARGET}/.agents/environment.json)"
fi

HOOKS_STATUS="skipped (--no-hooks)"
if [ "$NO_HOOKS" -eq 0 ]; then
  TARGET="$TARGET" node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');

const targetRoot = process.env.TARGET;
const hooksPath = path.join(targetRoot, '.agents', 'hooks.json');
const hookKey = 'opencode-router-mandatory-delegation';
const hookEntry = {
  enabled: true,
  SessionStart: [
    {
      type: 'command',
      command: 'node ./skills/opencode-router/scripts/enforce_routing_hook.mjs --mode remote',
      timeout: 5,
    },
  ],
  PreToolUse: [
    {
      matcher:
        'write_to_file|replace_file_content|multi_replace_file_content|edit_file|create_file|apply_patch|delete_file|view_file|read_file|grep_search|find_by_name',
      hooks: [
        {
          type: 'command',
          command: 'node ./skills/opencode-router/scripts/enforce_routing_hook.mjs --mode remote',
          timeout: 5,
        },
      ],
    },
  ],
};

let data = {};
let existingRaw = '';
if (fs.existsSync(hooksPath)) {
  existingRaw = fs.readFileSync(hooksPath, 'utf8');
  const parsed = JSON.parse(existingRaw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${hooksPath} must contain a JSON object`);
  }
  data = parsed;
}

data[hookKey] = hookEntry;
const updated = `${JSON.stringify(data, null, 2)}\n`;
if (updated !== existingRaw) {
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  fs.writeFileSync(hooksPath, updated, 'utf8');
}
NODE
  HOOKS_STATUS="updated (${TARGET}/.agents/hooks.json)"
fi

echo "opencode-router Remote Agents installation complete"
echo "  source:          ${SOURCE_KIND}"
echo "  target:          ${TARGET}"
echo "  skill bundle:    ${SKILL_DEST}"
echo "  router-config:   ${CONFIG_STATUS}"
echo "  global fallback: ${HOME}/.opencode-router"
echo "  CLI shim:        ${HOME}/.opencode/bin/opencode-router"
echo "  opencode setup:  ${OPENCODE_STATUS}"
echo "  GEMINI.md:       ${GEMINI_STATUS}"
echo "  environment.json: ${ENV_STATUS}"
echo "  hooks.json:      ${HOOKS_STATUS}"

if [ -n "${OPENCODE_API_KEY:-}" ]; then
  echo "  OPENCODE_API_KEY: set"
else
  echo "  OPENCODE_API_KEY: not set"
  echo "  -> Add OPENCODE_API_KEY as a Network secret for host opencode.ai in Antigravity Remote settings."
fi
