/**
 * dsh-homepage — Host half, DSH core installer.
 *
 * Lays out the commands that fetch one DSH core version into the directory the
 * user picked for their core versions, runs them in a NEW DETACHED TERMINAL
 * WINDOW, and reports which versions are already sitting there.
 *
 * Contract:
 *
 *  - nothing reaches a directory name except the output of `sanitizeVersion()`,
 *    so a version string that arrived from the network can never steer a path;
 *  - `planInstall()` is pure and synchronous: it decides, it never spawns and it
 *    never writes. Everything a caller needs to show or to question is in the
 *    returned plan;
 *  - the plan carries a script (PowerShell on Windows, `/bin/sh` elsewhere) and
 *    `startInstall()` is the only function that touches the disk or a process
 *    (it writes that script and spawns the window), which is what lets the unit
 *    test drive the whole module with injected `exists`/`readdir`/`spawn`;
 *  - a detached window is used because an install plus build takes minutes; the
 *    running DSH core must not wait for it, and the spawned child has to outlive
 *    the DSH process, hence `detached: true` + `stdio: 'ignore'`;
 *  - the child environment is INHERITED, not rebuilt: a machine that reaches
 *    GitHub only through the proxy in its parent environment must keep that
 *    environment, and a direct clone is the case that times out in practice;
 *  - the requested revision is always fetched at depth 1. A release install
 *    first clones a sibling core that is already under the same install root,
 *    then fetches only the requested tag, so objects already on disk are not
 *    downloaded again. The sibling is read only; it is never modified or
 *    deleted;
 *  - a failed clone/fetch before checkout removes only a target directory this
 *    run created itself, so a failed fetch can be retried; a pre-existing
 *    target is never deleted;
 *  - pnpm is asked to prefer its local metadata/store cache and, when a sibling
 *    core recorded one, to use that store by absolute path. The lockfile is
 *    frozen so a release is not re-resolved over the network;
 *  - `startInstall()` is idempotent-safe: while a run for one target directory
 *    is in flight, a second call refuses instead of spawning a second window;
 *  - `listInstalled()` reports a core by its GIT STATE (the origin remote, or a
 *    `deepseekharness*` name) rather than by the `DeepSeekHarness-` prefix alone,
 *    so a core cloned by hand is listed too, with its commit, branch, tag and
 *    build state read from one `git log -1` plus the remote probe;
 *  - the public API never throws. Refusals come back as `reason` codes;
 *  - no filesystem or process work happens at import time.
 *
 * @module dsh-homepage/host/dsh-install
 */
import { lstatSync, readdirSync, readFileSync, promises as fsp } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, basename, isAbsolute, join, parse as parsePath, resolve } from 'node:path'

/** The only repository this installer knows how to fetch. */
const DEFAULT_REPO = 'https://github.com/deepseek-ai/deepseek-harness.git'
/** The registry mirror the user asked for; a fixed constant, never interpolated from input. */
const DEFAULT_REGISTRY = 'https://registry.npmmirror.com'
/** pnpm store directories end in their on-disk format version (`v10`, `v11`, ...). */
const STORE_VERSION_RE = /(^|[\\/])v\d+$/
/** The one field this installer reads from an existing core's pnpm metadata. */
const STORE_DIR_RE = /"storeDir"\s*:\s*"((?:\\.|[^"\\])*)"/
/**
 * No proxy is assumed. A caller may force one, and the parent environment
 * always wins when it carries `HTTPS_PROXY`/`HTTP_PROXY`; guessing a local
 * address here would silently redirect someone else's git through a port that
 * is not theirs.
 */
const DEFAULT_PROXY = ''

/** Every managed version lives in `<root>/DeepSeekHarness-<version>`. */
const DIR_PREFIX = 'DeepSeekHarness-'
/** Release tags are spelled `dsh-<version>` in this repository. */
const TAG_PREFIX = 'dsh-'
/** Written by the last step of the script, so it also proves the script finished. */
const MARKER_NAME = '.dsh-install-complete'

/**
 * What `pnpm build` leaves in a checkout (`scripts/client-build-environment.ts`),
 * and what `scripts/clean.ts` deletes with the whole `.dsh-build` directory.
 *
 * A built core carries it and a checkout that has only been `pnpm install`-ed
 * does not - so it is the one honest build signal available for a core this
 * installer did not create.
 */
const BUILD_RECORD = join('.dsh-build', 'client-build-environment.json')

/**
 * How a DSH core is recognised without the installer's own prefix.
 *
 * The remote is the robust identity: it survives being renamed, and it is what
 * catches a core the user cloned by hand. The name is the fallback, lowercased
 * because a core cloned by hand may be spelled `deepseekharness021a3` while the
 * installer writes `DeepSeekHarness-<version>`. Matching ONLY that prefix is the
 * bug this scan exists to fix: the card reported the directory as empty while
 * the cores were sitting in it.
 */
const CORE_REMOTE_HINT = 'deepseek-harness'
const CORE_NAME_HINT = 'deepseekharness'
/**
 * Directory names an unpacked core is installed under.
 *
 * The installer's own directories are `DeepSeekHarness-<version>`, but the
 * repository's documented clone destination is `deepseek-harness`; both are
 * cores, and treating the hyphenated one as "not a core directory" left the
 * card claiming this machine had none.
 */
const CORE_DIR_PATTERN = /^deepseek[-_.]?harness/i

/**
 * Guess the directory the user keeps DSH cores in, from the core that is
 * running right now, so the card never ships someone else's path.
 *
 * `DSH_INSTALL_ROOT` wins when it is set. Otherwise the running core is located
 * from its own launch path - `argv[1]` (the CLI entry) first, then the process
 * cwd, which is the checkout root when the core was started with `pnpm dsh` from
 * it - and the root is that core's parent when the core sits in a
 * `DeepSeekHarness-<version>` directory. A core installed somewhere that does
 * not look like a core directory yields `''` rather than a wrong guess; the card
 * then asks the user instead of scanning a stranger's directory.
 *
 * @param {object} [options] - injectable `env`, `argv`, `cwd`.
 * @returns {string} an absolute path, or `''` when nothing can be inferred.
 */
export function defaultInstallRoot(options = {}) {
  const env = options.env ?? process.env
  const configured = typeof env.DSH_INSTALL_ROOT === 'string' ? env.DSH_INSTALL_ROOT.trim() : ''
  if (configured !== '') return resolve(configured)
  const argv = options.argv ?? process.argv
  const entry = argv && typeof argv[1] === 'string' ? argv[1] : ''
  if (entry !== '') {
    const fromEntry = coreRootAbove(dirname(resolve(entry)))
    if (fromEntry !== '') return fromEntry
  }
  const cwd = options.cwd ?? process.cwd()
  return typeof cwd === 'string' && cwd !== '' ? coreRootAbove(resolve(cwd)) : ''
}

/**
 * Walk up from a directory until one looks like an unpacked core.
 * @param {string} start - an absolute directory.
 * @returns {string} the core directory, or `''`.
 */
function coreDirAbove(start) {
  let dir = start
  for (;;) {
    if (CORE_DIR_PATTERN.test(basename(dir))) return dir
    const parent = dirname(dir)
    if (parent === dir) return ''
    dir = parent
  }
}

/**
 * The install root above a directory that looks like an unpacked core.
 * @param {string} start - an absolute directory.
 * @returns {string} the install root, or `''`.
 */
function coreRootAbove(start) {
  const core = coreDirAbove(start)
  return core === '' ? '' : dirname(core)
}

/**
 * The core directory this Host itself was started from.
 *
 * `argv[1]` names the entry module; the CLI entry lives inside the checkout
 * (`<core>/packages/cli/...`), so the nearest core-looking ancestor is the
 * running core. `cwd` is the fallback for a launcher that hides the entry.
 * A packaged Desktop has no such directory and answers `''`, which is what
 * makes the Desktop core a separate, version-only reading.
 * @param {object} [options] - injectable `argv`, `cwd`.
 * @returns {string} the running core directory, or `''`.
 */
export function defaultRunningCore(options = {}) {
  const argv = options.argv ?? process.argv
  const entry = argv && typeof argv[1] === 'string' ? argv[1] : ''
  if (entry !== '') {
    const fromEntry = coreDirAbove(dirname(resolve(entry)))
    if (fromEntry !== '') return fromEntry
  }
  const cwd = options.cwd ?? process.cwd()
  return typeof cwd === 'string' && cwd !== '' ? coreDirAbove(resolve(cwd)) : ''
}

/**
 * The desktop application's own core, when the running harness is a packaged
 * Desktop build.
 *
 * A packaged Desktop ships its core inside the application bundle rather than
 * as a `DeepSeekHarness-<version>` directory, so no filesystem walk can find
 * it. The Desktop launcher does pass the build version to the Host as
 * `DSH_CLIENT_VERSION`; reading it makes the card report the core that is
 * actually running instead of claiming this machine has none. Local builds do
 * not set the variable, so they are unaffected.
 *
 * @param {object} [options] - injectable `env`.
 * @returns {null|object} a core entry, or null outside a Desktop build.
 */
export function desktopCore(options = {}) {
  const env = options.env ?? process.env
  const raw = typeof env.DSH_CLIENT_VERSION === 'string' ? env.DSH_CLIENT_VERSION.trim() : ''
  if (raw === '') return null
  const version = sanitizeVersion(raw.replace(/^v/i, ''))
  if (version === null) return null
  return {
    version: version,
    dir: null,
    name: 'DeepSeek Harness (Desktop)',
    exists: true,
    hasSource: false,
    hasDeps: false,
    // The application only starts after its own build completed.
    hasBuild: true,
    complete: true,
    updatedAt: null,
    // A packaged bundle is not a git checkout: there is no commit to compare,
    // and the version tag is the only identity it has.
    sha: null,
    short: null,
    commitDate: null,
    branch: null,
    tag: TAG_PREFIX + 'v' + version,
    tags: [],
    remote: null,
    shallow: false,
    isCore: true,
    kind: 'desktop',
  }
}

/**
 * How this DSH was installed.
 *
 * The card used to answer this by guessing. A packaged Desktop and a community
 * wrapper both show no core directory under an install root, and the card
 * turned that empty reading into a red "cannot reach GitHub" state that reads
 * like a plugin bug. The Host can tell the cases apart, so the card states the
 * real situation instead of guessing at it:
 *
 *  - `desktop`: the official app handed its build version to the Host;
 *  - `source` : a core checkout is running, so upgrading it from GitHub is the
 *    thing worth offering;
 *  - `package`: the core was installed from npm (a community wrapper, a global
 *    install), where cloning a new copy would not update anything;
 *  - `unknown`: nothing on this machine says which of the three it is.
 *
 * The order is the order of how explicit the evidence is. The Desktop launcher
 * says so outright, and it has to win over the next rule: a packaged Desktop
 * runs its own core out of a `node_modules` directory too. A checkout says so
 * by its name, and `node_modules` is the last hint - the weakest one, because
 * a development checkout carries one as well.
 *
 * One thing is worth spelling out: a core directory that sits inside
 * `node_modules` is an installed package and not a checkout, whatever its
 * directory is called. The npm name of the core is `deepseek-harness`, so a
 * wrapper that installs it lands in exactly that shape, and a git clone cannot
 * update it - which is the whole point of telling the two apart.
 *
 * @param {object} [options] - injectable `env`, `argv`, `cwd`.
 * @returns {string} `desktop`, `source`, `package` or `unknown`.
 */
export function installKind(options = {}) {
  if (desktopCore(options) !== null) return 'desktop'
  const running = defaultRunningCore(options)
  const argv = options.argv ?? process.argv
  const entry = argv && typeof argv[1] === 'string' ? argv[1] : ''
  const cwd = options.cwd ?? process.cwd()
  if (running !== '' && !insideNodeModules(running)) return 'source'
  if (insideNodeModules(entry) || insideNodeModules(cwd) || insideNodeModules(running)) return 'package'
  return 'unknown'
}

/**
 * Does a path run inside a `node_modules` segment?
 *
 * Both separators are honoured, because the path can arrive from a launcher on
 * the other platform - a Windows wrapper driving a POSIX Host - and the
 * segment is spelled the same either way.
 *
 * @param {string} path - the path to look at.
 * @returns {boolean} true when one of the segments is `node_modules`.
 */
function insideNodeModules(path) {
  if (typeof path !== 'string' || path === '') return false
  return path.split(/[\\/]+/).includes('node_modules')
}

/** Entries under a root that are never a core of their own. */
const SKIPPED_DIRS = new Set(['node_modules', '.git'])
/** Long enough for a cold git on a slow disk, short enough that a hang is invisible. */
const GIT_TIMEOUT_MS = 5000
/** A scan is remembered for this long; a mounted card must not spawn git per render. */
const DEFAULT_SCAN_TTL_MS = 10000

/** Longer than this and a version token is not a plausible version. */
const MAX_VERSION_LENGTH = 64
/** Characters a git ref may contain. Anything else is refused, not escaped. */
const REF_RE = /^[A-Za-z0-9._/-]+$/

const POWERSHELL_EXT = '.ps1'
const SH_EXT = '.sh'

/**
 * The UTF-8 byte order mark, written before a generated `.ps1`.
 *
 * Windows PowerShell 5.1 (`powershell.exe`, which every Windows 10/11 has) reads
 * a BOM-less script with the system's ANSI code page, so a script holding a path
 * like `C:\Users\张三\.dsh` is decoded to mojibake before its first command runs:
 * `Set-Location` then fails on a path that does not exist, the failure path logs
 * to the same mis-decoded name, and the process still exits 0. The BOM is the
 * only signal that makes 5.1 read the file as UTF-8; PowerShell 7 accepts it
 * too. A `sh` script must never carry one, so this is written for win32 only.
 */
const UTF8_BOM = '\uFEFF'

/**
 * How long a caller should be prepared to wait for a run: a full install plus
 * build was measured in minutes, not seconds. The plan never runs a process
 * itself, so this is carried for the caller's own wait limit.
 */
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000

/** Terminal emulators on POSIX, with the flag each one uses to run a command. */
const POSIX_TERMINALS = [
  ['x-terminal-emulator', '-e'],
  ['gnome-terminal', '--'],
  ['konsole', '-e'],
  ['xterm', '-e'],
]

/** Windows default executable extensions, used when the environment omits PATHEXT. */
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

// ------------------------------------------------------------------ state

/**
 * Target directories with a run in flight for THIS process. A detached window
 * outlives the DSH process, so this can only ever be best-effort: it stops a
 * double click, and it is cleared when a child we can still observe exits.
 */
const inFlight = new Set()

/**
 * Memoised membership scans, keyed by the resolved root. A card re-render must
 * not shell out to git once per core, but a root the user just changed should
 * show up: the entry holds the instant it was taken and expires on its own.
 */
const scanCache = new Map()

// -------------------------------------------------------------- utilities

/**
 * Turn a version string into a token that is safe as one path segment.
 *
 * This is the only door into a directory name, so it is deliberately strict:
 * everything outside `[A-Za-z0-9._+-]` becomes `-`, runs of `-` collapse, the
 * leading and trailing `-`/`.` are trimmed, and the survivors `.`/`..`/empty or
 * anything longer than 64 characters are rejected outright.
 *
 * @param value - the version as it arrived, typically `v0.2.1-alpha.4`.
 * @returns the safe token, or null when nothing usable is left.
 */
export function sanitizeVersion(value) {
  if (typeof value !== 'string') return null
  const collapsed = value
    .replace(/[^A-Za-z0-9._+-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '')
  if (collapsed === '' || collapsed === '.' || collapsed === '..') return null
  if (collapsed.length > MAX_VERSION_LENGTH) return null
  return collapsed
}

/**
 * Where one version would be installed.
 *
 * @param root - the absolute directory that holds the versions.
 * @param version - the raw version string.
 * @param options - accepted for symmetry with the other entry points; paths are
 *   always built with `node:path`, never by concatenation.
 * @returns the absolute target directory, or null when either input is unusable.
 */
export function installTarget(root, version, options = {}) {
  void options
  if (typeof root !== 'string' || root.trim() === '') return null
  const token = sanitizeVersion(version)
  if (token === null) return null
  return join(resolve(root), DIR_PREFIX + token)
}

/**
 * Whether a left-hand side of the plan is usable as an install root.
 * @param root - candidate root.
 * @returns a refusal reason, or null when the root is fine.
 */
function rootProblem(root) {
  if (typeof root !== 'string' || root.trim() === '') return 'no-root'
  if (root.includes('\0')) return 'bad-root'
  if (!isAbsolute(root)) return 'bad-root'
  // The filesystem root itself is never an install root: cloning into it would
  // scatter a checkout across a drive/directory the user did not choose.
  const resolved = resolve(root)
  if (parsePath(resolved).root === resolved) return 'bad-root'
  return null
}

/**
 * Default `exists`: synchronous, because `planInstall` is synchronous.
 *
 * `lstat`, not `existsSync`: Windows' `wt.exe` may be an App Execution Alias, a
 * zero-byte reparse point that `stat` refuses with EACCES, so `existsSync` says
 * it is not there and the launcher would fall back to `cmd.exe` for no reason.
 * `lstat` sees the name, which is all this question is about.
 */
function defaultExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/** Default synchronous directory listing, used only to test emptiness. */
function defaultReaddirSync(path) {
  return readdirSync(path)
}

/** Default recursive `mkdir`. */
function defaultMkdir(path) {
  return fsp.mkdir(path, { recursive: true })
}

/**
 * Is a directory empty? An unreadable or non-directory path reports "not empty",
 * which makes the plan refuse: better a refusal the user can read than an
 * install attempted on top of something we cannot even list.
 */
function directoryIsEmpty(dir, readdirSyncFn) {
  try {
    return readdirSyncFn(dir).length === 0
  } catch {
    return false
  }
}

/** Single-quote a string for PowerShell, doubling embedded quotes. */
function powerShellQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

/** Single-quote a string for `/bin/sh`; a quote cannot be escaped inside quotes. */
function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

/**
 * Render one argument the way both scripts spell it: plain flags and words stay
 * readable, while paths, URLs, refs and refspecs are single-quoted. The safe set
 * is deliberately tiny, so a version or a root cannot turn into shell syntax.
 */
function renderArgs(args, quote) {
  return args
    .map((value) => {
      const text = String(value)
      return /^[A-Za-z0-9_-]+$/.test(text) ? text : quote(text)
    })
    .join(' ')
}

/** One native command as a script line. */
function renderCommand(step, quote) {
  return renderArgs([step.command, ...step.args], quote)
}

/**
 * Is a command reachable? A PATH lookup instead of a spawn: the plan is pure, and
 * `pnpm` may only resolve through the running checkout's shim, so "not on PATH"
 * is a real state a fresh clone starts in and the script has to fall back from.
 *
 * The injected `exists` must be SYNCHRONOUS here (the plan is synchronous).
 *
 * @param name - command name, with or without an extension.
 * @returns true when a PATH entry (or the path itself) holds it.
 */
function commandExists(name, env, platform, exists) {
  if (typeof name !== 'string' || name === '') return false
  if (name.includes('/') || name.includes('\\')) return Boolean(exists(name))
  const isWin = platform === 'win32'
  const rawPath = env.PATH ?? env.Path ?? env.path ?? ''
  const dirs = String(rawPath).split(isWin ? ';' : ':').filter(Boolean)
  const hasExtension = /\.[A-Za-z0-9]+$/.test(name)
  const exts = isWin
    ? String(env.PATHEXT ?? DEFAULT_PATHEXT).split(';').filter(Boolean)
    : ['']
  for (const dir of dirs) {
    const candidates = hasExtension ? [name] : [name, ...exts.map((ext) => name + ext)]
    for (const candidate of candidates) {
      if (exists(join(dir, candidate))) return true
    }
  }
  return false
}

/**
 * Resolve every injectable dependency once per call, so no function reads
 * `process` or `node:fs` behind the caller's back.
 */
function resolveContext(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const explicitProxy = options.proxy === undefined ? null : options.proxy
  const envProxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? null
  // The command runner is built around the same spawn the launcher uses, so a
  // caller that injects a fake spawn for the install gets it for the git probes
  // too - unless it injects a runner of its own, which is what the tests do.
  const spawnFn = options.spawn ?? spawn
  return {
    env,
    platform,
    now: options.now ?? Date.now,
    exists: options.exists ?? defaultExists,
    readdir: options.readdir ?? fsp.readdir,
    readdirSync: options.readdirSync ?? defaultReaddirSync,
    stat: options.stat ?? fsp.stat,
    statSync: options.statSync ?? lstatSync,
    readFileSync: options.readFileSync ?? readFileSync,
    writeFile: options.writeFile ?? fsp.writeFile,
    mkdir: options.mkdir ?? defaultMkdir,
    spawn: spawnFn,
    runCommand: options.runCommand ?? makeRunCommand(spawnFn),
    scanTtlMs: options.ttlMs ?? DEFAULT_SCAN_TTL_MS,
    // A caller that knows the proxy may force it; otherwise the parent
    // environment wins. There is no built-in fallback: a guessed proxy address
    // belongs to someone else's machine.
    proxy: options.proxy === undefined ? (envProxy ?? (DEFAULT_PROXY === '' ? null : DEFAULT_PROXY)) : explicitProxy,
    registry: options.registry ?? DEFAULT_REGISTRY,
    repo: options.repo ?? DEFAULT_REPO,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
}

/** The plan object a refusal hands back: the shape is stable, the values are null. */
function refusedPlan(context, reason, fields = {}) {
  return {
    ok: false,
    reason,
    root: fields.root ?? null,
    dir: fields.dir ?? null,
    repo: context.repo,
    ref: fields.ref ?? null,
    version: fields.version ?? null,
    branchArg: '',
    steps: [],
    script: '',
    scriptPath: fields.scriptPath ?? null,
    logPath: fields.logPath ?? null,
    base: null,
    storeDir: null,
    command: null,
    args: [],
    mode: 'log',
    proxy: context.proxy,
    registry: context.registry,
    platform: context.platform,
    generatedAt: context.now(),
  }
}

/**
 * Normalize a ref to the full tag name when it names a release tag, or null
 * when it is HEAD/a branch. Only tags can take the local-core shortcut: the
 * sibling clone has a tag to advertise as an object "have", which is what makes
 * the subsequent fetch send a delta instead of the whole tree.
 */
function releaseTagRef(ref) {
  if (typeof ref !== 'string' || ref === '') return null
  if (ref.startsWith('refs/tags/')) return ref.length > 'refs/tags/'.length ? ref : null
  if (!ref.startsWith(TAG_PREFIX)) return null
  return 'refs/tags/' + ref
}

/**
 * `git clone --branch` wants the short tag/branch name, while a caller may hand
 * over a full ref. Strip the namespace for the direct fallback; local-base
 * installs keep the full tag ref for the fetch refspec and checkout.
 */
function cloneBranchName(ref) {
  if (typeof ref !== 'string' || ref === '') return null
  if (ref.startsWith('refs/tags/')) return ref.slice('refs/tags/'.length)
  if (ref.startsWith('refs/heads/')) return ref.slice('refs/heads/'.length)
  return ref
}

/**
 * Parse the semver subset DSH releases use (`0.3.0-rc.2`, `0.2.3-alpha.4`).
 * A value that is not a full `X.Y.Z[-pre]` version returns null, which makes
 * the caller fall back to filesystem order instead of guessing.
 */
function parseSemver(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

/** Semver ordering; a release outranks its prereleases and numeric ids sort numerically. */
function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  const left = a.prerelease
  const right = b.prerelease
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (index >= left.length) return -1
    if (index >= right.length) return 1
    if (left[index] === right[index]) continue
    const leftNumeric = /^\d+$/.test(left[index])
    const rightNumeric = /^\d+$/.test(right[index])
    if (leftNumeric && rightNumeric) return Number(left[index]) - Number(right[index])
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return left[index] < right[index] ? -1 : 1
  }
  return 0
}

/**
 * The clone step's commands.
 *
 * With a release tag and a sibling core, the local clone seeds the object store
 * (including the old release tag, which is the negotiation tip), then the fetch
 * asks the upstream only for the new tag at depth 1. Without a sibling, a plain
 * single-commit shallow clone is still the smallest honest way to get the tree.
 */
function cloneCommands(plan) {
  const tag = releaseTagRef(plan.ref)
  if (plan.base && tag !== null) {
    return [
      {
        label: '1/4 git clone from local core',
        command: 'git',
        args: ['clone', '--local', '--no-checkout', '--dissociate', plan.base, plan.dir],
      },
      {
        label: '1/4 git remote set-url',
        command: 'git',
        args: ['-C', plan.dir, 'remote', 'set-url', 'origin', plan.repo],
      },
      {
        label: '1/4 git fetch release',
        command: 'git',
        args: ['-C', plan.dir, 'fetch', '--depth', '1', '--no-tags', 'origin', `+${tag}:${tag}`],
      },
      {
        label: '1/4 git checkout release',
        command: 'git',
        args: ['-C', plan.dir, 'checkout', '--detach', tag],
      },
    ]
  }
  const clone = ['clone', '--depth', '1', '--single-branch', '--no-tags']
  const branch = cloneBranchName(plan.ref)
  if (branch) clone.push('--branch', branch)
  clone.push(plan.repo, plan.dir)
  return [{ label: '1/4 git clone', command: 'git', args: clone }]
}

/**
 * The install command's arguments. `--prefer-offline` keeps pnpm on the local
 * metadata/store cache and only asks the registry for what is missing;
 * `--frozen-lockfile` avoids re-resolving a release that already pinned its
 * dependency graph; `--store-dir` points pnpm at the store a sibling core used.
 */
function installArgs(plan) {
  const args = ['install', '--prefer-offline', '--frozen-lockfile', '--registry', plan.registry]
  if (plan.storeDir) args.push('--store-dir', plan.storeDir)
  return args
}

/**
 * The four logical steps the install consists of, as data. The clone step may
 * carry several commands: a local base clone, a remote fix-up, the shallow tag
 * fetch and the checkout.
 */
function buildSteps(plan, markerPath) {
  const clone = cloneCommands(plan)
  return [
    {
      id: 'clone',
      label: '1/4 git clone',
      command: clone[0].command,
      args: clone[0].args,
      commands: clone,
    },
    {
      id: 'install',
      label: '2/4 pnpm install',
      command: 'pnpm',
      args: installArgs(plan),
    },
    { id: 'build', label: '3/4 pnpm build', command: 'pnpm', args: ['build'] },
    {
      id: 'mark',
      label: '4/4 completion marker',
      command: plan.platform === 'win32' ? 'Set-Content' : 'printf',
      args: [markerPath],
    },
  ]
}

/**
 * The PowerShell half of the generated script.
 *
 * Written so that a person can read the log afterwards: `$ErrorActionPreference`
 * is the documented `'Stop'`, but a native command is run through one helper that
 * lowers the preference for the duration of the call. With `'Stop'` in force
 * PowerShell turns the first line a tool writes to stderr into a terminating
 * error, which would abort an install that is merely printing progress there.
 * The helper also appends the command's own output to the log, so a window that
 * has already closed still leaves a complete record.
 */
function powerShellScript(plan) {
  const q = powerShellQuote
  const cloneSteps = cloneCommands(plan)
  const cloneLines = cloneSteps
    .map((step, index) => {
      const line = `Invoke-Step ${q(step.label)} { ${renderCommand(step, q)} }`
      if (index === cloneSteps.length - 1) return line + '\n  $CheckedOut = $true'
      return line
    })
    .join('\n  ')
  const installLine = `Invoke-Step '2/4 pnpm install' { Invoke-Pnpm ${renderArgs(installArgs(plan), q)} }`
  const markerPath = join(plan.dir, MARKER_NAME)
  const refValue = plan.ref ?? 'HEAD'

  return `# dsh-homepage - generated DSH core installer for ${plan.version}.
#
# Generated by lib/host/dsh-install.js; edit the installer, not this file.
# It runs in its own window because install plus build takes minutes and the
# running DSH core must not wait for it. The window keeps its environment, which
# is how git keeps whatever proxy the parent process was given: a direct clone
# times out on a proxied network, the proxy path does not.
# When another core is already installed under the same root, the clone step
# seeds from it and only fetches the new tag; without one it stays a shallow
# single-commit clone. pnpm is told to reuse the local store/cache.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Root = ${q(plan.root)}
$Dir = ${q(plan.dir)}
$Log = ${q(plan.logPath)}
$Marker = ${q(markerPath)}
$Version = ${q(plan.version)}
$Ref = ${q(refValue)}
$Registry = ${q(plan.registry)}
$Repo = ${q(plan.repo)}
$Base = ${q(plan.base ?? '')}
$StoreDir = ${q(plan.storeDir ?? '')}

function Write-Banner([string] $Message) {
  Write-Host ('==> ' + $Message)
  # Appended by hand: in log mode nothing is attached to the window, and the log
  # still has to read as a complete story.
  Add-Content -LiteralPath $Log -Value ('==> ' + $Message) -ErrorAction Continue
}

# The one place a native command is started. The preference is lowered for the
# duration of that call only: a tool writing progress to stderr must not be read
# as a failure. The real verdict is the process exit code checked afterwards.
function Invoke-Step {
  param(
    [Parameter(Mandatory = $true)][string] $Label,
    [Parameter(Mandatory = $true)][scriptblock] $Body
  )
  Write-Banner $Label
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $Body 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_ }
    } | Tee-Object -FilePath $Log -Append
  } finally {
    $ErrorActionPreference = $previous
  }
  if ($LASTEXITCODE -ne 0) {
    throw ($Label + ' failed with exit code ' + $LASTEXITCODE)
  }
}

# A fresh clone has no node_modules yet, so the pnpm shim of the checkout that is
# already running is not guaranteed here. pnpm is used when it is on PATH, and
# corepack otherwise, which honours the version pinned in packageManager.
function Invoke-Pnpm {
  param([Parameter(ValueFromRemainingArguments = $true)][string[]] $Arguments)
  if (Get-Command pnpm -ErrorAction SilentlyContinue) {
    & pnpm @Arguments
  } else {
    & corepack pnpm @Arguments
  }
}

Write-Banner ('installing DSH ' + $Version + ' into ' + $Dir)
Write-Banner ('log: ' + $Log)
if ($Base -ne '') { Write-Banner ('reusing local core: ' + $Base) }
if ($StoreDir -ne '') { Write-Banner ('reusing pnpm store: ' + $StoreDir) }

# A target left behind by a failed fetch would make the next retry refuse
# "exists". Only a directory this run cloned itself is removed, and only while
# the clone phase has not completed checkout; a pre-existing (empty) target is
# never touched.
$TargetExisted = Test-Path -LiteralPath $Dir
$CloneTried = $false
$CheckedOut = $false

try {
  Set-Location -LiteralPath $Root
  $CloneTried = $true
  ${cloneLines}

  Set-Location -LiteralPath $Dir
  ${installLine}
  Invoke-Step '3/4 pnpm build' { Invoke-Pnpm build }

  Write-Banner '4/4 completion marker'
  # Written last on purpose: the marker exists only if every step above returned,
  # which is what makes it usable as the 'this version is complete' signal.
  Set-Content -LiteralPath $Marker -Encoding ascii -Value @(
    ('version: ' + $Version),
    ('ref: ' + $Ref),
    ('installed: ' + (Get-Date -Format o))
  )
  Write-Banner ('DSH ' + $Version + ' installed into ' + $Dir)
} catch {
  if ($CloneTried -and -not $CheckedOut -and -not $TargetExisted -and (Test-Path -LiteralPath $Dir)) {
    Write-Banner ('removing incomplete clone: ' + $Dir)
    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $failure = 'INSTALL FAILED: ' + $_.Exception.Message
  Write-Host $failure -ForegroundColor Red
  Add-Content -LiteralPath $Log -Value $failure -ErrorAction Continue
}

# pausing is only wanted when a person is looking at a window. The log fallback
# runs with no console and its stdin ignored, where Read-Host would block a
# hidden process forever.
if ($env:DSH_INSTALL_PAUSE -eq '1') {
  Write-Host ''
  [void](Read-Host 'Press Enter to close this window')
}
`
}

/**
 * The `/bin/sh` half of the generated script.
 *
 * `exec > >(tee ...) 2>&1` is bash-only, so each command tees itself. POSIX sh
 * has no `pipefail` either: the status of the left side of a pipeline is
 * invisible, so `run` carries it out through a scratch file - otherwise a failed
 * install would look like a success and the next step would run anyway.
 */
function shScript(plan) {
  const q = shQuote
  const cloneSteps = cloneCommands(plan)
  const cloneLines = cloneSteps
    .map((step, index) => {
      const line = `run ${q(step.label)} ${renderCommand(step, q)}`
      if (index === cloneSteps.length - 1) return line + '\nCHECKED_OUT=1'
      return line
    })
    .join('\n')
  const installLine = `run '2/4 pnpm install' pnpm_run ${renderArgs(installArgs(plan), q)}`
  const markerPath = join(plan.dir, MARKER_NAME)
  const refValue = plan.ref ?? 'HEAD'

  return `#!/bin/sh
# dsh-homepage - generated DSH core installer for ${plan.version}.
#
# Generated by lib/host/dsh-install.js; edit the installer, not this file.
# The environment is inherited, which is how git reaches a network proxy here.
# When another core is already installed under the same root, the clone step
# seeds from it and only fetches the new tag; without one it stays a shallow
# single-commit clone. pnpm is told to reuse the local store/cache.
set -e

ROOT=${q(plan.root)}
DIR=${q(plan.dir)}
LOG=${q(plan.logPath)}
MARKER=${q(markerPath)}
VERSION=${q(plan.version)}
REF=${q(refValue)}
REGISTRY=${q(plan.registry)}
REPO=${q(plan.repo)}
BASE=${q(plan.base ?? '')}
STORE_DIR=${q(plan.storeDir ?? '')}

TARGET_EXISTED=0
if [ -e "\$DIR" ]; then TARGET_EXISTED=1; fi
CLONE_TRIED=0
CHECKED_OUT=0

# No pipefail in POSIX sh, so the exit status of a tee'd command travels through
# this scratch file. It is ours, and cleanup removes it on the way out.
STATUS_FILE="\${TMPDIR:-/tmp}/dsh-install-\$\$.status"

say() {
  printf '%s\\n' "==> \$*"
  printf '%s\\n' "==> \$*" >> "\$LOG"
}

# Tee keeps the window readable while the log stays the complete record.
run() {
  label=\$1
  shift
  say "\$label"
  rm -f "\$STATUS_FILE"
  # set +e inside the subshell matters: the whole script runs under set -e, so
  # a failing command would otherwise abort before printf records its status,
  # leaving the previous run's 0 behind and making the failure look like a pass.
  { set +e; "\$@" 2>&1; printf '%s' "\$?" > "\$STATUS_FILE"; } | tee -a "\$LOG"
  status=\$(cat "\$STATUS_FILE" 2>/dev/null || printf '1')
  if [ "\$status" != '0' ]; then
    say "\$label failed with exit code \$status"
    exit "\$status"
  fi
}

# A fresh clone has no node_modules yet, so pnpm comes from PATH when it exists
# and from corepack (which honours the pinned packageManager) otherwise.
pnpm_run() {
  if command -v pnpm > /dev/null 2>&1; then
    pnpm "\$@"
  else
    corepack pnpm "\$@"
  fi
}

# A target left behind by a failed fetch would make the next retry refuse
# "exists". Only a directory this run cloned itself is removed, and only while
# the clone phase has not completed checkout; a pre-existing (empty) target is
# never touched.
cleanup() {
  status=\$?
  rm -f "\$STATUS_FILE"
  if [ "\$CLONE_TRIED" = '1' ] && [ "\$CHECKED_OUT" != '1' ] && [ "\$TARGET_EXISTED" != '1' ] && [ -e "\$DIR" ]; then
    say "removing incomplete clone: \$DIR"
    rm -rf "\$DIR"
  fi
  exit "\$status"
}
trap cleanup EXIT INT TERM

say "installing DSH \$VERSION into \$DIR"
say "log: \$LOG"
if [ -n "\$BASE" ]; then say "reusing local core: \$BASE"; fi
if [ -n "\$STORE_DIR" ]; then say "reusing pnpm store: \$STORE_DIR"; fi

cd "\$ROOT"
CLONE_TRIED=1
${cloneLines}

cd "\$DIR"
${installLine}
run '3/4 pnpm build' pnpm_run build

say '4/4 completion marker'
# Written last on purpose: the marker exists only if every step above returned,
# which is what makes it usable as the 'this version is complete' signal.
{
  printf 'version: %s\\n' "\$VERSION"
  printf 'ref: %s\\n' "\$REF"
  printf 'installed: %s\\n' "\$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "\$MARKER"
say "DSH \$VERSION installed into \$DIR"
`
}

/**
 * Render the script for a plan.
 *
 * @param plan - a plan from `planInstall()`.
 * @param options - `{ platform }` overrides the dialect; it otherwise follows the
 *   plan, which is what a test or a preview button passes.
 * @returns the script text, or '' when the plan is not renderable.
 */
export function buildShellScript(plan, options = {}) {
  if (!plan || typeof plan !== 'object') return ''
  if (!plan.root || !plan.dir || !plan.repo || !plan.registry || !plan.logPath) return ''
  const platform = options.platform ?? plan.platform ?? process.platform
  return platform === 'win32' ? powerShellScript(plan) : shScript(plan)
}

/**
 * Read the two manifest fields that identify a core: whether it is a DSH core
 * at all, and which release version it was built from. A manifest whose content
 * is missing, malformed or unreadable is "unknown", not a reason to discard a
 * directory; an explicit non-DSH name is. (A missing `package.json` file is
 * filtered out before this is called: that is the `.git`-only failed-clone
 * shape.)
 */
function coreManifest(dir, context) {
  let raw
  try {
    raw = context.readFileSync(join(dir, 'package.json'), 'utf8')
  } catch {
    return { version: null, dsh: null }
  }
  let manifest
  try {
    manifest = JSON.parse(typeof raw === 'string' ? raw : String(raw))
  } catch {
    return { version: null, dsh: null }
  }
  if (!manifest || typeof manifest !== 'object') return { version: null, dsh: null }
  const name = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  const versionText = typeof manifest.version === 'string' ? manifest.version.trim() : ''
  const isDsh = name === '@deepseek-ai/dsh-root'
    || name === '@deepseek-ai/dsh'
    || name === 'deepseek-harness'
  return { version: parseSemver(versionText), dsh: name === '' ? null : isDsh }
}

/**
 * Order candidate cores so the one closest to the requested release is used as
 * the git object base.
 *
 * `.git` mtime is not a version signal: `git status` and other ordinary probes
 * bump it, and an old full-history clone can become "newest" after one such
 * command. The manifest version is. For an update, the highest installed
 * version at or below the target shares the most history; if the target is
 * older than everything installed, the lowest newer version is the nearest.
 * Ties, missing metadata and mtime fall back predictably.
 */
function compareCoreCandidates(a, b, target) {
  if (a.running !== b.running) return a.running ? -1 : 1
  if (a.version && b.version) {
    if (target) {
      const aRelative = compareSemver(a.version, target)
      const bRelative = compareSemver(b.version, target)
      const aBelow = aRelative <= 0
      const bBelow = bRelative <= 0
      if (aBelow !== bBelow) return aBelow ? -1 : 1
      // Below the target: higher is closer. Above it: lower is closer.
      const order = aBelow
        ? compareSemver(b.version, a.version)
        : compareSemver(a.version, b.version)
      if (order !== 0) return order
    } else {
      const order = compareSemver(b.version, a.version)
      if (order !== 0) return order
    }
  } else if (a.version && !b.version) {
    return -1
  } else if (!a.version && b.version) {
    return 1
  }
  if (a.mtime !== b.mtime) return b.mtime - a.mtime
  return a.name.localeCompare(b.name)
}

/**
 * Existing cores under the install root that could seed a clone.
 *
 * A core qualifies by having both a `.git` directory and a `package.json`: that
 * excludes a failed clone that only left a `.git` skeleton behind (the state a
 * timed-out `git clone` can leave), while still accepting a core the user
 * cloned by hand. A manifest that names a package other than the DSH core is
 * rejected; a missing manifest name is left unknown so an unusual/old checkout
 * is not silently discarded. The running core is preferred when it is one of
 * them; the rest are ordered by manifest version proximity to the target, then
 * `.git` mtime and name as tie-breaks.
 *
 * Pure and synchronous: only injected filesystem probes are used.
 *
 * @param root - the install root.
 * @param targetDir - the directory being installed; never its own base.
 * @param context - resolved injectable dependencies.
 * @param runningCore - the running core's directory, or `''`.
 * @param targetVersion - the sanitized version being installed.
 * @returns absolute core directories in preference order.
 */
function usableCoreDirs(root, targetDir, context, runningCore, targetVersion) {
  let names
  try {
    names = context.readdirSync(root)
  } catch {
    return []
  }
  if (!Array.isArray(names)) return []
  const target = resolve(targetDir)
  const targetSemver = parseSemver(targetVersion)
  const running = typeof runningCore === 'string' && runningCore !== '' ? resolve(runningCore) : ''
  const cores = []
  for (const name of names) {
    if (typeof name !== 'string' || name === '' || name.startsWith('.')) continue
    if (SKIPPED_DIRS.has(name)) continue
    const dir = resolve(join(root, name))
    if (dir === target) continue
    if (!context.exists(join(dir, '.git')) || !context.exists(join(dir, 'package.json'))) continue
    const manifest = coreManifest(dir, context)
    // A repository that explicitly names itself something else is not a DSH
    // core, however it ended up under this root. A running core is trusted by
    // virtue of running.
    const isRunning = running !== '' && dir === running
    if (manifest.dsh === false && !isRunning) continue
    let mtime = 0
    try {
      const info = context.statSync(join(dir, '.git'))
      if (Number.isFinite(info?.mtimeMs)) mtime = info.mtimeMs
    } catch {
      // The core is still usable; only its position in the order is unknown.
    }
    cores.push({ dir, name, mtime, running: isRunning, version: manifest.version })
  }
  cores.sort((a, b) => compareCoreCandidates(a, b, targetSemver))
  return cores.map((core) => core.dir)
}

/**
 * Turn a recorded pnpm store directory into the version-agnostic base to pass to
 * `--store-dir`.
 *
 * pnpm records the versioned path it used (`.../store/v11`); `--store-dir`
 * takes the parent and appends its own format version. Passing the parent keeps
 * the option safe across a pnpm upgrade: a different major selects a different
 * version subdirectory instead of reading an incompatible store.
 */
function pnpmStoreBase(recorded, context) {
  if (typeof recorded !== 'string' || recorded === '' || recorded.includes('\0')) return null
  const normalized = recorded.replace(/[\\/]+$/, '')
  if (normalized === '' || !isAbsolute(normalized) || !context.exists(normalized)) return null
  const base = STORE_VERSION_RE.test(normalized) ? dirname(normalized) : normalized
  if (base === '' || base.includes('\0') || !isAbsolute(base) || !context.exists(base)) return null
  return base
}

/**
 * Read the pnpm store base an existing core recorded in its `node_modules`.
 * A core that has not installed dependencies has no such file and simply yields
 * null; that is not an error.
 */
function storeBaseOfCore(dir, context) {
  const modulesPath = join(dir, 'node_modules', '.modules.yaml')
  if (!context.exists(modulesPath)) return null
  let text
  try {
    const raw = context.readFileSync(modulesPath, 'utf8')
    text = typeof raw === 'string' ? raw : String(raw)
  } catch {
    return null
  }
  const match = STORE_DIR_RE.exec(text)
  if (!match) return null
  let recorded
  try {
    // The field is a JSON string, so this unescapes Windows backslashes exactly.
    recorded = JSON.parse('"' + match[1] + '"')
  } catch {
    return null
  }
  return pnpmStoreBase(recorded, context)
}

/**
 * Decide what local resources this install may reuse.
 *
 * `base` is only chosen for a release tag; HEAD and branch installs keep the
 * plain shallow clone, since there is no tag to advertise as a negotiation tip.
 * `storeDir` is independent of that: any existing core with a usable pnpm store
 * can supply it, including on a HEAD install.
 *
 * @param root - the install root.
 * @param targetDir - the target directory, excluded as a base.
 * @param options - the plan options, including `runningCore`.
 * @param context - resolved injectable dependencies.
 * @param wantBase - whether this ref is a release tag.
 * @param targetVersion - the sanitized version being installed.
 * @returns `{ base, storeDir }`, each a string or null.
 */
function planReuse(root, targetDir, options, context, wantBase, targetVersion) {
  const running = options.runningCore === undefined ? defaultRunningCore(options) : options.runningCore
  const cores = usableCoreDirs(root, targetDir, context, running, targetVersion)
  let storeDir = null
  for (const dir of cores) {
    storeDir = storeBaseOfCore(dir, context)
    if (storeDir !== null) break
  }
  return { base: wantBase && cores.length > 0 ? cores[0] : null, storeDir }
}

/**
 * Every command this install would run, plus the script that runs them.
 *
 * Pure and synchronous: no spawn, no write, no wait. `ok: false` with a `reason`
 * is the only failure mode; the whole plan shape is stable so a card can render
 * a refusal and a preview from the same object.
 *
 * @param options - `{ root, version, ref, platform, env, runningCore, ... }` plus
 *   every injectable dependency documented on the module. `runningCore` and the
 *   root scan decide which local core, if any, seeds the clone; `statSync` and
 *   `readFileSync` are the optional synchronous probes those use.
 * @returns the plan.
 */
export function planInstall(options = {}) {
  const context = resolveContext(options)
  const rawRoot = typeof options.root === 'string' ? options.root : ''
  const root = rawRoot.trim() === '' ? null : resolve(rawRoot)
  const version = sanitizeVersion(options.version)
  const extension = context.platform === 'win32' ? POWERSHELL_EXT : SH_EXT

  // A release is installed by its tag; `ref: null` means "track HEAD", so an
  // explicit null is honoured instead of being treated as "derive the tag".
  const ref = options.ref === undefined
    ? (version ? TAG_PREFIX + version : null)
    : (options.ref === null || options.ref === '' ? null : String(options.ref))

  const rootIssue = rootProblem(options.root)
  if (rootIssue) return refusedPlan(context, rootIssue, { version })
  if (version === null) return refusedPlan(context, 'no-version', { root })

  // The ref becomes part of a command line, so it is checked against a whitelist
  // rather than escaped; a ref it cannot describe is a refusal.
  if (ref !== null && (!REF_RE.test(ref) || ref.startsWith('-') || ref.endsWith('/') || cloneBranchName(ref) === '')) {
    return refusedPlan(context, 'no-version', { root, version })
  }

  const dir = join(root, DIR_PREFIX + version)
  const scriptPath = join(root, `install-${version}${extension}`)
  const logPath = join(root, `install-${version}.log`)
  const markerPath = join(dir, MARKER_NAME)

  // An existing non-empty target is left alone. The generated script may remove
  // a target it created itself when the clone phase fails before checkout, so a
  // failed fetch can be retried; it never touches a pre-existing directory.
  if (context.exists(dir) && !directoryIsEmpty(dir, context.readdirSync)) {
    return refusedPlan(context, 'exists', { root, dir, version, ref, scriptPath, logPath })
  }
  if (inFlight.has(dir)) {
    return refusedPlan(context, 'busy', { root, dir, version, ref, scriptPath, logPath })
  }
  // git is required; neither pnpm nor corepack is enough on its own, but a fresh
  // clone legitimately has no pnpm, so either one satisfies the plan.
  if (!commandExists('git', context.env, context.platform, context.exists)) {
    return refusedPlan(context, 'no-git', { root, dir, version, ref, scriptPath, logPath })
  }
  if (!commandExists('pnpm', context.env, context.platform, context.exists)
    && !commandExists('corepack', context.env, context.platform, context.exists)) {
    return refusedPlan(context, 'no-pnpm', { root, dir, version, ref, scriptPath, logPath })
  }

  // Local reuse is decided only after every refusal above: planning a refusal
  // must stay as cheap as it was and must not read a sibling's metadata.
  const reuse = planReuse(root, dir, options, context, releaseTagRef(ref) !== null, version)
  const branch = cloneBranchName(ref)
  const plan = {
    ok: true,
    reason: null,
    root,
    dir,
    repo: context.repo,
    ref,
    version,
    // Kept for callers that only want the tag argument spelling. The generated
    // script uses `steps[0].commands`, which may be the local-base sequence.
    branchArg: branch ? `--branch '${branch}' ` : '',
    base: reuse.base,
    storeDir: reuse.storeDir,
    steps: [],
    script: '',
    scriptPath,
    logPath,
    command: null,
    args: [],
    mode: 'log',
    proxy: context.proxy,
    registry: context.registry,
    platform: context.platform,
    generatedAt: context.now(),
  }
  plan.steps = buildSteps(plan, markerPath)
  plan.script = buildShellScript(plan, { platform: context.platform })
  Object.assign(plan, planLauncher(plan, context))
  return plan
}

/**
 * Which program opens the window, in the documented order of preference.
 *
 * Never `shell: true` with an interpolated path: the arguments are passed as an
 * array all the way to `spawn`, so a root containing spaces or quotes is one
 * argument, not a command line to re-parse.
 */
function planLauncher(plan, context) {
  const { env, platform, exists } = context
  const scriptPath = plan.scriptPath
  const powershell = ['powershell.exe', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath]
  if (platform === 'win32') {
    if (commandExists('wt.exe', env, platform, exists)) {
      return { command: 'wt.exe', args: powershell, mode: 'window' }
    }
    if (commandExists('cmd.exe', env, platform, exists)) {
      // `start` hands the command to a new console and returns immediately, so
      // the detached child is what actually survives this process.
      return {
        command: 'cmd.exe',
        args: ['/c', 'start', '', ...powershell],
        mode: 'window',
      }
    }
    // No terminal at all: run it headless and let the log be the deliverable.
    // `-NoExit` is dropped here - with no window it would only leave a hidden
    // process alive after the install finished.
    return {
      command: 'powershell.exe',
      args: ['-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      mode: 'log',
    }
  }
  for (const [bin, flag] of POSIX_TERMINALS) {
    if (commandExists(bin, env, platform, exists)) {
      return { command: bin, args: [flag, 'sh', scriptPath], mode: 'window' }
    }
  }
  return { command: 'sh', args: [scriptPath], mode: 'log' }
}

/**
 * A commit's whole identity from ONE `git log` call: full sha, committer date
 * (ISO-8601) and the ref decorations. The fields are separated with `%x1f` (US)
 * because that byte cannot appear in a sha, an ISO date or a ref name, so the
 * output is never split on a delimiter a tag or a path could forge.
 */
const GIT_STATE_FORMAT = '--format=%H%x1f%cI%x1f%D'

/**
 * The default command runner: one short-lived child, its output collected, and a
 * hard timeout, because the listing asks for this on every render and a git that
 * hangs on an odd filesystem must not hold the whole listing open.
 *
 * It always RESOLVES - `ok: false` covers a missing binary, a bad repository, a
 * timeout and a child that never reported anything - since every answer here is
 * advisory and the caller's job is to keep listing.
 */
function makeRunCommand(spawnFn) {
  return function runCommand(command, args, options = {}) {
    const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS
    return new Promise((settle) => {
      let child
      try {
        child = spawnFn(command, args, {
          env: options.env,
          cwd: options.cwd,
          windowsHide: true,
          // Pipes, not 'ignore': these probes exist to read the answer.
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        settle({ ok: false, stdout: '', stderr: String(error?.message ?? error), code: null })
        return
      }
      let stdout = ''
      let stderr = ''
      let done = false
      let timer = null
      const finish = (result) => {
        if (done) return
        done = true
        if (timer !== null) clearTimeout(timer)
        settle(result)
      }
      // An injected spawn stand-in may not be a real ChildProcess; without this
      // the promise would never settle and the listing would hang forever.
      if (!child || typeof child.on !== 'function') {
        finish({ ok: false, stdout: '', stderr: 'spawn returned no child process', code: null })
        return
      }
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Already gone; the result is the same either way.
        }
        finish({ ok: false, stdout, stderr, code: null })
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        child.stdout?.on?.('data', (chunk) => {
          stdout += chunk
        })
        child.stderr?.on?.('data', (chunk) => {
          stderr += chunk
        })
        child.on('error', (error) => {
          finish({ ok: false, stdout, stderr: `${stderr}${error?.message ?? error}`, code: null })
        })
        child.on('close', (code) => finish({ ok: code === 0, stdout, stderr, code: code ?? null }))
      } catch (error) {
        finish({ ok: false, stdout, stderr: String(error?.message ?? error), code: null })
      }
    })
  }
}

/**
 * Read one directory's git state, or null when it is not a repository (or git is
 * not installed). The two cases must stay distinguishable, because "not a core"
 * and "a core we could not read" are answered differently by the caller.
 */
async function readGitState(dir, context) {
  const result = await context.runCommand('git', ['-C', dir, 'log', '-1', GIT_STATE_FORMAT], {
    timeoutMs: GIT_TIMEOUT_MS,
    env: context.env,
  })
  if (!result || result.ok !== true) return null
  const parsed = parseGitState(result.stdout)
  if (parsed.sha === null) return null
  // `grafted` in the decorations is the shallow boundary, but a `.git/shallow`
  // file says the same thing and costs no spawn - so a shallow clone is still
  // recognised when the decoration is absent.
  const shallowFile = await context.exists(join(dir, '.git', 'shallow'))
  return { ...parsed, shallow: parsed.shallow || Boolean(shallowFile) }
}

/** Full sha, committer date, branch, tags and the grafted flag out of one log line. */
function parseGitState(stdout) {
  const parts = String(stdout).replace(/\r?\n+$/, '').split('\x1f')
  const sha = (parts[0] ?? '').trim() || null
  const commitDate = (parts[1] ?? '').trim() || null
  const decorations = (parts[2] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  const tags = decorations
    .filter((part) => part.startsWith('tag: '))
    .map((part) => part.slice('tag: '.length).trim())
  const head = decorations.find((part) => part.startsWith('HEAD -> '))
  return {
    sha,
    short: sha === null ? null : sha.slice(0, 7),
    commitDate,
    // A detached HEAD is decorated with a bare `HEAD` and has no branch at all.
    branch: head ? head.slice('HEAD -> '.length).trim() : null,
    tags,
    // The release tag when there is one: a checkout can carry several tags at
    // HEAD, and the card wants the version rather than the first name.
    tag: tags.find((name) => name.startsWith(TAG_PREFIX)) ?? tags[0] ?? null,
    shallow: decorations.includes('grafted'),
  }
}

/** The origin URL of a repository, or null when it has no origin. */
async function readRemote(dir, context) {
  const result = await context.runCommand('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
    timeoutMs: GIT_TIMEOUT_MS,
    env: context.env,
  })
  if (!result || result.ok !== true) return null
  const url = String(result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  return url ?? null
}

/**
 * Decide whether one directory is a DSH core and describe it.
 *
 * Order matters for cost and for honesty: git is asked once for the state, then
 * once more for the remote, and the remote probe only runs after git answered -
 * a directory that is not a repository at all costs one failing spawn, never
 * two. Identity then comes from the remote when there is one and from the
 * directory name otherwise, because a core cloned by hand is named
 * `deepseekharness021a3` and one this installer made is `DeepSeekHarness-<v>`.
 *
 * A checkout whose remote is gone, and an install that has not cloned yet, are
 * both still reported - with `sha: null` - so the listing can never be empty
 * while something is visibly sitting in the directory.
 */
async function describeCore(name, dir, context) {
  const git = await readGitState(dir, context)
  const remote = git === null ? null : await readRemote(dir, context)
  const nameSaysCore = name.toLowerCase().startsWith(CORE_NAME_HINT)
  const remoteSaysCore = remote !== null && remote.toLowerCase().includes(CORE_REMOTE_HINT)
  if (!remoteSaysCore && !nameSaysCore) return null

  const markerPath = join(dir, MARKER_NAME)
  const complete = Boolean(await context.exists(markerPath))
  let updatedAt = null
  if (complete) {
    try {
      const marker = await context.stat(markerPath)
      updatedAt = Number.isFinite(marker?.mtimeMs) ? marker.mtimeMs : null
    } catch {
      updatedAt = null
    }
  }
  const tagVersion = git?.tag?.startsWith(TAG_PREFIX)
    ? sanitizeVersion(git.tag.slice(TAG_PREFIX.length))
    : null
  return {
    // The release tag is the only spelling that is definitely the version; a
    // directory this installer created carries it in its name, a hand-made
    // checkout does not.
    version: tagVersion ?? (name.startsWith(DIR_PREFIX) ? name.slice(DIR_PREFIX.length) : null),
    dir,
    name,
    exists: true,
    hasSource: Boolean(await context.exists(join(dir, 'package.json'))),
    hasDeps: Boolean(await context.exists(join(dir, 'node_modules'))),
    // Two independent proofs of a finished build: the completion marker (this
    // installer writes it only after `pnpm build` returned) and the build record
    // `pnpm build` leaves in any checkout, hand-made or not. The marker alone
    // cannot answer for a core the user cloned himself, which is why the second
    // signal is read at all.
    hasBuild: complete || Boolean(await context.exists(join(dir, BUILD_RECORD))),
    complete,
    updatedAt,
    sha: git?.sha ?? null,
    short: git?.short ?? null,
    commitDate: git?.commitDate ?? null,
    branch: git?.branch ?? null,
    tag: git?.tag ?? null,
    tags: git?.tags ?? [],
    remote,
    shallow: Boolean(git?.shallow),
    isCore: true,
  }
}

/** One comparable instant: commit date, else the marker's mtime, else none. */
function entryStamp(entry) {
  const commit = entry.commitDate === null ? Number.NaN : Date.parse(entry.commitDate)
  if (Number.isFinite(commit)) return commit
  return Number.isFinite(entry.updatedAt) ? entry.updatedAt : null
}

/** Newest commit first; an entry without git falls back to its marker, then last. */
function compareCores(a, b) {
  const left = entryStamp(a)
  const right = entryStamp(b)
  if (left !== null && right !== null && left !== right) return right - left
  if (left !== null && right === null) return -1
  if (right !== null && left === null) return 1
  return a.name.localeCompare(b.name)
}

/** Scan one root, one level deep. Never throws: an unreadable root is `null`. */
async function scanCores(root, context) {
  let names
  try {
    names = await context.readdir(root)
  } catch {
    // `null`, not `[]`: the caller must not remember a root it could not read as
    // an empty one, or a directory that appears a second later stays invisible.
    return null
  }
  const entries = []
  for (const name of names) {
    // Dot-directories, and the two entries that are never a core of their own.
    if (typeof name !== 'string' || name === '' || name.startsWith('.')) continue
    if (SKIPPED_DIRS.has(name)) continue
    const dir = join(root, name)
    let info
    try {
      info = await context.stat(dir)
    } catch {
      // Vanished or unreadable: there is nothing to describe.
      continue
    }
    if (typeof info?.isDirectory === 'function' && !info.isDirectory()) continue
    const entry = await describeCore(name, dir, context)
    if (entry !== null) entries.push(entry)
  }
  return entries.sort(compareCores)
}

/**
 * Which cores are already sitting under a root.
 *
 * Read-only and forgiving: a missing or unreadable root is an empty list, not an
 * error, because the common case is a root the user has not used yet.
 *
 * A core is identified by its git state and by its directory name, never by the
 * `DeepSeekHarness-` prefix alone: a core cloned by hand may be named
 * `deepseekharness021a3`-style, and matching only the installer's own prefix is
 * exactly what made this listing claim a directory holding cores was empty.
 *
 * The scan is memoised per root for `ttlMs`, so a re-render does not shell out to
 * git again; `resetInstallCache()` drops it.
 *
 * @param root - the directory that holds the cores.
 * @param options - injectable `readdir`/`stat`/`exists`/`runCommand`, plus `ttlMs`.
 * @returns one entry per core, newest commit first.
 */
export async function listInstalled(root, options = {}) {
  const context = resolveContext(options)
  if (typeof root !== 'string' || root.trim() === '') return []
  const key = resolve(root)
  const cached = scanCache.get(key)
  if (cached && context.now() - cached.at < context.scanTtlMs) {
    // Copies: a caller that edits a row must not edit what the next render reads.
    return cached.entries.map((entry) => ({ ...entry }))
  }
  const entries = await scanCores(root, context)
  // A root that could not be read is empty for this call but is NOT memoised: a
  // root the user is about to create must not be held empty for the whole window.
  if (entries === null) return []
  scanCache.set(key, { at: context.now(), entries })
  return entries.map((entry) => ({ ...entry }))
}

/**
 * The text written to disk for a plan's script.
 *
 * @param plan - the install plan.
 * @returns the script text, carrying the BOM the win32 branch needs.
 */
function scriptFileText(plan) {
  return plan.platform === 'win32' ? UTF8_BOM + plan.script : plan.script
}

/**
 * Write the script and open the detached window that runs it.
 *
 * @param options - the same options `planInstall()` takes, plus injectable
 *   `writeFile`/`mkdir`/`spawn`.
 * @returns `{ started, reason, dir, scriptPath, logPath, mode, command, args, pid }`.
 *   `reason` is the plan's refusal code, `'busy'` for a run already in flight, or
 *   `'write-failed'`/`'spawn-failed'` when the disk or the launcher said no.
 */
export async function startInstall(options = {}) {
  const context = resolveContext(options)
  const plan = planInstall(options)
  const shell = {
    started: false,
    reason: plan.reason,
    dir: plan.dir,
    scriptPath: plan.scriptPath,
    logPath: plan.logPath,
    mode: plan.mode,
    command: plan.command,
    args: plan.args,
    pid: null,
  }
  if (!plan.ok) return shell

  try {
    // The root itself may not exist yet: it is the user's chosen container for
    // the versions, and creating it is part of installing the first one.
    await context.mkdir(dirname(plan.scriptPath))
    await context.writeFile(plan.scriptPath, scriptFileText(plan), 'utf8')
  } catch {
    return { ...shell, reason: 'write-failed' }
  }

  // Marked before the spawn and only for a directory that passed the plan, so a
  // second click during the run cannot start a second window.
  inFlight.add(plan.dir)
  // The membership scan of this root is now out of date by definition.
  scanCache.delete(resolve(plan.root))

  const childEnv = { ...context.env }
  // The environment is what carries the proxy to git, so only a missing proxy is
  // supplied - never an override of what the parent already decided.
  if (context.proxy && !childEnv.HTTPS_PROXY && !childEnv.https_proxy) {
    childEnv.HTTPS_PROXY = context.proxy
    childEnv.HTTP_PROXY = context.proxy
  }
  // The generated script pauses only for a window launch; a headless run has no
  // console to pause at.
  if (plan.mode === 'window') childEnv.DSH_INSTALL_PAUSE = '1'

  let child
  try {
    child = context.spawn(plan.command, plan.args, {
      // Detached + ignored stdio is what lets the install outlive this process
      // and keeps it from holding DSH's own pipes open.
      detached: true,
      stdio: 'ignore',
      // A window must not be hidden; the headless fallback must be.
      windowsHide: plan.mode === 'log',
      env: childEnv,
    })
  } catch {
    inFlight.delete(plan.dir)
    return { ...shell, reason: 'spawn-failed' }
  }

  // Best effort: a duplicate click is refused until the run is known to be over.
  if (child && typeof child.once === 'function') {
    child.once('exit', () => inFlight.delete(plan.dir))
    child.once('error', () => inFlight.delete(plan.dir))
  }
  shell.started = true
  shell.reason = null
  shell.pid = child && Number.isFinite(child.pid) ? child.pid : null
  return shell
}

/**
 * Drop the process-local state: which directories had a run in flight, and the
 * memoised membership scans. Both exist to make one process's repeated calls
 * cheap, so tests call this to become independent of each other.
 */
export function resetInstallCache() {
  inFlight.clear()
  scanCache.clear()
}
