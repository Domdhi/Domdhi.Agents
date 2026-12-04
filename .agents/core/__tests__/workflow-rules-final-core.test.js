// Final core review (M4 remedy text, m1 evolve apply wiring, m3 protected-path dispatch rule): the workflow prose that
// tells the Main Agent what to do must match what the helpers actually do. These pin the load-bearing wording.

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (skill) => fs.readFileSync(path.resolve(`.agents/skills/${skill}/references/workflow.md`), 'utf8');
const RUN_TODO = read('run-todo');
const DO = read('do');
const TODO = read('todo');
const EVOLVE = read('review-evolve-skills');

describe('m1: the evolve apply step runs the protected-set diff check', () => {
  const step6 = EVOLVE.slice(EVOLVE.indexOf('### Step 6'));

  it('records the base and a baseline outside the repository before the edit, then checks, before rendering', () => {
    const snapshot = step6.indexOf('improvement-scope.js snapshot --base "$base" --out');
    const check = step6.indexOf('improvement-scope.js check --base "$base" --target <skill-name> --baseline');
    const render = step6.indexOf('render-shared-agents.js\n');
    expect(snapshot).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(snapshot);
    expect(render).toBeGreaterThan(check);
  });

  it('stops on any non-zero exit and names the real exit codes (1 refused, 2 could not run)', () => {
    expect(step6).toContain('Any non-zero exit stops here: exit 1 lists the refused paths');
    expect(step6).toContain('exit 2 means the check could not run');
    expect(step6).toContain('Never render, commit or claim the change applied past a non-zero check');
  });
});

describe('m3: a story on a protected path is never dispatched to an implementer subagent', () => {

  it('the /todo Ownership line carries the same rule', () => {
    const line = TODO.split('\n').find((l) => l.includes('**Ownership:** production {agent type}'));
    expect(line).toBeDefined();
    expect(line).toContain('`guardrail:subagentReadOnlyPaths`');
    expect(line).toContain('names the Main Agent as its production owner');
    expect(line).toContain('scratch-copy patch');
  });
});

it.each([['do', DO], ['run-todo', RUN_TODO], ['sweep', read('sweep')]])('%s stays about a page: to add something, take something out', (_name, text) => {
  expect(Buffer.byteLength(text)).toBeLessThan(6000);
});
