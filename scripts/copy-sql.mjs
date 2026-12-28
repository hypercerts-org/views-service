import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverViewLexicons } from './view-lexicon-discovery.mjs'

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url))

const copySql = async (sourcePath, destinationPath) => {
  await mkdir(join(destinationPath, '..'), { recursive: true })
  await copyFile(
    join(repositoryRoot, sourcePath),
    join(repositoryRoot, destinationPath),
  )
}

const { feedFolders } = await discoverViewLexicons(repositoryRoot)
await copySql('src/views/event-page.sql', 'dist/src/views/event-page.sql')
for (const name of await readdir(join(repositoryRoot, 'src/queries'))) {
  if (name.endsWith('.sql')) {
    await copySql(join('src/queries', name), join('dist/src/queries', name))
  }
}
for (const folder of feedFolders) {
  await copySql(
    folder.queryPath,
    join('dist', 'views', folder.feedName, 'query.sql'),
  )
}
