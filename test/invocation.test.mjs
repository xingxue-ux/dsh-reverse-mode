/**
 * Verification for the REA launch resolver.
 *
 * The plugin used to weld `rea-agents` to one version and always launch it
 * through `npx`, which left a second REA beside the installed one. These tests
 * pin the replacement contract: the REA on PATH wins, `npx` is only a fallback,
 * and a version is pinned only when the config asks for one.
 *
 * Run: node test/invocation.test.mjs
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  describeInvocation,
  findExecutableOnPath,
  parseReaVersion,
  resolveReaInvocation,
} from '../lib/rea-invocation.js'

let failures = 0
/**
 * @param name - Test name.
 * @param fn - Test body.
 */
async function test(name, fn) {
  try {
    await fn()
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    failures += 1
    process.stdout.write(`FAIL ${name}\n     ${String(error?.message ?? error)}\n`)
  }
}

/**
 * Create one fake executable inside a fresh directory.
 *
 * @param root - Base temporary directory.
 * @param directory - Directory to create under `root`.
 * @param name - File name.
 * @returns the absolute path.
 */
function fakeExecutable(root, directory, name) {
  const dir = join(root, directory)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)
  return path
}

const root = mkdtempSync(join(tmpdir(), 'dsh-reverse-mode-invocation-'))
const firstBin = join(root, 'bin-a')
const secondBin = join(root, 'bin-b')
fakeExecutable(root, 'bin-a', 'rea')
fakeExecutable(root, 'bin-b', 'rea-agents')

/** A probe stand-in so no test ever spawns a real REA. */
const probe = async () => '6.9.0'

await test('auto prefers the PATH-installed REA and reports its version', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'auto', version: 'auto' },
    { env: { PATH: `${firstBin}:${secondBin}` }, platform: 'linux', probeVersion: probe },
  )
  assert.equal(rea.source, 'path')
  assert.equal(rea.command, join(firstBin, 'rea'))
  assert.deepEqual(rea.args, [], 'no npx prefix for a PATH launch')
  assert.equal(rea.version, '6.9.0')
  assert.equal(rea.versionLabel, '6.9.0')
  assert.equal(rea.cliCommand, 'rea')
  assert.deepEqual(rea.warnings, [])
  assert.equal(describeInvocation(rea, ['mcp']), `${join(firstBin, 'rea')} mcp`)
})

await test('auto falls back to npx only when no REA is installed', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'auto', version: 'auto' },
    { env: { PATH: join(root, 'empty') }, platform: 'linux', probeVersion: probe },
  )
  assert.equal(rea.source, 'npx')
  assert.equal(rea.command, 'npx')
  assert.deepEqual(rea.args, ['-y', 'rea-agents@latest'])
  assert.equal(rea.versionLabel, 'latest')
  assert.equal(rea.cliCommand, 'npx -y rea-agents@latest')
})

await test('auto honours an explicitly pinned version through npx', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'auto', version: '6.4.0' },
    { env: { PATH: firstBin }, platform: 'linux', probeVersion: probe },
  )
  assert.equal(rea.source, 'npx', 'a pin is a reproducibility request, not a PATH lookup')
  assert.deepEqual(rea.args, ['-y', 'rea-agents@6.4.0'])
  assert.equal(rea.versionLabel, '6.4.0')
})

await test('runner: npx pins the version when one is configured', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'npx', version: '6.9.0' },
    { env: { PATH: firstBin }, platform: 'linux' },
  )
  assert.equal(rea.source, 'npx')
  assert.deepEqual(rea.args, ['-y', 'rea-agents@6.9.0'])
})

await test('runner: path warns instead of silently downloading when REA is missing', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'path', version: 'auto' },
    { env: { PATH: join(root, 'empty') }, platform: 'linux' },
  )
  assert.equal(rea.source, 'path')
  assert.equal(rea.missing, true)
  assert.equal(rea.command, 'rea')
  assert.equal(rea.warnings.length, 1)
  assert.match(rea.warnings[0], /none of rea, rea-agents is executable on PATH/)
})

await test('a path-shaped runner is launched directly, never through npx', async () => {
  const executable = join(root, 'custom', 'rea-fork')
  const rea = await resolveReaInvocation(
    { runner: executable, version: 'auto' },
    { env: { PATH: firstBin }, platform: 'linux' },
  )
  assert.equal(rea.source, 'command')
  assert.equal(rea.command, executable)
  assert.deepEqual(rea.args, [])
  assert.equal(rea.cliCommand, executable)
  assert.equal(describeInvocation(rea, ['doctor']), `${executable} doctor`)
})

await test('a non-path runner stays a package runner (backwards compatible)', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'pnpm', version: 'auto' },
    { env: { PATH: firstBin }, platform: 'linux' },
  )
  assert.equal(rea.source, 'package-runner')
  assert.deepEqual(rea.args, ['-y', 'rea-agents@latest'])
})

await test('a pinned version on an ignored PATH launch is surfaced as a warning', async () => {
  const rea = await resolveReaInvocation(
    { runner: 'path', version: '6.4.0' },
    { env: { PATH: firstBin }, platform: 'linux', probeVersion: probe },
  )
  assert.equal(rea.version, '6.9.0')
  assert.equal(rea.warnings.length, 1)
  assert.match(rea.warnings[0], /pinned version "6\.4\.0" is ignored/)
})

await test('PATH lookup prefers rea over rea-agents and the first directory wins', async () => {
  const found = await findExecutableOnPath(['rea', 'rea-agents'], {
    env: { PATH: `${secondBin}:${firstBin}` },
    platform: 'linux',
  })
  assert.equal(found, join(secondBin, 'rea-agents'), 'the first PATH entry wins')
})

await test('parseReaVersion reads the bare version REA prints', () => {
  assert.equal(parseReaVersion('6.9.0\n'), '6.9.0')
  assert.equal(parseReaVersion('rea-agents 6.9.0'), '6.9.0')
  assert.equal(parseReaVersion('no version here'), null)
})

process.stdout.write(failures === 0 ? '\nall tests passed\n' : `\n${String(failures)} test(s) failed\n`)
process.exitCode = failures === 0 ? 0 : 1
