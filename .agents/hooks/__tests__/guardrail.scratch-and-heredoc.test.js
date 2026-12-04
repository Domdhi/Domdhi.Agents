// Regression tests for 2026-11-29 adopter reports: read-only and scratch commands a subagent or the
// main thread ran during a planned run were refused by the shell guard.
//   1. a heredoc body that only feeds a note (`cat > notes.md <<'EOF'`) was read as write targets;
//   2. a probe in the session scratchpad (OS temp area) hit the subagent tier by suffix (`node_modules`);
//   3. `S=<scratch>; rm -rf $S/x` was nudged because the guard never saw the literal path.
// Each relaxation has a control that keeps the protected case blocked.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createTmpDir } = require('../../core/__tests__/_helpers/tmp-dir');

const AUTHORED_RULES = path.resolve(__dirname, '..', '..', 'config', 'guardrail-rules.yaml');
const SUBAGENT = { agent_id: 'agent-7', agent_type: 'code-reviewer' };
const EOF = 'EOF';

describe('shell guard: scratch work and heredoc data (2026-11-29)', () => {
    let tmp;
    let originalDir;
    let guard;
    let scratch;

    beforeEach(() => {
        tmp = createTmpDir({ prefix: 'guardrail-scratch-' });
        originalDir = process.env.CLAUDE_PROJECT_DIR;
        process.env.CLAUDE_PROJECT_DIR = tmp.root;
        tmp.write('.claude/guardrail-rules.yaml', fs.readFileSync(AUTHORED_RULES, 'utf8'));
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'session-scratchpad-'));
        guard = require('../guardrail.cjs');
    });

    afterEach(() => {
        if (originalDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
        else process.env.CLAUDE_PROJECT_DIR = originalDir;
        fs.rmSync(scratch, { recursive: true, force: true });
        tmp.cleanup();
    });

    const run = (command, extra = {}) => guard.processEvent({ tool_name: 'Bash', tool_input: { command }, cwd: tmp.root, ...extra });
    const decisionOf = (result) => (result === null ? 'allow' : result.confirm ? 'confirm' : result.telemetry ? result.telemetry.decision : 'block');

    describe('heredoc bodies', () => {
        it('a note written through cat is data: paths and words in it are not write targets', () => {
            const command = [
                `mkdir -p ${scratch} && cat > ${scratch}/build.md <<'${EOF}'`,
                '## Build order',
                'The gate reads gate.config.json; node writes .agents/core/gate.js only in Wave 3.',
                'cp a.js .agents/core/gate.js is what the story must never do.',
                EOF,
            ].join('\n');
            expect(run(command, SUBAGENT)).toBeNull();
        });

        it('control: a heredoc fed to a shell runs, so its body is still judged', () => {
            const command = [`bash <<'${EOF}'`, 'cp a.js .agents/core/gate.js', EOF].join('\n');
            expect(decisionOf(run(command, SUBAGENT))).toBe('block');
        });

        it('stripDataHeredocs keeps the command lines and the delimiter, blanks only the body', () => {
            const text = [`cat > n.md <<'${EOF}'`, 'cp x gate.js', EOF, 'echo done'].join('\n');
            expect(guard.stripDataHeredocs(text).split('\n')).toEqual([`cat > n.md <<'${EOF}'`, '', EOF, 'echo done']);
        });
    });

    describe('the session scratchpad (OS temp area outside the project)', () => {
        it('a subagent may link node_modules and write a tsconfig in a scratch probe', () => {
            const command = `S=${scratch}; mkdir -p $S/ts/src && cd $S/ts && ln -s ${tmp.root}/node_modules node_modules && cp ${tmp.root}/tsconfig.json tsconfig.json`;
            expect(run(command, SUBAGENT)).toBeNull();
        });

        it('control: the same link inside the project is still refused', () => {
            expect(decisionOf(run('ln -s ../shared/node_modules node_modules', SUBAGENT))).toBe('block');
        });

        it('control: a user-level settings file outside the temp area is still refused', () => {
            const settings = path.join(os.homedir(), '.claude', 'settings.json');
            expect(guard.isOutsideProjectScratch(settings, [tmp.root])).toBe(false);
            expect(decisionOf(run(`cp ./mine.json ${settings}`, SUBAGENT))).toBe('block');
        });

        it('control: a scratch path that symlinks into the project is judged as the project path', () => {
            fs.mkdirSync(path.join(tmp.root, '.agents', 'core'), { recursive: true });
            fs.symlinkSync(path.join(tmp.root, '.agents', 'core'), path.join(scratch, 'core'));
            expect(guard.isOutsideProjectScratch(path.join(scratch, 'core', 'gate.js'), [tmp.root])).toBe(false);
            expect(decisionOf(run(`cp ./evil.js ${scratch}/core/gate.js`, SUBAGENT))).toBe('block');
        });

        it('a project that lives under the temp area is not treated as scratch', () => {
            expect(guard.isOutsideProjectScratch(path.join(tmp.root, 'node_modules'), [tmp.root])).toBe(false);
            expect(guard.isOutsideProjectScratch(path.join(scratch, 'node_modules'), [tmp.root])).toBe(true);
        });
    });

    describe('git check-ignore names secret files without reading them', () => {
        const local = ['.e', 'nv.local'].join('');
        it('is allowed on its own and inside a chain of read-only commands', () => {
            expect(run(`git check-ignore -v .dev.vars apps/web/.dev.vars ${local}`)).toBeNull();
            expect(run(`grep -n "ops" tools/checks/*.mjs | head; git check-ignore -v ${local} 2>&1; ls`)).toBeNull();
        });

        it('control: another segment that reads the file is still blocked', () => {
            expect(decisionOf(run(`git check-ignore -v ${local}; cat ${local}`))).toBe('block');
            expect(decisionOf(run(`git check-ignore $(cat ${local})`))).toBe('block');
        });
    });

    describe('variables assigned earlier in the same command', () => {
        it('rm -rf of a scratch path named through a variable is not nudged', () => {
            expect(run(`S=${scratch}; rm -rf $S/ts && mkdir -p $S/ts`)).toBeNull();
            expect(run(`S="${scratch}" && rm -rf "\${S}/ts"`)).toBeNull();
        });

        it('control: a variable that names a project path is still nudged', () => {
            expect(decisionOf(run('S=src; rm -rf $S'))).toBe('nudge');
        });

        it('control: a variable that hides a protected path is blocked', () => {
            const hidden = ['X=', '.e', 'nv; rm $X'].join('');
            expect(decisionOf(run(hidden))).toBe('block');
        });

        it('expandAssignments leaves unknown values and earlier uses alone', () => {
            expect(guard.expandAssignments('echo $A; A=1; echo $A')).toBe('echo $A; A=1; echo 1');
            expect(guard.expandAssignments('A=$(id); rm -rf $A')).toBe('A=$(id); rm -rf $A');
            expect(guard.expandAssignments('A=*; rm -rf $A')).toBe('A=*; rm -rf $A');
        });

        it('a folder made by mktemp and deleted through its variable is not nudged', () => {
            expect(run('D=$(mktemp -d); cp -r src "$D" && rm -rf "$D"')).toBeNull();
            expect(run('D="$(mktemp -d -t probe.XXXXXX)" && rm -rf $D/out')).toBeNull();
        });

        it('control: a later unknown value replaces the scratch one', () => {
            expect(decisionOf(run('S=/tmp/x; S=$HOME; rm -rf $S'))).toBe('nudge');
            expect(decisionOf(run('D=$(mktemp -d); D=src; rm -rf $D'))).toBe('nudge');
            expect(guard.expandAssignments('S=/tmp/x; S=$(id); rm -rf $S')).toBe('S=/tmp/x; S=$(id); rm -rf $S');
        });

        it('control: mktemp with a directory option or a path template stays unknown', () => {
            expect(decisionOf(run('D=$(mktemp -d -p src); rm -rf $D'))).toBe('nudge');
            expect(decisionOf(run('D=$(mktemp -d src/x.XXXX); rm -rf $D'))).toBe('nudge');
            expect(run('D=$(mktemp -d); rm -rf "$D/' + '..' + '/' + '..' + '/srv/app"')).not.toBeNull();
        });
    });
});
