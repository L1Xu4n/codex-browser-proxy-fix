#!/usr/bin/env node
import { constants, copyFileSync, existsSync, openSync, closeSync, lstatSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const BEGIN = '// BEGIN codex-browser-proxy-fix';
const END = '// END codex-browser-proxy-fix';
const MANUAL_BROWSER_PROXY = '// BEGIN Codex browser proxy repair';
const PROXY_SETTINGS = /\b(?:NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|http_proxy|https_proxy|NO_PROXY|no_proxy|setGlobalProxyFromEnv)\b/;
const LEGACY_LAUNCHER = ['bin', 'node_modules', '@oai', 'cua-repl', 'bin', 'cua-repl.mjs'];
const NATIVE_LAUNCHER = ['bin', 'node_repl.exe'];
const BROWSER_SERVICE = ['bin', 'node_modules', '@oai', 'browser-desktop', 'scripts', 'browser-service.mjs'];

// Compute a content fingerprint used to detect edits and verify backups.
export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Accept only a credential-free, explicitly ported HTTP(S) proxy on loopback.
export function parseProxy(value) {
  const match = /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/i.exec(value ?? '');
  if (!match || Number(match[3]) > 65535) {
    throw new Error('Use an explicit loopback proxy, for example http://127.0.0.1:7890. Credentials and remote proxies are not accepted.');
  }
  return `${match[1].toLowerCase()}://${match[2].toLowerCase()}:${Number(match[3])}`;
}

// Refuse links and non-regular files before reading local code or recovery metadata.
function requireRegularFile(path) {
  const details = lstatSync(path);
  if (!details.isFile() || details.isSymbolicLink() || details.nlink !== 1) throw new Error(`Expected an unlinked regular file: ${path}`);
  return details;
}

// Refuse oversized files and invalid UTF-8 instead of rewriting unknown bytes.
function readText(path) {
  if (requireRegularFile(path).size > 1024 * 1024) throw new Error(`File is unexpectedly large: ${path}`);
  const bytes = readFileSync(path);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`File is not valid UTF-8: ${path}`);
  return text;
}

// Compare canonical paths without treating different Windows letter case as a change.
function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

// Verify that a bundled file resolves to its expected on-disk path within the runtime.
function resolveRuntimeFile(expectedPath) {
  const path = realpathSync(expectedPath);
  if (!samePath(path, expectedPath)) throw new Error('Bundled file resolves outside its expected runtime path.');
  return path;
}

// Resolve the target file for a legacy launcher or native browser service in the manifest.
export function findTarget({ codexHome = join(homedir(), '.codex'), localAppData = process.env.LOCALAPPDATA, manifestPath } = {}) {
  if (!localAppData) throw new Error('LOCALAPPDATA is unavailable; run this tool on Windows.');
  const runtimeRoot = realpathSync(join(localAppData, 'OpenAI', 'Codex', 'runtimes', 'cua_node'));
  const pluginRoot = join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use');
  const manifests = manifestPath ? [resolve(manifestPath)] : readdirSync(pluginRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(pluginRoot, entry.name, '.mcp.json'))
    .filter(existsSync);
  const targets = [];
  for (const manifest of manifests) {
    const server = JSON.parse(readText(manifest)).mcpServers?.cua_repl;
    if (!server || server.enabled === false) continue;
    if (typeof server.command !== 'string' || !isAbsolute(server.command) || !Array.isArray(server.args) || server.args.length !== 1 || typeof server.args[0] !== 'string') {
      throw new Error(`Unsupported CUA manifest layout: ${manifest}`);
    }
    const [argument] = server.args;
    const native = argument === '--require-browser-access' && samePath(basename(server.command), 'node_repl.exe');
    if (!native && !isAbsolute(argument)) throw new Error(`Unsupported CUA manifest layout: ${manifest}`);

    const entry = realpathSync(native ? server.command : argument);
    const [version, ...parts] = relative(runtimeRoot, entry).split(sep);
    const expectedEntry = native ? NATIVE_LAUNCHER : LEGACY_LAUNCHER;
    if (!/^[a-zA-Z0-9_-]+$/.test(version) || !samePath(parts.join('/'), expectedEntry.join('/'))) {
      throw new Error('Launcher is outside the expected runtime layout; refusing to patch it.');
    }

    const runtime = join(runtimeRoot, version);
    const node = resolveRuntimeFile(join(runtime, 'bin', 'node.exe'));
    if (!native && !samePath(realpathSync(server.command), node)) throw new Error('Node and launcher do not belong to the same runtime.');
    const launcher = native ? resolveRuntimeFile(join(runtime, ...BROWSER_SERVICE)) : entry;
    if (targets.some(target => samePath(target.launcher, launcher))) continue;
    const target = { launcher, node, manifest };
    if (native) target.layout = 'browser-service';
    targets.push(target);
  }
  if (targets.length !== 1) throw new Error(`Found ${targets.length} distinct targets. Use --manifest with the verified active .mcp.json; do not guess the newest directory.`);
  return targets[0];
}

// Keep recovery files beside their exact runtime, never in a public repository.
function recoveryPaths(target) {
  return {
    backup: `${target.launcher}.codex-browser-proxy-fix.bak`,
    state: `${target.launcher}.codex-browser-proxy-fix.json`,
    lock: `${target.launcher}.codex-browser-proxy-fix.lock`,
  };
}

// Detect proxy settings from any installation so existing changes are left in place.
function hasProxySettings(source) {
  return source.includes(BEGIN) || source.includes(END) || source.includes(MANUAL_BROWSER_PROXY) || PROXY_SETTINGS.test(source);
}

// Classify the current file and verify every existing recovery record before writing.
export function inspectTarget(target, { allowLock = false } = {}) {
  const paths = recoveryPaths(target);
  if (!allowLock && existsSync(paths.lock)) throw new Error('Repair lock exists; wait for the other operation or investigate a stale lock.');
  const source = readText(target.launcher);
  const currentHash = sha256(source);
  const hasBackup = existsSync(paths.backup);
  const hasState = existsSync(paths.state);
  if (hasBackup !== hasState) throw new Error('Incomplete recovery files detected. Preserve them and inspect manually; no automatic overwrite.');
  if (hasState) {
    const state = JSON.parse(readText(paths.state));
    if (state.schema !== 1 || !/^[a-f0-9]{64}$/.test(state.originalSha256 ?? '') || !/^[a-f0-9]{64}$/.test(state.patchedSha256 ?? '') || state.backup !== basename(paths.backup)) {
      throw new Error('Invalid recovery metadata.');
    }
    if (state.targetIdentity !== targetIdentity(target)) throw new Error('Recovery records belong to a different runtime path.');
    parseProxy(state.proxy);
    requireRegularFile(paths.backup);
    const backupBytes = readFileSync(paths.backup);
    if (sha256(backupBytes) !== state.originalSha256) throw new Error('Backup hash mismatch; recovery is unsafe.');
    if (currentHash === state.patchedSha256) return { status: 'applied', source, currentHash, paths, state, backupBytes };
    if (currentHash === state.originalSha256) return { status: 'restored', source, currentHash, paths, state, backupBytes };
    throw new Error('Launcher changed after the backup/patch. Refusing to overwrite another edit.');
  }
  if (hasProxySettings(source)) return { status: 'unmanaged-proxy-settings', source, currentHash, paths };
  return { status: 'unpatched', source, currentHash, paths };
}

// Bind recovery metadata to one canonical runtime path without storing that path in metadata.
function targetIdentity(target) {
  const path = realpathSync(target.launcher);
  return sha256(process.platform === 'win32' ? path.toLowerCase() : path);
}

// Build the native browser service proxy preamble, preserving existing environment preferences.
function buildBrowserServiceSource(source, proxy, newline) {
  if (!/\bexport\s*\{[^}]*\bhandleRpc\s*[,}]/.test(source)) {
    throw new Error('Unsupported browser service structure. Review this version manually before patching.');
  }
  const block = [
    BEGIN,
    '// Prefer the runtime proxy environment and keep loopback traffic direct.',
    "import { setGlobalProxyFromEnv as configureCodexBrowserProxy } from 'node:http';",
    "import { env as codexBrowserEnvironment } from 'node:process';",
    '',
    'const codexBrowserHttpProxy = codexBrowserEnvironment.http_proxy || codexBrowserEnvironment.HTTP_PROXY;',
    'const codexBrowserHttpsProxy = codexBrowserEnvironment.https_proxy || codexBrowserEnvironment.HTTPS_PROXY;',
    `const codexBrowserProxy = codexBrowserHttpsProxy || codexBrowserHttpProxy || ${JSON.stringify(proxy)};`,
    'configureCodexBrowserProxy({',
    '  HTTP_PROXY: codexBrowserHttpProxy || codexBrowserProxy,',
    '  HTTPS_PROXY: codexBrowserProxy,',
    "  NO_PROXY: [codexBrowserEnvironment.no_proxy || codexBrowserEnvironment.NO_PROXY, 'localhost', '127.0.0.1', '[::1]'].filter(Boolean).join(','),",
    '});',
    END,
  ].join(newline);
  return `${block}${newline}${newline}${source}`;
}

// Add the matching proxy block to the supported entry without rewriting its original code.
export function buildPatchedSource(source, proxy, layout) {
  const normalizedProxy = parseProxy(proxy);
  if (hasProxySettings(source)) throw new Error('Existing proxy code requires manual review; it will not be replaced.');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  if (layout === 'browser-service') return buildBrowserServiceSource(source, normalizedProxy, newline);

  const importLine = 'import * as cua_repl from "@oai/cua-repl";';
  if (source.split(importLine).length !== 2 || source.split('await cua_repl.launch();').length !== 2 || !source.startsWith('#!/usr/bin/env node')) {
    throw new Error('Unsupported launcher structure. Review this version manually before patching.');
  }
  const env = { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: normalizedProxy, HTTPS_PROXY: normalizedProxy, http_proxy: normalizedProxy, https_proxy: normalizedProxy, NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' };
  const block = [BEGIN, '// Local transport workaround; identity, TLS, and permission checks remain unchanged.', `Object.assign(process.env, ${JSON.stringify(env, null, 2)});`, END].join('\n').replaceAll('\n', newline);
  return source.replace(importLine, `${importLine}${newline}${newline}${block}`);
}

// Check the bundled Node support for the selected patch and parse it without starting the service.
export function checkLauncher(node, source, layout) {
  const options = { encoding: 'utf8', timeout: 10000, windowsHide: true };
  if (layout === 'browser-service') {
    const support = execFileSync(node, ['-p', "typeof require('node:http').setGlobalProxyFromEnv"], options);
    if (support.trim() !== 'function') throw new Error('The bundled Node does not provide node:http setGlobalProxyFromEnv.');
  } else {
    const help = execFileSync(node, ['--help'], options);
    if (!help.includes('--use-env-proxy')) throw new Error('The bundled Node does not advertise --use-env-proxy; this workaround is not supported.');
  }
  execFileSync(node, ['--input-type=module', '--check'], { ...options, input: source });
}

// Test only the explicitly selected local proxy port; never send credentials or page data.
export function probeProxy(proxy) {
  const url = new URL(parseProxy(proxy));
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  return new Promise((resolveProbe, rejectProbe) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(2000);
    socket.once('connect', () => { socket.destroy(); resolveProbe(); });
    socket.once('timeout', () => { socket.destroy(); rejectProbe(new Error('Local proxy connection timed out.')); });
    socket.once('error', rejectProbe);
  });
}

// Replace a file atomically only if its current content still matches the expected version.
function replaceChecked(path, content, expectedHash) {
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: statSync(path).mode });
    if (sha256(readFileSync(path)) !== expectedHash) throw new Error('File changed during repair; refusing to overwrite it.');
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

// Serialize this tool's writes; an existing lock requires investigation, not forced deletion.
async function withLock(target, action) {
  const lock = recoveryPaths(target).lock;
  const fd = openSync(lock, 'wx');
  const identity = randomUUID();
  const errors = [];
  let result;
  try {
    writeFileSync(fd, identity);
    result = await action();
  } catch (error) {
    errors.push(error);
  }
  try {
    closeSync(fd);
  } catch (error) {
    errors.push(error);
  }
  try {
    if (existsSync(lock)) {
      requireRegularFile(lock);
      if (readFileSync(lock, 'utf8') !== identity) throw new Error('Lock identity changed; the replacement lock was preserved.');
      unlinkSync(lock);
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 1) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
  if (errors.length === 1) throw errors[0];
  return result;
}

// Apply an idempotent patch with a verified backup, or perform a completely read-only dry run.
export async function applyFix(target, { proxy, dryRun = false, validate = checkLauncher, probe = probeProxy } = {}) {
  const normalizedProxy = parseProxy(proxy);
  // Re-read under the lock so another repair cannot race the validation.
  async function performApply() {
    const current = inspectTarget(target, { allowLock: !dryRun });
    if (current.status === 'applied') {
      if (current.state.proxy !== normalizedProxy) throw new Error('A different proxy is already applied. Roll back before changing it.');
      return { status: 'already-applied', changed: false };
    }
    if (current.status === 'unmanaged-proxy-settings') throw new Error('An existing manual/foreign proxy patch was found. Preserve it; do not apply this tool over it.');
    const patched = buildPatchedSource(current.source, normalizedProxy, target.layout);
    validate(target.node, patched, target.layout);
    if (dryRun) return { status: 'dry-run', changed: false, proxy: normalizedProxy };
    await probe(normalizedProxy);
    if (sha256(readFileSync(target.launcher)) !== current.currentHash) throw new Error('Launcher changed during validation.');
    const state = { schema: 1, targetIdentity: targetIdentity(target), originalSha256: current.currentHash, patchedSha256: sha256(patched), proxy: normalizedProxy, backup: basename(current.paths.backup) };
    if (!current.state) {
      copyFileSync(target.launcher, current.paths.backup, constants.COPYFILE_EXCL);
      if (sha256(readFileSync(current.paths.backup)) !== current.currentHash) throw new Error('Backup does not match the validated original.');
      writeFileSync(current.paths.state, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx' });
    } else {
      const metadataHash = sha256(readFileSync(current.paths.state));
      replaceChecked(current.paths.state, `${JSON.stringify(state, null, 2)}\n`, metadataHash);
    }
    replaceChecked(target.launcher, patched, current.currentHash);
    return { status: 'applied-restart-required', changed: true, proxy: normalizedProxy };
  }
  return dryRun ? performApply() : withLock(target, performApply);
}

// Restore only an intact same-runtime backup, refusing edits made after the patch.
export async function rollbackFix(target, { dryRun = false } = {}) {
  // Keep the original backup and metadata so rollback is repeatable and inspectable.
  async function performRollback() {
    const current = inspectTarget(target, { allowLock: !dryRun });
    if (!current.state) throw new Error('No tool-managed backup exists; manual patches are not rolled back automatically.');
    if (current.status === 'restored') return { status: 'already-restored', changed: false };
    if (dryRun) return { status: 'rollback-dry-run', changed: false };
    replaceChecked(target.launcher, current.backupBytes, current.currentHash);
    return { status: 'restored-restart-required', changed: true };
  }
  return dryRun ? performRollback() : withLock(target, performRollback);
}

// Parse explicit commands; inspect is the safe default and never modifies runtime files.
export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { proxy: { type: 'string' }, manifest: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' } } });
  const command = positionals[0] ?? 'inspect';
  if (values.help || command === 'help') {
    console.log('Usage: repair.cmd inspect | apply --proxy http://127.0.0.1:PORT [--dry-run] | rollback [--dry-run]\nOptional: --manifest <verified-active-.mcp.json>\nOnly Windows bundled CUA launchers are supported. Save work and restart Codex after a change.');
    return;
  }
  if (positionals.length > 1 || !['inspect', 'apply', 'rollback'].includes(command)) throw new Error('Unknown command. Run repair.cmd help.');
  if (values.proxy && command !== 'apply') throw new Error('--proxy is only accepted with apply.');
  if (process.platform !== 'win32') throw new Error('This repair command supports Windows only.');
  const target = findTarget({ codexHome: process.env.CODEX_HOME || join(homedir(), '.codex'), manifestPath: values.manifest });
  let result;
  if (command === 'inspect') result = { status: inspectTarget(target).status, changed: false };
  if (command === 'apply') result = await applyFix(target, { proxy: values.proxy, dryRun: values['dry-run'] });
  if (command === 'rollback') result = await rollbackFix(target, { dryRun: values['dry-run'] });
  console.log(JSON.stringify({ ...result, launcher: target.launcher, manifest: target.manifest, browserVerification: 'Not performed by this script. Use the official browser tool after restarting.' }, null, 2));
}

// Report failures without printing environment variables, tokens, or collected diagnostics.
if (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`Stopped: ${error.message}`); process.exitCode = 1; });
}
