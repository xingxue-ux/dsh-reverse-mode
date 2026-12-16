#!/usr/bin/env node
/**
 * Verify that every child row of `presets/reverse.patch.yml` names a package the
 * running DSH installation can actually resolve.
 *
 * Why this exists
 * ---------------
 * A preset's child list is replaced wholesale, so it is a snapshot of the
 * shipped `standard` preset. `test/preset.test.mjs` catches drift by comparing
 * the two lists — but only against a released `standard`, and only where a DSH
 * installation is reachable. The failure it guards against is worse than
 * cosmetic: when a row names a package that no longer exists (0.3.x renamed
 * `@deepseek-ai/dsh-tool-office` to `-tool-document`), that row's module
 * resolution throws and the preset registry rejects the **whole** mount, so the
 * mode silently disappears from the GUI.
 *
 * This script answers the narrow question directly: does each named package
 * resolve from a place the launcher would resolve it from? Read-only; it never
 * imports a plugin, only resolves its entry.
 *
 * Usage:
 *   npm run check:rows            # the shipped preset
 *   npm run check:rows -- <patch.yml>
 *
 * The Desktop installation lives inside `app.asar`, which only the running
 * Electron can read, so run it the same way there:
 *   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/check-rows.mjs
 *
 * Exit codes: 0 every row resolves, 1 a required row does not, 2 the preset or
 * a YAML parser could not be read.
 *
 * @module dsh-reverse-mode/scripts/check-rows
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const patchPath = process.argv[2] === undefined ? join(root, 'presets', 'reverse.patch.yml') : resolve(process.argv[2])
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

/**
 * Resolve a specifier the way the launcher would, from `paths` outward.
 *
 * @param specifier - Module name or subpath to resolve.
 * @param paths - Directories whose `node_modules` chains are searched.
 * @returns the resolved entry, or null.
 */
function resolveWith(specifier, paths) {
  try {
    return createRequire(join(root, 'noop.js')).resolve(specifier, { paths })
  } catch {
    return null
  }
}

/** Directories that can hold the packages a preset row names. */
function searchPaths() {
  const paths = []
  const push = (directory) => {
    if (typeof directory === 'string' && directory !== '' && !paths.includes(directory)) paths.push(directory)
  }

  push(process.env.DSH_INSTALL_DIR)
  push(process.env.DSH_PROFILE_DIR)

  // Every profile directory: a `link:`-installed plugin (this one) lives there.
  const profilesHome = join(homedir(), '.dsh', 'profiles')
  if (existsSync(profilesHome)) {
    for (const entry of readdirSync(profilesHome, { withFileTypes: true })) {
      if (entry.isDirectory()) push(join(profilesHome, entry.name))
    }
    // The launcher's shared link farm points straight into the installation.
    push(profilesHome)
  }

  // The running installation, discovered through whichever anchor already works.
  const dshManifest = resolveWith('@deepseek-ai/dsh/package.json', paths)
  if (dshManifest !== null) push(dirname(dshManifest))

  return paths
}

const paths = searchPaths()

/** Load `js-yaml` from the installation: this fork ships no dependencies. */
function loadYaml() {
  const entry = resolveWith('js-yaml', paths)
  if (entry === null) return null
  try {
    return createRequire(entry)('js-yaml')
  } catch {
    return null
  }
}

let document
try {
  document = readFileSync(patchPath, 'utf8')
} catch (error) {
  process.stderr.write(`cannot read ${patchPath}: ${String(error)}\n`)
  process.exit(2)
}

const yaml = loadYaml()
if (yaml === null) {
  process.stderr.write(
    `cannot load js-yaml from any search path; run this where DSH is installed (searched: ${paths.join(', ')})\n`,
  )
  process.exit(2)
}

// `!!js` expressions (platform-conditional rows) are opaque here; only whether a
// row carries `disabled` matters, and the expression itself is irrelevant.
const schema = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => data }),
])

let insert
try {
  insert = yaml
    .load(document, { schema })
    .find((entry) => Array.isArray(entry?.insert))?.insert
} catch (error) {
  process.stderr.write(`cannot parse ${patchPath}: ${String(error)}\n`)
  process.exit(2)
}

const preset = insert?.find((entry) => Array.isArray(entry?.config?.plugins))
if (preset === undefined) {
  process.stderr.write(`${patchPath} carries no preset declaration with a plugins list\n`)
  process.exit(2)
}

const plugins = preset.config.plugins
let missing = 0
let optional = 0
const seen = new Set()

for (const plugin of plugins) {
  const id = String(plugin.id).padEnd(24)
  const name = plugin.name
  if (name === 'cordis:group') {
    process.stdout.write(`skip  ${id} cordis:group\n`)
    continue
  }
  if (seen.has(name)) {
    process.stdout.write(`dup   ${id} ${name}\n`)
    continue
  }
  seen.add(name)

  const entry = resolveWith(name, paths)
  const disabled = plugin.disabled !== undefined
  if (entry !== null) {
    process.stdout.write(`ok    ${id} ${name}\n`)
  } else if (name === manifest.name) {
    // The fork itself: this checkout is the package, its installation in the
    // profile is a separate concern (`dsh plugin list`).
    process.stdout.write(`ok    ${id} ${name} (this source package)\n`)
  } else if (disabled) {
    optional += 1
    process.stdout.write(`skip  ${id} ${name} (disabled row)\n`)
  } else {
    missing += 1
    process.stdout.write(`FAIL  ${id} ${name}\n`)
  }
}

const summary =
  `${plugins.length} rows, ${seen.size} distinct packages, ${missing} unresolved` +
  (optional === 0 ? '' : `, ${optional} disabled and unresolved`)
process.stdout.write(`\n${summary}\n`)
process.exitCode = missing === 0 ? 0 : 1
