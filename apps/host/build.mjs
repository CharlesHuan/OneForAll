import { isBuiltin } from 'node:module'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

process.chdir(fileURLToPath(new URL('.', import.meta.url)))
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const license = await readFile('LICENSE-remote', 'utf8')
// These tarballs omit LICENSE or use a different name. Refuse stale copies on upgrade.
const fallbackLicenses = new Map([
  ['@xterm/headless@6.0.0', 'src/LICENSE-xterm.txt'],
  ['@xterm/addon-serialize@0.14.0', 'src/LICENSE-xterm.txt'],
  ['werift@0.26.0', 'src/LICENSE-werift.txt'],
  ['punycode.js@2.3.1', 'node_modules/punycode.js/LICENSE-MIT.txt'],
  ['uc.micro@2.1.0', 'node_modules/uc.micro/LICENSE.txt'],
])
const result = await build({
  entryPoints: ['src/main.ts'], tsconfig: 'tsconfig.json', outfile: 'dist/eva-remote-host.mjs',
  bundle: true, format: 'esm', platform: 'node', target: 'node20',
  write: false, metafile: true, minify: true, legalComments: 'inline',
  // ws optional accelerators are unnecessary on Node 20. Avoid leaving
  // environment-dependent native requires behind in the single-file release.
  define: {
    'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true',
    EVA_REMOTE_VERSION: JSON.stringify(version),
  },
  banner: { js: '/*!\n' + license + '\n*/\nimport {createRequire as __evaRequire} from "node:module";\nconst require = __evaRequire(import.meta.url);' },
})
const packageRoots = new Set()
// Share just the pure message-file parser with Android. Its Markdown imports are type-only.
const fileParser = fileURLToPath(new URL('../../packages/app-core/src/ui/local-files.ts', import.meta.url))
for (const input of Object.keys(result.metafile.inputs)) {
  if (resolve(input) === fileParser) continue
  const path = relative(process.cwd(), input)
  if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) {
    throw new Error('Host build input outside this package. Run npm ci inside apps/host.')
  }
  const pkg = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)
  if (pkg) packageRoots.add(pkg[1])
}
for (const output of Object.values(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    if (!isBuiltin(dependency.path)) {
      throw new Error('Unexpected external dependency ' + dependency.path)
    }
  }
}
if (result.outputFiles.length !== 1) throw new Error('Expected exactly one runnable module')
const bundle = result.outputFiles[0]
await mkdir('dist', { recursive: true })
// The managed Host is a single module, so keep all dependency notices attached.
const notices = new Map()
for (const dir of [...packageRoots].sort()) {
  const pkg = JSON.parse(await readFile(dir + '/package.json', 'utf8'))
  const id = pkg.name + '@' + pkg.version
  const text = await readFile(fallbackLicenses.get(id) ?? dir + '/LICENSE', 'utf8')
  if (!text.trim()) throw new Error('Missing license text for ' + id)
  notices.set(id, text.trim())
}
const noticeText = [...notices].map(([id, text]) => id + '\n' + text).join('\n\n')
const output = bundle.text + '\n/*! Third-party notices\n' + noticeText.replaceAll('*/', '* /') + '\n*/\n'
await writeFile(bundle.path, output)
console.log('dist/eva-remote-host.mjs ' + Buffer.byteLength(output) + ' bytes')
