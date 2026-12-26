#!/usr/bin/env node
/**
 * opencode-router mandatory hierarchical routing enforcement hook.
 *
 * Compatible with Antigravity Lifecycle Hooks (hooks.json):
 *   - SessionStart: injects a concise system reminder about mandatory delegation
 *   - PreToolUse: hard-blocks direct workspace edits, broad file reads, and
 *     wide codebase searches in L0 so all exploration and implementation MUST
 *     go through opencode-router (MCP tools in local mode, CLI in remote mode).
 *
 * Usage:
 *   node ./scripts/enforce_routing_hook.mjs --mode local
 *   node ./scripts/enforce_routing_hook.mjs --mode remote
 *
 * Emergency escape hatch: set OPENCODE_ROUTER_BYPASS=1 to temporarily allow.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_MAX_DIRECT_READ_LINES = 120;
const DEFAULT_LOG_DIR = '/tmp/opencode-router-logs';

const EDIT_TOOLS = new Set([
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'create_file',
  'apply_patch',
  'delete_file',
]);

const READ_TOOLS = new Set(['view_file', 'read_file']);

const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name']);

const ALWAYS_ALLOWED_BASENAMES = new Set([
  'router-config.json',
  'plugin.json',
  'hooks.json',
]);

const ALWAYS_ALLOWED_EXTENSIONS = new Set(['.md']);

function expandHome(input) {
  const s = String(input ?? '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function normalizePath(p, cwd) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const expanded = expandHome(p.trim());
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd || process.cwd(), expanded);
}

function isInsideDir(targetPath, dirPath) {
  if (!targetPath || !dirPath) return false;
  const rel = path.relative(path.resolve(dirPath), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function formatModelLabel(section, fallbackModel, fallbackVariant) {
  const model = typeof section?.model === 'string' && section.model.trim() ? section.model.trim() : fallbackModel;
  const variant = typeof section?.variant === 'string' ? section.variant.trim() : fallbackVariant;
  if (!variant || model.includes('#')) return model;
  return `${model}#${variant}`;
}

function loadPolicyConfig(configPath) {
  const candidates = [];
  if (configPath) candidates.push(configPath);
  if (process.env.OPENCODE_ROUTER_CONFIG) candidates.push(process.env.OPENCODE_ROUTER_CONFIG);
  candidates.push(path.resolve(__dirname, '..', 'router-config.json'));

  for (const candidate of candidates) {
    try {
      const resolved = path.resolve(expandHome(candidate));
      if (!fs.existsSync(resolved)) continue;
      const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      const rp = parsed?.routing_policy && typeof parsed.routing_policy === 'object' ? parsed.routing_policy : {};
      const dash = parsed?.dashboard && typeof parsed.dashboard === 'object' ? parsed.dashboard : {};
      const exploreSection = parsed?.explore && typeof parsed.explore === 'object' ? parsed.explore : {};
      const coderSection = parsed?.coder && typeof parsed.coder === 'object' ? parsed.coder : {};
      const swarmSection = parsed?.swarm && typeof parsed.swarm === 'object' ? parsed.swarm : {};
      const firstChainEntry = (section, key) =>
        Array.isArray(section?.[key]) && section[key].length > 0 && section[key][0] && typeof section[key][0] === 'object'
          ? section[key][0]
          : null;
      const swarmProfileName =
        typeof swarmSection.default_profile === 'string' && swarmSection.default_profile.trim()
          ? swarmSection.default_profile.trim() === 'worker_light'
            ? 'coder'
            : swarmSection.default_profile.trim()
          : 'coder';
      const swarmProfiles = swarmSection.profiles && typeof swarmSection.profiles === 'object' ? swarmSection.profiles : {};
      const swarmDefaultProfile =
        swarmProfiles[swarmProfileName] && typeof swarmProfiles[swarmProfileName] === 'object'
          ? swarmProfiles[swarmProfileName]
          : swarmProfiles.coder && typeof swarmProfiles.coder === 'object'
            ? swarmProfiles.coder
            : {};
      const exploreMultiEntry = firstChainEntry(exploreSection, 'multi_chain');
      const coderMultiEntry = firstChainEntry(coderSection, 'multi_chain');
      return {
        mandatory_delegation: rp.mandatory_delegation !== false,
        max_direct_read_lines:
          Number.isFinite(Number(rp.max_direct_read_lines)) && Number(rp.max_direct_read_lines) > 0
            ? Math.floor(Number(rp.max_direct_read_lines))
            : DEFAULT_MAX_DIRECT_READ_LINES,
        log_dir: expandHome(parsed?.log_dir || DEFAULT_LOG_DIR),
        explore_model: formatModelLabel(exploreSection, 'opencode/hy4-flash-free', 'high'),
        coder_model: formatModelLabel(coderSection, 'opencode/deepseek-v4.1-flash-free', 'high'),
        explore_multi_model: exploreMultiEntry
          ? formatModelLabel(exploreMultiEntry, 'opencode-go/hy4-flash', 'high')
          : 'opencode-go/hy4-flash#high',
        coder_multi_model: coderMultiEntry
          ? formatModelLabel(coderMultiEntry, 'opencode-go/deepseek-v4.1-flash', 'high')
          : 'opencode-go/deepseek-v4.1-flash#high',
        swarm_model: formatModelLabel(swarmDefaultProfile, 'opencode-go/deepseek-v4.1-flash', 'high'),
        dashboard: {
          enabled: dash.enabled !== false,
          host: typeof dash.host === 'string' && dash.host.trim() ? dash.host.trim() : '127.0.0.1',
          port: Number.isFinite(Number(dash.port)) && Number(dash.port) > 0 ? Math.floor(Number(dash.port)) : 4098,
        },
      };
    } catch {
      // ignore unreadable/malformed config and fall through to safe defaults
    }
  }

  return {
    mandatory_delegation: true,
    max_direct_read_lines: DEFAULT_MAX_DIRECT_READ_LINES,
    log_dir: DEFAULT_LOG_DIR,
    explore_model: 'opencode/hy4-flash-free#high',
    coder_model: 'opencode/deepseek-v4.1-flash-free#high',
    explore_multi_model: 'opencode-go/hy4-flash#high',
    coder_multi_model: 'opencode-go/deepseek-v4.1-flash#high',
    swarm_model: 'opencode-go/deepseek-v4.1-flash#high',
    dashboard: { enabled: true, host: '127.0.0.1', port: 4098 },
  };
}

function extractTargetPath(args, cwd) {
  if (!args || typeof args !== 'object') return '';
  const raw =
    args.TargetFile ??
    args.AbsolutePath ??
    args.file_path ??
    args.filePath ??
    args.path ??
    args.Path ??
    '';
  return normalizePath(raw, cwd);
}

function isSpecOrTempFile(targetPath) {
  if (!targetPath) return false;
  const base = path.basename(targetPath).toLowerCase();
  if (base === '.spec.md' || base.endsWith('.spec.md') || base.startsWith('opencode-router-spec')) {
    return true;
  }
  return false;
}

function isAlwaysAllowedPath(targetPath, payload, policy, isEdit) {
  if (!targetPath) return false;
  const artifactDir = payload?.artifactDirectoryPath ? normalizePath(payload.artifactDirectoryPath) : '';
  if (artifactDir && isInsideDir(targetPath, artifactDir)) return true;
  if (policy.log_dir && isInsideDir(targetPath, policy.log_dir)) return true;
  // Allow Antigravity internal brain/artifact paths even if artifactDirectoryPath wasn't passed
  if (targetPath.includes(`${path.sep}.gemini${path.sep}`)) return true;
  if (isSpecOrTempFile(targetPath)) return true;

  const base = path.basename(targetPath).toLowerCase();
  const ext = path.extname(base);
  if (ALWAYS_ALLOWED_EXTENSIONS.has(ext) || base.endsWith('.md')) return true;
  if (!isEdit && ALWAYS_ALLOWED_BASENAMES.has(base)) return true;
  if (isEdit && base === 'router-config.json') return true;
  return false;
}

function formatGuidance(mode, action) {
  if (mode === 'remote') {
    if (action === 'edit') {
      return 'opencode-router implement --spec "<spec>" --allowed-file <path> --verify "<cmd>" --workspace "$PWD"';
    }
    return 'opencode-router explore --question "<question>" --workspace "$PWD"';
  }
  if (action === 'edit') {
    return 'route_implement (with spec, allowed_files, verify_command)';
  }
  return 'route_explore (with focused question and target_paths)';
}

/**
 * Pure evaluation function for Antigravity hook payloads.
 * Exported for unit testing.
 */
export function evaluateHookPayload(payload = {}, options = {}) {
  const mode = options.mode === 'remote' ? 'remote' : 'local';
  const env = options.env || process.env;
  const policy = options.policy || loadPolicyConfig(options.configPath);
  const eventName = String(payload?.hookEventName || options.eventName || '').trim();

  if (env?.OPENCODE_ROUTER_BYPASS === '1' || policy.mandatory_delegation === false) {
    if (eventName === 'PreToolUse') return { decision: 'allow' };
    return {};
  }

  if (eventName === 'SessionStart') {
    const exploreModel = policy.explore_model || 'opencode/hy4-flash-free#high';
    const coderModel = policy.coder_model || 'opencode/deepseek-v4.1-flash-free#high';
    const exploreMultiModel = policy.explore_multi_model || 'opencode-go/hy4-flash#high';
    const coderMultiModel = policy.coder_multi_model || 'opencode-go/deepseek-v4.1-flash#high';
    const swarmModel = policy.swarm_model || 'opencode-go/deepseek-v4.1-flash#high';
    const briefRule = `- [Pre-dispatch brief required] Before dispatching subagent(s), you MUST send one short line to the user EVERY TIME — even in long conversations — stating the subagent count and expected model/tier. Concurrency routing: L1 single=${exploreModel} / multi=${exploreMultiModel}; L2 single=${coderModel} / multi=${coderMultiModel}; Swarm=${swarmModel}.`;
    const msg =
      mode === 'remote'
        ? [
            '[opencode-router MANDATORY POLICY]',
            'Hierarchical routing delegation is ENFORCED in this workspace.',
            '- All codebase exploration / broad reading MUST use: opencode-router explore',
            '- All workspace file edits MUST use: opencode-router implement',
            '- All test/build verification MUST use: opencode-router verify (or --verify in implement)',
            briefRule,
            'Direct workspace edits and broad reads in L0 will be blocked by PreToolUse hook.',
          ].join('\n')
        : [
            '[opencode-router MANDATORY POLICY]',
            'Hierarchical routing delegation is ENFORCED in this workspace.',
            '- All codebase exploration / broad reading MUST use MCP tool: route_explore',
            '- All workspace file edits MUST use MCP tool: route_implement',
            '- All test/build verification MUST use MCP tool: route_verify (or verify_command in route_implement)',
            briefRule,
            policy.dashboard?.enabled
              ? `- Live delegation topology & task dashboard: http://${policy.dashboard.host}:${policy.dashboard.port} (or call router_dashboard)`
              : '',
            'Direct workspace edits and broad reads in L0 will be blocked by PreToolUse hook.',
          ]
            .filter(Boolean)
            .join('\n');

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: msg,
          },
        },
      ],
    };
  }

  if (eventName === 'PreToolUse') {
    const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
    const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object' ? payload.toolCall.args : {};
    const cwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '') || process.cwd();

    // 1. Direct file modifications are strictly blocked in L0 (except artifacts, logs, *.md, router-config.json)
    if (EDIT_TOOLS.has(toolName)) {
      const targetPath = extractTargetPath(args, cwd);
      if (isAlwaysAllowedPath(targetPath, payload, policy, true)) {
        return { decision: 'allow' };
      }
      const displayTarget = targetPath || '(workspace file)';
      return {
        decision: 'deny',
        reason: `MANDATORY ROUTING POLICY: Direct file modification (${displayTarget}) is blocked in L0. Author a precise Spec and delegate via ${formatGuidance(mode, 'edit')}.`,
      };
    }

    // 2. Broad direct file reading is blocked in L0; narrow targeted line ranges (<= max_direct_read_lines) are allowed
    if (READ_TOOLS.has(toolName)) {
      const targetPath = extractTargetPath(args, cwd);
      if (isAlwaysAllowedPath(targetPath, payload, policy, false)) {
        return { decision: 'allow' };
      }
      const startLine = Number(args.StartLine ?? args.start_line ?? args.startLine);
      const endLine = Number(args.EndLine ?? args.end_line ?? args.endLine);
      const maxLines = policy.max_direct_read_lines || DEFAULT_MAX_DIRECT_READ_LINES;
      if (
        Number.isFinite(startLine) &&
        Number.isFinite(endLine) &&
        startLine >= 1 &&
        endLine >= startLine &&
        endLine - startLine + 1 <= maxLines
      ) {
        return { decision: 'allow' };
      }
      const displayTarget = targetPath || '(workspace file)';
      return {
        decision: 'deny',
        reason: `MANDATORY ROUTING POLICY: Broad direct file read (${displayTarget}) is blocked in L0. Delegate exploration via ${formatGuidance(mode, 'explore')} first, or inspect only a targeted line range (<= ${maxLines} lines) / log_path.`,
      };
    }

    // 3. Broad workspace searches are blocked in L0 -> route to L1 explore
    if (SEARCH_TOOLS.has(toolName)) {
      return {
        decision: 'deny',
        reason: `MANDATORY ROUTING POLICY: Direct workspace search (${toolName}) is blocked in L0. Delegate codebase exploration via ${formatGuidance(mode, 'explore')}.`,
      };
    }

    return { decision: 'allow' };
  }

  return {};
}

function parseArgs(argv) {
  let mode = 'local';
  let configPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      mode = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
    }
  }
  return { mode: mode === 'remote' ? 'remote' : 'local', configPath };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(entry) === __filename;
  }
}

if (isMainModule()) {
  const { mode, configPath } = parseArgs(process.argv.slice(2));
  readStdin()
    .then((raw) => {
      let payload = {};
      if (raw && raw.trim()) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = {};
        }
      }
      const result = evaluateHookPayload(payload, { mode, configPath });
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch(() => {
      // Fail open on unexpected runtime errors
      process.stdout.write('{}\n');
    });
}
