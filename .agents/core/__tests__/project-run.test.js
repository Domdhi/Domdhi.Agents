// Tests for .agents/core/project-run.js — the whole-project driver behind `/run-todo --project`.
// Fixtures: a master index with an Epic Index table and epic checklists in the Story Index + bullet-story form
// that release-slice.js and plan-check.js read.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const pr = require('../project-run');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-run-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const write = (rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };

const HEADER = '| Story | Title | Size | Release | Tier | Wave | Status | Dependencies |\n|---|---|---|---|---|---|---|---|\n';

/** stories: { id, status?, deps?, release?, owner? (an Ownership line), gate? (an Owner-gated field) } */
function checklist(epic, stories) {
    let out = `# Epic ${epic}: Fixture\n\n## Story Index\n\n${HEADER}`;
    for (const s of stories) out += `| ${s.id} | Title ${s.id} | S | ${s.release || 'core'} | standard | 1 | ${s.status || '[ ]'} | ${s.deps || 'None'} |\n`;
    out += `\n### Epic ${epic}: Fixture\n\n`;
    for (const s of stories) {
        out += `* **Story ${s.id} (S): Title ${s.id}**\n  * **Dependencies:** ${s.deps || 'None'}\n`;
        if (s.owner) out += `  * **Ownership:** ${s.owner}\n`;
        if (s.gate) out += `  * **Owner-gated:** ${s.gate}\n`;
        out += '\n';
    }
    return out;
}

function master(rows) {
    let out = '# Fixture: Master Implementation Index\n\n## Epic Index\n\n| Epic | Phase | Title | Stories | Est. Hours | Status | Checklist |\n|---:|:---:|---|:---:|---:|:---:|---|\n';
    for (const r of rows) out += `| ${r.epic} | ${r.phase || 1} | ${r.title || `Epic ${r.epic}`} | 1 | 1 | ${r.status || '[ ]'} | ${r.checklist ? `[${r.checklist}](${r.checklist})` : '—'} |\n`;
    return write('docs/TODO_Fixture.md', out);
}

describe('parseMaster', () => {
    it('reads the Epic Index rows in order with their checklist paths and done status', () => {
        const file = master([{ epic: '0', status: '[x]', checklist: 'work/todo/TODO_epic00.md' }, { epic: '1', checklist: 'work/todo/TODO_epic01.md' }, { epic: '2' }]);
        const epics = pr.parseMaster(fs.readFileSync(file, 'utf8'), file);
        expect(epics.map(e => [e.epic, e.done, e.checklist && path.relative(root, e.checklist)])).toEqual([
            ['0', true, 'docs/work/todo/TODO_epic00.md'], ['1', false, 'docs/work/todo/TODO_epic01.md'], ['2', false, null],
        ]);
    });

    it('refuses a master index with no Epic Index table', () => {
        expect(() => pr.parseMaster('# nothing here\n', '/x/TODO_X.md')).toThrow(/no Epic Index table/);
    });
});

describe('next: one action at a time, in master order', () => {
    it('skips owner-gated stories and their dependants, runs the next epic with a story ready now', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [
            { id: 'A1.1', owner: 'production the owner (owner-gated; creates the account)' },
            { id: 'A1.2', gate: 'the owner signs the DNS change' },
        ]));
        write('docs/work/todo/TODO_epic02.md', checklist(2, [
            { id: 'A2.1', deps: 'Story A1.1' },          // waits on an owner-gated story
            { id: 'A2.2' },                               // ready now
            { id: 'A2.3', deps: 'Story A2.2' },          // runnable after A2.2
        ]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }, { epic: '2', checklist: 'work/todo/TODO_epic02.md' }]);

        expect(pr.next(root)).toMatchObject({ action: 'run', epic: '2', todo: 'docs/work/todo/TODO_epic02.md', ready: ['A2.2'] });
        const g = pr.gated(root);
        expect(g.owner.map(i => [i.story, i.state])).toEqual([['A1.1', 'gated'], ['A1.2', 'gated']]);
        expect(g.owner[1].reason).toBe('the owner signs the DNS change');
        expect(g.held.map(i => [i.story, i.state, i.reason])).toEqual([['A2.1', 'waiting', 'waits on A1.1 (gated)']]);
    });

    it('asks for a missing checklist before running that epic', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1', status: '[x]' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }, { epic: '2', title: 'Store schema' }]);
        expect(pr.next(root)).toMatchObject({ action: 'create-checklist', epic: '2', title: 'Store schema' });
    });

    it('is complete when only owner steps are left, and counts them', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1', status: '[x]' }, { id: 'A1.2', status: '[!]' }, { id: 'A1.3', release: 'later' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }]);
        expect(pr.next(root)).toMatchObject({ action: 'complete', epicsDone: 0, epicsWithOwnerSteps: 1 });
        expect(pr.gated(root).owner.map(i => [i.story, i.state])).toEqual([['A1.2', 'blocked'], ['A1.3', 'later']]);
    });

    it('runs later-slice stories once the owner approves the later slice', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1', release: 'later' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }]);
        expect(pr.next(root).action).toBe('complete');
        pr.approveLater(root);
        expect(pr.next(root)).toMatchObject({ action: 'run', epic: '1', ready: ['A1.1'] });
    });

    it('waits for a dependency in a later epic instead of picking an epic with nothing ready', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1', deps: 'Story A2.1' }]));
        write('docs/work/todo/TODO_epic02.md', checklist(2, [{ id: 'A2.1' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }, { epic: '2', checklist: 'work/todo/TODO_epic02.md' }]);
        expect(pr.next(root)).toMatchObject({ action: 'run', epic: '2' });
    });
});

describe('record: progress and stalls survive in the state file', () => {
    it('marks an epic stalled when a run made no progress, and next then skips it', () => {
        const todo = write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1' }, { id: 'A1.2' }]));
        write('docs/work/todo/TODO_epic02.md', checklist(2, [{ id: 'A2.1' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }, { epic: '2', checklist: 'work/todo/TODO_epic02.md' }]);

        expect(pr.record(root, undefined, '1')).toMatchObject({ progressed: true, stalled: false });
        fs.writeFileSync(todo, checklist(1, [{ id: 'A1.1', status: '[x]' }, { id: 'A1.2' }]));
        expect(pr.record(root, undefined, '1')).toMatchObject({ done: 1, progressed: true, stalled: false });
        expect(pr.record(root, undefined, '1')).toMatchObject({ progressed: false, stalled: true });

        expect(pr.next(root)).toMatchObject({ action: 'run', epic: '2' });
        expect(pr.gated(root).stalled.map(s => s.epic)).toEqual(['1']);
        expect(fs.existsSync(path.join(root, pr.STATE_REL))).toBe(true);
    });

    it('read-only commands never write state', () => {
        write('docs/work/todo/TODO_epic01.md', checklist(1, [{ id: 'A1.1' }]));
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }]);
        pr.next(root); pr.gated(root); pr.analyse(root);
        expect(fs.existsSync(path.join(root, pr.STATE_REL))).toBe(false);
    });
});

describe('findMaster', () => {
    it('needs exactly one docs/TODO_*.md unless --master is given', () => {
        expect(() => pr.findMaster(root)).toThrow(/no master index/);
        write('docs/TODO_A.md', '#');
        write('docs/TODO_B.md', '#');
        expect(() => pr.findMaster(root)).toThrow(/several master indexes/);
        expect(pr.findMaster(root, 'docs/TODO_A.md')).toBe(path.join(root, 'docs/TODO_A.md'));
    });
});

describe('a recorded story stays done', () => {
    it('never runs a story that was unticked after its epic was recorded', () => {
        const file = 'docs/work/todo/TODO_epic01.md';
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }]);
        write(file, checklist(1, [{ id: 'A1.1', status: '[x]' }]));
        pr.record(root, undefined, '1');

        write(file, checklist(1, [{ id: 'A1.1' }]));
        expect(pr.next(root)).toMatchObject({ action: 'complete' });
        expect(pr.gated(root).reopened).toEqual(['A1.1']);
    });

    it('still runs a new story added to a recorded epic', () => {
        const file = 'docs/work/todo/TODO_epic01.md';
        master([{ epic: '1', checklist: 'work/todo/TODO_epic01.md' }]);
        write(file, checklist(1, [{ id: 'A1.1', status: '[x]' }]));
        pr.record(root, undefined, '1');

        write(file, checklist(1, [{ id: 'A1.1', status: '[x]' }, { id: 'A1.2' }]));
        expect(pr.next(root)).toMatchObject({ action: 'run', ready: ['A1.2'] });
    });
});
