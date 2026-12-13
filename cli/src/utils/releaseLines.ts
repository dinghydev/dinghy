// A release version looks like 0.1.373-20261025-224245-b4dbaf2c. Its release
// line is the first two numbers (0.1), and the third number grows with every
// release. latest-version.json on get.dinghy.dev maps "latest" and each line
// to its newest release, and more than one line can be released at the same
// time (for example a 0.1 fix after 0.2).

export type LatestVersions = Record<string, string>

const releaseVersionPattern = /^\d+\.\d+\.\d+(-|$)/

export const releaseLineOf = (version: string) =>
  version.split('.').slice(0, 2).join('.')

const releaseNumberOf = (version: string) =>
  Number(version.split('.')[2].split('-')[0])

const lineNumbers = (line: string) => {
  const numbers = line.split('.').map((part) => Number(part))
  if (numbers.length !== 2 || numbers.some((n) => !Number.isInteger(n))) {
    throw new Error(`Invalid release line ${line}`)
  }
  return numbers
}

// Negative when line a is older than line b, 0 when they are the same line,
// positive when a is newer.
export const compareReleaseLines = (a: string, b: string) => {
  const [aMajor, aMinor] = lineNumbers(a)
  const [bMajor, bMinor] = lineNumbers(b)
  return aMajor - bMajor || aMinor - bMinor
}

// Parses a latest-version.json and fails unless it is an object whose values
// are all release versions, so a wrong response is never published again.
export const parseLatestVersions = (text: string, source: string) => {
  const versions: unknown = JSON.parse(text)
  if (
    typeof versions !== 'object' || versions === null ||
    Array.isArray(versions)
  ) {
    throw new Error(`${source} is not a JSON object: ${text}`)
  }
  Object.entries(versions).forEach(([key, value]) => {
    if (typeof value !== 'string' || !releaseVersionPattern.test(value)) {
      throw new Error(
        `${source} has ${key}=${JSON.stringify(value)}, not a release version`,
      )
    }
  })
  return versions as LatestVersions
}

// Merges a release into the latest-version.json that is live now. Only the
// keys that the release's template sets to this release are written, so a
// key the template pins (such as an older line's last release) keeps its
// live value. "latest" is taken only when the live latest is on this line or
// an older one, so a fix release of an older line never takes it. A key whose
// live value is a later release of the same line (for example when an older
// release job is run again) is kept and listed in skipped.
export const mergeLatestVersions = (
  live: LatestVersions,
  template: LatestVersions,
  release: string,
) => {
  const ownsLatest = !live.latest ||
    compareReleaseLines(
        releaseLineOf(live.latest),
        releaseLineOf(release),
      ) <= 0
  const versions: LatestVersions = { ...live }
  const skipped: string[] = []
  Object.entries(template).forEach(([key, value]) => {
    if (value !== release) {
      return
    }
    if (key === 'latest' && !ownsLatest) {
      return
    }
    const liveValue = live[key]
    if (
      liveValue &&
      releaseLineOf(liveValue) === releaseLineOf(release) &&
      releaseNumberOf(liveValue) > releaseNumberOf(release)
    ) {
      skipped.push(`${key}=${liveValue}`)
      return
    }
    versions[key] = value
  })
  return { ownsLatest, versions, skipped }
}
