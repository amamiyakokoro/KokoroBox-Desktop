export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(0|[1-9]\d*))?$/

export function parseStableVersion(value: string) {
  const version = value.replace(/^v/, '')
  const match = stableVersion.exec(version)
  if (!match) throw new Error(`Invalid stable version: ${value}`)
  return {
    version,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    revision: match[4] === undefined ? null : Number(match[4])
  }
}

export function normalizeVersion(value: string): string {
  return parseStableVersion(value).version
}

type StableVersion = ReturnType<typeof parseStableVersion>

function compareBase(left: StableVersion, right: StableVersion): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch
}

export function compareVersions(a: string, b: string): number {
  const left = parseStableVersion(a)
  const right = parseStableVersion(b)
  const core = compareBase(left, right)
  if (core !== 0) return core
  if (left.revision === null) return right.revision === null ? 0 : 1
  if (right.revision === null) return -1
  return left.revision - right.revision
}

const rollingSuffix = /-rolling-[0-9a-f]{7}$/

export function isNewerRelease(
  current: string,
  candidate: string,
  currentBuild: number,
  candidateBuild?: number
): boolean {
  if (candidate === current) return false
  const currentRolling = rollingSuffix.test(current)
  const candidateRolling = rollingSuffix.test(candidate)
  if (!currentRolling && !candidateRolling) return compareVersions(candidate, current) > 0

  // Rolling builds precede stable releases of the same base version. Commit
  // hashes have no ordering, so only a higher source build can advance a rolling build.
  const installed = parseStableVersion(current.replace(rollingSuffix, ''))
  const next = parseStableVersion(candidate.replace(rollingSuffix, ''))
  const core = compareBase(next, installed)
  if (core !== 0) return core > 0
  if (currentRolling !== candidateRolling) return currentRolling
  return (
    currentBuild > 0 &&
    typeof candidateBuild === 'number' &&
    Number.isSafeInteger(candidateBuild) &&
    candidateBuild > currentBuild
  )
}
