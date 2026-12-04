#!/usr/bin/env node
'use strict';

/**
 * project-run.js — drive a whole project, epic by epic, in one session (`/run-todo --project`).
 *
 * The master index (`docs/TODO_<Project>.md`, from /create-project-todo) lists every epic in build order with its
 * checklist. This helper reads it and every epic checklist, builds one story map across the project and answers
 * one question per step: what does the run do next? It never edits a TODO.
 *
 *   node .claude/core/project-run.js next   [--master PATH]   one action: create-checklist | run | complete
 *   node .claude/core/project-run.js plan   [--master PATH]   every epic with its counts and action
 *   node .claude/core/project-run.js gated  [--master PATH]   every story the run cannot do, with the reason
 *   node .claude/core/project-run.js record --epic N [--master PATH]   after an epic's run: progress, or stalled
 *   node .claude/core/project-run.js approve-later [--master PATH]    the owner's go for later-slice stories
 *
 * A story is RUNNABLE when it is open (`[ ]` or `[>]`), not owner-gated, not `[!]` blocked, not `[~]` deferred,
 * not in a later release slice without the owner's go, and every dependency is done or runnable. A story is
 * owner-gated when its `**Ownership:**` line says `owner-gated` (production owner is the person) or it carries an
 * `**Owner-gated:**` field. A story READY NOW is runnable with every dependency done.
 *
 * `next` walks the epics in master order and returns the first that is not done and either has no checklist yet
 * (create it, then run it) or has a story ready now. Nothing ready anywhere means `complete`: the run ends with
 * one report, everything built plus the `gated` list. An epic whose run made no progress is recorded `stalled`
 * by `record` and skipped, so the loop always ends. A story `record` has seen done stays done for the run: unticking it
 * in the checklist does not make it ready again, and `gated` lists it under `reopened`. Later findings are new work on
 * the story that uses the code.
 *
 * State (position, stalled epics, the later-slice go) lives in docs/.output/.state/project-run.json and survives a
 * context compaction; the master index and the checklists stay the source of truth for what is done.
 * Exit codes: 0 ok, 1 an error (no master index, unreadable TODO), 2 usage.
 */

const fs = require('fs');
const path = require('path');
const { checkReleaseSlices } = require('./release-slice');
const { storyBlock, ownerGate } = require('./plan-check');
const { readTodoFile } = require('./todo-completion');

const STATE_REL = 'docs/.output/.state/project-run.json';
const OPEN = new Set(['pending', 'in-progress']);
const USAGE = 'Usage: project-run.js next|plan|gated|record --epic N|approve-later [--master PATH] [--root DIR]';

// ── master index ────────────────────────────────────────────────────────────

/** The project's master index: the one docs/TODO_*.md, or the path given. */
function findMaster(root, given) {
    if (given) return path.resolve(root, given);
    const docs = path.join(root, 'docs');
    const found = fs.existsSync(docs) ? fs.readdirSync(docs).filter(n => /^TODO_.+\.md$/.test(n)) : [];
    if (found.length !== 1) throw new Error(found.length ? `several master indexes in docs/ (${found.join(', ')}); pass --master` : 'no master index docs/TODO_<Project>.md; create it with /create-project-todo');
    return path.join(docs, found[0]);
}

function splitRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
}

/**
 * The Epic Index table: rows of { epic, phase, title, status, checklist } in table order. The table is the one
 * whose header has an Epic column and a Checklist column; the status cell is `[x]` (done) or anything else.
 */
function parseMaster(text, masterPath) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
        if (!/^\s*\|/.test(lines[i]) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) continue;
        const header = splitRow(lines[i]).map(h => h.replace(/\*/g, '').toLowerCase());
        const col = name => header.findIndex(h => h === name || h.startsWith(name));
        const epicCol = col('epic');
        const checklistCol = col('checklist');
        if (epicCol < 0 || checklistCol < 0) continue;
        const statusCol = col('status');
        const titleCol = col('title');
        const phaseCol = col('phase');
        const epics = [];
        for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
            const cells = splitRow(lines[j]);
            const epic = (cells[epicCol] || '').replace(/\*/g, '').trim();
            if (!epic) continue;
            const link = /\]\(([^)]+)\)/.exec(cells[checklistCol] || '') || /`([^`]+\.md)`/.exec(cells[checklistCol] || '');
            const checklist = link ? path.resolve(path.dirname(masterPath), link[1].replace(/#.*$/, '')) : null;
            epics.push({
                epic,
                phase: phaseCol >= 0 ? cells[phaseCol] : '',
                title: titleCol >= 0 ? cells[titleCol] : '',
                done: statusCol >= 0 && /\[x\]|complete|done/i.test(cells[statusCol] || ''),
                checklist,
            });
        }
        return epics;
    }
    throw new Error('the master index has no Epic Index table (a table with Epic and Checklist columns)');
}

// ── stories across the project ──────────────────────────────────────────────

function titleOf(block, id) {
    const first = String(block || '').split(/\r?\n/)[0] || '';
    return first.replace(/^[#*\s-]*(?:Story\s+)?/i, '').replace(new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:—-]?\\s*`), '').replace(/\*+/g, '').trim();
}

/** Every story of every epic checklist, keyed by id. */
function loadStories(epics) {
    const stories = new Map();
    for (const e of epics) {
        if (!e.checklist || !fs.existsSync(e.checklist)) continue;
        const text = readTodoFile(e.checklist);
        for (const s of checkReleaseSlices(text).stories) {
            if (stories.has(s.id)) continue;
            const block = storyBlock(text, s.id);
            stories.set(s.id, { ...s, epic: e.epic, todo: e.checklist, gate: ownerGate(block), title: titleOf(block, s.id) });
        }
    }
    return stories;
}

/**
 * Classify every story. Returns id → { state, reason }, state one of done | runnable | gated | blocked | deferred |
 * later | waiting. Waiting means a dependency (directly or further back) cannot be done by the run.
 */
function classify(stories, { laterApproved = false } = {}) {
    const out = new Map();
    for (const [id, s] of stories) {
        if (s.status === 'done') out.set(id, { state: 'done' });
        else if (s.status === 'deferred') out.set(id, { state: 'deferred', reason: 'deferred ([~])' });
        else if (s.status === 'blocked') out.set(id, { state: 'blocked', reason: s.gate ? `owner-gated: ${s.gate}` : 'blocked ([!]); see its note' });
        else if (s.gate) out.set(id, { state: 'gated', reason: s.gate });
        else if (s.release === 'later' && !laterApproved) out.set(id, { state: 'later', reason: 'later release slice: needs the owner\'s go (project-run.js approve-later)' });
        else out.set(id, { state: 'runnable' });
    }
    // A dependency that the run cannot finish holds its dependants back; repeat until nothing changes.
    for (let changed = true; changed;) {
        changed = false;
        for (const [id, s] of stories) {
            if (out.get(id).state !== 'runnable') continue;
            const stuck = (s.dependencies || []).find(dep => {
                const d = out.get(dep);
                return d ? d.state !== 'done' && d.state !== 'runnable' : false;
            });
            if (stuck !== undefined) {
                out.set(id, { state: 'waiting', reason: `waits on ${stuck} (${out.get(stuck).state})` });
                changed = true;
            }
        }
    }
    return out;
}

const isReadyNow = (s, states) => states.get(s.id).state === 'runnable'
    && (s.dependencies || []).every(dep => !states.has(dep) || states.get(dep).state === 'done');

// ── state ───────────────────────────────────────────────────────────────────

function readState(root) {
    try { return JSON.parse(fs.readFileSync(path.join(root, STATE_REL), 'utf8')); } catch { return null; }
}

function writeState(root, state) {
    const file = path.join(root, STATE_REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
}

function freshState(master) {
    return { master, started: new Date().toISOString(), laterApproved: false, epics: {}, stalled: [] };
}

function stateFor(root, master) {
    const state = readState(root);
    return state && state.master === master ? state : freshState(master);
}

// ── commands ────────────────────────────────────────────────────────────────

function analyse(root, masterArg) {
    const master = findMaster(root, masterArg);
    const epics = parseMaster(readTodoFile(master), master);
    const state = stateFor(root, master);
    const stories = loadStories(epics);
    const closed = new Set(Object.values(state.epics).flatMap(e => e.doneIds || []));
    const reopened = [...stories.values()].filter(s => closed.has(s.id) && OPEN.has(s.status)).map(s => s.id);
    for (const id of reopened) stories.get(id).status = 'done';
    const states = classify(stories, { laterApproved: state.laterApproved });
    const rows = epics.map(e => {
        const mine = [...stories.values()].filter(s => s.epic === e.epic);
        const count = st => mine.filter(s => states.get(s.id).state === st).length;
        const hasChecklist = Boolean(e.checklist && fs.existsSync(e.checklist));
        const ready = mine.filter(s => isReadyNow(s, states)).map(s => s.id);
        const done = hasChecklist ? mine.length > 0 && mine.every(s => states.get(s.id).state === 'done') : e.done;
        let action = 'none';
        if (done) action = 'done';
        else if (state.stalled.includes(e.epic)) action = 'stalled';
        else if (!hasChecklist) action = 'create-checklist';
        else if (ready.length) action = 'run';
        return {
            epic: e.epic, phase: e.phase, title: e.title, checklist: e.checklist ? path.relative(root, e.checklist) : null, action,
            stories: mine.length, done: count('done'), runnable: count('runnable'), ready,
            gated: count('gated') + count('blocked'), waiting: count('waiting'), later: count('later'), deferred: count('deferred'),
        };
    });
    return { master, root, state, epics: rows, stories, states, reopened };
}

function next(root, masterArg) {
    const a = analyse(root, masterArg);
    const pick = a.epics.find(e => e.action === 'create-checklist' || e.action === 'run');
    if (!pick) {
        const left = a.epics.filter(e => e.action !== 'done').length;
        return { action: 'complete', master: path.relative(root, a.master), epicsDone: a.epics.length - left, epicsWithOwnerSteps: left };
    }
    return { action: pick.action, epic: pick.epic, title: pick.title, todo: pick.checklist, ready: pick.ready, master: path.relative(root, a.master) };
}

function gated(root, masterArg) {
    const a = analyse(root, masterArg);
    const items = [];
    for (const [id, s] of a.stories) {
        const st = a.states.get(id);
        if (st.state === 'done' || st.state === 'runnable') continue;
        items.push({ story: id, epic: s.epic, title: s.title, state: st.state, reason: st.reason, todo: path.relative(root, s.todo) });
    }
    const missing = a.epics.filter(e => e.action === 'stalled').map(e => ({ epic: e.epic, title: e.title, state: 'stalled', reason: 'a run of this epic made no progress; read its plan and run record' }));
    return { owner: items.filter(i => i.state === 'gated' || i.state === 'blocked' || i.state === 'later'), held: items.filter(i => i.state === 'waiting' || i.state === 'deferred'), stalled: missing, reopened: a.reopened };
}

function record(root, masterArg, epic) {
    const a = analyse(root, masterArg);
    const row = a.epics.find(e => e.epic === String(epic));
    if (!row) throw new Error(`epic ${epic} is not in the master index`);
    const state = a.state;
    const prev = state.epics[row.epic];
    const progressed = !prev || row.done > prev.done;
    const doneIds = [...a.stories.values()].filter(s => s.epic === row.epic && s.status === 'done').map(s => s.id);
    state.epics[row.epic] = { done: row.done, doneIds, runs: (prev ? prev.runs : 0) + 1, at: new Date().toISOString() };
    if (!progressed && row.ready.length && !state.stalled.includes(row.epic)) state.stalled.push(row.epic);
    writeState(root, state);
    return { epic: row.epic, done: row.done, stories: row.stories, progressed, stalled: state.stalled.includes(row.epic) };
}

function approveLater(root, masterArg) {
    const master = findMaster(root, masterArg);
    const state = stateFor(root, master);
    state.laterApproved = true;
    writeState(root, state);
    return { laterApproved: true };
}

function main(argv = process.argv.slice(2)) {
    const [cmd, ...rest] = argv;
    const opt = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
    const root = path.resolve(opt('--root') || process.cwd());
    const master = opt('--master');
    let out;
    try {
        if (cmd === 'next') out = next(root, master);
        else if (cmd === 'plan') { const a = analyse(root, master); out = { master: path.relative(root, a.master), epics: a.epics }; }
        else if (cmd === 'gated') out = gated(root, master);
        else if (cmd === 'record') {
            if (!opt('--epic')) { console.error(USAGE); return 2; }
            out = record(root, master, opt('--epic'));
        } else if (cmd === 'approve-later') out = approveLater(root, master);
        else { console.error(USAGE); return 2; }
    } catch (err) {
        console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
        return 1;
    }
    console.log(JSON.stringify(out, null, 2));
    return 0;
}

if (require.main === module) process.exitCode = main();

module.exports = { parseMaster, ownerGate, classify, loadStories, analyse, next, gated, record, approveLater, findMaster, main, STATE_REL };
