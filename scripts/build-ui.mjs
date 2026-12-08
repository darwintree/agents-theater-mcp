import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const templatePath = path.join(rootDir, 'ui', 'template.html')
const cssPath = path.join(rootDir, 'ui', 'styles.css')
const entryPath = path.join(rootDir, 'ui', 'src', 'main.ts')
const outDir = path.join(rootDir, 'dist', 'ui')
const outPath = path.join(outDir, 'monitor.html')

const built = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
})

const jsCode = built.outputFiles[0]?.text ?? ''
const cssCode = fs.readFileSync(cssPath, 'utf8')
const template = fs.readFileSync(templatePath, 'utf8')

// Escape closing script/style tags defensively when inlining into a single HTML document.
const safeJs = jsCode.replaceAll('</script>', '<\\/script>')
const safeCss = cssCode.replaceAll('</style>', '<\\/style>')

const html = template
  .replace('/*__INLINE_CSS__*/', () => safeCss)
  .replace('/*__INLINE_JS__*/', () => safeJs)

fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(outPath, html, 'utf8')

const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)
console.log(`Built single-file monitor UI -> ${path.relative(rootDir, outPath)} (${kb} KiB)`)
