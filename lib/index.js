/**
 * Host half of the DSH plugin manager.
 *
 * Owns three concerns and nothing else:
 *  - an inventory of the plugins mounted in the active profile, each annotated
 *    with the description, version and origin (built-in / marketplace / local)
 *    that the plain "插件列表" page omits;
 *  - an uninstall path for the plugins the user installed themselves
 *    (`pnpm remove` + drop the `dsh.profile.bundles` entry), refusing to touch
 *    the built-in bundles that ship with the harness;
 *  - a composition-verified restart, because both actions only take effect on
 *    the next boot.
 *
 * Every route lives behind a per-process bearer token injected into index.html,
 * matching the pattern the shipped out-of-tree plugins use: the web server has
 * no auth of its own, so an unauthenticated route here would let any page on the
 * machine drive uninstalls.
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-plugin-manager'
export const inject = ['webServer']

/** `pnpm remove` on a cold store is slow; give it room but never unbounded. */
const UNINSTALL_TIMEOUT_MS = 300000
/** Reject absurd request bodies before parsing. */
const BODY_LIMIT = 64 * 1024
/** `pnpm remove` output tail kept for error messages. */
const OUTPUT_TAIL = 600

/** Package name grammar, npm's own restriction narrowed to what we manage. */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

const processToken = randomBytes(32).toString('base64url')
const instanceId = randomBytes(12).toString('base64url')

/**
 * Resolve the DSH home the same way the harness does.
 * @returns the absolute home directory.
 */
export function resolveHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return join(homedir(), '.dsh')
}

/**
 * Locate the profile an uninstall should act on.
 *
 * Prefers explicit config, then the profile whose `dsh.profile.bundles` already
 * lists this package (the profile that actually mounted us), then the shipped
 * `web` profile.
 * @param configured - the `profileDir` config value, possibly empty.
 * @returns the absolute profile directory.
 */
export function resolveProfileDir(configured) {
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  const profiles = join(resolveHome(), 'profiles')
  let entries = []
  try {
    entries = readdirSync(profiles, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    entries = []
  }
  for (const entry of entries) {
    const manifestPath = join(profiles, entry, 'package.json')
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const bundles = manifest?.dsh?.profile?.bundles
      if (Array.isArray(bundles) && bundles.includes(name)) return join(profiles, entry)
    } catch {
      continue
    }
  }
  return join(profiles, 'web')
}

/**
 * Read the active profile manifest: its bundles and its dependency map.
 * @param profileDir - absolute profile directory.
 * @returns `{ bundles, dependencies, manifest }`.
 */
export function readProfileManifest(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles)
      ? manifest.dsh.profile.bundles.map(String)
      : []
    const dependencies = (manifest?.dependencies !== null && typeof manifest?.dependencies === 'object')
      ? manifest.dependencies
      : {}
    return { bundles, dependencies, manifest }
  } catch {
    return { bundles: [], dependencies: {}, manifest: undefined }
  }
}

/**
 * Read the description, version and links of one installed package.
 *
 * A `link:` dependency resolves through the profile's node_modules symlink to
 * the developer's own checkout, so its package.json is exactly what the author
 * wrote — including the `description` the plain inventory never shows.
 * @param profileDir - absolute profile directory.
 * @param packageName - the installed package name.
 * @returns the package info, or undefined when unreadable.
 */
export function readPackageInfo(profileDir, packageName) {
  if (!PACKAGE_NAME.test(packageName)) return undefined
  // pnpm hoists some packages (the built-in bundles, shared dependencies) out of
  // the profile's own node_modules and into the sibling `profiles/node_modules`,
  // so read from both roots before giving up.
  const candidates = [
    join(profileDir, 'node_modules', packageName, 'package.json'),
    join(join(profileDir, '..'), 'node_modules', packageName, 'package.json'),
  ]
  let pkg
  for (const candidate of candidates) {
    try {
      pkg = JSON.parse(readFileSync(candidate, 'utf8'))
      break
    } catch {
      continue
    }
  }
  if (pkg === undefined) return undefined
  try {
    const repository = typeof pkg.repository === 'string'
      ? pkg.repository
      : (pkg.repository !== null && typeof pkg.repository === 'object' && typeof pkg.repository.url === 'string'
        ? pkg.repository.url
        : '')
    return {
      name: typeof pkg.name === 'string' && pkg.name.length > 0 ? pkg.name : packageName,
      version: typeof pkg.version === 'string' ? pkg.version : '',
      description: typeof pkg.description === 'string' ? pkg.description.trim() : '',
      homepage: typeof pkg.homepage === 'string' ? pkg.homepage : '',
      repository: cleanRepositoryUrl(repository),
    }
  } catch {
    return undefined
  }
}

/**
 * Normalize a repository field into a browsable HTTPS URL when possible.
 * @param value - the raw `repository` value.
 * @returns a URL, or an empty string when it cannot be normalized.
 */
export function cleanRepositoryUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return ''
  let url = value.trim()
  // `git+https://github.com/o/r.git` and `git://github.com/o/r.git` -> https.
  url = url.replace(/^git\+/, '').replace(/^git:\/\//, 'https://')
  // Bare `github:o/r` or `o/r` -> https.
  if (url.startsWith('github:')) url = `https://github.com/${url.slice('github:'.length)}`
  else if (/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]*$/.test(url)) url = `https://github.com/${url}`
  url = url.replace(/\.git$/, '')
  return /^https?:\/\//.test(url) ? url : ''
}

/**
 * Decide which origin a dependency spec came from.
 * @param spec - the dependency spec.
 * @returns 'local' for a link, 'market' for a downloaded package.
 */
export function originOfSpec(spec) {
  return typeof spec === 'string' && spec.startsWith('link:') ? 'local' : 'market'
}

/**
 * Assemble the self-installed plugin inventory.
 *
 * Only bundles that are also a dependency of the profile are listed: those are
 * the plugins the user actually installed (a `link:` local checkout, or a
 * marketplace download). Built-in bundles shipped with the harness are skipped
 * — they are part of DSH itself, not something the user manages from here.
 * @param profileDir - absolute profile directory.
 * @returns the inventory items, in bundles order.
 */
export function listInstalledPlugins(profileDir) {
  const { bundles, dependencies } = readProfileManifest(profileDir)
  const items = []
  for (const packageName of bundles) {
    const spec = dependencies[packageName]
    if (spec === undefined) continue
    const source = originOfSpec(spec)
    const info = readPackageInfo(profileDir, packageName)
    items.push({
      packageName,
      name: info?.name ?? packageName,
      version: info?.version ?? '',
      description: info?.description ?? '',
      homepage: info?.homepage ?? '',
      repository: info?.repository ?? '',
      source,
      uninstallable: source === 'local' || source === 'market',
    })
  }
  return items
}

/**
 * Uninstall one self-installed plugin from the active profile.
 *
 * The inverse of install: `pnpm remove <packageName>` then drop the entry from
 * `dsh.profile.bundles`. Built-in bundles are refused — they are part of the
 * harness, not something the user installed. Both steps are idempotent and take
 * effect on the next boot.
 * @param profileDir - absolute profile directory.
 * @param packageName - the package's own npm name.
 * @returns the uninstall outcome.
 */
export async function uninstallPlugin(profileDir, packageName) {
  if (!PACKAGE_NAME.test(packageName)) return { ok: false, message: `包名不合法：${packageName}` }

  const manifestPath = join(profileDir, 'package.json')
  let manifest
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, message: `读取 ${manifestPath} 失败：${String(error?.message ?? error)}` }
  }

  const dependencies = (manifest?.dependencies !== null && typeof manifest?.dependencies === 'object')
    ? manifest.dependencies
    : {}
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles)
    ? manifest.dsh.profile.bundles.map(String)
    : []

  // A bundle with no dependency entry is built-in; removing it would unplug a
  // part of the harness itself, so refuse it before touching anything.
  if (dependencies[packageName] === undefined) {
    return { ok: false, message: `${packageName} 是内置插件，随 DSH 本体提供，无法从页面卸载。` }
  }

  const removed = await runCommand('pnpm', ['remove', packageName], profileDir, UNINSTALL_TIMEOUT_MS)
  const wasListed = bundles.includes(packageName)
  const nextBundles = bundles.filter((entry) => entry !== packageName)

  // Re-read after pnpm rewrote the manifest, then apply the bundles change on
  // top so we never clobber whatever pnpm wrote for other fields.
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch (error) {
    return { ok: false, message: `依赖已移除，但读取 ${manifestPath} 失败：${String(error?.message ?? error)}` }
  }
  manifest.dsh = manifest.dsh ?? {}
  manifest.dsh.profile = manifest.dsh.profile ?? {}
  manifest.dsh.profile.bundles = nextBundles
  try {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  } catch (error) {
    return { ok: false, message: `依赖已移除，但写入 bundles 失败：${String(error?.message ?? error)}` }
  }

  if (removed.code !== 0 && !wasListed) {
    const tail = removed.output.trim().slice(-OUTPUT_TAIL)
    return { ok: false, message: `pnpm remove 失败（退出码 ${removed.code}），且 bundles 中原本也没有该条目：${tail}` }
  }

  return {
    ok: true,
    message: wasListed
      ? `${packageName} 已卸载并从 bundles 移除，重启 dsh 后生效。`
      : `${packageName} 已从依赖移除（bundles 中原本没有该条目），重启 dsh 后生效。`,
    bundles: nextBundles,
  }
}

/**
 * Run one command with argv (never a shell string) and collect its output.
 * @param command - executable name.
 * @param args - argument vector.
 * @param cwd - working directory.
 * @param timeoutMs - kill deadline.
 * @returns exit code and combined output tail.
 */
function runCommand(command, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let output = ''
    let child
    try {
      child = spawn(command, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, output: String(error?.message ?? error) })
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, timeoutMs)
    const append = (chunk) => {
      output += chunk.toString()
      if (output.length > 200000) output = output.slice(-200000)
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, output: `${output}\n${String(error?.message ?? error)}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, output })
    })
  })
}

/**
 * Dry-run the composition the next boot would build.
 *
 * The guard in front of a restart: `--dump-config` composes the exact same tree
 * and exits, so a nonzero code means "do not restart".
 * @param profileDir - absolute profile directory.
 * @returns `{ ok, message }`.
 */
async function verifyComposition(profileDir) {
  const profileName = profileDir.split('/').filter((part) => part.length > 0).pop() ?? ''
  if (profileName.length === 0) return { ok: false, message: '无法从 profile 目录推断 profile 名' }
  const probe = await runCommand(
    process.execPath,
    [process.argv[1], '--profile', profileName, '--dump-config'],
    profileDir,
    60000,
  )
  if (probe.code !== 0) {
    const tail = probe.output.trim().slice(-900)
    return { ok: false, message: `新组合无法通过校验（退出码 ${probe.code}）：${tail}` }
  }
  if (probe.output.trim().length === 0) {
    return { ok: false, message: '新组合无法通过校验：dump-config 输出为空' }
  }
  return { ok: true, message: '' }
}

async function profileRevision(profileDir) {
  const bytes = await readFile(join(profileDir, 'package.json'))
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Restart this dsh process, preserving its own argv.
 *
 * A process cannot restart itself in place, so it hands off to a detached
 * supervisor that outlives it: the supervisor waits for this pid to disappear,
 * then re-executes the identical command so the port is free before the new
 * server binds. Output goes to a log file because the supervisor has no
 * terminal to report a failed bind to.
 * @returns `{ ok, message }` describing the handoff, not the eventual boot.
 */
function scheduleRestart() {
  const argv = process.argv.slice(1)
  if (argv.length === 0) return { ok: false, message: '无法读取当前进程的启动参数' }
  const logPath = join(resolveHome(), 'plugin-manager-restart.log')
  const supervisor = [
    'const { spawn } = require("node:child_process")',
    'const { openSync } = require("node:fs")',
    `const pid = ${process.pid}`,
    `const exe = ${JSON.stringify(process.execPath)}`,
    `const argv = ${JSON.stringify(argv)}`,
    `const logPath = ${JSON.stringify(logPath)}`,
    'const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }',
    'let waited = 0',
    'const tick = () => {',
    '  if (alive() && waited < 30000) { waited += 200; setTimeout(tick, 200); return }',
    '  setTimeout(() => {',
    '    let out = "ignore"',
    '    try { out = openSync(logPath, "a") } catch {}',
    '    const child = spawn(exe, argv, { detached: true, stdio: ["ignore", out, out] })',
    '    child.unref()',
    '  }, 600)',
    '}',
    'tick()',
  ].join('\n')
  try {
    const child = spawn(process.execPath, ['-e', supervisor], {
      cwd: process.cwd(),
      env: process.env,
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
  } catch (error) {
    return { ok: false, message: `无法启动重启守护进程：${String(error?.message ?? error)}` }
  }
  setTimeout(() => { process.exit(0) }, 900)
  return { ok: true, message: `正在重启 dsh，稍后本页会自动恢复。失败时可查看 ${logPath}` }
}

/**
 * Compare a presented token against the process token without leaking timing.
 * @param request - the incoming request.
 * @returns whether the caller is authorized.
 */
function authorized(request) {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const presented = createHash('sha256').update(header.slice('Bearer '.length)).digest()
  const expected = createHash('sha256').update(processToken).digest()
  return timingSafeEqual(presented, expected)
}

/**
 * Write one JSON response.
 * @param response - the server response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable payload.
 */
function sendJson(response, status, body) {
  const content = Buffer.from(JSON.stringify(body))
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': content.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(content)
}

/**
 * Read and parse a bounded JSON request body.
 * @param request - the incoming request.
 * @returns the parsed value, or an empty object for an empty body.
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > BODY_LIMIT) throw new Error('request body too large')
    chunks.push(bytes)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Inject the per-process bearer token into index.html.
 * @param html - the index document.
 * @returns the document with the bootstrap script prepended to </head>.
 */
function injectBootstrap(html) {
  const script = `<script>window.__DSH_PLUGIN_MANAGER__=${JSON.stringify({ token: processToken })};</script>`
  if (html.includes('</head>')) return html.replace('</head>', `${script}</head>`)
  return `${script}${html}`
}

/**
 * Mount the manager routes and the index tap.
 * @param ctx - the plugin context, with `webServer` injected.
 * @param config - the row's config; `profileDir` may be empty.
 */
export function apply(ctx, config) {
  const profileDir = resolveProfileDir(config?.profileDir)
  const activeRevisionPromise = profileRevision(profileDir).catch(() => '')

  /**
   * Wrap one JSON handler with auth, method check, and error mapping.
   * @param method - required HTTP method.
   * @param handler - the business handler.
   * @returns a web route handler.
   */
  const route = (method, handler) => async (request, response) => {
    if (request.method !== method) {
      sendJson(response, 405, { error: 'method-not-allowed' })
      return
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: 'unauthorized' })
      return
    }
    try {
      const body = method === 'POST' ? await readJsonBody(request) : {}
      const result = await handler(body)
      sendJson(response, 200, result)
    } catch (error) {
      ctx.logger?.warn?.('plugin-manager request failed: %s', String(error?.message ?? error))
      sendJson(response, 500, { error: 'internal', message: String(error?.message ?? error) })
    }
  }

  ctx.effect(() => {
    const disposers = []

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/plugin-manager/list',
      handler: route('GET', async () => {
        return { items: listInstalledPlugins(profileDir), profileDir }
      }),
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/plugin-manager/uninstall',
      handler: route('POST', async (body) => {
        const packageName = typeof body.packageName === 'string' ? body.packageName.trim() : ''
        if (packageName.length === 0) {
          return { ok: false, message: '缺少包名' }
        }
        return await uninstallPlugin(profileDir, packageName)
      }),
    }))

    // Unauthenticated on purpose: it returns nothing but liveness, and the
    // restart poller must reach it while the token in the page is still the
    // old process's token.
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/plugin-manager/probe',
      handler: async (request, response) => {
        sendJson(response, 200, {
          alive: true,
          instanceId,
          activeRevision: await activeRevisionPromise,
          diskRevision: await profileRevision(profileDir).catch(() => ''),
        })
      },
    }))

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/plugin-manager/restart',
      handler: route('POST', async (body) => {
        const targetRevision = typeof body.targetRevision === 'string' ? body.targetRevision : ''
        const diskRevision = await profileRevision(profileDir).catch(() => '')
        if (targetRevision.length === 0 || targetRevision !== diskRevision) {
          return { ok: false, message: 'profile 已发生变化，请重新确认后再重启。' }
        }
        const verified = await verifyComposition(profileDir)
        if (!verified.ok) return { ok: false, message: verified.message }
        return scheduleRestart()
      }),
    }))

    disposers.push(ctx.webServer.tapIndex(injectBootstrap))

    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  }, 'pluginManager.http')
}
