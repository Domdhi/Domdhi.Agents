/** Canonical .agents sources -> ordinary native files. No reverse import. */
'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { safeWrite, safeDelete, assertNoSymlinkedAncestor } = require('./fs-safe');
const { parseAgentSections, extractFieldBlock, extractSkillsList, mergeAgentContent, stripExcludedSkills } = require('./agent-merger');
const { mergeSkillContent, hasProjectAdditions } = require('./skill-merger');
const { walkDir } = require('./file-walker');
const { classifySharedFile, classifyClaudeFile, LOCAL_STATE_PATTERNS } = require('./zone-classifier');
const { ignoredFilter } = require('./git-ignored');
const { renderModelProse } = require('./model-prose');
const { renderWorkflowRoutes } = require('./workflow-routes');
const { hookIdentities, changedTrustHandlers } = require('./codex-hook-identities');

const STATE_PATH = '.agents/render-state.json';
const RETIRED_PATH = '.agents/adapters/retired-outputs.json';
const HOOK_IDENTITIES_PATH = '.codex/hook-identities.json';
// Native role settings the toolkit used to ship as defaults, by runtime, role and field. An adopter's
// native `shared-agents.json` entry that still holds one of these is a stale copy and is moved to the
// current default on update (`project-planner` gained Bash on 2026-11-29: the planning workflows it
// writes for run plan-check.js and ac-verify.js list on its own output).
const RETIRED_NATIVE_DEFAULTS = Object.freeze({
    claude: { 'project-planner': { tools: ['Read, Write, Edit, Grep, Glob'] } },
});
const HOOK_IDENTITIES_SOURCE = '.agents/core/_lib/codex-hook-identities.js';
const COMMAND_NOTICE = '<!-- Generated command entry point from ';
const normalize = text => text.replace(/\r\n/g, '\n');
const digest = text => createHash('sha256').update(typeof text === 'string' ? normalize(text) : text).digest('hex');

// Canonical config that has no native copy. The files under .agents/config/ are normally mirrored to
// .claude/ because the runtime reads them there (guardrail-rules.yaml). The secret-engine files are read
// only from .agents/config/ (the engine wrapper resolves them through its own __dirname), so a
// .claude/ copy would be dead weight that looks editable and changes nothing.
const CANONICAL_ONLY_CONFIG = new Set(['.agents/config/secret-engine.json', '.agents/config/secret-engine.toml']);

function read(root, rel) { return normalize(fs.readFileSync(path.join(root, rel), 'utf8')); }
function write(root, rel, content) {
    const dest = path.join(root, rel);
    assertNoSymlinkedAncestor(dest, root);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    safeWrite(dest, content, 'utf8', root);
}

function field(frontmatter, key) {
    const lines = frontmatter.split('\n');
    const block = extractFieldBlock(lines, key);
    if (!block) throw new Error(`shared-agents: missing ${key} in canonical frontmatter`);
    const value = lines[block.start].slice(lines[block.start].indexOf(':') + 1).trim();
    if (value === '>' || value === '|') return lines.slice(block.start + 1, block.end).map(l => l.trim()).join(' ');
    return value.replace(/^['"]|['"]$/g, '');
}

function canonicalFiles(root) {
    const files = [];
    const state = fs.existsSync(path.join(root, STATE_PATH)) ? JSON.parse(read(root, STATE_PATH)) : {};
    // Git-ignored files under these trees are local state, never canonical
    // sources; a failed query in a real checkout throws. This holds
    // for adopter renders too: a projection rendered before its source became
    // ignored stops being an output. Unchanged, it is left in place and never
    // written or deleted; edited, or with its source removed, it is reported as
    // a conflict (fail-safe).
    const isIgnored = ignoredFilter(root);
    for (const dir of ['.agents/skills', '.agents/roles', '.agents/core', '.agents/hooks', '.agents/templates', '.agents/adapters', '.agents/config']) {
        for (const abs of walkDir(path.join(root, dir), ['__tests__', '_helpers', 'node_modules'])) {
            const rel = path.relative(root, abs).replace(/\\/g, '/');
            if (isIgnored(rel)) continue;
            // Native command selectors are derived from existing authored workflows,
            // not new canonical skills to project back into Claude.
            if (abs.endsWith(`${path.sep}SKILL.md`) && !fs.existsSync(path.join(path.dirname(abs), 'references/workflow.md')) && (state[rel] || fs.readFileSync(abs, 'utf8').includes(COMMAND_NOTICE))) continue;
            files.push(rel);
        }
    }
    for (const rel of ['.agents/startup.md', '.agents/startup-reference.md', '.agents/README.md']) if (fs.existsSync(path.join(root, rel))) files.push(rel);
    if (fs.existsSync(path.join(root, '.agents/gate.config.json'))) files.push('.agents/gate.config.json');
    return files.sort();
}

function workflowMap(root, files = new Map()) {
    const rel = '.agents/adapters/workflows.json';
    return files.has(rel) ? JSON.parse(files.get(rel)) : fs.existsSync(path.join(root, rel)) ? JSON.parse(read(root, rel)) : {};
}

// Blocking PreToolUse hooks. Claude Code blocks a tool call only on exit status 2: every other
// status, a crash before the hook could exit 2 (a syntax error in a required module exits 1), a
// killed child and a hook that times out all let the call through. Their generated entry points
// therefore fail closed: anything but a clean exit 0 becomes exit 2, and the child is bounded by
// a spawn timeout shorter than the hook timeout in settings.json, because a synchronous stall
// inside the hook (a filesystem call on a dead mount) cannot be interrupted from within. The value
// is that spawn timeout in ms (null = unbounded, for hooks whose latency is not measured).
const FAIL_CLOSED_HOOKS = new Map([
    ['.agents/hooks/path-guardrail.cjs', 9000],
    ['.agents/hooks/guardrail.cjs', 9000],
    ['.agents/hooks/secret-scanner.cjs', null],
    ['.agents/hooks/commit-guard.cjs', null],
]);

// Imported modules retain their exports; executable entry points run as the
// actual main module with the original arguments, cwd and stdio. Native gate
// execution pins its project context so an inherited workshop root cannot select
// another checkout's commands or lock; imported helpers retain their root seam.
// Blocking hooks (FAIL_CLOSED_HOOKS) fail closed instead of passing the child's status through.
function compatibilityWrapper(source, output) {
    const runtimeDefault = output.startsWith('.codex/') ? "if (!process.env.AGENTS_RUNTIME && !process.env.AGENT_RUNTIME) process.env.AGENTS_RUNTIME = 'codex';\n" : '';
    const relative = path.posix.relative(path.posix.dirname(output), source);
    const gateEnvironment = source === '.agents/core/gate.js'
        ? ", env: { ...process.env, CLAUDE_PROJECT_DIR: require('path').resolve(__dirname, '..', '..'), AGENTS_PROJECT_DIR: require('path').resolve(__dirname, '..', '..') }"
        : '';
    const header = `#!/usr/bin/env node\n'use strict';\n// Generated compatibility entry point from ${source}.\n`;
    if (FAIL_CLOSED_HOOKS.has(source)) {
        const limit = FAIL_CLOSED_HOOKS.get(source);
        const timeout = limit === null ? '' : `, timeout: Number(process.env.HOOK_WRAPPER_TIMEOUT_MS) || ${limit}`;
        const label = path.posix.basename(source, '.cjs');
        return `${header}// Blocking hook: fail closed. Only a clean exit 0 passes; a crash, a spawn error, a signal or a timeout exits 2.\n${runtimeDefault}const entry = require('path').resolve(__dirname, ${JSON.stringify(relative)});\nif (require.main === module) {\n    const result = require('child_process').spawnSync(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true${timeout} });\n    if (result.error || result.signal || result.status === null) {\n        process.stderr.write('[${label}] BLOCKED (fail-closed): the hook did not finish (' + ((result.error && result.error.code) || result.signal || 'no exit status') + ').\\n');\n        process.exitCode = 2;\n    } else process.exitCode = result.status === 0 ? 0 : 2;\n} else module.exports = require(entry);\n`;
    }
    return `${header}${runtimeDefault}const entry = require('path').resolve(__dirname, ${JSON.stringify(relative)});\nif (require.main === module) {\n    const result = require('child_process').spawnSync(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true${gateEnvironment} });\n    if (result.error) throw result.error;\n    if (result.signal) process.kill(process.pid, result.signal);\n    else process.exitCode = result.status === null ? 1 : result.status;\n} else module.exports = require(entry);\n`;
}

function commandFiles(root) {
    // A Git-ignored local command must not become a generated selector skill
    // here or in an adopter.
    const isIgnored = ignoredFilter(root);
    return [...walkDir(path.join(root, '.claude/commands'), ['__tests__', '_helpers', 'node_modules'])]
        .filter(file => file.endsWith('.md'))
        .map(file => path.relative(root, file).replace(/\\/g, '/'))
        .filter(rel => !isIgnored(rel)).sort();
}

function commandEntries(root, commands = commandFiles(root), sources = canonicalFiles(root), excludedSkills = new Set()) {
    const entries = new Map();
    const names = new Set();
    for (const source of commands) {
        const name = source.slice('.claude/commands/'.length, -3).replace(/\//g, '-');
        if (names.has(name)) throw new Error(`shared-agents: command skill name collision: ${name}`);
        names.add(name);
        if (excludedSkills.has(name)) continue;
        // A migrated canonical skill already supplies the native selector.
        if (sources.includes(`.agents/skills/${name}/SKILL.md`)) continue;
        entries.set(`.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: "Run the ${name} workflow when explicitly requested. Uses the existing authored command and its completion rules."\n---\n\n${COMMAND_NOTICE}${source}; edit that source, then render. -->\n\n# ${name}\n\nRead \`${source}\` before acting, then follow its workflow using the user's arguments. Read referenced skills, templates and role instructions only when the current step needs them. Existing project instructions and user authorization apply.\n\n## Runtime adaptation\n\nFor Codex, read \`.agents/adapters/codex/execution.md\` and apply its native tool and model rules.\n`);
    }
    return entries;
}

/** Apply the same opt-out to canonical skills, legacy skills and command selectors. */
function isExcludedSkillPath(rel, excludedSkills, workflows = {}) {
    if (!excludedSkills?.size) return false;
    const skill = /^\.(?:agents|claude)\/skills\/([^/]+)\//.exec(rel);
    if (skill && excludedSkills.has(skill[1])) return true;
    const command = /^\.claude\/commands\/(.+)\.md$/.exec(rel);
    if (command && excludedSkills.has(command[1].replace(/\//g, '-'))) return true;
    return Object.entries(workflows).some(([name, dest]) => dest === rel && excludedSkills.has(name));
}

/** A role the project's profile does not ship: its canonical copy and both native projections. */
function isExcludedRolePath(rel, excludedRoles) {
    if (!excludedRoles?.size) return false;
    const role = /^\.agents\/roles\/([^/]+)\.md$/.exec(rel) || /^\.claude\/agents\/([^/]+)\.md$/.exec(rel) || /^\.codex\/agents\/([^/]+)\.toml$/.exec(rel);
    return Boolean(role && excludedRoles.has(role[1]));
}

/** Reuse the existing managed-block merger; adopter prose remains outside it. */
function syncStartupInstructions(root, options = {}) {
    if (!options.available && !fs.existsSync(path.join(root, '.agents/startup.md'))) return [];
    const { applyManagedBlock } = options;
    if (typeof applyManagedBlock !== 'function') throw new Error('Startup instruction sync requires the managed-block merger from its caller.');
    const directives = new Map([
        ['CLAUDE.md', '@.agents/startup.md'],
        ['AGENTS.md', 'Read `.agents/startup.md` before task work and retain its required rules on resume. Read `.agents/startup-reference.md` only for sections triggered by the current task; preserve project-owned instructions. In Codex, execute helper commands through `.codex/core/`; translate `.claude/core/` examples in shared guidance to that prefix.'],
    ]);
    const changed = [];
    // Preview both roots before writing either, including malformed marker errors.
    for (const [rel, content] of directives) {
        const dest = path.join(root, rel);
        assertNoSymlinkedAncestor(dest, root);
        if (fs.existsSync(dest) && fs.lstatSync(dest).isSymbolicLink()) throw new Error(`shared-agents: preserve symlinked project instructions: ${rel}`);
        if (applyManagedBlock(dest, content, { dryRun: true, containRoot: root, startup: true }) !== 'unchanged') changed.push(rel);
    }
    if (!options.dryRun) for (const rel of changed) applyManagedBlock(path.join(root, rel), directives.get(rel), { containRoot: root, startup: true });
    return changed;
}

/** Native paths managed by a canonical skill or role; other files stay legacy. */
function projectionPaths(root) {
    const out = new Set(commandEntries(root).keys());
    if (fs.existsSync(path.join(root, '.agents/adapters/codex/hooks-config.json'))) {
        out.add('.codex/hooks.json');
        out.add(HOOK_IDENTITIES_PATH);
    }
    for (const dest of Object.values(workflowMap(root))) out.add(dest);
    for (const rel of canonicalFiles(root)) {
        if (/^\.agents\/(core|hooks|templates)\//.test(rel)) out.add(rel.replace('.agents/', '.claude/'));
        if (/^\.agents\/(core|hooks)\//.test(rel)) out.add(rel.replace('.agents/', '.codex/'));
        if (rel.startsWith('.agents/config/') && !CANONICAL_ONLY_CONFIG.has(rel)) out.add(rel.replace('.agents/config/', '.claude/'));
        if (rel === '.agents/gate.config.json') out.add('.claude/gate.config.json');
        const skill = /^\.agents\/skills\/([^/]+)\/(.+)$/.exec(rel);
        if (skill) {
            out.add(`.claude/skills/${skill[1]}/${skill[2]}`);
            if (skill[1] === 'review-specialize' && skill[2] === 'SKILL.md') out.add('.claude/commands/review/specialize.md');
        }
        const role = /^\.agents\/roles\/([^/]+)\.md$/.exec(rel);
        if (role) { out.add(`.claude/agents/${role[1]}.md`); out.add(`.codex/agents/${role[1]}.toml`); }
    }
    return out;
}

function addMarkdownNotice(text, source) {
    const notice = `<!-- Generated from ${source}; edit the canonical source, then run node .claude/core/render-shared-agents.js. -->\n`;
    const match = /^---\n[\s\S]*?\n---\n/.exec(text);
    if (!match) throw new Error(`shared-agents: invalid frontmatter in ${source}`);
    return match[0] + '\n' + notice + text.slice(match[0].length).replace(/^\n+/, '\n');
}

/**
 * The canonical paths an output would be rendered from, mirroring the rules in
 * renderSharedAgents. Used only to tell a source that still exists on disk (hidden by
 * an ignore rule) from one that was removed.
 */
function candidateSourcesOf(output, workflows) {
    const candidates = [];
    if (output === '.codex/hooks.json' || output === HOOK_IDENTITIES_PATH) candidates.push('.agents/adapters/codex/hooks-config.json');
    let match;
    if ((match = /^\.claude\/skills\/([^/]+)\/(.+)$/.exec(output))) candidates.push(`.agents/skills/${match[1]}/${match[2]}`);
    if ((match = /^\.(?:claude|codex)\/(core|hooks)\/(.+)$/.exec(output))) candidates.push(`.agents/${match[1]}/${match[2]}`);
    if ((match = /^\.claude\/templates\/(.+)$/.exec(output))) candidates.push(`.agents/templates/${match[1]}`);
    if ((match = /^\.claude\/agents\/([^/]+)\.md$/.exec(output)) || (match = /^\.codex\/agents\/([^/]+)\.toml$/.exec(output))) candidates.push(`.agents/roles/${match[1]}.md`);
    if ((match = /^\.claude\/([^/]+)$/.exec(output))) candidates.push(`.agents/config/${match[1]}`);
    for (const [name, dest] of Object.entries(workflows || {})) {
        if (dest === output) candidates.push(`.agents/skills/${name}/references/workflow.md`, `.agents/skills/${name}/SKILL.md`);
    }
    return candidates;
}

/** Load adapter defaults and native overrides against the prospective tier map. */
function loadModelAdapter(root, runtime, files = new Map()) {
    const get = rel => files.has(rel) ? files.get(rel) : read(root, rel);
    const nativeRel = `.${runtime}/shared-agents.json`;
    const canonicalRel = `.agents/adapters/${runtime}/shared-agents.json`;
    const exists = rel => files.has(rel) || fs.existsSync(path.join(root, rel));
    const defaults = exists(canonicalRel) ? JSON.parse(get(canonicalRel)) : { roles: {} };
    const native = exists(nativeRel) ? JSON.parse(get(nativeRel)) : { roles: {} };
    const registries = [defaults.roles || {}, native.roles || {}];
    const tierRel = `.agents/adapters/${runtime}/model-tiers.json`;
    const usesTiers = registries.some(roles => Object.values(roles).some(settings => Object.hasOwn(settings, 'tier')));
    let tiers;
    if (usesTiers || exists(tierRel)) {
        tiers = JSON.parse(get(tierRel)).tiers;
        if (!tiers || Array.isArray(tiers) || typeof tiers !== 'object' || Object.keys(tiers).sort().join(',') !== 'audit,deep,fast,standard') {
            throw new Error(`shared-agents: ${tierRel} must define exactly the fast, standard, deep and audit tiers`);
        }
        for (const [tier, model] of Object.entries(tiers)) {
            if (model !== null && (typeof model !== 'string' || !model.trim() || model !== model.trim())) {
                throw new Error(`shared-agents: invalid model for ${runtime} tier ${tier}; use a model string or null`);
            }
        }
        if (runtime === 'claude' && tiers.audit === null) throw new Error('shared-agents: Claude audit tier must not be unassigned');
        // Validate declarations even when a project override shadows them.
        for (const roles of registries) for (const settings of Object.values(roles)) {
            if (Object.hasOwn(settings, 'tier') && (typeof settings.tier !== 'string' || !Object.hasOwn(tiers, settings.tier))) {
                throw new Error(`shared-agents: unknown ${runtime} tier ${JSON.stringify(settings.tier)}`);
            }
        }
    }
    const roles = {};
    for (const name of new Set(registries.flatMap(registry => Object.keys(registry)))) {
        const override = native.roles?.[name] || {};
        const settings = { ...defaults.roles?.[name], ...override };
        if (!Object.hasOwn(settings, 'tier')) { roles[name] = settings; continue; }
        // A native tier replaces an inherited legacy model; an explicit
        // native model always remains the project's chosen override.
        if (Object.hasOwn(override, 'tier') && !Object.hasOwn(override, 'model')) delete settings.model;
        const model = Object.hasOwn(settings, 'model') ? settings.model : tiers[settings.tier];
        if (runtime === 'claude' && model === null) throw new Error(`shared-agents: unassigned Claude tier ${settings.tier} for ${name}`);
        roles[name] = {};
        for (const [key, value] of Object.entries(settings)) {
            if (key === 'tier') {
                // Keep the historical model-field position and Claude bytes.
                if (model !== null) roles[name].model = model;
            } else if (key !== 'model') roles[name][key] = value;
        }
    }
    return { ...defaults, ...native, roles, tiers };
}

// Retirement may delete only toolkit-owned template files. These trees are the ones an update owns: a
// canonical skill, helper or hook, and the native projections rendered from them.
const RETIRED_OWNED_TREES = [
    /^\.agents\/(?:skills\/[^/]+|core|hooks)\//,
    /^\.claude\/(?:skills|core|hooks|commands)\//,
    /^\.codex\/(?:core|hooks)\//,
];
// Project-owned, local and state paths are refused even when the ledger or a digest list names them: the shared
// list (zone-classifier.js) plus the paths an update DOES write (settings merge, version marker, hook files,
// render ledger), which must never be deleted either.
const RETIRED_DENIED = [
    ...LOCAL_STATE_PATTERNS,
    /^\.(?:claude|codex)\/(?:settings[^/]*|version|hooks|hook-identities)\.json$/,
    /^\.agents\/render-state\.json$/,
];

/** Why a listed path may not be retired, or null when it is a toolkit-owned template file. */
function retiredPathProblem(rel, priorState) {
    if (typeof rel !== 'string' || !/^\.(?:agents|claude|codex)\/[^\\]+$/.test(rel) || rel.split('/').some(part => part === '..' || part === '.' || part === '')) return 'not a normalized path inside .agents/, .claude/ or .codex/';
    if (rel === STATE_PATH || rel === RETIRED_PATH || RETIRED_DENIED.some(re => re.test(rel))) return 'project-owned, local or state path';
    const zone = rel.startsWith('.agents/') ? classifySharedFile(rel) : classifyClaudeFile(rel.slice(rel.indexOf('/') + 1));
    if (zone !== 'template') return `${zone} zone, not toolkit-owned`;
    if (!RETIRED_OWNED_TREES.some(re => re.test(rel)) && !priorState[rel]) return 'outside the toolkit-owned trees and not recorded in the render ledger';
    return null;
}

/** Numeric dotted-version comparison; non-numeric suffixes are ignored. */
function compareVersions(a, b) {
    const parts = v => (/^\d+(?:\.\d+)*/.exec(String(v)) || ['0'])[0].split('.').map(Number);
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
    return 0;
}

const matchesShipped = (bytes, known) => known.includes(digest(bytes)) || known.includes(digest(bytes.toString('utf8')));

/** Active entries of the retired list for the toolkit version being installed (entries past `until` are ignored). */
function loadRetiredEntries(root, files, incoming) {
    if (!incoming && !files.has(RETIRED_PATH) && !fs.existsSync(path.join(root, RETIRED_PATH))) return [];
    const parsed = JSON.parse(incoming ? incoming.list : files.has(RETIRED_PATH) ? files.get(RETIRED_PATH) : read(root, RETIRED_PATH));
    if (!Array.isArray(parsed.retired)) throw new Error(`shared-agents: ${RETIRED_PATH} must define a retired array`);
    const versionRel = '.agents/config/version.json';
    const versionText = incoming ? incoming.version : files.has(versionRel) ? files.get(versionRel) : fs.existsSync(path.join(root, versionRel)) ? read(root, versionRel) : null;
    const version = versionText ? JSON.parse(versionText).version : null;
    return parsed.retired.filter(entry => !(version && entry && typeof entry.until === 'string' && compareVersions(version, entry.until) > 0));
}

/**
 * Plan the removal of toolkit-owned files the toolkit renamed or dropped (see RETIRED_PATH).
 * A listed file is removed only when its bytes are provably what the toolkit shipped: the
 * ledger digest recorded when it was rendered or accepted, or a listed historical digest.
 * Any other listed file that still exists (edited, unrecorded, behind a symlink, not a regular
 * file) is a conflict, so it is reported and never deleted. A listed file already gone only
 * has its ledger entry forgotten. Pure: it reads the checkout and removes nothing.
 */
function planRetirement(root, files, priorState, incoming) {
    const plan = { paths: new Set(), remove: new Set(), forget: new Set(), conflicts: [], reasons: {}, known: new Map() };
    const conflict = (rel, reason) => { plan.conflicts.push(rel); plan.reasons[rel] = reason; };
    const entries = loadRetiredEntries(root, files, incoming);
    for (const entry of entries) {
        const rel = entry && entry.path;
        const problem = retiredPathProblem(rel, priorState);
        if (problem) throw new Error(`shared-agents: invalid retired path ${JSON.stringify(rel)} in ${RETIRED_PATH}: ${problem}`);
        plan.paths.add(rel);
    }
    for (const entry of entries) {
        const rel = entry.path;
        const abs = path.join(root, rel);
        try { assertNoSymlinkedAncestor(abs, root); } catch (error) {
            if (!/symlink/i.test(error.message)) throw error;
            conflict(rel, 'a parent directory is a symlink'); continue;
        }
        const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (!stat) { plan.forget.add(rel); continue; }
        if (!stat.isFile()) { conflict(rel, 'not a regular file'); continue; }
        // A canonical source is removed only on an explicitly listed historical digest. The ledger records whatever an
        // update accepted, so for a mistakenly listed live source it would vouch for the current file.
        const known = (rel.startsWith('.agents/') ? [...(entry.digests || [])] : [priorState[rel], ...(entry.digests || [])]).filter(Boolean);
        plan.known.set(rel, known);
        if (matchesShipped(fs.readFileSync(abs), known)) plan.remove.add(rel);
        else conflict(rel, 'edited, or not a version the toolkit shipped');
    }
    return plan;
}

/** The successor named by a retired entry, for conflict messages; null when `rel` is not retired. */
function retiredReplacement(root, rel) {
    try {
        const entry = loadRetiredEntries(root, new Map()).find(e => e && e.path === rel);
        return entry ? (entry.replacedBy || 'the current toolkit equivalent') : null;
    } catch { return null; }
}

/** One conflict line for a retired file; shared by the render CLI and the updater. */
function describeRetiredConflict(root, rel, reasons = {}) {
    const replacement = retiredReplacement(root, rel);
    if (!replacement) return null;
    return `${rel} — retired toolkit file (${reasons[rel] || 'edited, or not a version the toolkit shipped'}); it is replaced by ${replacement}. Move any changes you want to keep there, delete this file, then update again`;
}

/**
 * Remove one planned file after re-verifying it at delete time, then prune the directories that
 * leaves empty inside its retired skill (never above the skill root). Returns 'removed', 'gone'
 * (already absent) or 'changed' (edited, replaced or unsafe since planning, so it is kept).
 */
function removeRetired(root, rel, known) {
    const abs = path.join(root, rel);
    try { assertNoSymlinkedAncestor(abs, root); } catch { return 'changed'; }
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) return 'gone';
    if (!stat.isFile()) return 'changed';
    let bytes;
    try { bytes = fs.readFileSync(abs); } catch (error) { return error.code === 'ENOENT' ? 'gone' : 'changed'; }
    if (!matchesShipped(bytes, known)) return 'changed';
    safeDelete(abs, root); // force: an already-removed file is not an error
    const skill = /^(\.(?:agents|claude)\/skills\/[^/]+)\//.exec(rel);
    if (skill) {
        for (let dir = path.posix.dirname(rel); dir.length >= skill[1].length; dir = path.posix.dirname(dir)) {
            const abs = path.join(root, dir);
            assertNoSymlinkedAncestor(abs, root);
            try { fs.rmdirSync(abs); } catch { break; } // rmdir refuses a non-empty directory
        }
    }
    return 'removed';
}

/** Render native surfaces without mutating canonical skills or role settings. */
function renderSharedAgents(root, options = {}) {
    root = path.resolve(root);
    const outputs = new Map();
    assertNoSymlinkedAncestor(path.join(root, STATE_PATH), root);
    const priorState = fs.existsSync(path.join(root, STATE_PATH)) ? JSON.parse(read(root, STATE_PATH)) : {};
    const files = options.files || new Map();
    // Both install and update preview prospective canonical copies here. A new
    // helper path can already be adopter-owned despite lacking a ledger entry.
    if (!priorState[HOOK_IDENTITIES_SOURCE]) {
        const existing = path.join(root, HOOK_IDENTITIES_SOURCE);
        assertNoSymlinkedAncestor(existing, root);
        const stat = fs.lstatSync(existing, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) throw new Error(`shared-agents: refusing symlinked ${HOOK_IDENTITIES_SOURCE}`);
        const incoming = files.has(HOOK_IDENTITIES_SOURCE) ? files.get(HOOK_IDENTITIES_SOURCE) : fs.readFileSync(path.join(__dirname, 'codex-hook-identities.js'));
        if (stat && digest(fs.readFileSync(existing)) !== digest(incoming)) {
            return { changed: [], conflicts: [HOOK_IDENTITIES_SOURCE] };
        }
    }
    const get = rel => files.has(rel) ? files.get(rel) : read(root, rel);
    const claude = loadModelAdapter(root, 'claude', files);
    const codex = loadModelAdapter(root, 'codex', files);
    const prose = (text, runtime) => renderModelProse(renderWorkflowRoutes(text), runtime, runtime === 'claude' ? claude.tiers : codex.tiers);
    const content = (source, runtime) => {
        const raw = files.has(source) ? files.get(source) : fs.readFileSync(path.join(root, source));
        return source.endsWith('.md') && /\{\{model-arg|```workflow-routes/.test(raw.toString()) ? prose(raw.toString(), runtime) : raw;
    };
    // A partial render (the version marker) touches nothing else, so it retires nothing.
    const retirement = options.onlyOutputs ? { paths: new Set(), remove: new Set(), forget: new Set(), conflicts: [], reasons: {}, known: new Map() } : planRetirement(root, files, priorState, options.incomingRetirement);
    // A retired path is never a source or a command to project, whether it is being removed or kept as a conflict.
    const retiring = rel => retirement.paths.has(rel);
    const sources = [...new Set([...canonicalFiles(root), ...files.keys()])].filter(rel => !retiring(rel)).sort();
    const commands = (options.commands || commandFiles(root)).filter(rel => !retiring(rel));
    for (const [rel, text] of commandEntries(root, commands, sources, options.excludedSkills)) outputs.set(rel, text);
    for (const [name, dest] of Object.entries(workflowMap(root, files))) {
        if (options.excludedSkills?.has(name)) continue;
        const source = `.agents/skills/${name}/references/workflow.md`;
        const metadataRel = '.agents/adapters/claude/workflow-metadata.json';
        const metadata = files.has(metadataRel) || fs.existsSync(path.join(root, metadataRel)) ? JSON.parse(get(metadataRel)) : {};
        if (sources.includes(source)) outputs.set(dest, metadata[name] ? addMarkdownNotice(`---\n${metadata[name]}\n---\n\n` + prose(get(source), 'claude'), source) : `<!-- Generated from ${source}; edit the canonical workflow, then render. -->\n` + prose(get(source), 'claude'));
        else if (sources.includes(`.agents/skills/${name}/SKILL.md`)) outputs.set(dest, addMarkdownNotice(prose(get(`.agents/skills/${name}/SKILL.md`), 'claude'), `.agents/skills/${name}/SKILL.md`));
    }
    for (const source of sources) {
        if (source === '.agents/adapters/codex/hooks-config.json') {
            const config = get(source);
            outputs.set('.codex/hooks.json', config);
            outputs.set(HOOK_IDENTITIES_PATH, JSON.stringify(hookIdentities(JSON.parse(config)), null, 2) + '\n');
            continue;
        }
        if (source === '.agents/adapters/claude/settings.json') {
            const native = '.claude/settings.json';
            const exists = fs.existsSync(path.join(root, native));
            // Native settings become project-owned as soon as their registered
            // defaults are edited. The section-aware updater still merges them.
            if (!exists || digest(read(root, native)) === digest(get(source)) || (priorState[native] && digest(read(root, native)) === priorState[native])) outputs.set(native, get(source));
            continue;
        }
        if (source === '.agents/config/guardrail-rules.project.yaml' || CANONICAL_ONLY_CONFIG.has(source)) continue;
        if (source.startsWith('.agents/config/')) { outputs.set(source.replace('.agents/config/', '.claude/'), files.has(source) ? files.get(source) : fs.readFileSync(path.join(root, source))); continue; }
        if (/^\.agents\/(core|hooks)\//.test(source)) {
            const native = source.replace('.agents/', '.codex/');
            outputs.set(native, /\.(js|cjs)$/.test(source) ? compatibilityWrapper(source, native) : files.has(source) ? files.get(source) : fs.readFileSync(path.join(root, source)));
        }
        if (/^\.agents\/(core|hooks|templates)\//.test(source)) {
            const output = source.replace('.agents/', '.claude/');
            outputs.set(output, /\.(js|cjs)$/.test(source) ? compatibilityWrapper(source, output) : files.has(source) ? files.get(source) : fs.readFileSync(path.join(root, source)));
            continue;
        }
        if (source === '.agents/gate.config.json') {
            outputs.set('.claude/gate.config.json', JSON.stringify(JSON.parse(get(source)), null, 2) + '\n');
            continue;
        }
        const skill = /^\.agents\/skills\/([^/]+)\/(.+)$/.exec(source);
        if (skill) {
            const [, name, rel] = skill;
            if (options.excludedSkills?.has(name)) continue;
            if (rel !== 'SKILL.md') {
                // Supporting scripts/assets remain ordinary files and resolve
                // relative to either runtime's native skill entry point.
                outputs.set(`.claude/skills/${name}/${rel}`, content(source, 'claude'));
                continue;
            }
            const text = get(source);
            if (field(parseAgentSections(text).frontmatter, 'name') !== name) throw new Error(`shared-agents: skill name must match ${name}`);
            const output = addMarkdownNotice(prose(text, 'claude'), source);
            outputs.set(`.claude/skills/${name}/SKILL.md`, output);
            if (name === 'review-specialize') outputs.set('.claude/commands/review/specialize.md', output);
            continue;
        }
        const role = /^\.agents\/roles\/([^/]+)\.md$/.exec(source);
        if (!role) continue;
        const name = role[1];
        if (options.excludedRoles?.has(name)) continue;
        const text = stripExcludedSkills(get(source), options.excludedSkills);
        const fm = parseAgentSections(text).frontmatter;
        if (field(fm, 'name') !== name) throw new Error(`shared-agents: role name must match ${name}`);
        if (/^(model|tools|disallowedTools|memory|permissionMode|maxTurns)\s*:/m.test(fm)) throw new Error(`shared-agents: runtime settings belong in native adapters, not ${source}`);
        const body = text.replace(/^---\n[\s\S]*?\n---\n+/, '');
        const identity = [`Canonical role source: ${source}.`];
        for (const key of ['nickname', 'aliases']) {
            if (extractFieldBlock(fm.split('\n'), key)) identity.push(`${key}: ${field(fm, key)}`);
        }
        const skills = extractSkillsList(fm.split('\n'))?.items || [];
        if (skills.length) {
            identity.push('Read these skills at the start of the task:');
            for (const skill of skills) {
                const canonical = `.agents/skills/${skill}/SKILL.md`;
                identity.push(`- ${sources.includes(canonical) ? canonical : `.claude/skills/${skill}/SKILL.md`}`);
            }
        }
        const native = Object.entries(claude.roles?.[name] || {}).map(([key, value]) => {
            if (!/^(model|tools|disallowedTools|memory|permissionMode|maxTurns)$/.test(key)) throw new Error(`shared-agents: unsupported Claude role setting ${key}`);
            return `${key}: ${JSON.stringify(value)}`;
        });
        outputs.set(`.claude/agents/${name}.md`, addMarkdownNotice(`---\n${fm}${native.length ? '\n' + native.join('\n') : ''}\n---\n\n${prose(body, 'claude')}`, source));
        const nativeCodex = Object.entries(codex.roles?.[name] || {}).map(([key, value]) => {
            if (!/^(model|model_reasoning_effort|sandbox_mode)$/.test(key) || typeof value !== 'string') throw new Error(`shared-agents: unsupported Codex role setting ${key}`);
            return `${key} = ${JSON.stringify(value)}`;
        });
        // JSON escaping is a subset of TOML basic-string escaping, including
        // quotes, backslashes and newlines in arbitrary Markdown instructions.
        outputs.set(`.codex/agents/${name}.toml`, [
            `# Generated from ${source}; edit the canonical source and render.`,
            `name = ${JSON.stringify(name)}`,
            `description = ${JSON.stringify(field(fm, 'description'))}`,
            ...nativeCodex,
            `developer_instructions = ${JSON.stringify(identity.join('\n') + '\n\n' + prose(body, 'codex'))}`,
            '',
        ].join('\n'));
    }

    const selected = rel => !options.deferredOutputs?.has(rel) && (!options.onlyOutputs || options.onlyOutputs.has(rel));
    // Deferred outputs retain their previous ledger entry until their caller
    // completes all phases (the updater's version is a sync-complete marker).
    for (const rel of outputs.keys()) if (!selected(rel)) outputs.delete(rel);
    for (const rel of outputs.keys()) assertNoSymlinkedAncestor(path.join(root, rel), root);

    for (const rel of retirement.paths) {
        if (outputs.has(rel)) throw new Error(`shared-agents: retired path ${JSON.stringify(rel)} in ${RETIRED_PATH} is still a current output of this toolkit`);
        // The incoming canonical sources are known only when installing; a checkout's own sources are never vouched for
        // by the ledger (see planRetirement), so a mistakenly listed one there is a conflict, not a deletion.
        if (options.files && files.has(rel)) throw new Error(`shared-agents: retired path ${JSON.stringify(rel)} in ${RETIRED_PATH} is still a canonical source of the toolkit being installed`);
    }
    const previous = priorState;
    const next = { ...previous };
    // An updater can replace a generated selector with an authored skill. Once
    // that canonical input is accepted, retire its old output-ledger entry.
    for (const rel of sources) if (/^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(rel) && !outputs.has(rel)) delete next[rel];
    for (const rel of [...retirement.remove, ...retirement.forget]) delete next[rel];
    // Canonical hashes are the updater's accepted-input baseline, not a record
    // of what was most recently rendered. Bootstrap missing entries for legacy
    // checkouts, then advance them only for the install/update's accepted files.
    // A local source edit followed by any render must remain detectable at sync.
    for (const rel of sources) if (/^\.agents\/(core|hooks|templates|config|adapters)\//.test(rel) && (files.has(rel) || !previous[rel])) next[rel] = digest(files.has(rel) ? files.get(rel) : fs.readFileSync(path.join(root, rel)));
    const result = { changed: [], conflicts: [...retirement.conflicts] };
    // Reported only when something is retiring, so a render with nothing to retire keeps its established result shape.
    if (retirement.remove.size) result.retired = [...retirement.remove].sort();
    if (retirement.conflicts.length) { result.retiredConflicts = [...retirement.conflicts]; result.retiredReasons = { ...retirement.reasons }; }
    // Metadata cannot consume a pending trust warning before the native
    // registrations change. A sidecar-only selection must describe installed hooks.
    if (outputs.has(HOOK_IDENTITIES_PATH) && !outputs.has('.codex/hooks.json')) {
        const nativePath = path.join(root, '.codex/hooks.json');
        assertNoSymlinkedAncestor(nativePath, root);
        const native = fs.lstatSync(nativePath, { throwIfNoEntry: false });
        if (native?.isSymbolicLink()) throw new Error('shared-agents: refusing symlinked .codex/hooks.json');
        const desired = JSON.parse(outputs.get(HOOK_IDENTITIES_PATH));
        const installed = native?.isFile() ? hookIdentities(JSON.parse(read(root, '.codex/hooks.json'))) : null;
        if (!installed || changedTrustHandlers(installed, desired) || changedTrustHandlers(desired, installed)) {
            return { changed: [], conflicts: ['.codex/hooks.json'] };
        }
    }
    if (outputs.has(HOOK_IDENTITIES_PATH) || outputs.has('.codex/hooks.json')) {
        const sidecar = path.join(root, HOOK_IDENTITIES_PATH);
        assertNoSymlinkedAncestor(sidecar, root);
        const existing = fs.lstatSync(sidecar, { throwIfNoEntry: false });
        if (existing?.isSymbolicLink()) throw new Error(`shared-agents: refusing symlinked ${HOOK_IDENTITIES_PATH}`);
        // This new output has no legacy adoption path. Even identical unmanaged
        // bytes belong to the adopter until explicitly resolved outside render.
        if (existing && !previous[HOOK_IDENTITIES_PATH]) {
            if (outputs.has(HOOK_IDENTITIES_PATH)) result.conflicts.push(HOOK_IDENTITIES_PATH);
        } else {
            const prior = existing ? JSON.parse(read(root, HOOK_IDENTITIES_PATH)) : null;
            const nextIdentities = hookIdentities(JSON.parse(get('.agents/adapters/codex/hooks-config.json')));
            const invalidated = changedTrustHandlers(prior, nextIdentities);
            if (invalidated) result.warnings = [`this change invalidates trust for ${invalidated} handlers`];
        }
    }
    // A ledger entry that is no longer an output is reported (its canonical source was removed, or the
    // output was edited). One case is not: the canonical source is still on disk but a project ignore
    // rule now hides it from the render, and the output is byte-for-byte what was rendered. Nothing
    // was edited and nothing was removed, so it neither conflicts nor is rewritten or deleted.
    const sourceHiddenByIgnoreAndOutputUnchanged = rel => {
        const sourceCandidates = candidateSourcesOf(rel, workflowMap(root, files));
        if (!sourceCandidates.some(source => fs.existsSync(path.join(root, source)))) return false;
        try {
            const bytes = fs.readFileSync(path.join(root, rel));
            return digest(bytes) === previous[rel] || digest(bytes.toString('utf8')) === previous[rel];
        } catch {
            return false; // unreadable: keep reporting it, as before
        }
    };
    for (const rel of Object.keys(previous)) if (selected(rel) && !isExcludedSkillPath(rel, options.excludedSkills, workflowMap(root, files)) && !isExcludedRolePath(rel, options.excludedRoles) && !outputs.has(rel) && !retiring(rel) && !retirement.conflicts.includes(rel) && rel !== '.claude/settings.json' && !rel.startsWith('.agents/') && fs.existsSync(path.join(root, rel)) && !sourceHiddenByIgnoreAndOutputUnchanged(rel)) result.conflicts.push(rel);
    // Outputs of a skill or role the project's selection now excludes are pruned: an
    // unedited one (its bytes match the ledger) is removed with its ledger entry; an
    // edited one is kept and reported, like any other edited output.
    const prune = [];
    for (const rel of Object.keys(previous)) {
        if (!selected(rel) || rel.startsWith('.agents/') || outputs.has(rel) || retiring(rel)) continue;
        if (!isExcludedSkillPath(rel, options.excludedSkills, workflowMap(root, files)) && !isExcludedRolePath(rel, options.excludedRoles)) continue;
        const abs = path.join(root, rel);
        assertNoSymlinkedAncestor(abs, root);
        if (!fs.existsSync(abs)) { delete next[rel]; continue; }
        if (matchesShipped(fs.readFileSync(abs), [previous[rel]])) prune.push(rel);
        else {
            result.conflicts.push(rel);
            (result.prunedConflicts ||= []).push(rel);
        }
    }
    if (prune.length) result.pruned = prune.sort();
    // Validate every output before any write: a conflict cannot leave the other
    // runtime silently updated while the edited projection stays behind.
    for (const [rel, content] of outputs) {
        const exists = fs.existsSync(path.join(root, rel));
        const current = exists ? (Buffer.isBuffer(content) ? fs.readFileSync(path.join(root, rel)) : read(root, rel)) : null;
        if (exists && digest(current) === digest(content)) { next[rel] = digest(content); continue; }
        if (exists && !options.force && !options.adoptPaths?.has(rel) && (!previous[rel] || digest(current) !== previous[rel])
            && !(options.shippedFrom && shippedBefore(options.shippedFrom, rel, digest(current)))) result.conflicts.push(rel);
        result.changed.push(rel);
        next[rel] = digest(content);
    }
    if (!options.dryRun && result.conflicts.length === 0) {
        for (const rel of result.changed) write(root, rel, outputs.get(rel));
        // Re-verified at delete time: a file edited since planning is kept, reported and keeps its ledger entry.
        for (const rel of retirement.remove) {
            if (removeRetired(root, rel, retirement.known.get(rel)) !== 'changed') continue;
            result.conflicts.push(rel);
            (result.retiredConflicts ||= []).push(rel);
            (result.retiredReasons ||= {})[rel] = 'edited while the update was running';
            result.retired = result.retired.filter(kept => kept !== rel);
            if (previous[rel] !== undefined) next[rel] = previous[rel];
        }
        // Re-verified at delete time, as for retired files.
        for (const rel of prune) {
            if (removeRetired(root, rel, [previous[rel]]) === 'changed') {
                result.conflicts.push(rel);
                (result.prunedConflicts ||= []).push(rel);
                result.pruned = result.pruned.filter(kept => kept !== rel);
            } else delete next[rel];
        }
        if (JSON.stringify(previous) !== JSON.stringify(next)) write(root, STATE_PATH, JSON.stringify(next, null, 2) + '\n');
    }
    return result;
}

/**
 * Ordinary update: reuse the existing content mergers before rendering. The
 * entire shared change is planned first, so dry-run and conflicts write nothing.
 * A legacy native role/skill can seed project-owned zones on its first update;
 * this relies on today's files, never on migration history.
 */
// Bytes the toolkit itself shipped at some earlier commit are no local edit, even when the
// target's render ledger recorded different bytes (a ledger left stale by a merge or an
// interrupted update). Looked up only for a conflict candidate, in the source's own git history.
const shippedCache = new Map();
const SHIPPED_HISTORY_LIMIT = 300;
const SHIPPED_GIT_TIMEOUT_MS = 60000;

// The history read must come from the source's own repository, never one a caller's environment redirects
// to (an updater run from a git hook has GIT_DIR pointing at the adopter's repository, whose own committed
// local edits would then count as "shipped").
function gitEnvWithoutOverrides() {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    return env;
}

// `git cat-file --batch` answers each requested object with "<oid> <type> <size>\n<bytes>\n", or
// "<name> missing\n" with no body when the path is absent at that commit.
function blobsFromCatFileBatch(output) {
    const blobs = [];
    let pos = 0;
    while (pos < output.length) {
        const eol = output.indexOf(0x0a, pos);
        if (eol < 0) break;
        const header = /^[0-9a-f]+ (\S+) (\d+)$/.exec(output.toString('utf8', pos, eol));
        pos = eol + 1;
        if (!header) continue;
        const size = Number(header[2]);
        if (header[1] === 'blob') blobs.push(output.subarray(pos, pos + size));
        pos += size + 1;
    }
    return blobs;
}

function shippedBefore(source, rel, fileDigest) {
    const key = `${source}\0${rel}`;
    if (!shippedCache.has(key)) {
        const seen = new Set();
        try {
            if (/[\n\0]/.test(rel)) throw new Error('path cannot be requested from git cat-file --batch');
            const { execFileSync } = require('child_process');
            const opts = { cwd: source, env: gitEnvWithoutOverrides(), windowsHide: true, timeout: SHIPPED_GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024 };
            const commits = execFileSync('git', ['log', '--format=%H', '-n', String(SHIPPED_HISTORY_LIMIT), '--', rel], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
            // One process reads every historical copy; a commit where the path is absent answers "missing".
            if (commits.length) {
                const output = execFileSync('git', ['cat-file', '--batch'], { ...opts, input: commits.map(commit => `${commit}:${rel}\n`).join(''), stdio: ['pipe', 'pipe', 'ignore'] });
                for (const blob of blobsFromCatFileBatch(output)) { seen.add(digest(blob)); seen.add(digest(blob.toString('utf8'))); }
            }
        } catch { /* not a git checkout, or git failed or timed out: no history to vouch for the bytes */ }
        shippedCache.set(key, seen);
    }
    return shippedCache.get(key).has(fileDigest);
}

function syncSharedAgents(source, target, options = {}) {
    const result = { copied: 0, merged: 0, skipped: 0, conflicts: [], warnings: [], changed: [] };
    const incoming = canonicalFiles(source);
    const sourceState = fs.existsSync(path.join(target, STATE_PATH)) ? JSON.parse(read(target, STATE_PATH)) : {};
    for (const rel of incoming) if (/^\.agents\/(core|hooks|templates|config|adapters)\//.test(rel) && sourceState[rel] && fs.existsSync(path.join(target, rel)) && digest(fs.readFileSync(path.join(target, rel))) !== sourceState[rel]
        // Bytes already equal to the incoming release are no local edit: an earlier update that stopped after copying them leaves exactly this.
        && digest(fs.readFileSync(path.join(target, rel))) !== digest(fs.readFileSync(path.join(source, rel)))
        && !shippedBefore(source, rel, digest(fs.readFileSync(path.join(target, rel))))) result.conflicts.push(rel);
    if (result.conflicts.length) return result;
    // A skill name introduced by a rename is new to every checkout, so anything already at it is the adopter's own
    // (the legacy-skill adoption below would otherwise overwrite it silently). A recorded native skill means the
    // toolkit itself installed it on an earlier update.
    let renamedSkills = [];
    try {
        renamedSkills = [...new Set(loadRetiredEntries(source, new Map()).map(entry => /^\.(?:agents|claude)\/skills\/([^/]+)\//.exec(entry.replacedBy || '')?.[1]).filter(Boolean))];
    } catch { /* an unreadable list is reported by the render that follows */ }
    for (const name of renamedSkills) {
        if (options.excludedSkills?.has(name)) continue;
        if (Object.keys(sourceState).some(rel => rel.startsWith(`.claude/skills/${name}/`) || rel === `.claude/commands/${name}.md`)) continue;
        const canonical = path.join(target, '.agents/skills', name);
        if (fs.existsSync(canonical)) {
            // Ours (an earlier update stopped after copying it) only if every file is one the new release ships, byte for byte.
            const shipped = new Set(incoming.filter(rel => rel.startsWith(`.agents/skills/${name}/`)));
            const foreign = [...walkDir(canonical)].some(abs => {
                const rel = path.relative(target, abs).replace(/\\/g, '/');
                return !shipped.has(rel) || digest(fs.readFileSync(abs)) !== digest(fs.readFileSync(path.join(source, rel)));
            });
            if (foreign) result.conflicts.push(`.agents/skills/${name}/`);
        } else if (fs.existsSync(path.join(target, '.claude/skills', name))) result.conflicts.push(`.claude/skills/${name}/`);
    }
    if (result.conflicts.length) return result;
    if (!incoming.length) return result;
    // The target's own copy of the retired list is the previous release's, so even this first preview needs the incoming one:
    // a file the new release retires would otherwise read as an orphan of a removed source.
    const listFile = path.join(source, RETIRED_PATH);
    const versionFile = path.join(source, '.agents/config/version.json');
    const incomingRetirement = fs.existsSync(listFile) ? { list: read(source, RETIRED_PATH), version: fs.existsSync(versionFile) ? read(source, '.agents/config/version.json') : null } : undefined;
    const before = renderSharedAgents(target, { dryRun: true, shippedFrom: source, excludedSkills: options.excludedSkills, excludedRoles: options.excludedRoles, deferredOutputs: options.deferredOutputs, incomingRetirement });
    if (before.conflicts.length) {
        result.conflicts = before.conflicts;
        if (before.prunedConflicts) result.prunedConflicts = before.prunedConflicts;
        return result;
    }
    const files = new Map();
    const adoptPaths = new Set();
    const migratedNative = new Map();
    const hashPath = path.join(source, '.agents/adapters/legacy-hashes.json');
    const legacyHashes = fs.existsSync(hashPath) ? JSON.parse(fs.readFileSync(hashPath, 'utf8')) : {};
    const managedLegacy = rel => fs.existsSync(path.join(target, rel)) && legacyHashes[rel]?.includes(digest(read(target, rel)));
    for (const rel of projectionPaths(source)) if (managedLegacy(rel)) adoptPaths.add(rel);
    const workflows = workflowMap(source);
    const pending = [];
    const queue = (rel, content, merged) => {
        const dest = path.join(target, rel);
        const current = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
        files.set(rel, content);
        if (current && digest(Buffer.isBuffer(content) ? current : current.toString('utf8')) === digest(content)) { result.skipped++; return; }
        pending.push([rel, content]);
        result.changed.push(rel);
        result[merged ? 'merged' : 'copied']++;
    };
    for (const rel of incoming) {
        const skill = /^\.agents\/skills\/([^/]+)\/(.+)$/.exec(rel);
        if (skill && options.excludedSkills?.has(skill[1])) { result.skipped++; continue; }
        if (isExcludedRolePath(rel, options.excludedRoles)) { result.skipped++; continue; }
        const zone = classifySharedFile(rel);
        if (zone === 'project-exception') { result.skipped++; continue; }
        const dest = path.join(target, rel);
        assertNoSymlinkedAncestor(dest, target);
        if (zone === 'project' && fs.existsSync(dest)) { result.skipped++; continue; }
        const role = /^\.agents\/roles\/([^/]+)\.md$/.exec(rel);
        let legacy = role ? `.claude/agents/${role[1]}.md` : skill ? `.claude/skills/${skill[1]}/${skill[2]}` : null;
        if (skill && skill[2] === 'references/workflow.md' && workflows[skill[1]]) legacy = workflows[skill[1]];
        // The old specialization front door was a slash command, before it
        // became a native skill. Its marked project additions survive adoption.
        if (rel === '.agents/skills/review-specialize/SKILL.md' && !fs.existsSync(path.join(target, legacy))) legacy = '.claude/commands/review/specialize.md';
        if (/^\.agents\/(core|hooks|templates|config)\//.test(rel) && !CANONICAL_ONLY_CONFIG.has(rel)) {
            const native = rel.startsWith('.agents/config/') ? rel.replace('.agents/config/', '.claude/') : rel.replace('.agents/', '.claude/');
            const nativeAbs = path.join(target, native);
            if (fs.existsSync(nativeAbs)) {
                const old = fs.readFileSync(nativeAbs);
                const incomingBytes = fs.readFileSync(path.join(source, rel));
                const sourceNative = path.join(source, native);
                if (digest(old) === digest(incomingBytes) || (fs.existsSync(sourceNative) && digest(old) === digest(fs.readFileSync(sourceNative)))) adoptPaths.add(native);
            }
        }
        const existing = fs.existsSync(dest) ? dest : legacy && fs.existsSync(path.join(target, legacy)) ? path.join(target, legacy) : null;
        if (existing) assertNoSymlinkedAncestor(existing, target);
        if (role && existing && !options.merge) {
            result.warnings.push(`${rel}: mixed zone; skipped under --no-merge (the default merge preserves role customizations)`);
            result.skipped++; continue;
        }
        let content = rel.endsWith('.md') ? read(source, rel) : fs.readFileSync(path.join(source, rel));
        if (role && existing) {
            const old = normalize(fs.readFileSync(existing, 'utf8'));
            const r = mergeAgentContent(content, old, options);
            content = r.content;
            if (existing !== dest) {
                const fm = parseAgentSections(old).frontmatter;
                const native = {};
                for (const key of ['model', 'tools', 'disallowedTools', 'memory', 'permissionMode', 'maxTurns']) {
                    if (!extractFieldBlock(fm.split('\n'), key)) continue;
                    const value = field(fm, key);
                    native[key] = key === 'maxTurns' ? Number(value) : value;
                }
                migratedNative.set(role[1], native);
                content = content.replace(/^<!-- Generated[^\n]*-->\n?/gm, '');
                adoptPaths.add(legacy);
            }
        } else if (role && rel.endsWith('.md')) {
            // A role the target does not have yet is written fresh. It still drops the skills the project
            // excludes; otherwise the next update (the merge path, which does) would rewrite it.
            content = stripExcludedSkills(content, options.excludedSkills);
        } else if ((skill || rel === '.agents/startup.md') && existing && options.merge && rel.endsWith('.md') && hasProjectAdditions(fs.readFileSync(existing, 'utf8'))) {
            const r = mergeSkillContent(content, fs.readFileSync(existing, 'utf8'));
            content = r.content;
            if (r.headSuppressed || r.orphans.length) result.warnings.push(`${rel}: ${r.headSuppressed ? 'head refresh suppressed' : 'orphaned project additions recovered'}`);
        }
        if (existing && existing !== dest && skill) {
            adoptPaths.add(`.claude/skills/${skill[1]}/${skill[2]}`);
            if (skill[2] === 'references/workflow.md' && (managedLegacy(legacy) || (options.merge && hasProjectAdditions(fs.readFileSync(existing, 'utf8'))))) adoptPaths.add(legacy);
            if (skill[1] === 'review-specialize') adoptPaths.add('.claude/commands/review/specialize.md');
        }
        queue(rel, content, Boolean(existing));
    }
    for (const runtime of ['claude', 'codex']) {
        const rel = `.${runtime}/shared-agents.json`;
        const src = path.join(source, rel);
        if (!fs.existsSync(src)) continue;
        const dest = path.join(target, rel);
        assertNoSymlinkedAncestor(dest, target);
        const defaults = JSON.parse(read(source, rel));
        const obj = fs.existsSync(dest) ? JSON.parse(read(target, rel)) : { ...defaults, roles: {} };
        obj.roles = { ...defaults.roles, ...obj.roles };
        // A project's native file starts as a copy of the defaults, so an entry still holding a value the
        // toolkit once shipped is not a project choice: it takes the current default. A value the project
        // wrote itself (anything not listed) is kept.
        for (const [name, fields] of Object.entries(RETIRED_NATIVE_DEFAULTS[runtime] || {})) {
            const current = obj.roles[name];
            const shipped = defaults.roles && defaults.roles[name];
            if (!current || !shipped) continue;
            for (const [field, retired] of Object.entries(fields)) {
                if (retired.includes(current[field]) && shipped[field] !== undefined && shipped[field] !== current[field]) obj.roles[name] = { ...obj.roles[name], [field]: shipped[field] };
            }
        }
        if (runtime === 'claude') for (const [name, native] of migratedNative) obj.roles[name] = { ...obj.roles[name], ...native };
        queue(rel, JSON.stringify(obj, null, 2) + '\n', fs.existsSync(dest));
    }
    // Canonical copies of excluded skills and roles: removed when every file is a version the
    // toolkit shipped (current or historic); a customised copy is project content, kept and reported.
    const canonicalPrune = [];
    const shippedCopy = rel => {
        const bytes = fs.readFileSync(path.join(target, rel));
        const current = path.join(source, rel);
        if (fs.existsSync(current) && matchesShipped(bytes, [digest(fs.readFileSync(current)), digest(read(source, rel))])) return true;
        return shippedBefore(source, rel, digest(bytes)) || shippedBefore(source, rel, digest(bytes.toString('utf8')));
    };
    for (const name of [...(options.excludedSkills || [])].sort()) {
        const dir = path.join(target, '.agents/skills', name);
        if (!fs.existsSync(path.join(source, '.agents/skills', name)) || !fs.existsSync(dir)) continue;
        assertNoSymlinkedAncestor(dir, target);
        const rels = [...walkDir(dir)].map(abs => path.relative(target, abs).replace(/\\/g, '/'));
        if (rels.every(shippedCopy)) canonicalPrune.push(...rels);
        else result.warnings.push(`.agents/skills/${name}/ — excluded by the project's skill selection but customised; kept (delete it by hand if unwanted)`);
    }
    for (const name of [...(options.excludedRoles || [])].sort()) {
        const rel = `.agents/roles/${name}.md`;
        if (!fs.existsSync(path.join(target, rel))) continue;
        assertNoSymlinkedAncestor(path.join(target, rel), target);
        if (shippedCopy(rel)) canonicalPrune.push(rel);
        else result.warnings.push(`${rel} — excluded by the project's skill selection but customised; kept (delete it by hand if unwanted)`);
    }
    const commands = commandFiles(source);
    const preview = renderSharedAgents(target, { incomingRetirement, shippedFrom: source, dryRun: true, files, adoptPaths, excludedSkills: options.excludedSkills, excludedRoles: options.excludedRoles, deferredOutputs: options.deferredOutputs, commands });
    result.warnings.push(...(preview.warnings || []));
    if (preview.retired) result.retired = preview.retired;
    if (preview.retiredConflicts) result.retiredConflicts = preview.retiredConflicts;
    if (preview.conflicts.length) {
        result.conflicts = preview.conflicts;
        if (preview.prunedConflicts) result.prunedConflicts = preview.prunedConflicts;
        result.copied = result.merged = 0; result.changed = []; return result;
    }
    result.changed.push(...preview.changed);
    if (canonicalPrune.length || preview.pruned) result.pruned = [...canonicalPrune, ...(preview.pruned || [])].sort();
    result.copied += preview.changed.length;
    if (!options.dryRun) {
        for (const [rel, content] of pending) write(target, rel, content);
        const rendered = renderSharedAgents(target, { incomingRetirement, shippedFrom: source, files, adoptPaths, excludedSkills: options.excludedSkills, excludedRoles: options.excludedRoles, deferredOutputs: options.deferredOutputs, commands });
        result.conflicts.push(...rendered.conflicts);
        if (rendered.prunedConflicts) result.prunedConflicts = rendered.prunedConflicts;
        const removed = [];
        if (rendered.conflicts.length === 0) {
            for (const rel of canonicalPrune) {
                if (!fs.existsSync(path.join(target, rel))) continue;
                // Re-verified at delete time: a copy edited since planning is kept.
                if (shippedCopy(rel) && removeRetired(target, rel, [digest(fs.readFileSync(path.join(target, rel)))]) !== 'changed') removed.push(rel);
                else result.warnings.push(`${rel} — changed while pruning; kept`);
            }
        }
        // Report only what was actually removed.
        result.pruned = [...removed, ...(rendered.pruned || [])].sort();
        if (!result.pruned.length) delete result.pruned;
    }
    return result;
}

module.exports = { compatibilityWrapper, FAIL_CLOSED_HOOKS, describeRetiredConflict, removeRetired, shippedBefore, planRetirement, loadModelAdapter, renderSharedAgents, syncSharedAgents, syncStartupInstructions, projectionPaths, canonicalFiles, commandFiles, workflowMap, isExcludedSkillPath, isExcludedRolePath, STATE_PATH };
