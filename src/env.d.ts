// Minimal ambient declarations for the handful of Node APIs the worker touches, so the plugin
// type-checks with `npx tsc` without a node_modules install. Only what src/ actually imports.
declare module 'node:child_process' {
  export interface ExecFileError extends Error {
    code?: string
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: {
      windowsHide?: boolean
      maxBuffer?: number
      timeout?: number
      shell?: boolean | string
    },
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function mkdtempSync(prefix: string): string
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string | URL, encoding: 'utf8'): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:os' {
  export function tmpdir(): string
}

declare module 'node:path' {
  export function dirname(path: string): string
  export function join(...parts: string[]): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string): string
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(path: string, options?: { readOnly?: boolean })
    prepare(sql: string): {
      all(...params: unknown[]): Record<string, unknown>[]
      get(...params: unknown[]): Record<string, unknown> | undefined
    }
    close(): void
  }
}

declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<{ toString(encoding: 'base64'): string }>
  export function writeFile(path: string, data: string | Uint8Array, encoding?: 'utf8'): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function readdir(path: string): Promise<string[]>
  export function unlink(path: string): Promise<void>
}

declare var Buffer: {
  from(data: string, encoding: 'base64'): Uint8Array
  from(data: Uint8Array): Uint8Array
  from(data: { toString(encoding: 'base64'): string }): Uint8Array
}

declare var process: {
  platform: string
  execPath?: string
  env: Record<string, string | undefined>
}

/** 插件运行时给定时器句柄的唯一形状（unref 可选：不拖住宿主事件循环）。 */
interface CanvasInterval {
  unref?: () => void
}
declare function setInterval(handler: () => void, ms: number): CanvasInterval
declare function clearInterval(handle: CanvasInterval | null): void

interface PromiseConstructor {
  withResolvers<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void }
}
