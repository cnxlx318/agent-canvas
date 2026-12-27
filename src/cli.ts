// Thin wrapper over the `orca` CLI so the worker can reach the faces the host API does not
// expose (worktree ps agent graph, bots, orchestration runs/gates, hosts, automations).
// The worker keeps PATH and LOCALAPPDATA on Windows, but Orca's launch PATH need not hold its
// bin folder, so candidate locations are probed once and the working binary is cached.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

export type CliResult<T> = { ok: true; result: T } | { ok: false; code: string; message: string }

function candidates(): string[] {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) return [fromEnv]
  const names = process.platform === 'win32' ? ['orca.exe', 'orca.cmd'] : ['orca', 'orca-ide']
  const out = [...names]
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData && process.platform === 'win32') out.push(`${localAppData}\\Programs\\orca\\resources\\bin\\orca.exe`)
  const exe = process.execPath ?? ''
  const cut = Math.max(exe.lastIndexOf('/'), exe.lastIndexOf('\\'))
  if (cut > 0) {
    const sep = exe[cut]
    out.push(`${exe.slice(0, cut)}${sep}${names[0]}`)
  }
  return out
}

let binary: string | null | undefined

/** The first candidate that exists on disk; otherwise a bare name, which execFile resolves
 *  through PATH; otherwise null, which makes orcaCli fail with cli_missing instead of throwing. */
function probe(): string | null {
  if (binary !== undefined) return binary
  let bare: string | undefined
  for (const path of candidates()) {
    const absolute = path.includes('/') || path.includes('\\')
    if (!absolute) {
      bare ??= path
      continue
    }
    try {
      if (existsSync(path)) {
        binary = path
        return binary
      }
    } catch {
      /* treat as missing */
    }
  }
  binary = bare ?? null
  return binary
}

/** Run `orca <args...> --json` and parse the envelope. Never throws. */
export function orcaCli<T = unknown>(args: string[], timeoutMs = 15_000): Promise<CliResult<T>> {
  const bin = probe()
  const { promise, resolve } = Promise.withResolvers<CliResult<T>>()
  if (!bin) {
    resolve({ ok: false, code: 'cli_missing', message: '未找到 orca CLI（可设置 ORCA_CLI_COMMAND 指定路径）' })
    return promise
  }
  execFile(
    bin,
    [...args, '--json'],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, shell: false },
    (error, stdout, stderr) => {
      const raw = (stdout || '').trim()
      if (raw) {
        try {
          const envelope = JSON.parse(raw) as { ok?: boolean; result?: T; error?: { code?: string; message?: string } }
          if (envelope && envelope.ok === false && envelope.error) {
            resolve({ ok: false, code: String(envelope.error.code ?? 'action_failed'), message: String(envelope.error.message ?? '') })
            return
          }
          if (envelope && 'result' in envelope) {
            resolve({ ok: true, result: envelope.result as T })
            return
          }
        } catch {
          /* fall through to the failure branch */
        }
      }
      const message = String(stderr || (error && error.message) || 'cli produced no json').trim()
      resolve({ ok: false, code: error?.code === 'ENOENT' ? 'cli_missing' : 'cli_failed', message })
    }
  )
  return promise
}
