import { fileURLToPath } from 'node:url'

/** The Host has its own copies of the shared packages. Tests of both sides together need each side to get its own. */
export default {
  plugins: [{
    name: 'host-packages',
    enforce: 'pre',
    resolveId(source, importer) {
      const name = /^@dsh-remote\/([a-z-]+)$/u.exec(source)?.[1]
      return name !== undefined && importer?.replaceAll('\\', '/').includes('/apps/host/')
        ? fileURLToPath(new URL(`apps/host/src/vendor/${name}/index.ts`, import.meta.url)) : undefined
    },
  }],
}
