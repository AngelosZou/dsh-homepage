/**
 * dsh-homepage — DSH core installer unit checks.
 *
 * Plain `node:assert/strict`, no framework, mirroring `toolchain-sampler.mjs`.
 *
 * The point of this suite is that nothing real is ever spawned, written or
 * waited for: every `exists`/`readdir`/`stat`/`writeFile`/`spawn` is injected, so
 * the plan, the generated script and the download-free paths are all exercised
 * without touching the network or the user's disk. The one deliberate exception
 * is the closing block, which uses a throwaway directory under the system temp
 * directory to prove the default filesystem wiring agrees with the fakes.
 *
 * Run with `node test/dsh-install.mjs`; the last line is the sentinel the smoke
 * script greps for.
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import {
  buildShellScript,
  defaultInstallRoot,
  defaultRunningCore,
  desktopCore,
  installKind,
  installTarget,
  listInstalled,
  planInstall,
  resetInstallCache,
  sanitizeVersion,
  startInstall,
} from '../lib/host/dsh-install.js'

/** The plan keys the contract promises. */
const PLAN_KEYS = [
  'ok', 'reason', 'root', 'dir', 'repo', 'ref', 'version', 'branchArg', 'steps',
  'script', 'scriptPath', 'logPath', 'command', 'args', 'mode', 'proxy', 'registry',
  'base', 'storeDir',
]

/** The four steps of every install, in order. */
const STEP_IDS = ['clone', 'install', 'build', 'mark']

const REPO = 'https://github.com/deepseek-ai/deepseek-harness.git'
const REGISTRY = 'https://registry.npmmirror.com'
const PROXY = 'http://127.0.0.1:7890'

/**
 * Fake tool directories for the plan tests. They are only ever matched against
 * the fake `exists`; nothing on the real PATH is consulted.
 */
const WIN_TOOL_DIR = 'C:\\tools'
const POSIX_TOOL_DIR = '/usr/bin'
const WIN_TOOLS = ['git.exe', 'pnpm.exe', 'wt.exe']
const POSIX_TOOLS = ['git', 'pnpm', 'x-terminal-emulator']

/**
 * A Windows-ish environment for the plans that are expected to succeed: PATH and
 * PATHEXT decide what `commandExists` believes is installed.
 */
function winEnv(extra = {}) {
  return { PATH: 'C:\\tools', PATHEXT: '.exe', ...extra }
}

/** A POSIX-ish environment for the launcher and script checks. */
function posixEnv(extra = {}) {
  return { PATH: '/usr/bin:/bin', ...extra }
}

// ------------------------------------------------------------------- surface

{
  for (const [name, fn] of Object.entries({
    buildShellScript,
    installKind,
    installTarget,
    listInstalled,
    planInstall,
    resetInstallCache,
    sanitizeVersion,
    startInstall,
  })) {
    assert.equal(typeof fn, 'function', name + ' is exported')
  }
  console.log('  exports: the eight contract functions are exported')
}

// ------------------------------------------------------------ sanitizeVersion

{
  assert.equal(sanitizeVersion('v0.2.1-alpha.4'), 'v0.2.1-alpha.4', 'a real version survives untouched')
  assert.equal(sanitizeVersion('  v0.2.1  '), 'v0.2.1', 'surrounding whitespace becomes trim-able dashes')
  assert.equal(sanitizeVersion('v1.2.3_rc+build.5'), 'v1.2.3_rc+build.5', '_ and + are kept')
  assert.equal(sanitizeVersion('a/b'), 'a-b', 'a path separator becomes a dash')
  assert.equal(sanitizeVersion('..\\..\\etc'), 'etc', 'a traversal attempt cannot survive as a path')
  assert.equal(sanitizeVersion('C:\\evil'), 'C-evil', 'a drive-qualified path becomes one harmless token')
  assert.equal(sanitizeVersion('../../etc/passwd'), 'etc-passwd', 'a relative walk collapses to one segment')
  assert.equal(sanitizeVersion('....'), null, 'dots only trim away to nothing')
  assert.equal(sanitizeVersion('..'), null, 'a parent reference is refused')
  assert.equal(sanitizeVersion('.'), null, 'the current directory is refused')
  assert.equal(sanitizeVersion(''), null, 'an empty version is refused')
  assert.equal(sanitizeVersion('   '), null, 'a blank version is refused')
  assert.equal(sanitizeVersion('版本'), null, 'a non-ASCII version has nothing usable left')
  assert.equal(sanitizeVersion('v1; rm -rf /'), 'v1-rm-rf', 'shell punctuation cannot survive')
  assert.equal(sanitizeVersion('a'.repeat(64)), 'a'.repeat(64), '64 characters is the limit, inclusive')
  assert.equal(sanitizeVersion('a'.repeat(65)), null, 'a longer token is refused')
  assert.equal(sanitizeVersion(undefined), null, 'a missing version is refused')
  assert.equal(sanitizeVersion(null), null, 'null is refused')
  assert.equal(sanitizeVersion(4), null, 'a non-string is refused')
  const token = sanitizeVersion('---a---')
  assert.equal(token, 'a', 'leading and trailing dashes are trimmed')
  console.log('  sanitizeVersion: separators, dots, unicode, length and non-strings all rejected safely')
}

// -------------------------------------------------------------- installTarget

{
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const target = installTarget(root, 'v0.2.1-alpha.4')
  assert.equal(target, join(resolve(root), 'DeepSeekHarness-v0.2.1-alpha.4'), 'the target is root + prefix + token')
  assert.equal(target.includes('..'), false, 'the target never contains a parent reference')
  assert.equal(installTarget(root, '../../evil'), join(resolve(root), 'DeepSeekHarness-evil'),
    'a traversal version comes out as one segment under the root')
  assert.equal(installTarget('', 'v1'), null, 'an empty root has no target')
  assert.equal(installTarget(root, ''), null, 'an empty version has no target')
  assert.equal(installTarget(root, '版本'), null, 'an unusable version has no target')
  assert.equal(installTarget(root, 'v1', {}), installTarget(root, 'v1'), 'the options parameter is optional')
  console.log('  installTarget: joins under the root and returns null rather than guessing')
}

// ------------------------------------------------------ planInstall, a release

{
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const plan = planInstall({
    root,
    version: 'v0.2.1-alpha.4',
    ref: 'dsh-v0.2.1-alpha.4',
    platform: 'win32',
    env: winEnv({ HTTPS_PROXY: PROXY }),
    exists: () => true,
    readdirSync: () => [],
  })
  for (const key of PLAN_KEYS) assert.ok(key in plan, 'the plan carries ' + key)
  assert.equal(plan.ok, true, 'a release plan is ok')
  assert.equal(plan.reason, null, 'an ok plan has no reason')
  assert.equal(plan.root, resolve(root), 'the root is absolute')
  assert.equal(plan.dir, join(resolve(root), 'DeepSeekHarness-v0.2.1-alpha.4'), 'the dir is absolute')
  assert.equal(plan.repo, REPO, 'the repository is the pinned one')
  assert.equal(plan.ref, 'dsh-v0.2.1-alpha.4', 'a release keeps the tag it was given')
  assert.equal(plan.version, 'v0.2.1-alpha.4', 'the version is the sanitized token')
  assert.equal(plan.branchArg, "--branch 'dsh-v0.2.1-alpha.4' ", 'the branch fragment is the clone-line spelling')
  assert.equal(plan.mode, 'window', 'a terminal is available on this machine')
  assert.equal(plan.command, 'wt.exe', 'Windows Terminal is preferred when it exists')
  assert.deepEqual(plan.args, [
    'powershell.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File',
    join(resolve(root), 'install-v0.2.1-alpha.4.ps1'),
  ], 'the window runs the generated script')
  assert.equal(plan.scriptPath, join(resolve(root), 'install-v0.2.1-alpha.4.ps1'), 'the script sits beside the target')
  assert.equal(plan.logPath, join(resolve(root), 'install-v0.2.1-alpha.4.log'), 'the log sits beside the target')
  assert.equal(plan.proxy, PROXY, 'the proxy is reported from the environment')
  assert.equal(plan.registry, REGISTRY, 'the registry mirror is the pinned one')
  assert.equal(typeof plan.generatedAt, 'number', 'the plan records when it was made')
  // No sibling core sits under the root in this fake, so there is no local git
  // object base and no pnpm store to reuse: both reuse slots are explicitly null
  // rather than guessed at.
  assert.equal(plan.base, null, 'no sibling core means no local clone base')
  assert.equal(plan.storeDir, null, 'and no pnpm store directory to pass')

  assert.deepEqual(plan.steps.map((step) => step.id), STEP_IDS, 'the four steps are in order')
  for (const step of plan.steps) {
    assert.equal(typeof step.label, 'string', 'the ' + step.id + ' step has a label')
    assert.equal(typeof step.command, 'string', 'the ' + step.id + ' step has a command')
    assert.ok(Array.isArray(step.args), 'the ' + step.id + ' step has an args array')
  }
  // `--single-branch` keeps the transfer to the one tag and `--no-tags` avoids
  // downloading the repository's whole tag history; together with `--depth 1`
  // this is the smallest clone the install can get away with.
  assert.deepEqual(plan.steps[0].args, [
    'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'dsh-v0.2.1-alpha.4', REPO, plan.dir,
  ], 'a release clones by tag, shallow, single-branch and without tags')
  assert.deepEqual(plan.steps[0].commands, [
    { label: '1/4 git clone', command: 'git', args: plan.steps[0].args },
  ], 'a direct clone is one command, exposed the same way a local clone step is')
  assert.equal(plan.steps[0].command, 'git', 'the clone step reports the command it starts with')
  assert.equal('commands' in plan.steps[1], false, 'only the clone step carries several commands')
  // --prefer-offline uses cached pnpm metadata before hitting the network and
  // --frozen-lockfile guarantees the checked-in lockfile is what gets installed,
  // so the install cannot silently resolve different dependency versions.
  assert.deepEqual(plan.steps[1].args, [
    'install', '--prefer-offline', '--frozen-lockfile', '--registry', REGISTRY,
  ], 'the install step prefers the offline cache, freezes the lockfile and uses the mirror')
  assert.deepEqual(plan.steps[2].args, ['build'], 'the build step is the repo script')
  assert.ok(plan.script.length > 0, 'the script was rendered')
  console.log('  planInstall: a release clones the pinned tag shallowly and opens a window')
}

// ---------------------------------------------------------- planInstall, HEAD

{
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const plan = planInstall({
    root,
    version: 'v0.2.1-alpha.4',
    ref: null,
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
  })
  assert.equal(plan.ok, true, 'a HEAD plan is ok')
  assert.equal(plan.ref, null, 'an explicit null ref means HEAD')
  assert.equal(plan.branchArg, '', 'no branch fragment for HEAD')
  assert.deepEqual(plan.steps[0].args, [
    'clone', '--depth', '1', '--single-branch', '--no-tags', REPO, plan.dir,
  ], 'HEAD clones the default branch, single-branch and without tags')
  assert.deepEqual(plan.steps[0].commands, [
    { label: '1/4 git clone', command: 'git', args: plan.steps[0].args },
  ], 'HEAD is still a single direct clone command')
  assert.equal(plan.base, null, 'HEAD is not a release tag, so no local git base is used')
  assert.equal(plan.storeDir, null, 'and with no sibling core there is no store to reuse')
  assert.equal(plan.script.includes('--branch'), false, 'the HEAD script never asks for a branch')
  assert.equal(plan.script.includes('$Ref = '), true, 'the marker still records which ref was used')

  const derived = planInstall({ root, version: 'v0.2.1-alpha.4', platform: 'win32', env: winEnv(), exists: () => true, readdirSync: () => [] })
  assert.equal(derived.ref, 'dsh-v0.2.1-alpha.4', 'a version with no ref derives the release tag')
  console.log('  planInstall: an explicit null ref tracks HEAD, an omitted one derives the release tag')
}

// ------------------------------------------------------- planInstall, refusals

{
  const good = join(process.cwd(), '.dsh-install-test', 'cores')
  const absent = () => false
  const refuse = (options, reason, what) => {
    const plan = planInstall(options)
    assert.equal(plan.ok, false, what + ' is refused')
    assert.equal(plan.reason, reason, what + ' refuses with ' + reason)
    assert.equal(plan.script, '', what + ' renders no script')
    assert.equal(plan.command, null, what + ' names no launcher')
    assert.equal(plan.base, null, what + ' carries no local git base')
    assert.equal(plan.storeDir, null, what + ' carries no pnpm store directory')
    return plan
  }
  refuse({ version: 'v1' }, 'no-root', 'a missing root')
  refuse({ root: '   ', version: 'v1' }, 'no-root', 'a blank root')
  refuse({ root: 'relative/cores', version: 'v1' }, 'bad-root', 'a relative root')
  refuse({ root: parsePath(process.cwd()).root, version: 'v1' }, 'bad-root', 'the filesystem root itself')
  refuse({ root: good }, 'no-version', 'a missing version')
  refuse({ root: good, version: '..' }, 'no-version', 'a traversal version')
  refuse({ root: good, version: 'v1', ref: 'bad ref!' }, 'no-version', 'a ref with a space')
  refuse({ root: good, version: 'v1', ref: '-rf' }, 'no-version', 'a ref that looks like an option')
  // A namespace with nothing after the slash leaves `--branch` empty, which Git
  // rejects; full refs with a name (`refs/tags/v9`, `refs/heads/main`) stay valid.
  refuse({ root: good, version: 'v1', ref: 'refs/tags/' }, 'no-version', 'an empty tag namespace')
  refuse({ root: good, version: 'v1', ref: 'refs/heads/' }, 'no-version', 'an empty branch namespace')
  refuse({ root: good, version: 'v1', env: winEnv(), exists: absent, readdirSync: () => [] }, 'no-git', 'a machine without git')
  refuse({
    root: good,
    version: 'v1',
    env: winEnv(),
    exists: (path) => path.endsWith('git.exe'),
    readdirSync: () => [],
  }, 'no-pnpm', 'a machine with neither pnpm nor corepack')
  refuse({
    root: good,
    version: 'v1',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => ['package.json'],
  }, 'exists', 'an existing non-empty target')

  // An empty directory is reusable: git clone is happy to fill one.
  const reusable = planInstall({
    root: good,
    version: 'v1',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
  })
  assert.equal(reusable.ok, true, 'an existing empty target is allowed')

  // An unreadable target is treated as non-empty: refusing beats installing on
  // top of something we could not even list.
  const unreadable = planInstall({
    root: good,
    version: 'v1',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => { throw new Error('EACCES') },
  })
  assert.equal(unreadable.reason, 'exists', 'an unreadable target is refused, not overwritten')
  console.log('  planInstall refusals: no-root, bad-root, no-version, no-git, no-pnpm, exists')
}

// ------------------------------------- planInstall, local base reuse (release)
//
// Why this exists: every install used to clone the pinned tag from GitHub even
// when an older core was already sitting in the same install root. That is the
// slowest part of an update on a slow or proxied network. For a release tag the
// plan now seeds the clone's object store from a sibling core on disk and then
// fetches only the new tag at depth 1. The sibling is only read, never modified.
{
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-base', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const newer = join(root, 'deepseekharness021a3')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.1-alpha.4', gitMtime: 1000 },
    { name: 'deepseekharness021a3', gitMtime: 3000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.ok, true, 'a release plan with a sibling core is ok')
  assert.equal(plan.base, newer, 'the sibling with the newest .git mtime seeds the clone')
  assert.equal(plan.storeDir, null, 'a sibling with no pnpm metadata offers no store')
  assert.equal(plan.ref, 'dsh-v0.3.0', 'the requested tag is still the planned ref')
  assert.equal(plan.steps[0].label, '1/4 git clone', 'the logical clone step keeps its label')
  assert.equal(plan.steps[0].command, 'git', 'the clone step still starts with git')
  assert.equal(plan.steps[0].command, plan.steps[0].commands[0].command, 'the step reports the first command')
  assert.deepEqual(plan.steps[0].args, plan.steps[0].commands[0].args, 'and its args are the first command args')
  const tag = 'refs/tags/dsh-v0.3.0'
  assert.deepEqual(plan.steps[0].commands, [
    // A local clone copies the sibling's object database (including its old
    // release tags, which are the negotiation tips) so the fetch below only has
    // to download what is new. `--no-checkout` skips a worktree we will replace.
    {
      label: '1/4 git clone from local core',
      command: 'git',
      args: ['clone', '--local', '--no-checkout', '--dissociate', newer, target],
    },
    // The clone must point at the upstream repository again, or the fetch would
    // look for the new tag in the old sibling's remote.
    {
      label: '1/4 git remote set-url',
      command: 'git',
      args: ['-C', target, 'remote', 'set-url', 'origin', REPO],
    },
    // `--depth 1 --no-tags` asks only for the new tag; the forced refspec creates
    // the local tag ref even though the source ref is itself a tag.
    {
      label: '1/4 git fetch release',
      command: 'git',
      args: ['-C', target, 'fetch', '--depth', '1', '--no-tags', 'origin', '+' + tag + ':' + tag],
    },
    // Detached at the release tag, exactly what a tag clone would have left.
    {
      label: '1/4 git checkout release',
      command: 'git',
      args: ['-C', target, 'checkout', '--detach', tag],
    },
  ], 'a release with a sibling core runs four clone commands, local first')
  for (const id of ['install', 'build', 'mark']) {
    const step = plan.steps.find((candidate) => candidate.id === id)
    assert.equal('commands' in step, false, 'the ' + id + ' step stays one command')
  }
  assert.deepEqual(plan.steps[1].args, [
    'install', '--prefer-offline', '--frozen-lockfile', '--registry', REGISTRY,
  ], 'the install step is unchanged by base reuse')
  console.log('  planInstall (base): a release tag seeds from the newest sibling core and fetches only the tag')
}

// ------------------------------- planInstall, the running core and bad siblings
{
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-running', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const older = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
  const newer = join(root, 'deepseekharness021a3')
  const broken = join(root, 'broken-core')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.1-alpha.4', gitMtime: 1000 },
    { name: 'deepseekharness021a3', gitMtime: 3000 },
    // `.git` without `package.json` is what a failed clone can leave behind; it
    // must never seed another install, however new its .git directory is.
    { name: 'broken-core', source: false, gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const planWith = (runningCore) => planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore,
  })
  assert.equal(planWith(older).base, older, 'the running core wins even when a newer sibling exists')
  assert.equal(planWith(newer).base, newer, 'a newer running core is still the running core')
  assert.equal(planWith(relative(process.cwd(), older)).base, older,
    'a relative runningCore is resolved before it is matched against the siblings')
  assert.equal(planWith(target).base, newer, 'the target being installed is never its own base')
  assert.equal(planWith(broken).base, newer, 'a running core without package.json is not a usable base')
  assert.equal(planWith(join(process.cwd(), '.dsh-install-test', 'outside')).base, newer,
    'a running core outside the root is not a sibling')
  assert.equal(planWith('').base, newer, 'with no running core the newest .git mtime decides')

  // Without an explicit `runningCore`, the plan uses the same launch-path and
  // cwd reading as `defaultRunningCore()`: the core the CLI entry lives in is
  // preferred over the newest sibling.
  const fromEntry = (argv, cwd) => planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    argv,
    cwd,
  })
  assert.equal(
    fromEntry(['node', join(older, 'apps', 'cli', 'bin', 'dsh.js')], process.cwd()).base,
    older,
    'the running core is inferred from the CLI entry when runningCore is omitted',
  )
  assert.equal(
    fromEntry([], older).base,
    older,
    'the process cwd is the fallback reading for the running core when there is no CLI entry',
  )
  console.log('  planInstall (base): the running core is preferred and incomplete siblings are ignored')
}

// ------------------------------ planInstall, base tie-breaks, exclusions and none
{
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-exclude', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const loose = join(root, 'loose-file')
  const fs = withTools(reuseFs(root, [
    { name: 'deepseekharness-b', gitMtime: 5000 },
    { name: 'deepseekharness-a', gitMtime: 5000 },
    { name: 'only-git', source: false, gitMtime: 9000 },
    { name: 'only-source', git: false, gitMtime: 9000 },
    { name: 'empty-dir', git: false, source: false, gitMtime: 9000 },
    { name: '.hidden-core', gitMtime: 9000 },
    { name: 'node_modules', gitMtime: 9000 },
  ], { entries: [target], files: { [loose]: 'x' } }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, join(root, 'deepseekharness-a'),
    'a tie on .git mtime is broken by name; partial, hidden and skipped entries never qualify')

  // With no usable sibling at all, a release tag still installs: it just falls
  // back to the direct shallow clone instead of pretending to have a base.
  const soloRoot = join(process.cwd(), '.dsh-install-test', 'reuse-none', 'cores')
  const soloTarget = join(soloRoot, 'DeepSeekHarness-v0.3.0')
  const soloFs = withTools(reuseFs(soloRoot, [
    { name: 'only-git', source: false, gitMtime: 9000 },
    { name: 'only-source', git: false, gitMtime: 9000 },
    { name: 'empty-dir', git: false, source: false },
  ], { entries: [soloTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const solo = planInstall({
    root: soloRoot,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...soloFs,
    runningCore: '',
  })
  assert.equal(solo.base, null, 'with no usable sibling there is no base')
  assert.deepEqual(solo.steps[0].commands, [
    {
      label: '1/4 git clone',
      command: 'git',
      args: ['clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'dsh-v0.3.0', REPO, soloTarget],
    },
  ], 'the tag falls back to a direct shallow clone')

  // A sibling whose `.git` mtime cannot be read is still a valid base; only its
  // rank is unknown, which with one candidate does not matter.
  const oddRoot = join(process.cwd(), '.dsh-install-test', 'reuse-odd', 'cores')
  const oddTarget = join(oddRoot, 'DeepSeekHarness-v0.3.0')
  const oddSibling = join(oddRoot, 'deepseekharness-odd')
  const oddFs = withTools(reuseFs(oddRoot, [
    { name: 'deepseekharness-odd', gitMtime: 1000 },
  ], { entries: [oddTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const unreadableGit = {
    ...oddFs,
    statSync: (path) => {
      if (path === join(oddSibling, '.git')) throw new Error('EACCES')
      return oddFs.statSync(path)
    },
  }
  const odd = planInstall({
    root: oddRoot,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...unreadableGit,
    runningCore: '',
  })
  assert.equal(odd.base, oddSibling, 'an unreadable .git mtime leaves the sibling usable')

  // An unreadable root is not a reason to refuse the install: there is simply
  // nothing to reuse, so the plan falls back to the direct shallow clone.
  const hiddenRoot = join(process.cwd(), '.dsh-install-test', 'reuse-unreadable-root', 'cores')
  const hiddenStore = join(process.cwd(), '.dsh-install-test', 'reuse-unreadable-root', 'pnpm-store')
  const hiddenFs = withTools(reuseFs(hiddenRoot, [
    { name: 'deepseekharness021a3', gitMtime: 1000, modules: modulesYaml(join(hiddenStore, 'v11')) },
  ], { entries: [hiddenStore, join(hiddenStore, 'v11')] }), WIN_TOOL_DIR, WIN_TOOLS)
  const hidden = planInstall({
    root: hiddenRoot,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...hiddenFs,
    readdirSync: () => { throw new Error('EACCES') },
    runningCore: '',
  })
  assert.equal(hidden.ok, true, 'an unreadable root never blocks an install')
  assert.equal(hidden.base, null, 'it just offers no local base')
  assert.equal(hidden.storeDir, null, 'and no pnpm store')
  assert.equal(hidden.steps[0].commands.length, 1, 'so the clone falls back to the direct shallow clone')
  console.log('  planInstall (base): tie-breaks, exclusions, no-sibling fallback and unreadable mtimes are handled')
}

// ------------------------------ planInstall, only release tags may reuse a base
{
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-tags', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const sibling = join(root, 'deepseekharness021a3')
  const fs = withTools(reuseFs(root, [
    { name: 'deepseekharness021a3', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = (options) => planInstall({
    root,
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
    version: 'v0.3.0',
    ...options,
  })

  // A local clone only helps when there is a tag to fetch: HEAD and branches
  // have no release tag to advertise as an object "have", so they clone directly.
  const head = plan({ ref: null })
  assert.equal(head.base, null, 'HEAD has no tag to negotiate with, so no local base')
  assert.equal(head.steps[0].commands.length, 1, 'and the clone step stays one direct command')
  assert.equal(head.steps[0].label, '1/4 git clone', 'the direct clone keeps the shared clone label')
  for (const ref of ['main', 'feature/x', 'v1.2.3']) {
    const direct = plan({ ref })
    assert.equal(direct.ok, true, ref + ' is a valid ref')
    assert.equal(direct.base, null, ref + ' is not a release tag, so no local base is used')
    assert.equal(direct.steps[0].commands.length, 1, ref + ' clones directly')
    assert.deepEqual(direct.steps[0].args, [
      'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', ref, REPO, target,
    ], ref + ' keeps its short ref on a direct clone')
  }

  // A full ref is stripped only for `--branch` (Git rejects the full spell),
  // while `plan.ref` keeps what the caller asked for.
  const fullHead = plan({ ref: 'refs/heads/main' })
  assert.equal(fullHead.base, null, 'a full branch ref is still a branch, not a release tag')
  assert.deepEqual(fullHead.steps[0].args, [
    'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'main', REPO, target,
  ], 'a refs/heads ref is shortened for the direct clone')
  assert.equal(fullHead.ref, 'refs/heads/main', 'the plan still records the full ref')
  assert.equal(fullHead.branchArg, "--branch 'main' ", 'the branch fragment uses the short name')

  // A tag-like ref uses the sibling base. The fetch refspec and checkout always
  // use the full tag ref; a short dsh-* tag is normalized to refs/tags/<tag>.
  const derived = plan({})
  assert.equal(derived.ref, 'dsh-v0.3.0', 'an omitted ref derives the release tag')
  assert.equal(derived.base, sibling, 'and the derived tag uses the sibling base')
  const tagged = [
    [plan({ ref: 'dsh-v0.3.0' }), 'refs/tags/dsh-v0.3.0', 'a short dsh-* tag is normalized'],
    [plan({ ref: 'refs/tags/dsh-v0.3.0' }), 'refs/tags/dsh-v0.3.0', 'a full tag ref is kept verbatim'],
    [plan({ ref: 'refs/tags/v9' }), 'refs/tags/v9', 'any refs/tags/ ref is tag-like, not only dsh-*'],
  ]
  for (const [taggedPlan, tagRef, what] of tagged) {
    assert.equal(taggedPlan.ok, true, what + ': the plan is ok')
    assert.equal(taggedPlan.base, sibling, what + ': the tag uses the sibling base')
    assert.deepEqual(taggedPlan.steps[0].commands[2].args, [
      '-C', target, 'fetch', '--depth', '1', '--no-tags', 'origin', '+' + tagRef + ':' + tagRef,
    ], what + ': the fetch asks only for that tag')
    assert.deepEqual(taggedPlan.steps[0].commands[3].args, [
      '-C', target, 'checkout', '--detach', tagRef,
    ], what + ': the checkout detaches on the full tag ref')
  }
  assert.equal(plan({ ref: 'refs/tags/dsh-v0.3.0' }).ref, 'refs/tags/dsh-v0.3.0',
    'a full tag ref is kept as the planned ref')

  // A direct clone with a full tag (no sibling) also strips the namespace for
  // `--branch`; Git resolves the short tag there too.
  const soloRoot = join(process.cwd(), '.dsh-install-test', 'reuse-tags-solo', 'cores')
  const soloTarget = join(soloRoot, 'DeepSeekHarness-v0.3.0')
  const solo = planInstall({
    root: soloRoot,
    version: 'v0.3.0',
    ref: 'refs/tags/v9',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    runningCore: '',
  })
  assert.equal(solo.base, null, 'no sibling means no base')
  assert.deepEqual(solo.steps[0].args, [
    'clone', '--depth', '1', '--single-branch', '--no-tags', '--branch', 'v9', REPO, soloTarget,
  ], 'a full tag ref is shortened for the direct clone')
  assert.equal(solo.branchArg, "--branch 'v9' ", 'the branch fragment is the short tag name')

  // The quoting rule: an argument made only of `[A-Za-z0-9_-]` stays bare, so a
  // tag without dots survives unquoted while paths, URLs and dotted tags do not.
  const bareRoot = join(process.cwd(), '.dsh-install-test', 'reuse-quote', 'cores')
  const bare = planInstall({
    root: bareRoot,
    version: 'v1',
    ref: 'dsh-v1',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    runningCore: '',
  })
  assert.equal(bare.base, null, 'no siblings means no base')
  assert.equal(bare.script.includes("--branch dsh-v1 '"), true, 'a safe tag stays bare in PowerShell')
  assert.equal(bare.script.includes("--branch 'dsh-v1'"), false, 'and is not needlessly quoted')
  const bareSh = buildShellScript(bare, { platform: 'linux' })
  assert.equal(bareSh.includes("--branch dsh-v1 '"), true, 'the sh dialect uses the same bare-argument rule')
  assert.equal(bareSh.includes("--branch 'dsh-v1'"), false, 'and does not quote a safe tag either')
  console.log('  planInstall (base): only release tags reuse a base, full refs are shortened for --branch')
}

// ------------------------------ planInstall, version proximity ranks the base
//
// Why this exists: `.git` mtime is not a version signal. Ordinary git commands
// (including the card's own probes) bump it, so an old full-history checkout can
// look "newest" and be chosen as the local base. The package.json version says
// which installed core actually shares the most objects with the requested
// release, so that is what ranks the candidates now.
{
  // Updating within a release line: 0.3.0-rc.2 is the closest installed version
  // at or below the target, even though the old 0.2.0 core has the newest .git
  // mtime and 0.3.0-rc.5 is a newer prerelease.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-update', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const rc2 = join(root, 'DeepSeekHarness-v0.3.0-rc.2')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 9000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.5', version: '0.3.0-rc.5', gitMtime: 5000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.ok, true, 'the update plan is ok')
  assert.equal(plan.base, rc2,
    'the highest installed version at or below the target wins; newer .git mtime and a newer prerelease both lose')
}
{
  // Target between installed versions: the below-target core beats a newer
  // above-target one, regardless of mtime.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-between', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const below = join(root, 'DeepSeekHarness-v0.2.0')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.5', version: '0.3.0-rc.5', gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, below, 'with one candidate on each side, the highest below-target version wins')
}
{
  // Downgrading below every installed core: the lowest newer version is the
  // nearest, not the newest one.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-downgrade', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.1.0')
  const lowestAbove = join(root, 'DeepSeekHarness-v0.2.0')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.1.0',
    ref: 'dsh-v0.1.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, lowestAbove, 'a downgrade below every installed core picks the lowest newer version')
}
{
  // Prerelease identifiers compare numerically: rc.10 > rc.2, which a plain
  // string comparison would get backwards.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-prerelease', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.11')
  const rc10 = join(root, 'DeepSeekHarness-v0.3.0-rc.10')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 9000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.10', version: '0.3.0-rc.10', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.11',
    ref: 'dsh-v0.3.0-rc.11',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, rc10, 'prerelease identifiers compare numerically: rc.10 is newer than rc.2')
}
{
  // A release outranks its own prereleases: 0.3.0 is closer to the target than
  // 0.3.0-rc.2 even when the prerelease has the newer .git mtime.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-release', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  // The target's own directory cannot be its base, so the equal-version release
  // candidate lives under a hand-clone style name.
  const release = join(root, 'deepseekharness-release')
  const fs = withTools(reuseFs(root, [
    { name: 'deepseekharness-rc', version: '0.3.0-rc.2', gitMtime: 9000 },
    { name: 'deepseekharness-release', version: '0.3.0', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, release, 'a release beats a newer-mtime prerelease by version')
}
{
  // A release candidate at the target version outranks an older release:
  // 0.3.0-rc.2 is below 0.3.0 but above 0.2.0, and the below-target group is
  // ordered by highest version first.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-release-line', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const rc2 = join(root, 'DeepSeekHarness-v0.3.0-rc.2')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, rc2, '0.3.0-rc.2 is below 0.3.0 and above 0.2.0, so it is the closest base')
}
{
  // Equal manifest versions fall through to the .git mtime tie-break.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-tie', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const newer = join(root, 'deepseekharness-b')
  const fs = withTools(reuseFs(root, [
    { name: 'deepseekharness-a', version: '0.2.0', gitMtime: 5000 },
    { name: 'deepseekharness-b', version: '0.2.0', gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, newer, 'equal versions fall through to the newer .git mtime')
}
{
  // A target the plan cannot parse as semver (`v1`) still ranks installed
  // versions newest-first; only a tie falls back to .git mtime.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-unparseable', 'cores')
  const target = join(root, 'DeepSeekHarness-v1')
  const highest = join(root, 'DeepSeekHarness-v0.3.0-rc.2')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 9000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v1',
    ref: 'dsh-v1',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, highest, 'an unparseable target falls back to highest installed version')
}
{
  // The running core is still first, even when a sibling's version is closer to
  // the target.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-running', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const running = join(root, 'DeepSeekHarness-v0.2.0')
  const closest = join(root, 'DeepSeekHarness-v0.3.0-rc.2')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 9000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const baseOptions = {
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
  }
  assert.equal(planInstall({ ...baseOptions, runningCore: running }).base, running,
    'the running core still wins over a closer installed version')
  assert.equal(planInstall({ ...baseOptions, runningCore: '' }).base, closest,
    'without a running core, the closer version wins')
}
{
  // Unversioned candidates rank after versioned ones, so an old core with a
  // readable version beats a newer-looking one whose manifest has none.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-version-unknown', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const known = join(root, 'DeepSeekHarness-v0.2.0')
  const unknown = join(root, 'DeepSeekHarness-v0.3.0-rc.2')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: {}, gitMtime: 9000 },
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, known, 'a versioned candidate ranks ahead of an unknown-version one, whatever the mtime')
  console.log('  planInstall (version): manifest proximity ranks the base: below-target high, above-target low, prereleases numeric')
}

// ------------------------ planInstall, package name and manifest eligibility
{
  // A repository that names itself something else is not a DSH core, even when
  // its version is closest and its .git is the newest.
  const root = join(process.cwd(), '.dsh-install-test', 'reuse-name-foreign', 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0-rc.3')
  const real = join(root, 'DeepSeekHarness-v0.2.0')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: { name: 'seed-harness', version: '0.3.0-rc.2' }, gitMtime: 9000 },
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000 },
  ], { entries: [target] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, real, 'a sibling whose manifest names another package is not a DSH core')

  // With only that foreign repository present there is no base, so the tag
  // clones directly. If it is the running core it is trusted by virtue of
  // running, and is used.
  const aloneRoot = join(process.cwd(), '.dsh-install-test', 'reuse-name-alone', 'cores')
  const aloneTarget = join(aloneRoot, 'DeepSeekHarness-v0.3.0-rc.3')
  const aloneForeign = join(aloneRoot, 'DeepSeekHarness-v0.3.0-rc.2')
  const aloneFs = withTools(reuseFs(aloneRoot, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: { name: 'seed-harness', version: '0.3.0-rc.2' }, gitMtime: 1000 },
  ], { entries: [aloneTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const aloneOptions = {
    root: aloneRoot,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...aloneFs,
  }
  const alone = planInstall({ ...aloneOptions, runningCore: '' })
  assert.equal(alone.base, null, 'a foreign repository alone is not a base')
  assert.equal(alone.steps[0].commands.length, 1, 'so the tag falls back to a direct clone')
  const trusted = planInstall({ ...aloneOptions, runningCore: aloneForeign })
  assert.equal(trusted.base, aloneForeign, 'the running core is trusted even when its package name is unusual')

  // The three real DSH core package names are all accepted.
  for (const [index, packageName] of ['@deepseek-ai/dsh-root', '@deepseek-ai/dsh', 'deepseek-harness'].entries()) {
    const namedRoot = join(process.cwd(), '.dsh-install-test', 'reuse-name-' + index, 'cores')
    const namedTarget = join(namedRoot, 'DeepSeekHarness-v0.3.0-rc.3')
    const namedSibling = join(namedRoot, 'DeepSeekHarness-v0.3.0-rc.2')
    const namedFs = withTools(reuseFs(namedRoot, [
      { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: { name: packageName, version: '0.3.0-rc.2' }, gitMtime: 1000 },
    ], { entries: [namedTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
    const named = planInstall({
      root: namedRoot,
      version: 'v0.3.0-rc.3',
      ref: 'dsh-v0.3.0-rc.3',
      platform: 'win32',
      env: winEnv(),
      ...namedFs,
      runningCore: '',
    })
    assert.equal(named.base, namedSibling, packageName + ' is an accepted DSH core package name')
  }

  // A blank/missing name is not a foreign package: it stays eligible, and its
  // version still ranks it ahead of a lower versioned sibling with a newer mtime.
  const blankRoot = join(process.cwd(), '.dsh-install-test', 'reuse-name-blank', 'cores')
  const blankTarget = join(blankRoot, 'DeepSeekHarness-v0.3.0-rc.3')
  const blankSibling = join(blankRoot, 'DeepSeekHarness-v0.3.0-rc.2')
  const blankFs = withTools(reuseFs(blankRoot, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: { name: '', version: '0.3.0-rc.2' }, gitMtime: 1000 },
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 9000 },
  ], { entries: [blankTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const blank = planInstall({
    root: blankRoot,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...blankFs,
    runningCore: '',
  })
  assert.equal(blank.base, blankSibling, 'a missing/blank package name stays eligible with its version intact')

  // An unparseable manifest is treated as unknown, not as a reason to discard
  // the directory: the core is still a usable base.
  const brokenRoot = join(process.cwd(), '.dsh-install-test', 'reuse-manifest-broken', 'cores')
  const brokenTarget = join(brokenRoot, 'DeepSeekHarness-v0.3.0-rc.3')
  const brokenSibling = join(brokenRoot, 'DeepSeekHarness-v0.3.0-rc.2')
  const brokenFs = withTools(reuseFs(brokenRoot, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', pkg: '{not json', gitMtime: 1000 },
  ], { entries: [brokenTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const broken = planInstall({
    root: brokenRoot,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...brokenFs,
    runningCore: '',
  })
  assert.equal(broken.base, brokenSibling, 'an unparseable package.json stays eligible with an unknown version')

  // An unreadable manifest is the same: unknown, still eligible.
  const unreadableRoot = join(process.cwd(), '.dsh-install-test', 'reuse-manifest-unreadable', 'cores')
  const unreadableTarget = join(unreadableRoot, 'DeepSeekHarness-v0.3.0-rc.3')
  const unreadableSibling = join(unreadableRoot, 'DeepSeekHarness-v0.3.0-rc.2')
  const unreadableFs = withTools(reuseFs(unreadableRoot, [
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 1000 },
  ], { entries: [unreadableTarget] }), WIN_TOOL_DIR, WIN_TOOLS)
  const unreadable = planInstall({
    root: unreadableRoot,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...unreadableFs,
    readFileSync: () => { throw new Error('EACCES') },
    runningCore: '',
  })
  assert.equal(unreadable.ok, true, 'an unreadable package.json does not break the plan')
  assert.equal(unreadable.base, unreadableSibling, 'and the core stays eligible with an unknown version')
  console.log('  planInstall (name): foreign packages are excluded; missing names and unreadable manifests stay eligible')
}

// ------------------------------------- planInstall, pnpm store reuse (release)
//
// Why this exists: a fresh pnpm install re-downloads package tarballs and
// metadata even when a sibling core under the same root already populated a pnpm
// store. When `node_modules/.modules.yaml` records that store, the installer
// passes its version-agnostic base to `--store-dir`, so pnpm can satisfy what it
// can from disk. It stays a hint to pnpm: `--prefer-offline` still allows the
// network for anything the store does not have.
{
  const base = join(process.cwd(), '.dsh-install-test', 'reuse-store')
  const root = join(base, 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const sibling = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
  // The shape measured on this machine is `D:\.pnpm-store\v11`: a versioned
  // directory under a shared base. `--store-dir` wants the base, so the next
  // pnpm major can pick its own version subdirectory.
  const storeBase = join(base, 'pnpm-store')
  const storeVersioned = join(storeBase, 'v11')
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.1-alpha.4', gitMtime: 1000, modules: modulesYaml(storeVersioned) },
  ], { entries: [target, storeBase, storeVersioned] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, sibling, 'the sibling core is the git base too')
  assert.equal(plan.storeDir, storeBase, 'the recorded versioned storeDir is normalized to its base')
  assert.deepEqual(plan.steps[1].args, [
    'install', '--prefer-offline', '--frozen-lockfile', '--registry', REGISTRY, '--store-dir', storeBase,
  ], '--store-dir comes after the registry, only when a store was found')
  assert.equal(plan.script.includes('$StoreDir = ' + powerShellQuote(storeBase)), true,
    'the store base is a script variable')
  assert.equal(plan.script.includes('--store-dir ' + powerShellQuote(storeBase)), true,
    'the PowerShell install line carries the store')
  assert.equal(plan.script.includes("if ($StoreDir -ne '') { Write-Banner ('reusing pnpm store: ' + $StoreDir) }"), true,
    'the store reuse banner is present')
  const sh = buildShellScript(plan, { platform: 'linux' })
  assert.equal(sh.includes('STORE_DIR=' + shQuote(storeBase)), true, 'the sh script carries the store base')
  assert.equal(sh.includes(
    "run '2/4 pnpm install' pnpm_run install --prefer-offline --frozen-lockfile --registry "
      + shQuote(REGISTRY) + ' --store-dir ' + shQuote(storeBase),
  ), true, 'and its install line passes --store-dir last')
  console.log('  planInstall (store): the versioned pnpm storeDir becomes the base passed to --store-dir')
}

// ------------------------ planInstall, the pnpm store works without a git base
{
  const base = join(process.cwd(), '.dsh-install-test', 'reuse-store-head')
  const root = join(base, 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const storeBase = join(base, 'pnpm-store')
  const storeVersioned = join(storeBase, 'v10')
  const fs = withTools(reuseFs(root, [
    { name: 'deepseekharness021a3', gitMtime: 1000, modules: modulesYaml(storeVersioned) },
  ], { entries: [target, storeBase, storeVersioned] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: null,
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.base, null, 'HEAD never uses a git base')
  assert.equal(plan.storeDir, storeBase, 'but the pnpm store is still discovered and reused')
  assert.deepEqual(plan.steps[0].args, [
    'clone', '--depth', '1', '--single-branch', '--no-tags', REPO, target,
  ], 'HEAD still clones directly')
  assert.equal(plan.steps[0].commands.length, 1, 'with one direct clone command')
  assert.deepEqual(plan.steps[1].args, [
    'install', '--prefer-offline', '--frozen-lockfile', '--registry', REGISTRY, '--store-dir', storeBase,
  ], 'and the install still gets --store-dir')
  assert.equal(plan.script.includes("$Base = ''"), true, 'the PowerShell script has an empty base variable')
  assert.equal(plan.script.includes('$StoreDir = ' + powerShellQuote(storeBase)), true,
    'and the discovered store variable')
  assert.equal(plan.script.includes(
    'git clone --depth 1 --single-branch --no-tags ' + powerShellQuote(REPO) + ' ' + powerShellQuote(target),
  ), true, 'the PowerShell clone has no --branch for HEAD')
  assert.equal(plan.script.includes('--store-dir ' + powerShellQuote(storeBase)), true,
    'the PowerShell install carries the store')
  const sh = buildShellScript(plan, { platform: 'linux' })
  assert.equal(sh.includes("BASE=''"), true, 'the sh script has an empty base variable')
  assert.equal(sh.includes('STORE_DIR=' + shQuote(storeBase)), true, 'and the discovered store variable')
  assert.equal(sh.includes('if [ -n "$BASE" ]; then say "reusing local core: $BASE"; fi'), true,
    'the local-core banner is guarded and stays silent')
  assert.equal(sh.includes('if [ -n "$STORE_DIR" ]; then say "reusing pnpm store: $STORE_DIR"; fi'), true,
    'the store banner is guarded and can speak')
  console.log('  planInstall (store): HEAD reuses a sibling pnpm store even without a git base')
}

// --------------------------- planInstall, store candidate order and validation
{
  // The running core comes first for the store just as it does for the base.
  const baseA = join(process.cwd(), '.dsh-install-test', 'reuse-store-order')
  const rootA = join(baseA, 'cores')
  const targetA = join(rootA, 'DeepSeekHarness-v0.3.0')
  const running = join(rootA, 'older-core')
  const storeA = join(baseA, 'store-a')
  const versionedA = join(storeA, 'v11')
  const storeB = join(baseA, 'store-b')
  const versionedB = join(storeB, 'v11')
  const fsA = withTools(reuseFs(rootA, [
    { name: 'older-core', gitMtime: 1000, modules: modulesYaml(versionedA) },
    { name: 'newer-core', gitMtime: 2000, modules: modulesYaml(versionedB) },
  ], { entries: [targetA, storeA, versionedA, storeB, versionedB] }), WIN_TOOL_DIR, WIN_TOOLS)
  const runningPlan = planInstall({
    root: rootA,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fsA,
    runningCore: running,
  })
  assert.equal(runningPlan.base, running, 'the running core is the base')
  assert.equal(runningPlan.storeDir, storeA, 'and its recorded store wins over a newer sibling store')

  // A candidate without usable pnpm metadata is skipped for the store; the git
  // base is still the newest usable core (the two choices are independent).
  const baseB = join(process.cwd(), '.dsh-install-test', 'reuse-store-skip')
  const rootB = join(baseB, 'cores')
  const targetB = join(rootB, 'DeepSeekHarness-v0.3.0')
  const noStore = join(rootB, 'deepseekharness-b')
  const storeB1 = join(baseB, 'pnpm-store')
  const versionedB1 = join(storeB1, 'v11')
  const fsB = withTools(reuseFs(rootB, [
    { name: 'deepseekharness-b', gitMtime: 3000 },
    { name: 'deepseekharness-a', gitMtime: 1000, modules: modulesYaml(versionedB1) },
  ], { entries: [targetB, storeB1, versionedB1] }), WIN_TOOL_DIR, WIN_TOOLS)
  const skipped = planInstall({
    root: rootB,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fsB,
    runningCore: '',
  })
  assert.equal(skipped.base, noStore, 'the base is still the newest usable core')
  assert.equal(skipped.storeDir, storeB1, 'a sibling with no pnpm metadata is skipped for the store')

  // A recorded store that no longer exists on disk is skipped, and the next
  // candidate is tried rather than passing a dead path to pnpm.
  const baseC = join(process.cwd(), '.dsh-install-test', 'reuse-store-ghost')
  const rootC = join(baseC, 'cores')
  const targetC = join(rootC, 'DeepSeekHarness-v0.3.0')
  const ghostStore = join(baseC, 'ghost-store')
  const ghostVersioned = join(ghostStore, 'v11')
  const fallbackStore = join(baseC, 'fallback-store')
  const fallbackVersioned = join(fallbackStore, 'v11')
  const fsC = withTools(reuseFs(rootC, [
    { name: 'deepseekharness-b', gitMtime: 3000, modules: modulesYaml(ghostVersioned) },
    { name: 'deepseekharness-a', gitMtime: 1000, modules: modulesYaml(fallbackVersioned) },
  ], { entries: [targetC, fallbackStore, fallbackVersioned] }), WIN_TOOL_DIR, WIN_TOOLS)
  const fallback = planInstall({
    root: rootC,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fsC,
    runningCore: '',
  })
  assert.equal(fallback.base, join(rootC, 'deepseekharness-b'),
    'the base is chosen independently of whether that sibling has a usable store')
  assert.equal(fallback.storeDir, fallbackStore,
    'a recorded store missing on disk is skipped for the next candidate')
  console.log('  planInstall (store): running core first, unusable candidates skipped, dead stores ignored')
}

// ---------------------- planInstall, the store order follows the version rank
{
  // The store is read from the first ranked candidate, so a closer version's
  // recorded store wins over an older core's store even when that old core's
  // .git mtime is newer.
  const baseA = join(process.cwd(), '.dsh-install-test', 'reuse-store-version')
  const rootA = join(baseA, 'cores')
  const targetA = join(rootA, 'DeepSeekHarness-v0.3.0-rc.3')
  const rc2 = join(rootA, 'DeepSeekHarness-v0.3.0-rc.2')
  const storeRc2 = join(baseA, 'store-rc2')
  const versionedRc2 = join(storeRc2, 'v11')
  const storeOld = join(baseA, 'store-old')
  const versionedOld = join(storeOld, 'v11')
  const fsA = withTools(reuseFs(rootA, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 9000, modules: modulesYaml(versionedOld) },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 1000, modules: modulesYaml(versionedRc2) },
  ], { entries: [targetA, storeRc2, versionedRc2, storeOld, versionedOld] }), WIN_TOOL_DIR, WIN_TOOLS)
  const planA = planInstall({
    root: rootA,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fsA,
    runningCore: '',
  })
  assert.equal(planA.base, rc2, 'the closer version is the base')
  assert.equal(planA.storeDir, storeRc2,
    'and its recorded store wins over the old core store despite the old core having a newer .git mtime')

  // If the highest-ranked candidate has no usable store metadata, the store
  // falls through to the next ranked candidate while the base stays the first.
  const baseB = join(process.cwd(), '.dsh-install-test', 'reuse-store-version-fallthrough')
  const rootB = join(baseB, 'cores')
  const targetB = join(rootB, 'DeepSeekHarness-v0.3.0-rc.3')
  const rc2B = join(rootB, 'DeepSeekHarness-v0.3.0-rc.2')
  const storeB = join(baseB, 'store-old')
  const versionedB = join(storeB, 'v11')
  const fsB = withTools(reuseFs(rootB, [
    { name: 'DeepSeekHarness-v0.2.0', version: '0.2.0', gitMtime: 1000, modules: modulesYaml(versionedB) },
    { name: 'DeepSeekHarness-v0.3.0-rc.2', version: '0.3.0-rc.2', gitMtime: 9000 },
  ], { entries: [targetB, storeB, versionedB] }), WIN_TOOL_DIR, WIN_TOOLS)
  const planB = planInstall({
    root: rootB,
    version: 'v0.3.0-rc.3',
    ref: 'dsh-v0.3.0-rc.3',
    platform: 'win32',
    env: winEnv(),
    ...fsB,
    runningCore: '',
  })
  assert.equal(planB.base, rc2B, 'the base is still the closest version')
  assert.equal(planB.storeDir, storeB,
    'and the store comes from the next ranked sibling when the first has none')
  console.log('  planInstall (store): store candidate order follows version proximity, not .git mtime')
}

// ----------------------------------------- planInstall, store fallback cases
{
  const scenario = (name, modules, extra = {}) => {
    const base = join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-' + name)
    const root = join(base, 'cores')
    const target = join(root, 'DeepSeekHarness-v0.3.0')
    const fs = withTools(reuseFs(root, [
      { name: 'deepseekharness021a3', gitMtime: 1000, modules },
    ], { entries: [target, ...(extra.entries ?? [])] }), WIN_TOOL_DIR, WIN_TOOLS)
    return { base, root, target, fs }
  }
  const planOf = (scenarioValue, overrides = {}) => planInstall({
    root: scenarioValue.root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...scenarioValue.fs,
    runningCore: '',
    ...overrides,
  })

  // A sibling that never installed dependencies has no .modules.yaml at all.
  const none = scenario('none', undefined)
  const nonePlan = planOf(none)
  assert.equal(nonePlan.storeDir, null, 'no .modules.yaml means no store')
  assert.deepEqual(nonePlan.steps[1].args, [
    'install', '--prefer-offline', '--frozen-lockfile', '--registry', REGISTRY,
  ], 'and no --store-dir flag is added')
  assert.equal(nonePlan.script.includes('--store-dir'), false, 'the script carries no store flag either')

  // Metadata exists but says nothing about a store; virtualStoreDir must not be
  // mistaken for storeDir.
  const noField = scenario('no-field', JSON.stringify({
    layoutVersion: 5,
    virtualStoreDir: join(process.cwd(), '.dsh-install-test', 'virtual'),
  }, null, 2))
  assert.equal(planOf(noField).storeDir, null, 'metadata without a storeDir yields no store')

  const emptyField = scenario('empty-field', JSON.stringify({ storeDir: '' }, null, 2))
  assert.equal(planOf(emptyField).storeDir, null, 'an empty storeDir yields no store')

  const relativeField = scenario('relative-field', JSON.stringify({ storeDir: 'pnpm-store/v11' }, null, 2))
  assert.equal(planOf(relativeField).storeDir, null, 'a relative storeDir is refused, not resolved')

  // The recorded versioned path must exist; so must the base derived from it.
  const baseOnly = scenario('base-only', JSON.stringify({
    storeDir: join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-base-only', 'pnpm-store', 'v11'),
  }, null, 2), {
    entries: [join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-base-only', 'pnpm-store')],
  })
  assert.equal(planOf(baseOnly).storeDir, null, 'a recorded versioned store that does not exist yields no store')

  const versionedOnlyBase = join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-versioned-only', 'pnpm-store')
  const versionedOnly = scenario('versioned-only', JSON.stringify({
    storeDir: join(versionedOnlyBase, 'v11'),
  }, null, 2), { entries: [join(versionedOnlyBase, 'v11')] })
  assert.equal(planOf(versionedOnly).storeDir, null, 'a stored version whose base does not exist yields no store')

  // A malformed JSON string in the field is not guessed at.
  const badEscape = scenario('bad-escape', '{"storeDir": "C:\\bad\\q"}')
  assert.equal(planOf(badEscape).storeDir, null, 'an undecodable storeDir is ignored')

  // An unreadable .modules.yaml is ignored rather than taking the plan down.
  const readable = scenario('unreadable', modulesYaml(join(
    process.cwd(), '.dsh-install-test', 'reuse-store-fallback-unreadable', 'pnpm-store', 'v11',
  )), {
    entries: [
      join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-unreadable', 'pnpm-store'),
      join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-unreadable', 'pnpm-store', 'v11'),
    ],
  })
  const unreadable = planOf(readable, {
    readFileSync: () => { throw new Error('EACCES') },
  })
  assert.equal(unreadable.ok, true, 'an unreadable .modules.yaml does not break the plan')
  assert.equal(unreadable.storeDir, null, 'it simply yields no store')

  // A recorded path with no /vN suffix is a base already and is passed through.
  const noSuffixStore = join(process.cwd(), '.dsh-install-test', 'reuse-store-fallback-no-suffix', 'pnpm-store')
  const noSuffix = scenario('no-suffix', JSON.stringify({ storeDir: noSuffixStore }, null, 2), {
    entries: [noSuffixStore],
  })
  assert.equal(planOf(noSuffix).storeDir, noSuffixStore, 'a storeDir without a version suffix is passed through')

  // POSIX-style forward slashes work the same as backslashes in the recorded path.
  const forwardStore = join(
    process.cwd(), '.dsh-install-test', 'reuse-store-fallback-forward', 'pnpm-store',
  ).replace(/\\/g, '/')
  const forwardVersioned = forwardStore + '/v11'
  const forward = scenario('forward', JSON.stringify({ storeDir: forwardVersioned }, null, 2), {
    entries: [forwardStore, forwardVersioned],
  })
  assert.equal(planOf(forward).storeDir, forwardStore, 'a forward-slash versioned store path is normalized too')
  const trailing = scenario('trailing-slash', JSON.stringify({ storeDir: forwardVersioned + '/' }, null, 2), {
    entries: [forwardStore, forwardVersioned],
  })
  assert.equal(planOf(trailing).storeDir, forwardStore, 'a trailing separator does not hide a usable store')
  console.log('  planInstall (store): absent, empty, relative, dead and unreadable metadata all yield no store')
}

// -------------------------------- planInstall, refusals keep the reuse slots null
{
  // Even when a usable sibling core and store sit under the root, a refusal must
  // not advertise reuse or read a sibling's metadata on the way out.
  const base = join(process.cwd(), '.dsh-install-test', 'reuse-refusal')
  const root = join(base, 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const storeBase = join(base, 'pnpm-store')
  const storeVersioned = join(storeBase, 'v11')
  const entries = [target, storeBase, storeVersioned]
  const sibling = { name: 'deepseekharness021a3', gitMtime: 1000, modules: modulesYaml(storeVersioned) }
  const tagged = { root, version: 'v0.3.0', ref: 'dsh-v0.3.0', platform: 'win32', env: winEnv(), runningCore: '' }

  const occupied = withTools(reuseFs(root, [sibling], {
    entries,
    files: { [join(target, 'package.json')]: '{}\n' },
  }), WIN_TOOL_DIR, WIN_TOOLS)
  const existsPlan = planInstall({ ...tagged, ...occupied })
  assert.equal(existsPlan.reason, 'exists', 'an occupied target is still refused')
  assert.equal(existsPlan.base, null, 'the refused plan carries no base')
  assert.equal(existsPlan.storeDir, null, 'and no store')

  const onlyGit = withTools(reuseFs(root, [sibling], { entries }), WIN_TOOL_DIR, ['git.exe'])
  const noPnpm = planInstall({ ...tagged, ...onlyGit })
  assert.equal(noPnpm.reason, 'no-pnpm', 'a missing pnpm is still refused')
  assert.equal(noPnpm.base, null, 'and does not look for a local base')
  assert.equal(noPnpm.storeDir, null, 'or a pnpm store')

  const noGit = withTools(reuseFs(root, [sibling], { entries }), WIN_TOOL_DIR, ['pnpm.exe'])
  const noGitPlan = planInstall({ ...tagged, ...noGit })
  assert.equal(noGitPlan.reason, 'no-git', 'a missing git is still refused')
  assert.equal(noGitPlan.base, null, 'with no base')
  assert.equal(noGitPlan.storeDir, null, 'and no store')
  console.log('  planInstall refusals: base and storeDir stay null even when siblings are on disk')
}

// ------------------------------------------------- the generated PowerScript

{
  const root = join(process.cwd(), "quote's root", 'cores')
  const plan = planInstall({
    root,
    version: 'v0.2.1-alpha.4',
    ref: 'dsh-v0.2.1-alpha.4',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
  })
  const script = plan.script
  assert.equal(script.includes("$ErrorActionPreference = 'Stop'"), true, 'the script stops on the first real error')
  assert.equal(script.includes("$ProgressPreference = 'SilentlyContinue'"), true, 'the progress bar cannot eat the window')
  assert.equal(script.includes(
    'git clone --depth 1 --single-branch --no-tags --branch \'dsh-v0.2.1-alpha.4\' '
      + powerShellQuote(REPO) + ' ' + powerShellQuote(plan.dir),
  ), true, 'the exact clone line is in the script')
  assert.equal(script.includes(
    "Invoke-Pnpm install --prefer-offline --frozen-lockfile --registry '" + REGISTRY + "'",
  ), true, 'the offline-first frozen install is there')
  // With no sibling core the reuse slots stay as empty variables, and the
  // banners are guarded so the log does not claim a reuse that did not happen.
  assert.equal(script.includes('$Base = \'\''), true, 'no local base renders as an empty variable')
  assert.equal(script.includes('$StoreDir = \'\''), true, 'no pnpm store renders as an empty variable')
  assert.equal(script.includes("if ($Base -ne '') { Write-Banner ('reusing local core: ' + $Base) }"), true,
    'the local-core banner only fires when a base was selected')
  assert.equal(script.includes("if ($StoreDir -ne '') { Write-Banner ('reusing pnpm store: ' + $StoreDir) }"), true,
    'the pnpm-store banner only fires when a store was selected')
  assert.equal(script.includes('--local'), false, 'without a base there is no local clone')
  assert.equal(script.includes('--store-dir'), false, 'without a store there is no store-dir flag')
  assert.equal(script.includes('corepack pnpm'), true, 'the corepack fallback is there')
  assert.equal(script.includes('Invoke-Pnpm build'), true, 'the build step is there')
  assert.equal(script.includes('Set-Location -LiteralPath $Root'), true, 'it starts in the root')
  assert.equal(script.includes('Set-Location -LiteralPath $Dir'), true, 'it continues in the target')
  assert.equal(script.includes('Set-Content -LiteralPath $Marker -Encoding ascii'), true, 'the marker is written')
  assert.equal(script.includes('-Encoding ascii'), true, 'the marker is plain ASCII so a reader cannot guess the encoding')
  assert.equal(script.includes("('version: ' + $Version)"), true, 'the marker records the version')
  assert.equal(script.includes("('ref: ' + $Ref)"), true, 'the marker records the ref')
  assert.equal(script.includes('Get-Date -Format o'), true, 'the marker records an ISO timestamp')
  assert.equal(script.includes('Tee-Object -FilePath $Log -Append'), true,
    'every native command is teed into the log')
  assert.equal(script.includes('$LASTEXITCODE -ne 0'), true, 'the exit code, not the stderr text, is the verdict')
  assert.equal(script.includes('Read-Host'), true, 'the window waits so a failure can be read')
  assert.equal(script.includes('$env:DSH_INSTALL_PAUSE'), true, 'the wait is conditional on a window launch')
  assert.equal(/^[\x20-\x7E\r\n\t]*$/.test(script), true, 'the script is pure ASCII, which is what BOM-less PowerShell reads')

  // The apostrophe in the root must be doubled, or the string ends there.
  assert.equal(script.includes("$Root = '" + plan.root.replace(/'/g, "''") + "'"), true,
    'a quote inside a path is doubled')
  assert.equal(script.includes("quote's root'"), false, 'the raw quote never appears undoubled')

  // Clone-phase state: a failed direct clone or fetch can leave a non-empty
  // target that would make the next retry refuse "exists". The script marks
  // when the clone was tried and when checkout completed; a target that already
  // existed before the run is never removed.
  const directCloneLine = "Invoke-Step '1/4 git clone' { git clone --depth 1 --single-branch --no-tags --branch 'dsh-v0.2.1-alpha.4' "
    + powerShellQuote(REPO) + ' ' + powerShellQuote(plan.dir) + ' }'
  assert.equal(script.includes('$TargetExisted = Test-Path -LiteralPath $Dir'), true,
    'the script records whether the target existed before the run')
  assert.equal(script.includes('$CloneTried = $false'), true, 'the clone flag starts false')
  assert.equal(script.includes('$CheckedOut = $false'), true, 'the checkout flag starts false')
  assert.equal(script.includes('  Set-Location -LiteralPath $Root\n  $CloneTried = $true\n  ' + directCloneLine), true,
    'the clone flag is set immediately before the clone command')
  assert.equal(script.includes(directCloneLine + '\n  $CheckedOut = $true'), true,
    'a direct clone marks checkout complete as soon as it returns')
  assert.equal(script.includes('  if ($CloneTried -and -not $CheckedOut -and -not $TargetExisted -and (Test-Path -LiteralPath $Dir)) {'), true,
    'cleanup only runs for a target this run cloned and never checked out')
  assert.equal(script.includes("    Write-Banner ('removing incomplete clone: ' + $Dir)"), true,
    'the removal is logged as a banner')
  assert.equal(script.includes('    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue'), true,
    'the incomplete clone is removed')
  assert.equal(script.includes('$Cloned'), false, 'the superseded $Cloned flag is gone')
  // Order: declarations before the try block, the clone flag before the clone
  // command, the checkout flag after it, and cleanup in catch before the
  // failure is reported.
  let psPrevious = -1
  for (const needle of [
    '$TargetExisted = Test-Path -LiteralPath $Dir',
    '$CloneTried = $false',
    '$CheckedOut = $false',
    'try {\n  Set-Location -LiteralPath $Root\n  $CloneTried = $true',
    directCloneLine,
    '$CheckedOut = $true',
    'Set-Location -LiteralPath $Dir',
    'if ($CloneTried -and -not $CheckedOut',
    "Write-Banner ('removing incomplete clone: ' + $Dir)",
    'Remove-Item -LiteralPath $Dir -Recurse -Force',
    "$failure = 'INSTALL FAILED: '",
  ]) {
    const at = script.indexOf(needle)
    assert.equal(at > psPrevious, true, 'the PowerShell clone-state order keeps ' + needle + ' in place')
    psPrevious = at
  }

  assert.equal(buildShellScript(plan).includes('git clone'), true, 'buildShellScript follows the plan platform')
  assert.equal(buildShellScript(plan, { platform: 'linux' }).startsWith('#!/bin/sh'), true,
    'an explicit platform overrides the dialect')
  assert.equal(buildShellScript(plan, { platform: 'linux' }).includes("'\\''"), true,
    'the POSIX dialect escapes a quote inside a path')
  assert.equal(buildShellScript(null), '', 'a null plan renders nothing')
  assert.equal(buildShellScript({}), '', 'an empty plan renders nothing')
  console.log('  script (powershell): clone, install, build, marker, tee and quote-doubling all present')
}

// ------------------------------------------------------ the generated sh script

{
  const root = '/opt/dsh/it' + "'" + 's root'
  const plan = planInstall({
    root,
    version: 'v0.2.1-alpha.4',
    ref: 'dsh-v0.2.1-alpha.4',
    platform: 'linux',
    env: posixEnv(),
    exists: () => true,
    readdirSync: () => [],
  })
  assert.equal(plan.ok, true, 'a POSIX plan is ok')
  const script = plan.script
  assert.equal(script.startsWith('#!/bin/sh\n'), true, 'the script is sh, not bash')
  assert.equal(script.includes('set -e'), true, 'the script stops on the first failure')
  assert.equal(script.includes(
    'run \'1/4 git clone\' git clone --depth 1 --single-branch --no-tags --branch \'dsh-v0.2.1-alpha.4\' '
      + shQuote(REPO) + ' ' + shQuote(plan.dir),
  ), true, 'the exact clone line is in the script')
  assert.equal(script.includes(
    "pnpm_run install --prefer-offline --frozen-lockfile --registry '" + REGISTRY + "'",
  ), true, 'the offline-first frozen install is there')
  assert.equal(script.includes("BASE=''"), true, 'no local base renders as an empty variable')
  assert.equal(script.includes("STORE_DIR=''"), true, 'no pnpm store renders as an empty variable')
  assert.equal(script.includes('if [ -n "$BASE" ]; then say "reusing local core: $BASE"; fi'), true,
    'the local-core banner only fires when a base was selected')
  assert.equal(script.includes('if [ -n "$STORE_DIR" ]; then say "reusing pnpm store: $STORE_DIR"; fi'), true,
    'the pnpm-store banner only fires when a store was selected')
  assert.equal(script.includes('--local'), false, 'without a base there is no local clone')
  assert.equal(script.includes('--store-dir'), false, 'without a store there is no store-dir flag')
  assert.equal(script.includes('corepack pnpm'), true, 'the corepack fallback is there')
  assert.equal(script.includes('pnpm_run build'), true, 'the build step is there')
  assert.equal(script.includes('exec > >('), false, 'process substitution is bash-only and is not used')
  assert.equal(script.includes('set -o pipefail'), false, 'pipefail is not POSIX and is not set')
  assert.equal(script.includes('tee -a "$LOG"'), true, 'each command tees into the log')
  assert.equal(script.includes('> "$MARKER"'), true, 'the marker is written as the last step')
  assert.equal(script.includes('command -v pnpm'), true, 'the fallback is decided at run time')
  assert.equal(script.includes("it'\\''s root"), true, 'a quote inside a path is closed, escaped and reopened')
  assert.equal(/^[\x20-\x7E\r\n\t]*$/.test(script), true, 'the script is pure ASCII too')
  // Clone-phase cleanup: a failed direct clone or fetch must not leave a
  // non-empty target that the next retry would refuse; a pre-existing target
  // and a failure after checkout keep the directory.
  const directCloneLineSh = "run '1/4 git clone' git clone --depth 1 --single-branch --no-tags --branch 'dsh-v0.2.1-alpha.4' "
    + shQuote(REPO) + ' ' + shQuote(plan.dir)
  assert.equal(script.includes('TARGET_EXISTED=0\nif [ -e "$DIR" ]; then TARGET_EXISTED=1; fi\nCLONE_TRIED=0\nCHECKED_OUT=0'), true,
    'the script records a pre-existing target and the phase flags before any clone')
  assert.equal(script.includes('cd "$ROOT"\nCLONE_TRIED=1\n' + directCloneLineSh + '\nCHECKED_OUT=1'), true,
    'the clone is flagged as tried before it runs and checked out once it returns')
  assert.equal(script.includes('cleanup() {\n  status=$?\n  rm -f "$STATUS_FILE"'), true,
    'cleanup captures the exit status and removes the scratch file')
  assert.equal(script.includes("  if [ \"$CLONE_TRIED\" = '1' ] && [ \"$CHECKED_OUT\" != '1' ] && [ \"$TARGET_EXISTED\" != '1' ] && [ -e \"$DIR\" ]; then"), true,
    'cleanup only runs for a target this run cloned and never checked out')
  assert.equal(script.includes('    say "removing incomplete clone: $DIR"'), true, 'the removal is logged')
  assert.equal(script.includes('    rm -rf "$DIR"'), true, 'the incomplete clone is removed')
  assert.equal(script.includes('  exit "$status"'), true, 'cleanup re-exits with the original status')
  assert.equal(script.includes('trap cleanup EXIT INT TERM'), true, 'the cleanup trap is installed')
  assert.equal(script.includes("trap 'rm -f \"$STATUS_FILE\"' EXIT INT TERM"), false,
    'the old scratch-only trap is gone')
  assert.equal(script.includes('CLONED=1'), false, 'the superseded CLONED flag is gone')
  let shPrevious = -1
  for (const needle of [
    'TARGET_EXISTED=0',
    'CLONE_TRIED=0',
    'CHECKED_OUT=0',
    'pnpm_run() {',
    'cleanup() {',
    'rm -rf "$DIR"',
    'trap cleanup EXIT INT TERM',
    'cd "$ROOT"',
    'CLONE_TRIED=1',
    directCloneLineSh,
    'CHECKED_OUT=1',
    'cd "$DIR"',
    "run '2/4 pnpm install'",
  ]) {
    const at = script.indexOf(needle)
    assert.equal(at > shPrevious, true, 'the sh clone-state order keeps ' + needle + ' in place')
    shPrevious = at
  }
  console.log('  script (sh): strict mode, tee, the marker last and an escaped quote in a path')
}

// ---------------------------------- script (PowerShell), local reuse and store
//
// The plan's exact commands must reach the generated script unchanged, with
// paths quoted for PowerShell: a root holding an apostrophe is the case that
// breaks naive interpolation. The direct `git clone --depth 1` line must be
// replaced by the local-base sequence, and the reuse banners must reach the log
// so a reader can tell why no full clone happened.
{
  const root = join(process.cwd(), "reuse's root", 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const base = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
  const storeBase = join(process.cwd(), "reuse's store", 'pnpm-store')
  const storeVersioned = join(storeBase, 'v11')
  const q = powerShellQuote
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.1-alpha.4', gitMtime: 1000, modules: modulesYaml(storeVersioned) },
  ], { entries: [target, storeBase, storeVersioned] }), WIN_TOOL_DIR, WIN_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'win32',
    env: winEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.ok, true, 'the reuse plan is ok')
  const script = plan.script
  const tag = 'refs/tags/dsh-v0.3.0'
  const localCloneLine = "Invoke-Step '1/4 git clone from local core' { git clone --local --no-checkout --dissociate "
    + q(base) + ' ' + q(target) + ' }'
  const remoteLine = "Invoke-Step '1/4 git remote set-url' { git -C " + q(target) + ' remote set-url origin ' + q(REPO) + ' }'
  const fetchLine = "Invoke-Step '1/4 git fetch release' { git -C " + q(target)
    + ' fetch --depth 1 --no-tags origin ' + q('+' + tag + ':' + tag) + ' }'
  const checkoutLine = "Invoke-Step '1/4 git checkout release' { git -C " + q(target) + ' checkout --detach ' + q(tag) + ' }'
  assert.equal(script.includes('$Base = ' + q(base)), true, 'the local base becomes a script variable')
  assert.equal(script.includes('$StoreDir = ' + q(storeBase)), true, 'the pnpm store becomes a script variable')
  assert.equal(script.includes("if ($Base -ne '') { Write-Banner ('reusing local core: ' + $Base) }"), true,
    'the local-core banner is emitted')
  assert.equal(script.includes("if ($StoreDir -ne '') { Write-Banner ('reusing pnpm store: ' + $StoreDir) }"), true,
    'the pnpm-store banner is emitted')
  assert.equal(script.includes(localCloneLine), true, 'the local clone line is exact')
  assert.equal(script.includes(remoteLine), true, 'the remote set-url line is exact')
  assert.equal(script.includes(fetchLine), true, 'the shallow tag fetch line is exact, with the forced refspec')
  assert.equal(script.includes(checkoutLine), true, 'the detached checkout line is exact')
  assert.equal(script.includes(
    "Invoke-Step '2/4 pnpm install' { Invoke-Pnpm install --prefer-offline --frozen-lockfile --registry "
      + q(REGISTRY) + ' --store-dir ' + q(storeBase) + ' }',
  ), true, 'the install line carries the offline flags and the store')
  // The local sequence replaces the direct clone; no shallow clone is emitted.
  assert.equal(script.includes('--single-branch'), false, 'the local path never also emits the direct clone')
  assert.equal(script.includes('--branch'), false, 'and never asks Git for a remote branch')
  // Clone-phase cleanup: the clone counts as "tried" before the local clone and
  // only as "checked out" after the checkout, so a failed remote fix-up, fetch
  // or checkout removes a target this run created (making a retry possible),
  // while an install or build failure after checkout keeps it and a target that
  // existed before the run is never removed.
  assert.equal(script.includes('$TargetExisted = Test-Path -LiteralPath $Dir'), true,
    'the script records whether the target existed before the run')
  assert.equal(script.includes('$CloneTried = $false'), true, 'the clone flag starts false')
  assert.equal(script.includes('$CheckedOut = $false'), true, 'the checkout flag starts false')
  assert.equal(script.includes('  Set-Location -LiteralPath $Root\n  $CloneTried = $true\n  ' + localCloneLine), true,
    'the clone is flagged as tried before the local clone runs')
  assert.equal(script.includes(localCloneLine + '\n  ' + remoteLine), true,
    'the local clone does not mark checkout complete')
  assert.equal(script.includes(localCloneLine + '\n  $CheckedOut = $true'), false,
    'so a failure before the checkout is cleaned up')
  assert.equal(script.includes(checkoutLine + '\n  $CheckedOut = $true'), true,
    'the checkout is what marks the clone complete')
  assert.equal(script.includes('  if ($CloneTried -and -not $CheckedOut -and -not $TargetExisted -and (Test-Path -LiteralPath $Dir)) {'), true,
    'cleanup only runs for a target this run cloned and never checked out')
  assert.equal(script.includes("    Write-Banner ('removing incomplete clone: ' + $Dir)"), true,
    'the removal is logged as a banner')
  assert.equal(script.includes('    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue'), true,
    'the incomplete clone is removed')
  assert.equal(script.includes('$Cloned'), false, 'the superseded $Cloned flag is gone')
  // Order: declarations, clone flag, four clone commands with the checkout flag
  // after the last one, then the target, the install and the cleanup in catch.
  let previous = -1
  for (const needle of [
    '$TargetExisted = Test-Path -LiteralPath $Dir',
    '$CloneTried = $false',
    '$CheckedOut = $false',
    'try {\n  Set-Location -LiteralPath $Root\n  $CloneTried = $true',
    localCloneLine,
    'remote set-url',
    'fetch --depth 1',
    checkoutLine,
    '$CheckedOut = $true',
    'Set-Location -LiteralPath $Dir',
    'Invoke-Pnpm install',
    'if ($CloneTried -and -not $CheckedOut',
    "Write-Banner ('removing incomplete clone: ' + $Dir)",
    'Remove-Item -LiteralPath $Dir -Recurse -Force',
    "$failure = 'INSTALL FAILED: '",
  ]) {
    const at = script.indexOf(needle)
    assert.equal(at > previous, true, 'the script keeps ' + needle + ' in order')
    previous = at
  }
  // The apostrophes in both reuse paths are doubled, never left raw.
  assert.equal(script.includes("reuse's root"), false, 'the raw root apostrophe never appears undoubled')
  assert.equal(script.includes("reuse''s root"), true, 'the root apostrophe is doubled in the script')
  assert.equal(script.includes("reuse's store"), false, 'the raw store apostrophe never appears undoubled')
  assert.equal(script.includes("reuse''s store"), true, 'the store apostrophe is doubled in the script')
  assert.equal(/^[\x20-\x7E\r\n\t]*$/.test(script), true, 'the reuse script is still pure ASCII')
  console.log('  script (powershell, reuse): local clone, fetch, checkout and store flags are rendered exactly')
}

// ----------------------------------------- script (sh), local reuse and store
{
  const root = join(process.cwd(), "reuse-sh's root", 'cores')
  const target = join(root, 'DeepSeekHarness-v0.3.0')
  const base = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
  const storeBase = join(process.cwd(), "reuse-sh's store", 'pnpm-store')
  const storeVersioned = join(storeBase, 'v11')
  const q = shQuote
  const fs = withTools(reuseFs(root, [
    { name: 'DeepSeekHarness-v0.2.1-alpha.4', gitMtime: 1000, modules: modulesYaml(storeVersioned) },
  ], { entries: [target, storeBase, storeVersioned] }), POSIX_TOOL_DIR, POSIX_TOOLS)
  const plan = planInstall({
    root,
    version: 'v0.3.0',
    ref: 'dsh-v0.3.0',
    platform: 'linux',
    env: posixEnv(),
    ...fs,
    runningCore: '',
  })
  assert.equal(plan.ok, true, 'the POSIX reuse plan is ok')
  const script = plan.script
  const tag = 'refs/tags/dsh-v0.3.0'
  const localCloneLine = "run '1/4 git clone from local core' git clone --local --no-checkout --dissociate "
    + q(base) + ' ' + q(target)
  const remoteLine = "run '1/4 git remote set-url' git -C " + q(target) + ' remote set-url origin ' + q(REPO)
  const fetchLine = "run '1/4 git fetch release' git -C " + q(target)
    + ' fetch --depth 1 --no-tags origin ' + q('+' + tag + ':' + tag)
  const checkoutLine = "run '1/4 git checkout release' git -C " + q(target) + ' checkout --detach ' + q(tag)
  assert.equal(script.startsWith('#!/bin/sh\n'), true, 'the reuse script is still sh')
  assert.equal(script.includes('BASE=' + q(base)), true, 'the local base becomes a script variable')
  assert.equal(script.includes('STORE_DIR=' + q(storeBase)), true, 'the pnpm store becomes a script variable')
  assert.equal(script.includes('if [ -n "$BASE" ]; then say "reusing local core: $BASE"; fi'), true,
    'the local-core banner is emitted')
  assert.equal(script.includes('if [ -n "$STORE_DIR" ]; then say "reusing pnpm store: $STORE_DIR"; fi'), true,
    'the pnpm-store banner is emitted')
  assert.equal(script.includes(localCloneLine), true, 'the local clone line is exact')
  assert.equal(script.includes(remoteLine), true, 'the remote set-url line is exact')
  assert.equal(script.includes(fetchLine), true, 'the shallow tag fetch line is exact, with the forced refspec')
  assert.equal(script.includes(checkoutLine), true, 'the detached checkout line is exact')
  assert.equal(script.includes(
    "run '2/4 pnpm install' pnpm_run install --prefer-offline --frozen-lockfile --registry "
      + q(REGISTRY) + ' --store-dir ' + q(storeBase),
  ), true, 'the install line carries the offline flags and the store')
  // The local sequence replaces the direct clone; no shallow clone is emitted.
  assert.equal(script.includes('--single-branch'), false, 'the local path never also emits the direct clone')
  assert.equal(script.includes('--branch'), false, 'and never asks Git for a remote branch')
  assert.equal(script.includes('exec > >('), false, 'process substitution is still absent')
  assert.equal(script.includes('set -o pipefail'), false, 'pipefail is still absent')
  // Clone-phase cleanup: the clone counts as "tried" before the local clone and
  // only as "checked out" after the checkout, so a failed remote fix-up, fetch
  // or checkout removes a target this run created (making a retry possible),
  // while an install or build failure after checkout keeps it and a target that
  // existed before the run is never removed.
  assert.equal(script.includes('TARGET_EXISTED=0\nif [ -e "$DIR" ]; then TARGET_EXISTED=1; fi\nCLONE_TRIED=0\nCHECKED_OUT=0'), true,
    'the script records a pre-existing target and the phase flags before any clone')
  assert.equal(script.includes('cd "$ROOT"\nCLONE_TRIED=1\n' + localCloneLine + '\n' + remoteLine), true,
    'the clone is flagged as tried before the local clone; the local clone alone is not checked out')
  assert.equal(script.includes(checkoutLine + '\nCHECKED_OUT=1'), true,
    'the checkout is what marks the clone complete')
  assert.equal(script.includes('cleanup() {\n  status=$?\n  rm -f "$STATUS_FILE"'), true,
    'cleanup captures the exit status and removes the scratch file')
  assert.equal(script.includes("  if [ \"$CLONE_TRIED\" = '1' ] && [ \"$CHECKED_OUT\" != '1' ] && [ \"$TARGET_EXISTED\" != '1' ] && [ -e \"$DIR\" ]; then"), true,
    'cleanup only runs for a target this run cloned and never checked out')
  assert.equal(script.includes('    say "removing incomplete clone: $DIR"'), true, 'the removal is logged')
  assert.equal(script.includes('    rm -rf "$DIR"'), true, 'the incomplete clone is removed')
  assert.equal(script.includes('  exit "$status"'), true, 'cleanup re-exits with the original status')
  assert.equal(script.includes('trap cleanup EXIT INT TERM'), true, 'the cleanup trap is installed')
  assert.equal(script.includes("trap 'rm -f \"$STATUS_FILE\"' EXIT INT TERM"), false,
    'the old scratch-only trap is gone')
  assert.equal(script.includes('CLONED=1'), false, 'the superseded CLONED flag is gone')
  // Order: flags and cleanup setup, then root, clone flag, four clone commands
  // with the checkout flag after the last one, then target and install.
  let previous = -1
  for (const needle of [
    'TARGET_EXISTED=0',
    'CLONE_TRIED=0',
    'CHECKED_OUT=0',
    'pnpm_run() {',
    'cleanup() {',
    'rm -rf "$DIR"',
    'trap cleanup EXIT INT TERM',
    'cd "$ROOT"',
    'CLONE_TRIED=1',
    localCloneLine,
    'remote set-url',
    'fetch --depth 1',
    checkoutLine,
    'CHECKED_OUT=1',
    'cd "$DIR"',
    'pnpm_run install',
  ]) {
    const at = script.indexOf(needle)
    assert.equal(at > previous, true, 'the script keeps ' + needle + ' in order')
    previous = at
  }
  // The apostrophes in both reuse paths are closed, escaped and reopened.
  assert.equal(script.includes("reuse-sh's root"), false, 'the raw root apostrophe never appears unescaped')
  assert.equal(script.includes("reuse-sh'\\''s root"), true, 'the root apostrophe is escaped for sh')
  assert.equal(script.includes("reuse-sh's store"), false, 'the raw store apostrophe never appears unescaped')
  assert.equal(script.includes("reuse-sh'\\''s store"), true, 'the store apostrophe is escaped for sh')
  assert.equal(/^[\x20-\x7E\r\n\t]*$/.test(script), true, 'the sh reuse script is pure ASCII too')
  console.log('  script (sh, reuse): local clone, fetch, checkout and store flags are rendered exactly')
}

// ------------------------------------- script (sh), run() records a real failure
//
// The whole script runs under `set -e`. Before this, a failing command inside
// run's pipeline exited the brace subshell before printf wrote the status, so
// the previous successful run's `0` stayed in STATUS_FILE and the failure was
// reported as success. The generated run() must lower -e inside that subshell
// and clear the stale scratch file first.
{
  const plan = planInstall({
    root: '/tmp/dsh-install-run',
    version: 'v0.2.1-alpha.4',
    ref: 'dsh-v0.2.1-alpha.4',
    platform: 'linux',
    env: posixEnv(),
    exists: () => true,
    readdirSync: () => [],
    runningCore: '',
  })
  const script = plan.script
  assert.equal(script.includes('  rm -f "$STATUS_FILE"\n  # set +e inside the subshell matters'), true,
    'run clears the previous status before running the command')
  assert.equal(script.includes(
    '  { set +e; "$@" 2>&1; printf \'%s\' "$?" > "$STATUS_FILE"; } | tee -a "$LOG"',
  ), true, 'the status is recorded even when the command fails under set -e')
  assert.equal(script.includes('  { "$@" 2>&1; printf \'%s\' "$?" > "$STATUS_FILE"; } | tee -a "$LOG"'), false,
    'the set -e-sensitive form that loses a failure is gone')
  console.log('  script (sh): run() clears stale status and captures a failing command under set -e')
}

// -------------------------------------------------------------- listInstalled

{
  assert.deepEqual(await listInstalled(join('vroot', 'missing')), [], 'a missing root lists nothing')
  assert.deepEqual(await listInstalled(''), [], 'an empty root lists nothing')
  assert.deepEqual(await listInstalled(undefined), [], 'a missing root argument lists nothing')

  const root = join('vroot', 'cores')
  const staging = join(root, 'DeepSeekHarness-v0.1.0')
  const complete = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
  const foreign = join(root, 'SeedHarness-v9')
  const fs = memFs([
    root,
    staging,
    join(staging, 'package.json'),
    join(staging, 'node_modules'),
    complete,
    join(complete, 'package.json'),
    join(complete, 'node_modules'),
    join(complete, '.dsh-install-complete'),
    foreign,
    { path: join(root, 'loose-file.txt'), kind: 'file' },
  ], { [join(complete, '.dsh-install-complete')]: 2000, [join(staging, 'package.json')]: 1000 })

  // The foreign directory IS a git checkout - of something else. Its remote is
  // what proves it is not a core, which is the strongest form of the rule.
  const calls = []
  const runner = fakeGitRunner({
    [foreign]: {
      log: gitLog('f'.repeat(40), '2026-01-01T00:00:00+08:00', 'HEAD -> main, origin/main'),
      remote: gitRemote('https://github.com/example/seed-harness.git'),
    },
  }, calls)

  const listing = await listInstalled(root, { ...fs, runCommand: runner })
  assert.equal(listing.length, 2, 'only DSH cores are reported')
  assert.equal(listing[0].name, 'DeepSeekHarness-v0.2.1-alpha.4', 'the complete install sorts first')
  assert.equal(listing[0].version, 'v0.2.1-alpha.4', 'the version is the directory suffix')
  assert.equal(listing[0].dir, complete, 'the directory is absolute under the root')
  assert.equal(listing[0].exists, true, 'a listed version exists')
  assert.equal(listing[0].hasSource, true, 'package.json is the source signal')
  assert.equal(listing[0].hasDeps, true, 'node_modules is the dependency signal')
  assert.equal(listing[0].complete, true, 'the marker makes it complete')
  assert.equal(listing[0].hasBuild, true, 'the marker also proves the build step returned')
  assert.equal(listing[0].updatedAt, 2000, 'the marker mtime is the update time')

  assert.equal(listing[1].name, 'DeepSeekHarness-v0.1.0', 'the staged install comes second')
  assert.equal(listing[1].hasSource, true, 'a staged install has its source')
  assert.equal(listing[1].hasDeps, true, 'a staged install has its dependencies')
  assert.equal(listing[1].complete, false, 'without a marker it is not complete')
  assert.equal(listing[1].hasBuild, false, 'neither a marker nor a build record means not built')
  assert.equal(listing[1].updatedAt, null, 'no marker means no update time')
  assert.equal(listing.some((entry) => entry.name === 'SeedHarness-v9'), false, 'a checkout of something else is ignored')
  assert.equal(listing.some((entry) => entry.name === 'loose-file.txt'), false, 'a plain file is ignored')

  // These two have no usable git - the install-in-progress case - and must still
  // be listed, because "no git yet" is not the same as "not a version".
  assert.equal(listing.every((entry) => entry.sha === null), true, 'a core with no git is still listed, without a commit')
  assert.equal(listing.every((entry) => entry.isCore === true), true, 'and it is reported as a core')
  assert.equal(calls.filter((call) => call.args[1] === foreign).length, 2, 'a foreign checkout costs one state read and one remote read')
  assert.equal(calls.some((call) => call.args[1] === join(root, 'loose-file.txt')), false, 'a plain file is never probed with git')

  // `ttlMs: 0` because the scan above is still inside the memo window: this
  // assertion is about the readdir failure, not about the memo (which has its
  // own block below).
  const noRoot = await listInstalled(root, { readdir: async () => { throw new Error('ENOENT') }, ttlMs: 0 })
  assert.deepEqual(noRoot, [], 'an unreadable root is an empty list, not an error')
  console.log('  listInstalled: stages a version, ignores the rest, sorts the newest first')
}

// ------------------------------------------ listInstalled, identity by git state

{
  resetInstallCache()
  const root = join('vroot', 'DSH')
  const a3 = join(root, 'deepseekharness021a3')
  const a2 = join(root, 'deepseekharness021a2')
  const a1 = join(root, 'deepseekharness021a1')
  const rc = join(root, 'deepseekharness020rc1')
  const notes = join(root, 'notes')
  const marker = join(a3, '.dsh-install-complete')
  const fs = memFs([
    root,
    a3,
    a2,
    a1,
    rc,
    notes,
    join(root, 'node_modules'),
    join(root, '.git'),
    join(root, '.hidden'),
    join(a3, 'package.json'),
    join(a3, 'node_modules'),
    join(a2, 'node_modules'),
    join(a2, '.dsh-build', 'client-build-environment.json'),
    marker,
  ], { [marker]: 4242 })
  const calls = []
  const runner = fakeGitRunner({
    [a3]: {
      // The shape measured on this machine: a --depth 1 clone, so `grafted` is
      // the shallow boundary and there are no local tags at all.
      log: gitLog('571902028a75c64c1d767f4ae5fd099485f0ddf0', '2026-10-14T21:15:15+08:00', 'grafted, HEAD -> master, origin/master, origin/HEAD'),
      remote: gitRemote(REPO),
    },
    [a2]: {
      log: gitLog('c'.repeat(40), '2026-10-10T09:00:00+08:00', 'HEAD -> master, origin/master'),
      remote: gitRemote(REPO),
    },
    [a1]: {
      log: gitLog('b'.repeat(40), '2026-10-01T09:00:00+08:00', 'HEAD -> master, origin/master'),
      remote: gitRemote(REPO),
    },
    [rc]: {
      log: gitLog('a'.repeat(40), '2026-09-01T09:00:00+08:00', 'HEAD -> master, origin/master'),
      remote: gitRemote(REPO),
    },
  }, calls)

  const listing = await listInstalled(root, { ...fs, runCommand: runner, now: () => 1000 })
  assert.deepEqual(
    listing.map((entry) => entry.name),
    ['deepseekharness021a3', 'deepseekharness021a2', 'deepseekharness021a1', 'deepseekharness020rc1'],
    'four hand-cloned cores are listed, newest commit first',
  )

  const head = listing[0]
  assert.equal(head.sha, '571902028a75c64c1d767f4ae5fd099485f0ddf0', 'the full sha comes from git')
  assert.equal(head.short, '5719020', 'and a short form is carried for the card')
  assert.equal(head.commitDate, '2026-10-14T21:15:15+08:00', 'the committer date comes from git')
  assert.equal(head.branch, 'master', 'the branch is parsed out of the decorations')
  assert.equal(head.tag, null, 'a depth-1 clone has no local tags')
  assert.deepEqual(head.tags, [], 'and therefore no tag list')
  assert.equal(head.remote, REPO, 'the origin remote identifies it as a DSH core')
  assert.equal(head.shallow, true, 'the grafted decoration marks a shallow clone')
  assert.equal(head.isCore, true, 'it is reported as a core')
  assert.equal(head.version, null, 'a hand-cloned directory carries no version and git has no tag')
  assert.equal(head.complete, true, 'the completion marker is still read')
  assert.equal(head.updatedAt, 4242, 'and its mtime is the update time')
  assert.equal(head.hasSource, true, 'package.json is the source signal')
  assert.equal(head.hasDeps, true, 'node_modules is the dependency signal')
  assert.equal(head.hasBuild, true, 'the completion marker proves the build step returned')

  // A checkout that was built by hand: the build record is the only signal, and
  // the installer's marker is absent - the two proofs are independent.
  const handBuilt = listing[1]
  assert.equal(handBuilt.hasBuild, true, 'the build record proves a hand-made checkout was built')
  assert.equal(handBuilt.hasDeps, true, 'and its dependencies are there')
  assert.equal(handBuilt.complete, false, 'even though this installer never completed it')
  assert.equal(listing[3].hasBuild, false, 'a core with neither signal is reported as not built')

  const logCall = calls.find((call) => call.args[1] === a3 && call.args[2] === 'log')
  assert.equal(logCall.command, 'git', 'the state probe is one git call')
  assert.deepEqual(logCall.args, ['-C', a3, 'log', '-1', '--format=%H%x1f%cI%x1f%D'], 'with the exact format the parser expects')
  assert.equal(logCall.options.timeoutMs > 0 && logCall.options.timeoutMs <= 10000, true, 'a hung git cannot hold the listing open')
  const remoteCall = calls.find((call) => call.args[1] === a3 && call.args[2] === 'remote')
  assert.deepEqual(remoteCall.args, ['-C', a3, 'remote', 'get-url', 'origin'], 'the identity probe is the origin URL')

  assert.equal(listing.some((entry) => entry.name === 'notes'), false, 'a directory that is not a repository is skipped')
  assert.equal(calls.filter((call) => call.args[1] === notes).length, 1, 'and it costs exactly one failed probe')
  assert.equal(calls.filter((call) => call.args[1] === notes && call.args[2] === 'remote').length, 0, 'no remote probe after the log call already failed')
  for (const skipped of ['node_modules', '.git', '.hidden']) {
    assert.equal(calls.some((call) => call.args[1] === join(root, skipped)), false, skipped + ' is never probed')
  }
  assert.equal(calls.length, 5 + 4, 'four cores cost two probes each and the stray directory costs one')
  console.log('  listInstalled (git): hand-cloned cores are found by their remote and their sha')
}

// ------------------------------- listInstalled, tags, shallow and no git at all

{
  resetInstallCache()
  const root = join('vroot', 'mixed')
  const fork = join(root, 'my-fork')
  const tagged = join(root, 'deepseekharness-tagged')
  const noGit = join(root, 'DeepSeekHarness-v9.9.9')
  const broken = join(root, 'deepseekharness-broken')
  const fs = memFs([root, fork, tagged, noGit, broken, join(fork, '.git'), join(fork, '.git', 'shallow')])
  const calls = []
  const runner = fakeGitRunner({
    [fork]: {
      log: gitLog('d'.repeat(40), '2026-10-15T01:00:00Z', 'HEAD -> main'),
      remote: gitRemote(REPO),
    },
    [tagged]: {
      log: gitLog('e'.repeat(40), '2026-10-13T01:00:00Z', 'HEAD -> release, tag: dsh-v0.2.1-alpha.4, tag: v9'),
      remote: gitRemote(REPO),
    },
  }, calls)

  const listing = await listInstalled(root, { ...fs, runCommand: runner, now: () => 1 })
  assert.equal(listing.length, 4, 'a core is recognised by its remote OR by its name')

  const forkEntry = listing.find((entry) => entry.name === 'my-fork')
  assert.equal(forkEntry.isCore, true, 'the remote decides identity even when the name says nothing')
  assert.equal(forkEntry.branch, 'main', 'a non-master branch is read')
  assert.equal(forkEntry.tag, null, 'no tag decoration means no tag')
  assert.equal(forkEntry.version, null, 'and no version either')
  assert.equal(forkEntry.shallow, true, 'a .git/shallow file is a shallow clone, grafted or not')

  const taggedEntry = listing.find((entry) => entry.name === 'deepseekharness-tagged')
  assert.equal(taggedEntry.tag, 'dsh-v0.2.1-alpha.4', 'the release tag is preferred over the other tag')
  assert.deepEqual(taggedEntry.tags, ['dsh-v0.2.1-alpha.4', 'v9'], 'every tag at HEAD is reported')
  assert.equal(taggedEntry.version, 'v0.2.1-alpha.4', 'the version comes from the tagged release')
  assert.equal(taggedEntry.branch, 'release', 'and the branch is still read')
  assert.equal(taggedEntry.shallow, false, 'no grafted marker and no shallow file means a full clone')

  const noGitEntry = listing.find((entry) => entry.name === 'DeepSeekHarness-v9.9.9')
  assert.equal(noGitEntry.sha, null, 'a directory with no git has no commit')
  assert.equal(noGitEntry.short, null, 'and no short sha')
  assert.equal(noGitEntry.commitDate, null, 'and no commit date')
  assert.equal(noGitEntry.branch, null, 'and no branch')
  assert.equal(noGitEntry.tag, null, 'and no tag')
  assert.deepEqual(noGitEntry.tags, [], 'and an empty tag list')
  assert.equal(noGitEntry.remote, null, 'and no remote')
  assert.equal(noGitEntry.shallow, false, 'and it is not shallow')
  assert.equal(noGitEntry.isCore, true, 'but the installer prefix still makes it a core')
  assert.equal(noGitEntry.version, 'v9.9.9', 'with the version from its name')

  const brokenEntry = listing.find((entry) => entry.name === 'deepseekharness-broken')
  assert.equal(brokenEntry.sha, null, 'a core whose git call fails is reported rather than dropped')
  assert.equal(brokenEntry.isCore, true, 'and it is still identified by its name')

  assert.deepEqual(
    listing.slice(0, 2).map((entry) => entry.name),
    ['my-fork', 'deepseekharness-tagged'],
    'entries with a commit sort newest first',
  )
  assert.deepEqual(
    listing.slice(2).map((entry) => entry.name).sort(),
    ['DeepSeekHarness-v9.9.9', 'deepseekharness-broken'],
    'entries without a commit sort last',
  )
  console.log('  listInstalled (tags/shallow): a foreign remote name, a release tag and a missing git are all survivable')
}

// ------------------------------------------- listInstalled, the memoised scan

{
  resetInstallCache()
  const root = join('vroot', 'memo')
  const core = join(root, 'deepseekharness021a3')
  const fs = memFs([root, core])
  const calls = []
  const runner = fakeGitRunner({
    [core]: {
      log: gitLog('9'.repeat(40), '2026-10-14T21:15:15+08:00', 'HEAD -> master'),
      remote: gitRemote(REPO),
    },
  }, calls)

  let clock = 100000
  const options = { ...fs, runCommand: runner, now: () => clock }
  const first = await listInstalled(root, options)
  assert.equal(first.length, 1, 'the core is found')
  const afterFirst = calls.length
  assert.equal(afterFirst, 2, 'the first scan costs a state probe and a remote probe')

  const second = await listInstalled(root, options)
  assert.equal(calls.length, afterFirst, 'a second scan inside the window spawns nothing')
  assert.deepEqual(second.map((entry) => entry.name), first.map((entry) => entry.name), 'and answers the same')

  second[0].name = 'mutated-by-the-caller'
  const third = await listInstalled(root, options)
  assert.equal(third[0].name, 'deepseekharness021a3', 'a caller cannot poison the memo by editing a row')

  clock = 105000
  await listInstalled(root, options)
  assert.equal(calls.length, afterFirst, 'still inside the window')

  clock = 111000
  await listInstalled(root, options)
  assert.equal(calls.length, afterFirst + 2, 'past the window the scan runs again')

  const beforeTtlZero = calls.length
  await listInstalled(root, { ...options, ttlMs: 0 })
  await listInstalled(root, { ...options, ttlMs: 0 })
  assert.equal(calls.length, beforeTtlZero + 4, 'ttlMs: 0 turns the memo off')

  resetInstallCache()
  await listInstalled(root, options)
  assert.equal(calls.length, beforeTtlZero + 6, 'resetInstallCache drops the memo')

  // Starting an install invalidates the memo for its root: the target directory
  // is about to appear, so the card must not keep showing the pre-install list.
  const spawned = []
  const started = await startInstall({
    root: join(process.cwd(), 'vroot', 'memo'),
    version: 'v9.9.9',
    ref: 'dsh-v9.9.9',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async () => {},
    spawn: fakeSpawn(spawned, 7),
  })
  assert.equal(started.started, true, 'the install starts')
  const beforeInstall = calls.length
  await listInstalled(root, options)
  assert.equal(calls.length > beforeInstall, true, 'starting an install drops the memo for its root')
  console.log('  listInstalled (memo): the scan is remembered per root and the reset clears it')
}

// -------------------------------------------------------------- startInstall

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const written = []
  const calls = []
  const options = {
    root,
    version: 'v0.2.1-alpha.4',
    ref: 'dsh-v0.2.1-alpha.4',
    platform: 'win32',
    env: winEnv({ HTTPS_PROXY: PROXY }),
    exists: () => true,
    readdirSync: () => [],
    mkdir: async (path) => { written.push({ path: path, kind: 'mkdir' }) },
    writeFile: async (path, data) => { written.push({ path: path, kind: 'write', data: data }) },
    spawn: fakeSpawn(calls, 4242),
  }
  const plan = planInstall(options)
  const result = await startInstall(options)
  assert.equal(result.started, true, 'the install started')
  assert.equal(result.reason, null, 'a started install has no refusal reason')
  assert.equal(result.pid, 4242, 'the pid of the detached child is reported')
  assert.equal(result.dir, plan.dir, 'the result names the target')
  assert.equal(result.scriptPath, plan.scriptPath, 'the result names the script')
  assert.equal(result.logPath, plan.logPath, 'the result names the log')
  assert.equal(result.mode, 'window', 'the result reports the launch mode')

  assert.equal(written.length, 2, 'the root is made and the script is written')
  assert.deepEqual(written[0], { path: plan.root, kind: 'mkdir' }, 'the root is created recursively')
  assert.equal(written[1].path, plan.scriptPath, 'the script goes where the plan said')
  assert.equal(written[1].data.charCodeAt(0), 0xfeff,
    'the win32 script opens with a BOM, without which PowerShell 5.1 decodes it as ANSI')
  assert.equal(written[1].data, '\uFEFF' + plan.script, 'the file is the planned script, BOM included')

  assert.equal(calls.length, 1, 'exactly one process was spawned')
  assert.equal(calls[0].command, 'wt.exe', 'Windows Terminal opens the window')
  assert.deepEqual(calls[0].args, ['powershell.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', plan.scriptPath],
    'wt is handed the PowerShell command line')
  assert.equal(calls[0].options.detached, true, 'the child outlives DSH')
  assert.equal(calls[0].options.stdio, 'ignore', 'no pipe is held open for minutes')
  assert.equal(calls[0].options.shell, undefined, 'no shell is used with an interpolated path')
  assert.equal(calls[0].options.windowsHide, false, 'a window launch is not hidden')
  assert.equal(calls[0].options.env.HTTPS_PROXY, PROXY, 'the parent environment, proxy and all, is inherited')
  assert.equal(calls[0].options.env.DSH_INSTALL_PAUSE, '1', 'the script is told a person is watching')
  console.log('  startInstall: writes the script and opens exactly one detached window')
}

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const calls = []
  const result = await startInstall({
    root,
    version: 'v1',
    ref: null,
    platform: 'win32',
    env: winEnv(),
    // wt is missing, cmd and the tools are there: the documented fallback order.
    exists: (path) => !path.endsWith('wt.exe'),
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async () => {},
    spawn: fakeSpawn(calls, 7),
  })
  assert.equal(result.started, true, 'the cmd fallback still starts')
  assert.equal(result.command, 'cmd.exe', 'without wt the classic console is the window')
  assert.deepEqual(calls[0].args, [
    '/c', 'start', '', 'powershell.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', result.scriptPath,
  ], 'cmd is told to start a PowerShell that survives')
  assert.equal(calls[0].options.windowsHide, false, 'the classic console is a window too')
  assert.equal(calls[0].options.env.DSH_INSTALL_PAUSE, '1', 'the pause flag travels with the window command')
  console.log('  startInstall: falls back to cmd start when Windows Terminal is absent')
}

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const calls = []
  const result = await startInstall({
    root,
    version: 'v1',
    platform: 'win32',
    env: winEnv(),
    // Neither terminal is reachable: the log becomes the only interface.
    exists: (path) => /git\.exe$|pnpm\.exe$/.test(path),
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async () => {},
    spawn: fakeSpawn(calls, 9),
  })
  assert.equal(result.started, true, 'the headless fallback still starts')
  assert.equal(result.mode, 'log', 'no terminal means log mode')
  assert.deepEqual(calls[0].args, ['-ExecutionPolicy', 'Bypass', '-File', result.scriptPath],
    'log mode drops -NoExit, which would only leave a hidden process alive')
  assert.equal(calls[0].options.windowsHide, true, 'a headless run is hidden')
  assert.equal(calls[0].options.env.DSH_INSTALL_PAUSE, undefined, 'nothing pauses with no console to pause at')
  console.log('  startInstall: with no terminal it runs headless and leaves the log behind')
}

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const calls = []
  const written = []
  const result = await startInstall({
    root,
    version: 'v1',
    platform: 'linux',
    env: posixEnv(),
    exists: () => true,
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async (path, data) => { written.push({ path: path, data: data }) },
    spawn: fakeSpawn(calls, 11),
  })
  assert.equal(result.command, 'x-terminal-emulator', 'the first POSIX terminal that exists wins')
  assert.deepEqual(calls[0].args, ['-e', 'sh', result.scriptPath], 'each terminal gets its own -e/-- spelling')
  assert.equal(result.scriptPath.endsWith('.sh'), true, 'a POSIX plan writes a .sh script')
  assert.equal(written.length, 1, 'only the script is written for a POSIX plan')
  assert.equal(written[0].path, result.scriptPath, 'the script goes where the plan said')
  assert.equal(written[0].data.charCodeAt(0) === 0xfeff, false, 'a .sh script never carries a BOM')
  assert.equal(written[0].data.split('\n')[0], '#!/bin/sh', 'and it opens with the sh shebang')
  console.log('  startInstall: POSIX opens the terminal with the flag that terminal uses')
}

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const calls = []
  const refused = await startInstall({
    root: 'relative/cores',
    version: 'v1',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    spawn: fakeSpawn(calls),
  })
  assert.equal(refused.started, false, 'a refused plan starts nothing')
  assert.equal(refused.reason, 'bad-root', 'the refusal carries the plan reason')
  assert.equal(refused.pid, null, 'a refusal has no pid')
  assert.equal(calls.length, 0, 'nothing at all is spawned on a refusal')

  const noVersion = await startInstall({ root, platform: 'win32', env: winEnv(), spawn: fakeSpawn(calls) })
  assert.equal(noVersion.started, false, 'a missing version starts nothing')
  assert.equal(noVersion.reason, 'no-version', 'and says so')
  assert.equal(calls.length, 0, 'still nothing spawned')

  const writeRefused = await startInstall({
    root,
    version: 'v1',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async () => { throw new Error('EACCES') },
    spawn: fakeSpawn(calls),
  })
  assert.equal(writeRefused.started, false, 'an unwritable script path starts nothing')
  assert.equal(writeRefused.reason, 'write-failed', 'and reports why')
  assert.equal(calls.length, 0, 'a failed write never reaches a spawn')
  console.log('  startInstall: a refusal and a failed write spawn nothing at all')
}

// ------------------------------------------------------------------- the busy path

{
  resetInstallCache()
  const root = join(process.cwd(), '.dsh-install-test', 'cores')
  const calls = []
  const options = {
    root,
    version: 'v1',
    platform: 'win32',
    env: winEnv(),
    exists: () => true,
    readdirSync: () => [],
    mkdir: async () => {},
    writeFile: async () => {},
    spawn: fakeSpawn(calls, 31),
  }
  const first = await startInstall(options)
  assert.equal(first.started, true, 'the first click starts the run')
  const second = await startInstall(options)
  assert.equal(second.started, false, 'a second click during the run is refused')
  assert.equal(second.reason, 'busy', 'and the refusal says the directory is busy')
  assert.equal(calls.length, 1, 'only one window was ever opened')
  const busyPlan = planInstall(options)
  assert.equal(busyPlan.reason, 'busy', 'the plan reports the same state')
  assert.equal(busyPlan.base, null, 'a busy refusal carries no local base')
  assert.equal(busyPlan.storeDir, null, 'and no pnpm store directory')

  resetInstallCache()
  const after = await startInstall(options)
  assert.equal(after.started, true, 'after the reset the same directory can be planned again')
  assert.equal(calls.length, 2, 'and that is a genuinely new window')
  resetInstallCache()
  console.log('  resetInstallCache + busy: one window per directory, and the reset frees it')
}

// ------------------------------------------------------- the real filesystem

{
  // The fakes above prove the logic; this block proves the DEFAULTS wire to the
  // same conclusions - a real existing non-empty directory is still refused, and
  // a real marker is still what makes an install complete.
  //
  // Only the git probe is injected here: the point of the block is the default
  // FILESYSTEM wiring, and a test suite that shells out to git would depend on a
  // git being installed (and on this temp directory not being a repository).
  const noGit = async () => ({ ok: false, stdout: '', stderr: 'fatal: not a git repository', code: 128 })
  const temp = await mkdtemp(join(tmpdir(), 'dsh-install-'))
  try {
    const root = join(temp, 'cores')
    const target = join(root, 'DeepSeekHarness-v0.2.1-alpha.4')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'package.json'), '{}\n')

    const refused = planInstall({ root, version: 'v0.2.1-alpha.4', ref: 'dsh-v0.2.1-alpha.4' })
    assert.equal(refused.ok, false, 'a real existing target is refused')
    assert.equal(refused.reason, 'exists', 'and it is the exists reason')

    await mkdir(join(target, 'node_modules'), { recursive: true })
    await writeFile(join(target, '.dsh-install-complete'), 'version: v0.2.1-alpha.4\n')
    const listing = await listInstalled(root, { runCommand: noGit })
    assert.equal(listing.length, 1, 'the real directory is listed')
    assert.equal(listing[0].version, 'v0.2.1-alpha.4', 'with the version it was named after')
    assert.equal(listing[0].hasSource, true, 'the real package.json is seen')
    assert.equal(listing[0].hasDeps, true, 'the real node_modules is seen')
    assert.equal(listing[0].complete, true, 'the real marker makes it complete')
    assert.equal(typeof listing[0].updatedAt, 'number', 'the real marker mtime is read')
    assert.equal(listing[0].sha, null, 'and a directory with no git is listed without a commit')

    assert.deepEqual(await listInstalled(join(temp, 'nothing-here')), [], 'a real missing root is an empty list')
    assert.equal(dirname(target), root, 'the target really sits under the root')
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
  console.log('  real filesystem: the default io agrees with the injected fakes')
}

// ---------------------------------------------------------------------- helpers

/** Single-quote a string for PowerShell, the way the generated script does. */
function powerShellQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

/** Single-quote a string for /bin/sh, the way the generated script does. */
function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

/**
 * Make the fake git/pnpm/terminal look installed on the fake PATH. Only a fixed
 * set of paths answers true; the real filesystem is never consulted.
 */
function withTools(fs, toolDir, tools) {
  const present = new Set(tools.map((name) => join(toolDir, name)))
  return { ...fs, exists: (path) => present.has(path) || fs.exists(path) }
}

/**
 * A `.modules.yaml` body in the shape pnpm writes on this machine: JSON, with
 * `storeDir` a JSON string so Windows backslashes arrive escaped.
 */
function modulesYaml(storeDir, extra = {}) {
  return JSON.stringify({ layoutVersion: 5, packageManager: 'pnpm@11.28.5', ...extra, storeDir }, null, 2) + '\n'
}

/**
 * A fake install root plus sibling cores in the synchronous shape `planInstall`
 * probes: `exists`/`readdirSync`/`statSync`/`readFileSync`.
 *
 * @param root - the install root, always a directory in the fake.
 * @param siblings - `{ name, git, source, gitMtime, pkg, version, modules }`;
 *   `git` adds a `.git` directory, `source` adds `package.json`, `pkg`/`version`
 *   fill that manifest (see `siblingManifest`), and `modules` adds
 *   `node_modules/.modules.yaml` with that text.
 * @param extra - `{ entries, files }` for non-core paths such as the target, a
 *   pnpm store directory or a loose file.
 */
function reuseFs(root, siblings, extra = {}) {
  const entries = [{ path: root, kind: 'dir' }]
  const files = {}
  for (const sibling of siblings) {
    const dir = join(root, sibling.name)
    entries.push({ path: dir, kind: 'dir' })
    if (sibling.git !== false) {
      entries.push({ path: join(dir, '.git'), kind: 'dir', mtimeMs: sibling.gitMtime ?? 0 })
    }
    if (sibling.source !== false) files[join(dir, 'package.json')] = siblingManifest(sibling)
    if (sibling.modules !== undefined) {
      entries.push({ path: join(dir, 'node_modules'), kind: 'dir' })
      files[join(dir, 'node_modules', '.modules.yaml')] = sibling.modules
    }
  }
  entries.push(...(extra.entries ?? []))
  return memSyncFs(entries, { ...files, ...(extra.files ?? {}) })
}

/**
 * The `package.json` a sibling spec implies.
 *
 * With neither `pkg` nor `version` the manifest stays `{}` (unknown name and
 * version), which keeps the older mtime-ranked tests unchanged. `version` is
 * shorthand for a real DSH root manifest at that version; `pkg` is merged over
 * it, and a string `pkg` is written verbatim so a test can model an unparseable
 * manifest. `pkg: { name: '' }` or a raw string without a name models a missing
 * name.
 */
function siblingManifest(sibling) {
  if (typeof sibling.pkg === 'string') return sibling.pkg
  if (sibling.pkg === undefined && sibling.version === undefined) return '{}\n'
  const manifest = { name: '@deepseek-ai/dsh-root' }
  if (sibling.version !== undefined) manifest.version = sibling.version
  return JSON.stringify({ ...manifest, ...(sibling.pkg ?? {}) }, null, 2) + '\n'
}

/**
 * The synchronous sibling of `memFs`, for `planInstall`: `exists`,
 * `readdirSync`, `statSync` (returns `{ mtimeMs }`) and `readFileSync` all
 * answer from one map, and `readdirSync` throws for a path that is not a
 * directory the way the real one does.
 */
function memSyncFs(entries, files = {}) {
  const map = new Map()
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry.path
    map.set(path, {
      kind: typeof entry === 'string' ? 'dir' : (entry.kind ?? 'dir'),
      at: typeof entry === 'string' ? 0 : (entry.mtimeMs ?? 0),
    })
  }
  for (const [path, content] of Object.entries(files)) {
    map.set(path, { kind: 'file', at: 0, content: content })
  }
  const children = (path) => {
    const prefix = path.endsWith(sep) ? path : path + sep
    return [...map.keys()]
      .filter((candidate) => candidate.startsWith(prefix))
      .map((candidate) => candidate.slice(prefix.length))
      .filter((rest) => rest !== '' && !rest.includes(sep))
  }
  return {
    exists: (path) => map.has(path),
    readdirSync: (path) => {
      const entry = map.get(path)
      if (!entry || entry.kind !== 'dir') throw new Error('ENOENT: ' + path)
      return children(path)
    },
    statSync: (path) => {
      const entry = map.get(path)
      if (!entry) throw new Error('ENOENT: ' + path)
      return {
        mtimeMs: entry.at,
        isDirectory: () => entry.kind === 'dir',
        isFile: () => entry.kind === 'file',
      }
    },
    readFileSync: (path) => {
      const entry = map.get(path)
      if (!entry || entry.kind !== 'file') throw new Error('ENOENT: ' + path)
      return entry.content ?? ''
    },
  }
}

/**
 * A tiny in-memory filesystem in the injectable shape: synchronous `exists` and
 * `readdirSync` (the plan is synchronous), async `readdir`/`stat` (the listing is
 * not), and one mtime per entry for the marker checks.
 *
 * @param entries - paths; a string is a directory, `{ path, kind, mtimeMs }` is
 *   explicit about a file or a timestamp.
 */
function memFs(entries, times = {}) {
  const map = new Map()
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : entry.path
    map.set(path, { kind: typeof entry === 'string' ? 'dir' : (entry.kind ?? 'dir') })
  }
  for (const [path, at] of Object.entries(times)) map.set(path, { kind: 'file', at: at })
  const children = (path) => {
    const prefix = path.endsWith(sep) ? path : path + sep
    return [...map.keys()]
      .filter((candidate) => candidate.startsWith(prefix))
      .map((candidate) => candidate.slice(prefix.length))
      .filter((rest) => rest !== '' && !rest.includes(sep))
  }
  return {
    exists: (path) => map.has(path),
    readdirSync: (path) => children(path),
    readdir: async (path) => children(path),
    stat: async (path) => {
      const entry = map.get(path)
      if (!entry) throw new Error('ENOENT: ' + path)
      return { isDirectory: () => entry.kind === 'dir', mtimeMs: entry.at ?? 0 }
    },
  }
}

/**
 * A spawn stand-in that records every call. `.once` is present because the real
 * child has it and `startInstall` uses it to learn when a run is over.
 */
function fakeSpawn(calls, pid = 1) {
  return (command, args, options) => {
    calls.push({ command: command, args: Array.isArray(args) ? args.slice(0) : args, options: options })
    return {
      pid: pid,
      once() {},
    }
  }
}

/** One `git log -1` answer in the shape the command runner returns. */
function gitLog(sha, date, refs) {
  return { ok: true, stdout: sha + '\x1f' + date + '\x1f' + refs + '\n', stderr: '', code: 0 }
}

/** One `git remote get-url origin` answer. */
function gitRemote(url) {
  return { ok: true, stdout: url + '\n', stderr: '', code: 0 }
}

/**
 * A git stand-in in the injectable `runCommand` shape: it answers by directory
 * and by verb, and records every call so a test can assert how many probes a
 * directory cost. A directory that is not in the map fails the way git fails
 * outside a repository - which is the case the scan has to survive with exactly
 * one spawn, never two.
 *
 * @param byDir - `{ [dir]: { log, remote } }`.
 * @param calls - the array every call is appended to.
 */
function fakeGitRunner(byDir, calls) {
  return async (command, args, options) => {
    calls.push({ command: command, args: args.slice(0), options: options })
    const dir = args[1]
    const spec = byDir[dir]
    if (!spec) return { ok: false, stdout: '', stderr: 'fatal: not a git repository', code: 128 }
    if (args[2] === 'log') return spec.log
    if (args[2] === 'remote') return spec.remote ?? { ok: false, stdout: '', stderr: '', code: 2 }
    return { ok: false, stdout: '', stderr: 'unexpected git verb', code: 1 }
  }
}

// ----------------------------------------------------- defaultInstallRoot

/**
 * The card must never ship someone else's directory, so the default root is
 * inferred from the core that is running: `DSH_INSTALL_ROOT` first, then the
 * core directory found above the CLI entry, then above the process cwd. A core
 * outside a core-looking directory is a refusal, not a guess.
 */
{
  const base = resolve(parsePath(tmpdir()).root, 'ph-default-root')
  const core = join(base, 'DeepSeekHarness-v0.9.9')
  const entry = join(core, 'apps', 'cli', 'bin', 'dsh.js')

  assert.equal(
    defaultInstallRoot({ env: {}, argv: ['node', entry], cwd: join(base, 'unrelated') }),
    base,
    'the root is the parent of the core the CLI was started from',
  )
  assert.equal(
    defaultInstallRoot({ env: {}, argv: ['node', join(base, 'no-such-entry.js')], cwd: core }),
    base,
    'the process cwd is the fallback',
  )
  assert.equal(
    defaultInstallRoot({ env: { DSH_INSTALL_ROOT: join(base, 'custom') }, argv: ['node', entry], cwd: core }),
    join(base, 'custom'),
    'DSH_INSTALL_ROOT wins',
  )
  assert.equal(
    defaultInstallRoot({ env: { DSH_INSTALL_ROOT: '   ' }, argv: ['node', entry], cwd: core }),
    base,
    'a blank DSH_INSTALL_ROOT is treated as unset',
  )
  assert.equal(
    defaultInstallRoot({ env: {}, argv: ['node', join(base, 'no-such-entry.js')], cwd: join(base, 'plain') }),
    '',
    'a core outside a core directory answers empty instead of guessing',
  )
  assert.equal(
    defaultInstallRoot({ env: {}, argv: ['node', join(base, 'deepseekharness021a3', 'bin', 'dsh.js')], cwd: base }),
    base,
    'the lowercase spelling a hand clone uses is recognised too',
  )
  assert.equal(
    defaultInstallRoot({ env: {}, argv: ['node', join(base, 'deepseek-harness', 'packages', 'cli', 'lib', 'index.js')], cwd: join(base, 'deepseek-harness') }),
    base,
    'the repository\'s documented clone name (with a hyphen) is a core directory',
  )
  assert.equal(
    defaultInstallRoot({
      env: {},
      argv: ['node', join(base, 'resources', 'runtime', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')],
      cwd: join(base, 'profiles', 'desktop'),
    }),
    '',
    'a packaged Desktop has no install root to infer from its launch path',
  )
  assert.equal(
    defaultRunningCore({ argv: ['node', entry], cwd: join(base, 'unrelated') }),
    core,
    'the running core is the core directory above the CLI entry',
  )
  assert.equal(
    defaultRunningCore({
      argv: ['node', join(base, 'deepseek-harness', 'packages', 'cli', 'lib', 'index.js')],
      cwd: base,
    }),
    join(base, 'deepseek-harness'),
    'a hyphenated clone reports the directory that is actually running',
  )
  assert.equal(
    defaultRunningCore({
      argv: ['node', join(base, 'resources', 'runtime', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')],
      cwd: join(base, 'profiles', 'desktop'),
    }),
    '',
    'a packaged Desktop has no core directory; its version comes from the launcher',
  )
}

// --------------------------------------------------------------- desktopCore

/**
 * A packaged Desktop ships the core inside the application bundle, so the
 * version the launcher passes to the Host is the only local reading there is.
 * A build without that variable must stay silent instead of inventing a core.
 */
{
  const entry = desktopCore({ env: { DSH_CLIENT_VERSION: '0.2.2-rc.1' } })
  assert.ok(entry, 'a Desktop build reports its bundled core')
  assert.equal(entry.kind, 'desktop', 'the entry says where the reading came from')
  assert.equal(entry.version, '0.2.2-rc.1', 'the version is the build version')
  assert.equal(entry.tag, 'dsh-v0.2.2-rc.1', 'the tag is the one the GitHub release uses')
  assert.equal(entry.sha, null, 'a packaged bundle has no commit to report')
  assert.equal(entry.isCore, true, 'the card lists it as a core')
  assert.equal(entry.hasBuild, true, 'a running packaged core is built by definition')
  assert.equal(desktopCore({ env: {} }), null, 'a local build has no Desktop version to report')
  assert.equal(desktopCore({ env: { DSH_CLIENT_VERSION: '   ' } }), null, 'a blank version is not a reading')
  assert.equal(desktopCore({ env: { DSH_CLIENT_VERSION: 'v0.2.2-rc.1' } }).version, '0.2.2-rc.1',
    'a leading v is accepted and normalised away')
}

// --------------------------------------------------------------- installKind

/**
 * The Host has to be able to say how this DSH was installed. The card used to
 * guess, and a guess turned a packaged Desktop or a community wrapper into a
 * red "cannot reach GitHub" state, so the four answers are decided by the
 * evidence in order: the launcher's own version, a core checkout, a
 * `node_modules` segment, and nothing at all.
 */
{
  const base = resolve(parsePath(tmpdir()).root, 'ph-install-kind')
  const core = join(base, 'DeepSeekHarness-v0.9.9')
  const entry = join(core, 'packages', 'cli', 'lib', 'index.js')
  const wrapper = join(base, 'wrapper', 'node_modules', '@deepseek-ai', 'dsh-core', 'lib', 'index.js')
  const plain = join(base, 'plain', 'index.js')

  assert.equal(
    installKind({ env: { DSH_CLIENT_VERSION: '0.2.2-rc.1' }, argv: ['node', entry], cwd: core }),
    'desktop',
    'the launcher version wins over everything else: a packaged Desktop runs from node_modules too',
  )
  assert.equal(
    installKind({ env: { DSH_CLIENT_VERSION: '   ' }, argv: ['node', entry], cwd: core }),
    'source',
    'a blank launcher version is no reading at all, so the checkout answers',
  )
  assert.equal(
    installKind({ env: {}, argv: ['node', entry], cwd: core }),
    'source',
    'a core checkout is a local source build',
  )
  assert.equal(
    installKind({ env: {}, argv: ['node', wrapper], cwd: join(base, 'wrapper') }),
    'package',
    'a core that came from npm is a package, not a source build',
  )
  assert.equal(
    installKind({ env: {}, argv: ['node', plain], cwd: join(base, 'wrapper', 'node_modules') }),
    'package',
    'the cwd alone is enough to say the core was installed from npm',
  )
  assert.equal(
    installKind({ env: {}, argv: ['node', plain], cwd: join(base, 'plain') }),
    'unknown',
    'no core directory and no node_modules says nothing about the install',
  )
  assert.equal(
    installKind({
      env: {},
      argv: ['node', join(base, 'wrapper', 'node_modules', 'deepseek-harness', 'packages', 'cli', 'lib', 'index.js')],
      cwd: join(base, 'wrapper'),
    }),
    'package',
    'a core directory inside node_modules is an installed package, not a checkout',
  )
  assert.equal(
    installKind({ env: {}, argv: [], cwd: '' }),
    'unknown',
    'an empty environment is a refusal, not a guess',
  )
  assert.ok(
    ['desktop', 'source', 'package', 'unknown'].includes(installKind()),
    'the default reading answers with one of the four kinds',
  )
  console.log('  installKind: Desktop, checkout, npm package and the unknown case are told apart')
}

console.log('dsh-install: all assertions passed')
