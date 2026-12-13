import { $ } from 'execa'
import { walk } from 'jsr:@std/fs@1.0.15'
import { rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { projectVersionRelease } from '../../cli/src/utils/projectVersions.ts'
import {
  mergeLatestVersions,
  parseLatestVersions,
  releaseLineOf,
} from '../../cli/src/utils/releaseLines.ts'
import { projectRoot } from '../../cli/src/utils/projectRoot.ts'

const cliSrcFolder = `${projectRoot}/cli`
const cliOutputFolder = `${projectRoot}/build/cli`

const distDownload = `${cliOutputFolder}/download`
const s3DownloadPath = 's3://dinghy-dev-site-get'
// const cacheControlVersioned = 's-maxage=86400,must-revalidate'
const cacheControlVersioned = 's-maxage=60,must-revalidate'
const cacheControlLatest = 's-maxage=60,must-revalidate'
const copyFilesToDistDownload = async (src: string) => {
  for await (const dirEntry of walk(src)) {
    if (dirEntry.isFile) {
      console.log(`copying ${dirEntry.path}`)
      Deno.copyFileSync(
        dirEntry.path,
        `${distDownload}/${dirEntry.path.split('/download/')[1]}`,
      )
    }
  }
}

const syncToS3Download = async (source: string, target: string) => {
  const cacheControl = target === ''
    ? cacheControlLatest
    : cacheControlVersioned
  await $({
    stdio: 'inherit',
  })`aws s3 sync --metadata-directive REPLACE --cache-control ${cacheControl} ${source} ${s3DownloadPath}${target}`
}

const replaceVersion = async (file: string) => {
  const content = await Deno.readTextFile(file)
  const updated = content.replace(/RELEASE_VERSION/g, projectVersionRelease())
  await Deno.writeTextFile(file, updated)
}

const fixedVersion = async (file: string) => {
  const content = await Deno.readTextFile(file)
  const updated: string[] = []
  let skipped = false
  content.split('\n').forEach((line) => {
    if (line.includes('dinghy_version=')) {
      skipped = false
      updated.push(`	dinghy_version="${projectVersionRelease()}"`)
    } else if (line.includes('DINGHY_VERSION')) {
      skipped = true
    } else if (!skipped) {
      updated.push(line)
    }
  })
  await Deno.writeTextFile(file, updated.join('\n').trim() + '\n')
}

await $({ stdio: 'inherit', cwd: cliSrcFolder })`deno ${['task', 'check']}`

Deno.mkdirSync(distDownload, { recursive: true })
Deno.mkdirSync(`${distDownload}/templates`, { recursive: true })
await copyFilesToDistDownload(`${cliSrcFolder}/download`)
await replaceVersion(`${distDownload}/install.sh`)
await replaceVersion(`${distDownload}/latest-version.json`)
Deno.mkdirSync(`${distDownload}/versions/${projectVersionRelease()}`, {
  recursive: true,
})
Deno.copyFileSync(
  `${distDownload}/install.sh`,
  `${cliOutputFolder}/release/dinghy-${projectVersionRelease()}-install.sh`,
)
await fixedVersion(
  `${cliOutputFolder}/release/dinghy-${projectVersionRelease()}-install.sh`,
)

// More than one release line can be released at the same time (for example
// a 0.1 fix after 0.2), so merge into what the bucket holds instead of
// replacing it. "latest" and the root install.sh (which installs latest)
// stay with the newest line. Read the bucket, not get.dinghy.dev, which is
// cached.
const latestVersionsTemplate = parseLatestVersions(
  await readFile(`${distDownload}/latest-version.json`, 'utf8'),
  'latest-version.json template',
)
const liveVersionsPath = `${s3DownloadPath}/latest-version.json`
const readLiveVersions = async () =>
  parseLatestVersions(
    (await $`aws s3 cp ${liveVersionsPath} -`).stdout,
    liveVersionsPath,
  )
const liveVersions = await readLiveVersions()
const { ownsLatest } = mergeLatestVersions(
  liveVersions,
  latestVersionsTemplate,
  projectVersionRelease(),
)
const releaseCommit = (await $`git rev-parse HEAD`).stdout.trim()

console.log('Release files size:')
await $({ stdio: 'inherit' })`du -sh ${cliOutputFolder}/release`

console.log('Perform github release ...')
const releaseTitle = `Release ${projectVersionRelease()}`
const installLatestNotes = ownsLatest
  ? `## Install latest release

Run the following command to install the latest release:

\`\`\`sh
curl -fsSL https://get.dinghy.dev/install.sh | sh
\`\`\`
`
  : `This is a release of the ${
    releaseLineOf(projectVersionRelease())
  } line. The latest release is ${liveVersions.latest}.
`
const releaseNotes =
  ` Full Changelog: https://github.com/dinghydev/dinghy/commits/v${projectVersionRelease()}

${installLatestNotes}
## Install this release

\`\`\`sh
curl -fsSL https://get.dinghy.dev/install.sh | DINGHY_VERSION=${projectVersionRelease()} sh
\`\`\`
`
await $({ stdio: 'inherit' })`gh release create v${projectVersionRelease()} \
  --target ${releaseCommit} \
  --latest=${String(ownsLatest)} \
  --notes ${releaseNotes} \
  --title ${releaseTitle}`

Deno.copyFileSync(
  `${projectRoot}/.versions.json`,
  `${cliOutputFolder}/release/dinghy-${projectVersionRelease()}-images-version.json`,
)

console.log('Uploading release files to github...')
await $({ stdio: 'inherit' })`gh release upload v${projectVersionRelease()} \
 ${cliOutputFolder}/release/dinghy-${projectVersionRelease()}-install.sh \
 ${cliOutputFolder}/release/dinghy-cli-${projectVersionRelease()}-x86_64-unknown-linux-gnu.zip \
 ${cliOutputFolder}/release/dinghy-cli-${projectVersionRelease()}-aarch64-unknown-linux-gnu.zip \
 ${cliOutputFolder}/release/dinghy-cli-${projectVersionRelease()}-x86_64-apple-darwin.zip \
 ${cliOutputFolder}/release/dinghy-cli-${projectVersionRelease()}-aarch64-apple-darwin.zip \
 ${cliOutputFolder}/release/dinghy-${projectVersionRelease()}-images-version.json`

console.log(
  `https://github.com/dinghydev/dinghy/releases/download/v${projectVersionRelease()}/dinghy-${projectVersionRelease()}-install.sh`,
)

// Read again just before the sync, so a release of another line that
// finished while this one was uploading is kept.
const syncLiveVersions = await readLiveVersions()
const {
  ownsLatest: syncOwnsLatest,
  versions: publishedVersions,
  skipped,
} = mergeLatestVersions(
  syncLiveVersions,
  latestVersionsTemplate,
  projectVersionRelease(),
)
await writeFile(
  `${distDownload}/latest-version.json`,
  JSON.stringify(publishedVersions, null, 2) + '\n',
)
console.log(`Live versions: ${JSON.stringify(syncLiveVersions)}`)
console.log(`Publishing versions: ${JSON.stringify(publishedVersions)}`)
if (skipped.length > 0) {
  console.warn(
    `Kept later releases of this line: ${skipped.join(', ')}`,
  )
}
if (publishedVersions.latest !== projectVersionRelease()) {
  console.log(
    `latest is ${publishedVersions.latest}, keeping it and the root install.sh`,
  )
  rmSync(`${distDownload}/install.sh`)
}
if (syncOwnsLatest !== ownsLatest) {
  console.warn(
    `latest changed during the release to ${syncLiveVersions.latest}, the GitHub release Latest mark may be wrong`,
  )
}
console.log('Syncing to get.dinghy.dev ...')
await syncToS3Download(distDownload, '')
