import chalk from 'chalk'
import { projectRoot } from '../../cli/src/utils/projectRoot.ts'
import { execa } from 'execa'
if (import.meta.main) {
  const results: any[] = []
  const runDenoCmd = async (project: string, cmd: string) => {
    const cwd = `${projectRoot}/${project}`
    console.log(
      `Running [deno ${cmd}] from ${cwd} ...`,
    )
    if (cmd === 'test') {
      cmd += ' --allow-env'
    }
    const result = await execa('deno', cmd.split(' '), {
      stderr: 'inherit',
      stdout: 'inherit',
      all: true,
      cwd,
      reject: false,
    })
    results.push({
      project,
      cmd,
      result,
    })
  }
  const runGitDiff = async () => {
    if (Deno.env.get('CI') !== 'true') {
      console.log('Skipping git diff (not running in CI)')
      return
    }
    console.log('::group::Run: git diff')
    const cwd = projectRoot
    console.log(
      `Running [git diff] from ${cwd} ...`,
    )
    const result = await execa('git', ['diff'], {
      stderr: ['pipe', 'inherit'],
      stdout: ['pipe', 'inherit'],
      all: true,
      cwd,
      reject: false,
    })

    if (result.all) {
      result.exitCode = 1
    }
    results.push({
      project: 'root',
      cmd: 'git diff',
      result,
    })
    console.log('::endgroup::')
  }

  for (
    const project of [
      'core',
      'engine',
      'cli',
      'tasks',
      // 'examples',
    ]
  ) {
    for (const cmd of ['check', 'fmt', 'lint', 'test']) {
      if (cmd === 'test' && !['cli', 'engine'].includes(project)) {
        continue
      }
      console.log(`::group:: Run: ${cmd} for ${project}`)
      const cwd = `${projectRoot}/${project}`
      if (cmd === 'check' && project === 'core') {
        const folders = Deno.readDirSync(cwd)
          .filter((entry) => entry.isDirectory)
          .map((entry) => entry.name)
        for (const folder of folders) {
          if (['tf-aws'].includes(folder) && cmd === 'check') {
            await runDenoCmd(`${project}/${folder}`, `${cmd} src/foundation`)
            await runDenoCmd(`${project}/${folder}`, `${cmd} src/composites`)
          } else {
            await runDenoCmd(`${project}/${folder}`, cmd)
          }
        }
      } else {
        await runDenoCmd(project, cmd)
      }
      console.log('::endgroup::')
    }
  }

  console.log('::group::Prepare build')
  await runDenoCmd('tasks', 'run -A src/prepare-build.ts')
  console.log('::endgroup::')
  console.log('::group::Generate schema docs')
  await runDenoCmd('engine', 'run -A src/generate-schema-docs.ts')
  console.log('::endgroup::')
  console.log('::group::Generate commands docs')
  await runDenoCmd('tasks', 'run -A src/generate-commands-docs.ts')
  console.log('::endgroup::')
  console.log('::group::Render examples')
  await runDenoCmd('tasks', 'run -A src/render-examples.ts --diagram-png false')
  console.log('::endgroup::')
  await runGitDiff()
  console.log('::group::Check Projects Results')
  console.log(
    results.map((r) =>
      `${r.project} ${r.cmd} ${
        r.result.exitCode ? chalk.red('FAIL') : chalk.green('PASS')
      }`
    ).join('\n'),
  )
  if (results.some((r) => r.result.exitCode)) {
    console.log(
      chalk.red(
        'Some projects failed to check, fmt, lint, or git diff. Please fix them and try again.',
      ),
    )
    console.log('::endgroup::')
    Deno.exit(1)
  } else {
    console.log('::endgroup::')
  }
}
