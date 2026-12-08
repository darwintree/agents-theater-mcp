import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="color-scheme" content="light dark" />
  <title>Agents Theater Monitor</title>
  <style>
    body { font-family: system-ui, sans-serif; padding: 2rem; line-height: 1.6; }
    code { padding: 0.15rem 0.35rem; border-radius: 4px; background: rgba(128,128,128,0.18); }
  </style>
</head>
<body>
  <h1>Agents Theater Monitor UI Not Built</h1>
  <p>Run <code>pnpm build</code> to bundle <code>dist/ui/monitor.html</code>, then reload.</p>
</body>
</html>`

/**
 * Load the self-contained single-file Monitor HTML (used both for GET / and ui://theater/monitor.html).
 * Reads on demand so UI rebuilds or THEATER_UI_HTML overrides take effect without restarting the server.
 */
export function loadMonitorHtml(): string {
  const candidates = [
    process.env.THEATER_UI_HTML,
    path.resolve(__dirname, 'monitor.html'),
    path.resolve(__dirname, '../../dist/ui/monitor.html'),
  ].filter((p): p is string => typeof p === 'string' && p.trim() !== '')

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8')
    }
  }
  return FALLBACK_HTML
}
