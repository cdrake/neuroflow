// npm run test:gallery   (node --test "gallery/scripts/*.test.mjs")
// Exercises python_tool.mjs through the session contract: against a fake
// interpreter (a node script posing as `python`) for the adapter's own logic,
// against the real python3 with the `neuroflow` helper, and with NiBabel when
// it is importable there. DIPY-backed tools have their own test file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const adapter = join(here, 'python_tool.mjs');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'python-tool-')));

// ---- a minimal NIfTI-1 file (header + zero data) --------------------------------
function writeNifti(path, dim = [4, 3, 2], pixdim = [1.5, 2, 2.5], values = null) {
  const h = Buffer.alloc(348);
  h.writeInt32LE(348, 0);
  h.writeInt16LE(dim.length, 40);
  dim.forEach((d, i) => h.writeInt16LE(d, 42 + 2 * i));
  h.writeInt16LE(values ? 4 : 16, 70); // int16 when values are given, else float32
  h.writeInt16LE(values ? 16 : 32, 72);
  h.writeFloatLE(1, 76);
  pixdim.forEach((p, i) => h.writeFloatLE(p, 80 + 4 * i));
  h.writeFloatLE(352, 108);
  h.writeUInt8(10, 123);
  h.writeInt16LE(1, 252);
  h.writeInt16LE(2, 254);
  [[pixdim[0], 0, 0, -10], [0, pixdim[1], 0, -20], [0, 0, pixdim[2], -30]]
    .forEach((r, i) => r.forEach((v, j) => h.writeFloatLE(v, 280 + 16 * i + 4 * j)));
  h.write('n+1\0', 344);
  const count = dim.reduce((a, b) => a * b, 1);
  const data = Buffer.alloc((values ? 2 : 4) * count + 4);
  if (values) values.forEach((v, i) => data.writeInt16LE(v, 4 + 2 * i));
  writeFileSync(path, gzipSync(Buffer.concat([h, data])));
  return path;
}
const image = writeNifti(join(root, 'img.nii.gz'));

// ---- a fake interpreter: answers the probe from FAKE_* variables, records the run ----
const fakePython = join(root, 'python');
writeFileSync(fakePython, `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const a = process.argv.slice(2);
if (a[0] === '-c') { // the requirements probe: python -c <code> <json list of {import, package}>
  const spec = Object.fromEntries((process.env.FAKE_MODULES || '').split(',').filter(Boolean).map((s) => s.split('=')));
  const modules = {};
  for (const m of JSON.parse(a[2])) {
    const v = m.import in spec ? spec[m.import] : '9.9.0';
    modules[m.import] = v === '' ? { error: "ModuleNotFoundError: No module named '" + m.import + "'" } : { version: v };
  }
  if (process.env.FAKE_PROBE_EXIT) { console.error('boom'); process.exit(Number(process.env.FAKE_PROBE_EXIT)); }
  console.log(JSON.stringify({ python: (process.env.FAKE_PYVER || '3.99.0').split('.').map(Number), executable: process.argv[1], modules }));
  process.exit(0);
}
const script = a[0];
const keep = ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS', 'PYTHONPATH',
  'PYTHONDONTWRITEBYTECODE', 'PYTHONUNBUFFERED', 'NEUROFLOW_TOOL_DOC', 'NEUROFLOW_OUTPUT_FILE', 'BLOCKED'];
fs.writeFileSync(path.join(process.cwd(), 'fake_python.json'), JSON.stringify({
  argv: a, cwd: process.cwd(), script: fs.readFileSync(script, 'utf8'),
  env: Object.fromEntries(keep.map((k) => [k, process.env[k] ?? null])),
}));
const text = fs.readFileSync(script, 'utf8');
if (text.includes('s.result(') && !process.env.FAKE_NO_RESULT) fs.writeFileSync(process.env.NEUROFLOW_OUTPUT_FILE, '{"summary":{}}');
for (const f of (process.env.FAKE_WRITE || '').split(',').filter(Boolean)) fs.writeFileSync(path.join(process.env.NEUROFLOW_OUTPUT_DIR, f), f);
process.exit(Number(process.env.FAKE_EXIT || 0));
`);
chmodSync(fakePython, 0o755);

const baseTool = {
  kind: 'tool', id: 'test/python', inputs: { image: { type: 'neuro:volume' }, label: { type: 'core:string', optional: true }, n: { type: 'core:integer', optional: true }, mode: { type: 'core:string', optional: true, default: 'fast' } },
  outputs: {
    header: { type: 'core:json', delivery: { mode: 'core:result-dir', path: 'header.json' } },
    extra: { type: 'core:file', optional: true, delivery: { mode: 'core:result-dir', path: 'extra.txt' } },
    summary: { type: 'core:json', delivery: { mode: 'core:result-file' } },
  },
};

let n = 0;
function run(pythonTemplate, inputs, { tool = baseTool, env = {}, interpreter = fakePython } = {}) {
  const session = join(root, `s${++n}`);
  const outputDir = join(session, 'outputs', 'step');
  const workDir = join(session, 'work');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const tpl = { ...(interpreter ? { interpreter: { paths: [interpreter] } } : {}), ...pythonTemplate };
  const doc = { ...tool, extensions: { 'neuroflow/python': tpl } };
  writeFileSync(join(session, 'tool.json'), JSON.stringify(doc));
  writeFileSync(join(session, 'context.json'), JSON.stringify({ runId: 'run-1', tool: tool.id, step: 'step', inputs, outputDir, workDir }));
  const childEnv = {
    ...process.env, NEUROFLOW_SESSION: session, NEUROFLOW_OUTPUT_DIR: outputDir, NEUROFLOW_STEP: 'step',
    NEUROFLOW_OUTPUT_FILE: join(session, 'result.json'), NEUROFLOW_TOOL_DOC: join(session, 'tool.json'),
  };
  for (const k of ['NEUROFLOW_PYTHON', 'NEUROFLOW_INTERPRETER_PYTHON3', 'PYTHONPATH', 'OMP_NUM_THREADS']) delete childEnv[k];
  Object.assign(childEnv, env);
  const r = spawnSync(process.execPath, [adapter], { encoding: 'utf8', env: childEnv });
  const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
  const prov = read(join(session, 'provenance.jsonl'));
  const fake = read(join(workDir, 'fake_python.json'));
  return {
    ...r, session, outputDir, workDir,
    prov: prov ? prov.trim().split('\n').map((l) => JSON.parse(l)) : null,
    fake: fake ? JSON.parse(fake) : null,
    driver: read(join(workDir, 'nf_driver.py')),
    result: read(join(session, 'result.json')),
  };
}
const fn = (extra = {}) => ({ entry: { kind: 'function', module: 'my_tool', name: 'run', args: [], ...extra } });

// ---------------------------------------------------------------------------
// Fake interpreter: adapter logic
// ---------------------------------------------------------------------------
test('generates a driver with typed arguments, runs it with the helper on PYTHONPATH, records provenance', () => {
  const r = run({
    pythonpath: ['./py'], requirements: ['nibabel', { import: 'scipy.ndimage', package: 'scipy', optional: true }],
    ...fn({ args: ['{{image}}', '{{outputDir}}', 'label={{label}}', '{{n}}', 3.5, true, null, { k: [1, 'two'] }], result: 'summary' }),
    outputs: { header: 'header.json' },
  }, { image, label: 'it"s', n: 7 }, { env: { FAKE_WRITE: 'header.json', FAKE_MODULES: 'nibabel=5.4.0,scipy.ndimage=1.15.3' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.driver, /^from neuroflow import session$/m);
  assert.match(r.driver, /nf_module = importlib\.import_module\("my_tool"\)/);
  assert.match(r.driver, /nf_result = nf_module\.run\(s\.inputs\["image"\], s\.output_dir, "label=it\\"s", s\.inputs\["n"\], 3\.5, True, None, \{"k": \[1, "two"\]\}\)/);
  assert.match(r.driver, /s\.result\(\{"summary": nf_result\}\)/);
  assert.deepEqual(r.fake.argv, [join(r.workDir, 'nf_driver.py')]);
  assert.equal(r.fake.cwd, r.workDir);
  const pp = r.fake.env.PYTHONPATH.split(':');
  assert.equal(pp[0], join(r.session, 'py'));
  assert.ok(pp.includes(r.session), 'tool dir on PYTHONPATH');
  assert.ok(pp.includes(join(here, 'python')), 'helper dir on PYTHONPATH');
  assert.equal(r.fake.env.OMP_NUM_THREADS, '1');
  assert.equal(r.fake.env.OPENBLAS_NUM_THREADS, '1');
  assert.equal(r.fake.env.PYTHONDONTWRITEBYTECODE, '1');
  assert.equal(r.fake.env.PYTHONUNBUFFERED, '1');
  assert.equal(r.fake.env.NEUROFLOW_TOOL_DOC, join(r.session, 'tool.json'));
  assert.equal(r.result, '{"summary":{}}');
  const p = r.prov[0];
  assert.equal(p.action, 'python');
  assert.equal(p.agent, 'Python 3.99.0 + nibabel 5.4.0 + scipy 1.15.3');
  assert.equal(p.python, '3.99.0');
  assert.deepEqual(p.packages, { nibabel: '5.4.0', scipy: '1.15.3' });
  assert.deepEqual(p.entry, { kind: 'function', module: 'my_tool', name: 'run' });
  assert.deepEqual(p.outputs, { header: 'header.json' });
  assert.equal(p.executable, fakePython);
});

test('fails before launch when a required package is missing or too old, with the fix', () => {
  const missing = run({ requirements: ['nibabel', { import: 'dipy', package: 'dipy', advice: 'pip install dipy' }], ...fn() }, {},
    { env: { FAKE_MODULES: 'dipy=', FAKE_PYVER: '3.12.12' } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /python_tool: .*python \(Python 3\.12\.12\) lacks dipy, required by test\/python \(ModuleNotFoundError: No module named 'dipy'\)\. To fix: pip install dipy/);
  assert.equal(missing.fake, null, 'nothing ran');
  assert.equal(missing.prov, null);
  const old = run({ requirements: [{ import: 'dipy', minVersion: '1.9' }], ...fn() }, {}, { env: { FAKE_MODULES: 'dipy=1.5.0' } });
  assert.equal(old.status, 1);
  assert.match(old.stderr, /has dipy 1\.5\.0 but test\/python needs 1\.9 or newer\. To fix: pip install dipy into that environment, or point NEUROFLOW_PYTHON at an environment that has it/);
  const both = run({ requirements: ['a', 'b'], ...fn() }, {}, { env: { FAKE_MODULES: 'a=,b=' } });
  assert.match(both.stderr, /lacks a, .*; lacks b, /, 'every problem in one message');
  const optional = run({ requirements: [{ import: 'scipy', optional: true }], ...fn() }, {}, { env: { FAKE_MODULES: 'scipy=' } });
  assert.equal(optional.status, 0, optional.stderr);
  assert.deepEqual(optional.prov[0].packages, { scipy: null });
  assert.equal(optional.prov[0].agent, 'Python 3.99.0');
});

test('enforces interpreter.minVersion and reports a broken probe', () => {
  const old = run({ interpreter: { paths: [fakePython], minVersion: '3.10' }, ...fn() }, {}, { env: { FAKE_PYVER: '3.9.1' } });
  assert.equal(old.status, 1);
  assert.match(old.stderr, /is Python 3\.9\.1, but test\/python needs 3\.10 or newer\. To fix: set NEUROFLOW_PYTHON/);
  const ok = run({ interpreter: { paths: [fakePython], minVersion: '3.10' }, ...fn() }, {}, { env: { FAKE_PYVER: '3.10.0' } });
  assert.equal(ok.status, 0, ok.stderr);
  const broken = run(fn(), {}, { env: { FAKE_PROBE_EXIT: '2' } });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /failed the environment probe \(status 2\): boom/);
});

test('resolves the interpreter: NEUROFLOW_PYTHON, then template paths with {{toolDir}}, then the runner export', () => {
  const viaEnv = run({ interpreter: { paths: [join(root, 'nope')] }, ...fn() }, {}, { env: { NEUROFLOW_PYTHON: fakePython } });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  assert.equal(viaEnv.prov[0].executable, fakePython);
  const badEnv = run(fn(), {}, { env: { NEUROFLOW_PYTHON: join(root, 'nope') } });
  assert.equal(badEnv.status, 1);
  assert.match(badEnv.stderr, /NEUROFLOW_PYTHON=.*nope does not exist/);
  const custom = run({ interpreter: { env: 'MY_PY', paths: [] }, ...fn() }, {}, { env: { MY_PY: fakePython } });
  assert.equal(custom.status, 0, custom.stderr);
  // {{toolDir}} is the directory of the tool document (the session dir in this harness)
  const venv = run({ interpreter: { paths: ['{{toolDir}}/.venv/bin/python'] }, ...fn() }, {}, { interpreter: null, env: { PATH: '/nonexistent' } });
  assert.equal(venv.status, 1);
  assert.match(venv.stderr, new RegExp(`no Python interpreter found; set NEUROFLOW_PYTHON .*looked in ${venv.session.replace(/[/.]/g, '\\$&')}/\\.venv/bin/python`));
  const runner = run({ interpreter: { paths: [] }, ...fn() }, {}, { interpreter: null, env: { PATH: '/nonexistent', NEUROFLOW_INTERPRETER_PYTHON3: fakePython } });
  assert.equal(runner.status, 0, runner.stderr);
  assert.equal(runner.prov[0].executable, fakePython);
});

test('honours singleThread:false and clearEnv', () => {
  const r = run({ singleThread: false, clearEnv: ['BLOCKED'], ...fn() }, {}, { env: { BLOCKED: 'yes' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.fake.env.OMP_NUM_THREADS, null);
  assert.equal(r.fake.env.MKL_NUM_THREADS, null);
  assert.equal(r.fake.env.BLOCKED, null);
});

test('rejects bad entries, placeholders without a value, and missing inputs', () => {
  const missing = run(fn({ args: ['{{image}}'] }), {});
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /references input image, which has no value/);
  const inText = run(fn({ args: ['tag={{label}}'] }), {});
  assert.equal(inText.status, 1);
  assert.match(inText.stderr, /references input label, which has no value/);
  const optional = run(fn({ args: ['{{label}}', '{{n}}', '{{mode}}'] }), { n: 1 });
  assert.equal(optional.status, 0, optional.stderr);
  assert.match(optional.driver, /nf_module\.run\(None, s\.inputs\["n"\], "fast"\)/, 'None when optional, the declared default when there is one');
  const absent = run(fn({ args: ['{{image}}'] }), { image: join(root, 'nope.nii.gz') });
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /input image \(neuro:volume\) does not exist/);
  const badModule = run(fn({ module: 'my-tool' }), {});
  assert.match(badModule.stderr, /entry\.module must be a Python module name/);
  const badResult = run(fn({ result: 'nothing' }), {});
  assert.match(badResult.stderr, /entry\.result names output nothing, which the tool does not declare/);
  const noFile = run({ entry: { kind: 'script', file: './missing.py' } }, {});
  assert.match(noFile.stderr, /entry\.file does not exist/);
  const unknown = run({ entry: { kind: 'notebook' } }, {});
  assert.match(unknown.stderr, /unknown entry\.kind "notebook"/);
});

test('fails on a non-zero exit, a missing output, and a missing result file', () => {
  const exit = run(fn(), {}, { env: { FAKE_EXIT: '3' } });
  assert.equal(exit.status, 1);
  assert.match(exit.stderr, /python exited with status 3/);
  assert.equal(exit.prov, null);
  const none = run({ ...fn(), outputs: { header: 'header.json' } }, {});
  assert.equal(none.status, 1);
  assert.match(none.stderr, /the Python entry did not write output header/);
  const noResult = run(fn({ result: 'summary' }), {}, { env: { FAKE_NO_RESULT: '1' } });
  assert.equal(noResult.status, 1);
  assert.match(noResult.stderr, /did not write its result/);
});

test('runs a script entry relative to the tool document and renames matched outputs', () => {
  const session = join(root, `s${n + 1}`);
  mkdirSync(session, { recursive: true });
  writeFileSync(join(session, 'tool_script.py'), 'print("hi")\n');
  const r = run({ entry: { kind: 'script', file: './tool_script.py' }, outputs: { header: { match: '^hdr.*\\.json$' } } }, {},
    { env: { FAKE_WRITE: 'hdr_1.json' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.fake.argv, [join(r.session, 'tool_script.py')]);
  assert.ok(existsSync(join(r.outputDir, 'header.json')));
  assert.deepEqual(r.prov[0].entry, { kind: 'script', file: join(r.session, 'tool_script.py') });
});

// ---------------------------------------------------------------------------
// Real python3: the helper module, then NiBabel when importable
// ---------------------------------------------------------------------------
const python3 = spawnSync('which', ['python3'], { encoding: 'utf8' }).stdout.trim() || null;
const hasNibabel = python3 && spawnSync(python3, ['-c', 'import nibabel'], { encoding: 'utf8' }).status === 0;

test('real python: the helper types inputs, writes results, logs and appends provenance', { skip: !python3 && 'python3 not on PATH' }, () => {
  const mod = join(root, 'realmod');
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, 'nf_echo.py'), `
from pathlib import Path
from neuroflow import session

def run(image, out_dir, label, n):
    s = session()
    assert isinstance(image, Path) and image == s.inputs["image"], (image, s.inputs)
    assert isinstance(out_dir, Path) and out_dir == s.output_dir
    assert isinstance(s.inputs["label"], str) and s.inputs["n"] == 7
    s.output_path("header").write_text('{"ok": true}')
    s.log("echoed", n, "inputs")
    s.provenance(action="echo", label=label)
    return {"label": label, "n": n, "image": image.name, "step": s.step, "run": s.run_id}
`);
  const r = run({ pythonpath: [mod], requirements: ['json'], ...fn({ module: 'nf_echo', args: ['{{image}}', '{{outputDir}}', 'tag={{label}}', '{{n}}'], result: 'summary' }), outputs: { header: 'header.json' } },
    { image, label: 'x', n: 7 }, { interpreter: python3 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /^python: echoed 7 inputs$/m);
  assert.deepEqual(JSON.parse(r.result), { summary: { label: 'tag=x', n: 7, image: 'img.nii.gz', step: 'step', run: 'run-1' } });
  assert.equal(r.prov.length, 2);
  assert.equal(r.prov[0].action, 'echo');
  assert.equal(r.prov[0].label, 'tag=x');
  assert.equal(r.prov[0].tool, 'test/python');
  assert.equal(r.prov[1].action, 'python');
  assert.match(r.prov[1].agent, /^Python 3\.\d+\.\d+ \+ json /);
  assert.equal(r.prov[1].executable, python3);
});

test('real python: a missing module is reported with the real interpreter and version', { skip: !python3 && 'python3 not on PATH' }, () => {
  const r = run({ requirements: [{ import: 'nf_no_such_module_xyz', package: 'nf-no-such', advice: 'pip install nf-no-such' }], ...fn() }, {}, { interpreter: python3 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`${python3.replace(/[/.]/g, '\\$&')} \\(Python 3\\.\\d+\\.\\d+\\) lacks nf-no-such, required by test/python \\(ModuleNotFoundError: No module named 'nf_no_such_module_xyz'\\)\\. To fix: pip install nf-no-such`));
});

test('real python: a traceback in the entry fails the step and leaves the driver to inspect', { skip: !python3 && 'python3 not on PATH' }, () => {
  const mod = join(root, 'badmod');
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, 'nf_bad.py'), 'def run():\n    raise ValueError("nope")\n');
  const r = run({ pythonpath: [mod], ...fn({ module: 'nf_bad' }) }, {}, { interpreter: python3 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ValueError: nope/);
  assert.match(r.stderr, /python exited with status 1/);
  assert.ok(existsSync(join(r.workDir, 'nf_driver.py')));
});

test('real python + nibabel: reads a header through the adapter', { skip: !hasNibabel && 'nibabel not importable by python3' }, () => {
  const mod = join(root, 'nibmod');
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, 'nf_header.py'), `
import json
import nibabel as nib

def run(image, out_dir):
    img = nib.load(str(image))
    rec = {"shape": list(img.shape), "zooms": [float(z) for z in img.header.get_zooms()], "orientation": "".join(nib.aff2axcodes(img.affine))}
    (out_dir / "header.json").write_text(json.dumps(rec))
    return rec
`);
  const r = run({ pythonpath: [mod], requirements: ['nibabel', { import: 'numpy', minVersion: '1.20' }], ...fn({ module: 'nf_header', args: ['{{image}}', '{{outputDir}}'], result: 'summary' }), outputs: { header: 'header.json' } },
    { image }, { interpreter: python3 });
  assert.equal(r.status, 0, r.stderr);
  const summary = JSON.parse(r.result).summary;
  assert.deepEqual(summary.shape, [4, 3, 2]);
  assert.deepEqual(summary.zooms, [1.5, 2, 2.5]);
  assert.equal(summary.orientation, 'RAS');
  assert.deepEqual(JSON.parse(readFileSync(join(r.outputDir, 'header.json'), 'utf8')), summary);
  assert.match(r.prov[0].agent, /^Python 3\.\d+\.\d+ \+ nibabel \d+\.\d+\.\d+ \+ numpy \d+\.\d+/);
});

// ---------------------------------------------------------------------------
// The gallery's own Python tools, through their real tool documents
// ---------------------------------------------------------------------------
const toolsDir = join(here, '..', 'tools');
function runGalleryTool(file, inputs, env = {}) {
  const doc = JSON.parse(readFileSync(join(toolsDir, file), 'utf8'));
  const session = join(root, `g${++n}`);
  const outputDir = join(session, 'outputs', 'step');
  const workDir = join(session, 'work');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(session, 'context.json'), JSON.stringify({ runId: 'run-g', tool: doc.id, step: 'step', inputs, outputDir, workDir }));
  const childEnv = {
    ...process.env, NEUROFLOW_SESSION: session, NEUROFLOW_OUTPUT_DIR: outputDir, NEUROFLOW_STEP: 'step',
    NEUROFLOW_OUTPUT_FILE: join(session, 'result.json'), NEUROFLOW_TOOL_DOC: join(toolsDir, file), NEUROFLOW_PYTHON: python3, ...env,
  };
  const r = spawnSync(process.execPath, [adapter], { encoding: 'utf8', env: childEnv });
  const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null);
  const prov = read(join(session, 'provenance.jsonl'));
  return { ...r, session, outputDir, prov: prov ? prov.trim().split('\n').map((l) => JSON.parse(l)) : null, result: read(join(session, 'result.json')) };
}

test('gallery label-volumes: TSV plus inline table, mask optional', { skip: !hasNibabel && 'nibabel not importable by python3' }, () => {
  // 4x3x2 voxels of 1.5 x 2 x 2.5 mm = 7.5 mm^3 = 0.0075 mL each
  const labels = writeNifti(join(root, 'labels.nii.gz'), [4, 3, 2], [1.5, 2, 2.5], [0, 0, 2, 2, 2, 17, 17, 17, 17, 4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 999]);
  const mask = writeNifti(join(root, 'mask.nii.gz'), [4, 3, 2], [1.5, 2, 2.5], [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const r = runGalleryTool('label-volumes.tool.json', { labels, mask });
  assert.equal(r.status, 0, r.stderr);
  const tsv = readFileSync(join(r.outputDir, 'volumes.tsv'), 'utf8').trim().split('\n');
  assert.equal(tsv[0], 'label\tname\tvoxels\tvolume_ml');
  assert.deepEqual(tsv.slice(1), ['2\tLeft-Cerebral-White-Matter\t3\t0.022', '4\tLeft-Lateral-Ventricle\t2\t0.015', '17\tLeft-Hippocampus\t4\t0.03', '999\tlabel-999\t1\t0.007']);
  const { table } = JSON.parse(r.result);
  assert.equal(table.voxel_volume_ml, 0.0075);
  assert.deepEqual(table.totals, { labeled_ml: 0.074, brain_tissue_ml: 0.059, brain_mask_ml: 0.09 }); // Python rounds 0.0225 down
  assert.equal(table.rows.length, 4);
  assert.deepEqual(r.prov.at(-1).outputs, { volumes: 'volumes.tsv' });
  assert.deepEqual(r.prov.at(-1).entry, { kind: 'function', module: 'nf_label_volumes', name: 'run' });
  const noMask = runGalleryTool('label-volumes.tool.json', { labels });
  assert.equal(noMask.status, 0, noMask.stderr);
  assert.equal(JSON.parse(noMask.result).table.totals.brain_mask_ml, undefined);
});

test('gallery python-volume-filter: filters a dataset, falls back to NumPy smoothing without SciPy, copies unreadable inputs', { skip: !hasNibabel && 'nibabel not importable by python3' }, () => {
  const bids = join(root, 'bids', 'sub-01', 'anat');
  mkdirSync(bids, { recursive: true });
  const values = Array.from({ length: 24 }, (_, i) => (i === 9 ? 1000 : 10));
  writeNifti(join(bids, 'sub-01_T1w.nii.gz'), [4, 3, 2], [1.5, 2, 2.5], values);
  writeFileSync(join(bids, 'sub-01_broken.nii'), 'not a nifti');
  const thr = runGalleryTool('python-volume-filter.tool.json', { bids_dir: join(root, 'bids'), operation: 'threshold', amount: 100 });
  assert.equal(thr.status, 0, thr.stderr);
  assert.ok(existsSync(join(thr.outputDir, 'filtered', 'sub-01_T1w.nii.gz')));
  assert.ok(existsSync(join(thr.outputDir, 'filtered', 'sub-01_broken.nii')), 'unreadable input copied through');
  const filterLine = thr.prov.find((p) => p.action === 'filter');
  assert.equal(filterLine.modes['sub-01_T1w.nii.gz'], 'threshold');
  assert.match(filterLine.modes['sub-01_broken.nii'], /^passthrough \(unreadable: /);
  assert.deepEqual(thr.prov.at(-1).outputs, { filtered_volumes: 'filtered' });
  assert.match(thr.prov.at(-1).agent, /^Python 3\.\d+\.\d+ \+ nibabel .* \+ numpy /);
  // Shadow scipy so the probe records it absent and smoothing takes the NumPy path.
  const shadow = join(root, 'noscipy', 'scipy');
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, '__init__.py'), 'raise ImportError("shadowed for the test")\n');
  const sm = runGalleryTool('python-volume-filter.tool.json', { bids_dir: join(root, 'bids'), operation: 'smooth', amount: 4 }, { PYTHONPATH: join(root, 'noscipy') });
  assert.equal(sm.status, 0, sm.stderr);
  assert.equal(sm.prov.at(-1).packages.scipy, null);
  const peek = spawnSync(python3, ['-c', `import nibabel, numpy; d = nibabel.load(${JSON.stringify(join(sm.outputDir, 'filtered', 'sub-01_T1w.nii.gz'))}).get_fdata(); print(float(d.max()), float(d.min()))`], { encoding: 'utf8' });
  const [max, min] = peek.stdout.trim().split(' ').map(Number);
  assert.ok(max < 1000 && max > 10, `spike spread out: ${peek.stdout}`);
  assert.ok(min >= 10, `no undershoot: ${peek.stdout}`);
  const bad = runGalleryTool('python-volume-filter.tool.json', { bids_dir: join(root, 'bids'), operation: 'invert' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /ValueError: unknown operation 'invert'/);
});

test('gallery python-volume-filter: takes anat volumes only and smooths a 4D one in space', { skip: !hasNibabel && 'nibabel not importable by python3' }, () => {
  const ds = join(root, 'bids4d');
  for (const [rel, dim] of [['sub-01/anat/sub-01_T1w.nii.gz', [4, 3, 2, 3]], ['sub-01/func/sub-01_task-rest_bold.nii.gz', [4, 3, 2, 5]],
    ['sub-01/fmap/sub-01_phasediff.nii.gz', [4, 3, 2]], ['derivatives/x/sub-01/anat/sub-01_T1w.nii.gz', [4, 3, 2]],
    ['.heudiconv/01/anat/sub-01_T1w.nii.gz', [4, 3, 2]]]) {
    mkdirSync(dirname(join(ds, rel)), { recursive: true });
    writeNifti(join(ds, rel), dim, [1.5, 2, 2.5], Array.from({ length: dim.reduce((a, b) => a * b) }, (_, i) => i));
  }
  const r = runGalleryTool('python-volume-filter.tool.json', { bids_dir: ds, operation: 'smooth', amount: 4 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(r.prov.find((p) => p.action === 'filter').modes), ['sub-01_T1w.nii.gz']);
  const peek = spawnSync(python3, ['-c', `import nibabel; print(nibabel.load(${JSON.stringify(join(r.outputDir, 'filtered', 'sub-01_T1w.nii.gz'))}).shape)`], { encoding: 'utf8' });
  assert.equal(peek.stdout.trim(), '(4, 3, 2, 3)');  const none = runGalleryTool('python-volume-filter.tool.json', { bids_dir: ds, match: '*part-mag*' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no anatomical volume matches '\*part-mag\*'/);
});

test('gallery bids-tidy-names: renames HeuDiConv __dup series from their sidecars', () => {
  const src = join(root, 'heudi');
  const ses = join(src, 'sub-01', 'ses-1');
  const series = [
    // [folder, heudiconv stem, SeriesNumber, SeriesDescription, ImageType part, dims]
    ['anat', 'acq-mp_T1w__dup-01', 5, 'anat-T1w_acq-mp', 'M', [4, 3, 2]],
    ['anat', 'acq-mp_T1w__dup-02', 6, 'anat-T1w_acq-mp', 'P', [4, 3, 2]],
    ['anat', 'acq-mp_T1w__dup-03', 9, 'anat-T1w_acq-mp', 'M', [4, 3, 2]],
    ['anat', 'acq-mp_T1w', 10, 'anat-T1w_acq-mp', 'P', [4, 3, 2]],
    ['anat', 'acq-mp_dir-REV_T1w', 11, 'anat-T1w_dir-REV_acq-mp', 'M', [4, 3, 2]],
    ['func', 'task-rest_run-01_sbref', 15, 'func-bold_task-rest_run-1_SBRef', 'MAGNITUDE', [4, 3, 2]],
    ['func', 'task-rest_run-01_bold__dup-01', 16, 'func-bold_task-rest_run-1_SBRef_Pha', 'PHASE', [4, 3, 2]],
    ['func', 'task-rest_run-01_bold__dup-02', 17, 'func-bold_task-rest_run-1', 'MAGNITUDE', [4, 3, 2, 4]],
    ['func', 'task-rest_run-01_bold', 18, 'func-bold_task-rest_run-1_Pha', 'PHASE', [4, 3, 2, 4]],
    ['func', 'task-rest_run-02_bold__echo-1_dup-01', 20, 'func-bold_task-rest_run-2', 'MAGNITUDE', [4, 3, 2, 4]],
    ['func', 'task-rest_run-02_echo-1_bold', 21, 'func-bold_task-rest_run-2', 'MAGNITUDE', [4, 3, 2, 4]],
  ];
  const name = (stem) => `sub-01_ses-1_${stem}`;
  const scans = ['filename\tacq_time'];
  for (const [folder, stem, number, desc, part, dim] of series) {
    mkdirSync(join(ses, folder), { recursive: true });
    mkdirSync(join(src, 'sourcedata', 'sub-01', 'ses-1', folder), { recursive: true });
    writeNifti(join(ses, folder, `${name(stem)}.nii.gz`), dim);
    writeFileSync(join(ses, folder, `${name(stem)}.json`), JSON.stringify({ SeriesNumber: number, SeriesDescription: desc, ImageType: ['ORIGINAL', 'PRIMARY', part] }));
    writeFileSync(join(src, 'sourcedata', 'sub-01', 'ses-1', folder, `${name(stem)}.dicom.tgz`), 'dicom');
    scans.push(`${folder}/${name(stem)}.nii.gz\t2026-07-09T10:00:00`);
  }
  mkdirSync(join(ses, 'fmap'), { recursive: true });
  writeFileSync(join(ses, 'fmap', 'sub-01_ses-1_phasediff.json'), JSON.stringify({
    IntendedFor: ['ses-1/func/sub-01_ses-1_task-rest_run-01_bold.nii.gz', 'ses-1/func/sub-01_ses-1_task-rest_run-01_bold__dup-02.nii.gz'],
  }));
  writeFileSync(join(ses, 'sub-01_ses-1_scans.tsv'), scans.join('\n') + '\n');
  writeFileSync(join(src, 'dataset_description.json'), '{"Name": "t", "BIDSVersion": "1.8.0"}');
  mkdirSync(join(src, '.heudiconv', '01'), { recursive: true });
  writeFileSync(join(src, '.heudiconv', '01', 'state.txt'), 'x');

  const r = runGalleryTool('bids-tidy-names.tool.json', { bids_dir: src });
  assert.equal(r.status, 0, r.stderr);
  const out = join(r.outputDir, 'bids');
  const ls = (folder) => readdirSync(join(out, 'sub-01', 'ses-1', folder)).filter((f) => f.endsWith('.nii.gz')).sort();
  assert.deepEqual(ls('anat'), [
    'sub-01_ses-1_acq-mpDirREV_T1w.nii.gz',
    'sub-01_ses-1_acq-mp_run-01_part-mag_T1w.nii.gz', 'sub-01_ses-1_acq-mp_run-01_part-phase_T1w.nii.gz',
    'sub-01_ses-1_acq-mp_run-02_part-mag_T1w.nii.gz', 'sub-01_ses-1_acq-mp_run-02_part-phase_T1w.nii.gz',
  ]);
  assert.deepEqual(ls('func'), [
    'sub-01_ses-1_task-rest_run-01_part-mag_bold.nii.gz', 'sub-01_ses-1_task-rest_run-01_part-mag_sbref.nii.gz',
    'sub-01_ses-1_task-rest_run-01_part-phase_bold.nii.gz', 'sub-01_ses-1_task-rest_run-01_part-phase_sbref.nii.gz',
    // Two magnitude series under one run: nothing in the sidecars tells them apart, so HeuDiConv's names stay.
    'sub-01_ses-1_task-rest_run-02_bold__echo-1_dup-01.nii.gz', 'sub-01_ses-1_task-rest_run-02_echo-1_bold.nii.gz',
  ]);
  const summary = JSON.parse(r.result).summary;
  assert.deepEqual(summary.unresolved, ['func/sub-01_ses-1_task-rest_run-02_echo-1_bold: 2 series share a run']);
  assert.deepEqual(summary.remainingDup, ['func/sub-01_ses-1_task-rest_run-02_bold__echo-1_dup-01']);
  const sbref = summary.renamed.find((x) => x.from.endsWith('run-01_bold__dup-01.nii.gz'));
  assert.equal(sbref.to, 'sub-01/ses-1/func/sub-01_ses-1_task-rest_run-01_part-phase_sbref.nii.gz');
  assert.deepEqual(sbref.why, ['sbref: SeriesDescription marks a single-band reference', 'part-phase: ImageType']);
  // Sidecars, sourcedata, scans.tsv and IntendedFor follow the new names.
  assert.ok(existsSync(join(out, 'sub-01', 'ses-1', 'func', 'sub-01_ses-1_task-rest_run-01_part-phase_sbref.json')));
  assert.ok(existsSync(join(out, 'sourcedata', 'sub-01', 'ses-1', 'func', 'sub-01_ses-1_task-rest_run-01_part-phase_sbref.dicom.tgz')));
  const tsv = readFileSync(join(out, 'sub-01', 'ses-1', 'sub-01_ses-1_scans.tsv'), 'utf8');
  assert.match(tsv, /^anat\/sub-01_ses-1_acq-mp_run-01_part-mag_T1w\.nii\.gz\t/m);
  assert.doesNotMatch(tsv, /acq-mp_T1w__dup/);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'sub-01', 'ses-1', 'fmap', 'sub-01_ses-1_phasediff.json'), 'utf8')).IntendedFor, [
    'ses-1/func/sub-01_ses-1_task-rest_run-01_part-phase_bold.nii.gz', 'ses-1/func/sub-01_ses-1_task-rest_run-01_part-mag_bold.nii.gz',
  ]);
  assert.ok(!existsSync(join(out, '.heudiconv')), 'converter state left out');
  // The input is untouched; unchanged files are hard links to it.
  assert.ok(existsSync(join(ses, 'anat', 'sub-01_ses-1_acq-mp_T1w__dup-01.nii.gz')));
  assert.ok(statSync(join(out, 'dataset_description.json')).nlink > 1);
  assert.equal(r.prov.find((p) => p.action === 'tidy-names').renamed, 9);
});

test('gallery freesurfer-qa-volumes: paired T1 and aseg NIfTI lists from a SUBJECTS_DIR', { skip: !hasNibabel && 'nibabel not importable by python3' }, () => {
  const sd = join(root, 'fs-subjects');
  const make = spawnSync(python3, ['-c', `
import nibabel as nib, numpy as np, os, sys
sd = sys.argv[1]
for sub, anat in (('sub-02', 'T1.mgz'), ('sub-01', 'orig.mgz'), ('sub-03', None)):
    os.makedirs(f'{sd}/{sub}/mri', exist_ok=True)
    if anat:
        nib.save(nib.MGHImage(np.arange(64, dtype=np.uint8).reshape(4, 4, 4), np.eye(4)), f'{sd}/{sub}/mri/{anat}')
    nib.save(nib.MGHImage(np.full((4, 4, 4), 17, dtype=np.int32), np.eye(4)), f'{sd}/{sub}/mri/aseg.mgz')
os.makedirs(f'{sd}/fsaverage/mri', exist_ok=True)
`, sd], { encoding: 'utf8' });
  assert.equal(make.status, 0, make.stderr);
  const r = runGalleryTool('freesurfer-qa-volumes.tool.json', { subjects_dir: sd });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(join(r.outputDir, 't1')).sort(), ['sub-01_T1.nii.gz', 'sub-02_T1.nii.gz']);
  assert.deepEqual(readdirSync(join(r.outputDir, 'seg')).sort(), ['sub-01_aseg.nii.gz', 'sub-02_aseg.nii.gz']);
  const { summary } = JSON.parse(r.result);
  assert.deepEqual(summary.subjects.map((x) => [x.subject, x.anatomy]), [['sub-01', 'orig.mgz'], ['sub-02', 'T1.mgz']]);
  assert.deepEqual(summary.skipped, [{ subject: 'sub-03', why: 'no T1.mgz, orig.mgz or nu.mgz' }]);
  const intent = spawnSync(python3, ['-c', 'import nibabel as nib,sys;print(nib.load(sys.argv[1]).header.get_intent()[0])', join(r.outputDir, 'seg', 'sub-01_aseg.nii.gz')], { encoding: 'utf8' });
  assert.equal(intent.stdout.trim(), 'label');
  const capped = runGalleryTool('freesurfer-qa-volumes.tool.json', { subjects_dir: sd, max_subjects: 1 });
  assert.deepEqual(JSON.parse(capped.result).summary.leftOut, ['sub-02', 'sub-03']);
});

test('gallery coinstac-sim-prep: per-site aseg stats and inputspec.json from BIDS + FreeSurfer', () => {
  const bids = join(root, 'coinstac-bids');
  const sd = join(bids, 'derivatives', 'freesurfer');
  const participants = [
    ['sub-01', '22', 'M', 'true', 'A'], ['sub-02', '47', 'F', 'false', 'B'], ['sub-03', '56', 'M', 'true', 'A'],
    ['sub-04', 'n/a', 'F', 'false', 'B'], ['sub-05', '73', 'F', 'true', 'B'], ['sub-06', '40', 'M', 'false', 'A'],
  ];
  mkdirSync(sd, { recursive: true });
  writeFileSync(join(bids, 'participants.tsv'), ['participant_id\tage\tsex\tisControl\tsite', ...participants.map((r) => r.join('\t'))].join('\n') + '\n');
  const aseg = (hippo) => [
    '# Title Segmentation Statistics',
    '# Measure BrainSeg, BrainSegVol, Brain Segmentation Volume, 1100000.0, mm^3',
    '# Measure EstimatedTotalIntraCranialVol, eTIV, Estimated Total Intracranial Volume, 1500000.5, mm^3',
    '# ColHeaders  Index SegId NVoxels Volume_mm3 StructName normMean normStdDev normMin normMax normRange',
    `  1  17  4100  ${hippo}  Left-Hippocampus  80 10 30 110 80`,
    `  2  53  4200  ${hippo + 100}  Right-Hippocampus  81 10 30 110 80`,
  ].join('\n') + '\n';
  // sub-01..04 as named; sub-05 with a session suffix; sub-06 has no FreeSurfer output.
  for (const [i, dir] of ['sub-01', 'sub-02', 'sub-03', 'sub-04', 'sub-05_ses-1'].entries()) {
    mkdirSync(join(sd, dir, 'stats'), { recursive: true });
    writeFileSync(join(sd, dir, 'stats', 'aseg.stats'), aseg(4000 + i));
  }

  const r = runGalleryTool('coinstac-sim-prep.tool.json', { bids_dir: bids, covariates: 'age,sex,isControl', sites: 2 });
  assert.equal(r.status, 0, r.stderr);
  const out = join(r.outputDir, 'coinstac-test');
  const spec = JSON.parse(readFileSync(join(out, 'inputspec.json'), 'utf8'));
  assert.equal(spec.length, 2);
  assert.deepEqual(Object.keys(spec[0].covariates.value), ['sub-01_aseg_stats.txt', 'sub-03_aseg_stats.txt']);
  assert.deepEqual(Object.keys(spec[1].covariates.value), ['sub-02_aseg_stats.txt', 'sub-05_aseg_stats.txt']);
  assert.deepEqual(spec[0].covariates.value['sub-01_aseg_stats.txt'], { age: 22, sex: 'M', isControl: true });
  assert.deepEqual(spec[1].data, { fulfilled: true, value: [{ type: 'FreeSurfer', value: ['Left-Hippocampus', 'Right-Hippocampus'] }] });
  assert.deepEqual(spec[0].lambda, { fulfilled: true, value: 0 });
  const stats = readFileSync(join(out, 'input', 'local1', 'simulatorRun', 'sub-05_aseg_stats.txt'), 'utf8').trim().split('\n');
  assert.deepEqual(stats, ['Measure:volume\tsub-05', 'BrainSegVol\t1100000', 'EstimatedTotalIntraCranialVol\t1500000.5', 'Left-Hippocampus\t4004', 'Right-Hippocampus\t4104']);
  const { summary } = JSON.parse(r.result);
  assert.deepEqual(summary.skipped.map((s) => s.participant), ['sub-04', 'sub-06']);
  assert.equal(summary.sites.local0.n, 2);
  const qa = readFileSync(join(r.outputDir, 'qa.html'), 'utf8');
  assert.match(qa, /<h2>Covariate balance<\/h2>/);
  assert.match(qa, /Left-Hippocampus/);
  assert.ok(summary.qaWarnings.some((w) => /local0 has only 2 participant/.test(w)), JSON.stringify(summary.qaWarnings));

  const bySite = runGalleryTool('coinstac-sim-prep.tool.json', { bids_dir: bids, covariates: 'age', site_column: 'site', layout: 'legacy' });
  assert.equal(bySite.status, 0, bySite.stderr);
  const s2 = JSON.parse(bySite.result).summary;
  assert.deepEqual(s2.sites.local0, { n: 2, group: 'A', participants: ['sub-01', 'sub-03'] });
  assert.deepEqual(s2.sites.local1, { n: 2, group: 'B', participants: ['sub-02', 'sub-05'] });
  assert.ok(existsSync(join(bySite.outputDir, 'coinstac-test', 'local1', 'simulatorRun', 'sub-02_aseg_stats.txt')));

  const typo = runGalleryTool('coinstac-sim-prep.tool.json', { bids_dir: bids, covariates: 'age', rois: 'Left-Thalamus-Proper' });
  assert.notEqual(typo.status, 0);
  assert.match(typo.stderr, /no aseg\.stats has Left-Thalamus-Proper/);
});
