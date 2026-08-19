import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  cleanRepositoryUrl,
  listInstalledPlugins,
  originOfSpec,
  uninstallPlugin,
} from '../lib/index.js'

test('originOfSpec classifies link installs as local and everything else as market', () => {
  assert.equal(originOfSpec('link:/a/b'), 'local')
  assert.equal(originOfSpec('3.20.0'), 'market')
  assert.equal(originOfSpec('github:owner/repo'), 'market')
  assert.equal(originOfSpec('^1.0.0'), 'market')
})

test('cleanRepositoryUrl normalizes git/github/bare shapes to https', () => {
  assert.equal(cleanRepositoryUrl('git+https://github.com/a/b.git'), 'https://github.com/a/b')
  assert.equal(cleanRepositoryUrl('git://github.com/a/b.git'), 'https://github.com/a/b')
  assert.equal(cleanRepositoryUrl('github:a/b'), 'https://github.com/a/b')
  assert.equal(cleanRepositoryUrl('a/b'), 'https://github.com/a/b')
  assert.equal(cleanRepositoryUrl('https://example.com/x'), 'https://example.com/x')
  assert.equal(cleanRepositoryUrl(''), '')
})

test('listInstalledPlugins classifies bundles and reads descriptions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-manager-'))
  const nodeModules = join(dir, 'node_modules')
  mkdirSync(join(nodeModules, 'my-local'), { recursive: true })
  mkdirSync(join(nodeModules, 'my-market'), { recursive: true })
  writeFileSync(join(nodeModules, 'my-local', 'package.json'), JSON.stringify({
    name: 'my-local', version: '1.0.0', description: 'Local plugin desc', repository: 'https://github.com/me/my-local',
  }))
  writeFileSync(join(nodeModules, 'my-market', 'package.json'), JSON.stringify({
    name: 'my-market', version: '2.0.0', description: 'Market plugin desc',
  }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'profile',
    dsh: { profile: { bundles: ['builtin-core', 'my-local', 'my-market'] } },
    dependencies: {
      'my-local': 'link:/src/my-local',
      'my-market': '3.0.0',
    },
  }))

  const items = listInstalledPlugins(dir)
  // Built-in bundles are skipped: only the user-installed plugins remain.
  assert.equal(items.length, 2)
  assert.deepEqual(items.map((it) => it.packageName), ['my-local', 'my-market'])

  const local = items.find((it) => it.packageName === 'my-local')
  assert.equal(local.source, 'local')
  assert.equal(local.uninstallable, true)
  assert.equal(local.description, 'Local plugin desc')
  assert.equal(local.repository, 'https://github.com/me/my-local')

  const market = items.find((it) => it.packageName === 'my-market')
  assert.equal(market.source, 'market')
  assert.equal(market.uninstallable, true)
  assert.equal(market.description, 'Market plugin desc')

  // The built-in bundle is not present in the inventory at all.
  assert.equal(items.find((it) => it.packageName === 'builtin-core'), undefined)
})

test('uninstallPlugin refuses built-in bundles before touching anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-manager-'))
  const manifest = {
    name: 'profile',
    dsh: { profile: { bundles: ['builtin-core'] } },
    dependencies: {},
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2))

  const result = await uninstallPlugin(dir, 'builtin-core')
  assert.equal(result.ok, false)
  assert.match(result.message, /内置插件/)
  // The manifest must be untouched after the refusal.
  const after = JSON.parse(JSON.stringify(manifest))
  assert.deepEqual(after, manifest)
})
