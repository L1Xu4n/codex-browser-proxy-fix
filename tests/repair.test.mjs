import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyFix, buildPatchedSource, findTarget, inspectTarget, parseProxy, probeProxy, rollbackFix, sha256 } from '../scripts/codex-browser-proxy.mjs';

const ORIGINAL = '#!/usr/bin/env node\nimport * as cua_repl from "@oai/cua-repl";\n\ntry {\n  await cua_repl.launch();\n} catch (error) {\n  console.error(error.message);\n  process.exitCode = 1;\n}\n';
const PROXY = 'http://127.0.0.1:7890';

// Build an isolated fake installation; cleanup is restricted to its unique temp root.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-proxy-test-'));
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'codex-proxy-test-'));
    rmSync(root, { recursive: true, force: true });
  });
  const codexHome = join(root, 'home');
  const localAppData = join(root, 'local');
  const runtime = join(localAppData, 'OpenAI', 'Codex', 'runtimes', 'cua_node', 'runtime-a', 'bin');
  const launcher = join(runtime, 'node_modules', '@oai', 'cua-repl', 'bin', 'cua-repl.mjs');
  const node = join(runtime, 'node.exe');
  const manifest = join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use', 'version-a', '.mcp.json');
  mkdirSync(join(runtime, 'node_modules', '@oai', 'cua-repl', 'bin'), { recursive: true });
  mkdirSync(join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use', 'version-a'), { recursive: true });
  writeFileSync(launcher, ORIGINAL);
  writeFileSync(node, 'fixture placeholder; never executed');
  writeFileSync(manifest, JSON.stringify({ mcpServers: { cua_repl: { command: node, args: [launcher], enabled: true } } }));
  return { root, codexHome, localAppData, target: { launcher, node, manifest } };
}

// Parse proposed fixture code with the test Node; no CUA package is imported or started.
function validateFixture(_node, source) {
  execFileSync(process.execPath, ['--input-type=module', '--check'], { input: source, timeout: 10000, windowsHide: true });
}

// Skip external networking in file-safety unit tests; proxy socket behavior is tested separately.
async function noNetworkProbe() {}

// Supply safe injected dependencies for all fixture-only mutation tests.
function options(extra = {}) {
  return { proxy: PROXY, validate: validateFixture, probe: noNetworkProbe, ...extra };
}

// Verify normalization without permitting credentials, arbitrary hosts, or malformed ports.
test('proxy parser accepts only explicit loopback endpoints', () => {
  assert.equal(parseProxy(PROXY), PROXY);
  assert.equal(parseProxy('http://localhost:80/'), 'http://localhost:80');
  assert.equal(parseProxy('https://[::1]:443'), 'https://[::1]:443');
  for (const value of ['', 'http://example.com:7890', 'http://user:pass@127.0.0.1:7890', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'socks5://127.0.0.1:7890', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?x=1']) {
    assert.throws(() => parseProxy(value));
  }
});

// Resolve the manifest's exact existing runtime rather than choosing by directory date.
test('discovery resolves the manifest-declared launcher', t => {
  const f = fixture(t);
  assert.equal(findTarget(f).launcher, f.target.launcher);
  assert.equal(inspectTarget(f.target).status, 'unpatched');
});

// Reject a manifest that points outside the managed runtime directory.
test('discovery rejects a launcher outside the runtime root', t => {
  const f = fixture(t);
  const foreign = join(f.root, 'foreign.mjs');
  writeFileSync(foreign, ORIGINAL);
  writeFileSync(f.target.manifest, JSON.stringify({ mcpServers: { cua_repl: { command: f.target.node, args: [foreign] } } }));
  assert.throws(() => findTarget(f), /outside/);
});

// Do not assume a manifest with new command-line options is compatible with this patch.
test('discovery refuses unknown manifest layouts', t => {
  const f = fixture(t);
  writeFileSync(f.target.manifest, JSON.stringify({ mcpServers: { cua_repl: { command: f.target.node, args: ['--unknown', f.target.launcher] } } }));
  assert.throws(() => findTarget(f), /Unsupported/);
});

// Require an explicit manifest when cached versions select different runtimes.
test('ambiguous runtime discovery stops instead of guessing', t => {
  const f = fixture(t);
  const secondLauncher = f.target.launcher.replace('runtime-a', 'runtime-b');
  const secondNode = f.target.node.replace('runtime-a', 'runtime-b');
  const secondManifest = f.target.manifest.replace('version-a', 'version-b');
  mkdirSync(join(secondLauncher, '..'), { recursive: true });
  mkdirSync(join(secondManifest, '..'), { recursive: true });
  writeFileSync(secondLauncher, ORIGINAL);
  writeFileSync(secondNode, 'fixture');
  writeFileSync(secondManifest, JSON.stringify({ mcpServers: { cua_repl: { command: secondNode, args: [secondLauncher] } } }));
  assert.throws(() => findTarget(f), /2 distinct targets/);
  assert.equal(findTarget({ ...f, manifestPath: f.target.manifest }).launcher, f.target.launcher);
});

// Keep both LF and CRLF input intact apart from the newly inserted block.
test('patch generation preserves line endings and rejects unknown code', () => {
  const crlf = ORIGINAL.replaceAll('\n', '\r\n');
  const patched = buildPatchedSource(crlf, PROXY);
  assert.equal(patched.replaceAll('\r\n', '').includes('\n'), false);
  assert.ok(patched.includes('await cua_repl.launch();'));
  assert.throws(() => buildPatchedSource('unknown launcher', PROXY), /Unsupported/);
  assert.throws(() => buildPatchedSource(`${ORIGINAL}\n// HTTP_PROXY manual fix`, PROXY), /Existing/);
});

// Dry runs must not create backup, metadata, temporary, or lock files.
test('apply dry run is write-free', async t => {
  const f = fixture(t);
  const directory = join(f.target.launcher, '..');
  const before = readdirSync(directory);
  const result = await applyFix(f.target, options({ dryRun: true }));
  assert.equal(result.status, 'dry-run');
  assert.equal(readFileSync(f.target.launcher, 'utf8'), ORIGINAL);
  assert.deepEqual(readdirSync(directory), before);
});

// Validate the backup, repeatability, rollback, and reapplication without touching a real install.
test('apply is idempotent and rollback restores exact original bytes', async t => {
  const f = fixture(t);
  assert.equal((await applyFix(f.target, options())).status, 'applied-restart-required');
  const applied = inspectTarget(f.target);
  assert.equal(applied.status, 'applied');
  assert.equal(readFileSync(applied.paths.backup, 'utf8'), ORIGINAL);
  assert.equal((await applyFix(f.target, options())).status, 'already-applied');
  const beforeDryRollback = readFileSync(f.target.launcher);
  assert.equal((await rollbackFix(f.target, { dryRun: true })).changed, false);
  assert.deepEqual(readFileSync(f.target.launcher), beforeDryRollback);
  assert.equal((await rollbackFix(f.target)).status, 'restored-restart-required');
  assert.equal(readFileSync(f.target.launcher, 'utf8'), ORIGINAL);
  assert.equal((await rollbackFix(f.target)).status, 'already-restored');
  assert.equal((await applyFix(f.target, options({ proxy: 'http://127.0.0.1:7897' }))).changed, true);
  assert.equal(inspectTarget(f.target).state.proxy, 'http://127.0.0.1:7897');
});

// Exercise the native manifest and verify that rollback preserves the minified service bytes.
test('native browser-service patch can be applied, repeated, and rolled back', async t => {
  const f = fixture(t);
  const bin = join(f.target.node, '..');
  const command = join(bin, 'node_repl.exe');
  const serviceDirectory = join(bin, 'node_modules', '@oai', 'browser-desktop', 'scripts');
  const launcher = join(serviceDirectory, 'browser-service.mjs');
  const original = Buffer.from('const f=()=>null;export{f as handleRpc};\r\n');
  mkdirSync(serviceDirectory, { recursive: true });
  writeFileSync(command, 'fixture placeholder; never executed');
  writeFileSync(launcher, original);
  writeFileSync(f.target.manifest, JSON.stringify({ mcpServers: { cua_repl: { command, args: ['--require-browser-access'] } } }));

  const target = findTarget(f);
  assert.equal(target.launcher, launcher);
  assert.equal(target.node, f.target.node);
  assert.equal((await applyFix(target, options())).status, 'applied-restart-required');
  const patched = inspectTarget(target);
  assert.equal(patched.status, 'applied');
  assert.match(patched.source, /setGlobalProxyFromEnv/);
  assert.match(patched.source, /NO_PROXY: .*'::1', '\[::1\]'/);
  assert.ok(patched.source.endsWith(original.toString()));
  assert.equal((await applyFix(target, options())).status, 'already-applied');
  assert.equal((await rollbackFix(target)).status, 'restored-restart-required');
  assert.deepEqual(readFileSync(launcher), original);
});

// Changing the endpoint requires a visible rollback step, not a silent overwrite.
test('applied proxy cannot be silently replaced', async t => {
  const f = fixture(t);
  await applyFix(f.target, options());
  await assert.rejects(applyFix(f.target, options({ proxy: 'http://127.0.0.1:7897' })), /Roll back/);
});

// Preserve the user's existing manual patch, including the one used in the original case.
test('manual patches remain untouched', async t => {
  const f = fixture(t);
  const manual = `${ORIGINAL}\n// NODE_USE_ENV_PROXY configured manually\n`;
  writeFileSync(f.target.launcher, manual);
  assert.equal(inspectTarget(f.target).status, 'unmanaged-proxy-settings');
  await assert.rejects(applyFix(f.target, options()), /manual\/foreign/);
  await assert.rejects(rollbackFix(f.target), /No tool-managed backup/);
  assert.equal(readFileSync(f.target.launcher, 'utf8'), manual);
});

// Never roll back over a newer application update or an unrelated local edit.
test('post-patch edits block both apply and rollback', async t => {
  const f = fixture(t);
  await applyFix(f.target, options());
  writeFileSync(f.target.launcher, `${readFileSync(f.target.launcher, 'utf8')}\n// later edit\n`);
  const changed = readFileSync(f.target.launcher);
  await assert.rejects(rollbackFix(f.target), /changed after/);
  await assert.rejects(applyFix(f.target, options()), /changed after/);
  assert.deepEqual(readFileSync(f.target.launcher), changed);
});

// A damaged backup must not be used even when the current patched file is intact.
test('backup corruption blocks restoration', async t => {
  const f = fixture(t);
  await applyFix(f.target, options());
  const current = inspectTarget(f.target);
  writeFileSync(current.paths.backup, 'corrupted');
  await assert.rejects(rollbackFix(f.target), /Backup hash mismatch/);
});

// A partial previous operation is evidence to preserve, not permission to overwrite.
test('orphan backup and malformed metadata are refused', async t => {
  const f = fixture(t);
  const paths = inspectTarget(f.target).paths;
  writeFileSync(paths.backup, ORIGINAL);
  assert.throws(() => inspectTarget(f.target), /Incomplete/);
  writeFileSync(paths.state, JSON.stringify({ schema: 999 }));
  assert.throws(() => inspectTarget(f.target), /Invalid recovery/);
});

// Syntax validation and proxy failures must leave the original runtime unchanged.
test('failed preflight creates no backup or patch', async t => {
  const f = fixture(t);
  await assert.rejects(applyFix(f.target, options({ probe: async () => { throw new Error('proxy offline'); } })), /proxy offline/);
  assert.equal(readFileSync(f.target.launcher, 'utf8'), ORIGINAL);
  assert.deepEqual(readdirSync(join(f.target.launcher, '..')), ['cua-repl.mjs']);
});

// Detect a concurrent external edit during the asynchronous port check.
test('external edits during preflight are preserved', async t => {
  const f = fixture(t);
  const external = `${ORIGINAL}\n// external edit\n`;
  await assert.rejects(applyFix(f.target, options({ probe: async () => { writeFileSync(f.target.launcher, external); } })), /changed during validation/);
  assert.equal(readFileSync(f.target.launcher, 'utf8'), external);
});

// An existing lock may belong to another repair and is never forcibly removed.
test('existing lock is preserved', async t => {
  const f = fixture(t);
  const paths = inspectTarget(f.target).paths;
  writeFileSync(paths.lock, 'another repair');
  assert.throws(() => inspectTarget(f.target), /Repair lock/);
  await assert.rejects(applyFix(f.target, options()), /EEXIST/);
  assert.equal(readFileSync(paths.lock, 'utf8'), 'another repair');
});

// A backup copied from a different runtime must fail even when its contents are identical.
test('recovery records cannot be transplanted between runtime paths', async t => {
  const first = fixture(t);
  const second = fixture(t);
  await applyFix(first.target, options());
  const saved = inspectTarget(first.target);
  const secondPaths = inspectTarget(second.target).paths;
  copyFileSync(saved.paths.backup, secondPaths.backup);
  copyFileSync(saved.paths.state, secondPaths.state);
  assert.throws(() => inspectTarget(second.target), /different runtime/);
});

// Refuse recovery files that share their bytes through a hard link to another location.
test('linked recovery files are refused', async t => {
  const f = fixture(t);
  await applyFix(f.target, options());
  const saved = inspectTarget(f.target);
  linkSync(saved.paths.backup, join(f.root, 'backup-hardlink'));
  await assert.rejects(rollbackFix(f.target), /regular file/);
});

// Preserve the original error if another process removes the lock during a failed operation.
test('lock cleanup does not hide the primary failure', async t => {
  const f = fixture(t);
  const paths = inspectTarget(f.target).paths;
  await assert.rejects(applyFix(f.target, options({ probe: async () => { unlinkSync(paths.lock); throw new Error('original preflight failure'); } })), /original preflight failure/);
  assert.equal(readFileSync(f.target.launcher, 'utf8'), ORIGINAL);
});

// A metadata-write failure after backup creation leaves original bytes intact and fails closed.
test('failure between backup and metadata preserves the launcher', async t => {
  const f = fixture(t);
  const paths = inspectTarget(f.target).paths;
  await assert.rejects(applyFix(f.target, options({ probe: async () => { mkdirSync(paths.state); } })));
  assert.equal(readFileSync(f.target.launcher, 'utf8'), ORIGINAL);
  assert.equal(readFileSync(paths.backup, 'utf8'), ORIGINAL);
  assert.throws(() => inspectTarget(f.target), /regular file/);
});

// Metadata written before a failed replacement remains recoverable without losing the backup.
test('interrupted apply before launcher replacement can be safely retried', async t => {
  const f = fixture(t);
  await applyFix(f.target, options());
  writeFileSync(f.target.launcher, ORIGINAL);
  assert.equal(inspectTarget(f.target).status, 'restored');
  assert.equal((await applyFix(f.target, options())).changed, true);
  assert.equal(readFileSync(inspectTarget(f.target).paths.backup, 'utf8'), ORIGINAL);
});

// Verify TCP probing using only a disposable loopback server, not a real proxy or website.
test('proxy port probe succeeds locally and rejects a closed port', async () => {
  const server = createServer(socket => socket.destroy());
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    await probeProxy(endpoint);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
  await assert.rejects(probeProxy(endpoint));
});

// Help must work without opening any installed browser or reading an installation manifest.
test('CLI help exits successfully without installation access', () => {
  const script = fileURLToPath(new URL('../scripts/codex-browser-proxy.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/);
  assert.equal(sha256('test').length, 64);
});
