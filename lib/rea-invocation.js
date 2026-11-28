/**
 * Resolve how to launch REA.
 *
 * The plugin used to weld `rea-agents` to one version and always launch it as
 * `npx -y rea-agents@<version>`. A copy fetched by `npx` then lived beside the
 * REA the person had already installed, usually at a different version — one
 * machine, two REAs. Resolution now prefers the REA already on PATH: `npx` is
 * only the fallback, and a version is pinned only when the config asks for one.
 *
 * Resolution is deliberately dependency-free (the plugin resolves no bare
 * imports from a `link:` install) and never throws: a missing executable is
 * reported as a warning and left to the connection attempt, which already owns
 * the `failOnStartupError` policy.
 *
 * @module dsh-reverse-mode/rea-invocation
 */

import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'

import { resolveInvocation } from './windows-spawn.js'

/** Config sentinel meaning "let the resolver decide". */
export const AUTO = 'auto'

/** The npm package the fallback launches; also the name npx resolves. */
export const REA_PACKAGE = 'rea-agents'

/** Executables accepted from PATH, in preference order. */
export const REA_EXECUTABLES = ['rea', 'rea-agents']

/** Budget for the one-off `--version` probe; it must never delay the mount. */
const DEFAULT_PROBE_TIMEOUT_MS = 5_000

/**
 * Whether a path is a launchable regular file.
 *
 * @param path - Candidate path.
 * @param platform - Platform to test for (Windows has no executable bit).
 * @returns whether the path can be launched.
 */
export function isExecutablePath(path, platform = process.platform) {
  try {
    const info = statSync(path)
    if (!info.isFile()) return false
    if (platform === 'win32') return true
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Search `PATH` for the first launchable executable among `names`.
 *
 * @param names - Candidate basenames, without a Windows extension.
 * @param options - Environment carrying `PATH`/`Path`, and the platform.
 * @returns the full path, or undefined.
 */
export async function findExecutableOnPath(names, { env = process.env, platform = process.platform } = {}) {
  const suffixes = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  const pathValue = String(platform === 'win32' ? (env.Path ?? env.PATH ?? '') : (env.PATH ?? ''))
  const directories = pathValue.split(delimiter).filter((entry) => entry !== '')
  const visited = new Set()
  for (const directory of directories) {
    if (visited.has(directory)) continue
    visited.add(directory)
    for (const name of names) {
      for (const suffix of suffixes) {
        const candidate = join(directory, `${name}${suffix}`)
        if (isExecutablePath(candidate, platform)) return candidate
      }
    }
  }
  return undefined
}

/**
 * Read one version out of `rea --version` output.
 *
 * @param output - Captured stdout (REA prints a bare version).
 * @returns the version string, or null when the output carries none.
 */
export function parseReaVersion(output) {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(String(output ?? ''))
  return match === null ? null : match[1]
}

/**
 * Ask an already-resolved REA executable for its version.
 *
 * Non-fatal by design: a probe failure only leaves the version label unknown.
 *
 * @param command - Executable to run.
 * @param options - Environment, platform and timeout.
 * @returns the version, or null.
 */
export function probeReaVersion(
  command,
  { env = process.env, platform = process.platform, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {},
) {
  return new Promise((resolve) => {
    try {
      const invocation = resolveInvocation(command, ['--version'], platform)
      execFile(
        invocation.command,
        invocation.args,
        {
          env,
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 64 * 1024,
          ...invocation.options,
        },
        (error, stdout) => resolve(error ? null : parseReaVersion(stdout)),
      )
    } catch {
      resolve(null)
    }
  })
}

/**
 * Classify the `runner` config value.
 *
 * @param runner - Configured runner.
 * @returns the launch kind.
 */
function runnerKind(runner) {
  if (runner === AUTO) return 'auto'
  if (runner === 'path') return 'path'
  if (runner === 'npx') return 'npx'
  const looksLikePath = isAbsolute(runner) || runner.includes('/') || runner.includes('\\')
  return looksLikePath ? 'command' : 'package-runner'
}

/**
 * The npx version selector for one config value.
 *
 * @param version - `version` config value.
 * @returns the selector to append to `rea-agents@`.
 */
function npxSelector(version) {
  return version === AUTO ? 'latest' : version
}

/**
 * The command line a person (or the model) can run for the same REA.
 *
 * @param resolved - A resolution from {@link resolveReaInvocation}.
 * @returns a runnable command string.
 */
function cliOf(resolved) {
  if (resolved.source === 'path') return basename(resolved.command)
  if (resolved.source === 'command') return resolved.command
  return [resolved.command, ...resolved.args].join(' ')
}

/**
 * Resolve one launch: PATH-installed REA first, `npx` only as the fallback.
 *
 * @param config - Parsed plugin config (`runner`, `version`, optional `env`).
 * @param options - Environment, platform, probe switch and test seams.
 * @returns the launch description, its warnings and a version label.
 */
export async function resolveReaInvocation(
  config = {},
  {
    env = process.env,
    platform = process.platform,
    probe = true,
    findExecutable = findExecutableOnPath,
    probeVersion = probeReaVersion,
  } = {},
) {
  const runner = String(config.runner ?? AUTO)
  const requestedVersion = String(config.version ?? AUTO)
  const warnings = []
  const searchEnv = { ...env, ...(config.env ?? {}) }

  /** npx fallback: the only launch that downloads anything. */
  const useNpx = () => ({
    source: 'npx',
    command: 'npx',
    args: ['-y', `${REA_PACKAGE}@${npxSelector(requestedVersion)}`],
  })

  let resolved
  switch (runnerKind(runner)) {
    case 'auto': {
      // An explicitly pinned version is a reproducibility request: honour it
      // through npx instead of silently using whatever is installed on PATH.
      if (requestedVersion !== AUTO) {
        resolved = useNpx()
        break
      }
      const found = await findExecutable(REA_EXECUTABLES, { env: searchEnv, platform })
      resolved =
        found === undefined ? useNpx() : { source: 'path', command: found, args: [] }
      break
    }
    case 'path': {
      const found = await findExecutable(REA_EXECUTABLES, { env: searchEnv, platform })
      if (found === undefined) {
        warnings.push(
          `runner is "path" but none of ${REA_EXECUTABLES.join(', ')} is executable on PATH`,
        )
        resolved = { source: 'path', command: REA_EXECUTABLES[0], args: [], missing: true }
      } else {
        resolved = { source: 'path', command: found, args: [] }
      }
      break
    }
    case 'npx':
      resolved = useNpx()
      break
    case 'command':
      resolved = { source: 'command', command: runner, args: [] }
      break
    default:
      resolved = {
        source: 'package-runner',
        command: runner,
        args: ['-y', `${REA_PACKAGE}@${npxSelector(requestedVersion)}`],
      }
      break
  }

  let version = requestedVersion === AUTO ? null : requestedVersion
  if (resolved.source === 'path' && resolved.missing !== true) {
    if (probe) version = await probeVersion(resolved.command, { env: searchEnv, platform })
    if (requestedVersion !== AUTO) {
      if (version !== null && version !== requestedVersion) {
        warnings.push(
          `runner is "path" and REA at ${resolved.command} is ${version}; ` +
            `the pinned version "${requestedVersion}" is ignored`,
        )
      } else if (version === null) {
        warnings.push(
          `runner is "path" and the pinned version "${requestedVersion}" cannot be verified; ` +
            'using the executable on PATH as-is',
        )
        version = requestedVersion
      }
    }
  } else if (resolved.source === 'command' && requestedVersion !== AUTO) {
    warnings.push(
      `version "${requestedVersion}" only applies to npx/package-runner launches; ` +
        `${resolved.command} is used as-is`,
    )
  }

  const versionLabel =
    version ??
    (resolved.source === 'npx' || resolved.source === 'package-runner' ? 'latest' : 'unknown')

  return {
    ...resolved,
    version,
    versionLabel,
    cliCommand: cliOf(resolved),
    warnings,
    requestedVersion,
  }
}

/**
 * Render one invocation plus a tail argv for logs and diagnostics.
 *
 * @param resolved - A resolution from {@link resolveReaInvocation}.
 * @param tail - Arguments appended after the resolved prefix.
 * @returns the command line string.
 */
export function describeInvocation(resolved, tail = []) {
  return [resolved.command, ...(resolved.args ?? []), ...tail].join(' ')
}
