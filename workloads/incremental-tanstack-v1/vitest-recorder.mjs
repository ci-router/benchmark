// Vitest reporter of the incremental-v1 harness: writes the identity and outcome of every test a project actually ran
// to $INC_OUT/vitest/<project>.json. A cached Nx task replays its log without running Vitest, so it leaves no file.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function flatten(tasks, out) {
  for (const t of tasks ?? []) {
    if (t.type === 'test' || t.type === 'custom') {
      const state = t.result?.state;
      if (state === 'skip' || state === 'todo' || t.mode === 'skip' || t.mode === 'todo') continue;
      out.push({ id: `${t.file?.name ?? ''} > ${fullName(t)}`, state: state === 'pass' ? 'pass' : 'fail', retry: t.result?.retryCount ?? 0 });
    } else flatten(t.tasks, out);
  }
}

function fullName(t) {
  const names = [];
  for (let n = t; n && n.type !== undefined && n.name !== undefined; n = n.suite) if (n.name) names.unshift(n.name);
  return names.join(' > ');
}

export default class IncrementalRecorder {
  onFinished(files = []) {
    const dir = process.env.INC_OUT;
    if (!dir) return;
    const project = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).name;
    const tests = [];
    flatten(files, tests);
    const target = join(dir, 'vitest');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, `${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`), JSON.stringify({ project, tests }));
  }
}
