// The one global definition of node states: meaning, colors, icons and wording.
// Every surface (worker snapshot, panel, tests) imports this file; nothing reinterprets states.
// The doc fixes exactly seven states: 空闲 / 运行中 / 等待外部 / 需要你处理 / 失败 / 已完成 / 失联.

export type CanvasState =
  | 'idle' // 空闲
  | 'running' // 运行中
  | 'waiting' // 等待外部
  | 'attention' // 需要你处理
  | 'failed' // 失败
  | 'done' // 已完成
  | 'offline' // 失联

export type StateMeta = {
  /** Stable machine name. */
  state: CanvasState
  /** Icon glyph, so state never relies on color alone (doc §5). */
  icon: string
  /** Theme-var-backed color token, resolved in CSS. */
  color: 'muted' | 'accent' | 'warning' | 'danger' | 'success' | 'info'
  zh: string
  en: string
}

export const STATE_META: Record<CanvasState, StateMeta> = {
  idle: { state: 'idle', icon: '○', color: 'muted', zh: '空闲', en: 'Idle' },
  running: { state: 'running', icon: '▶', color: 'accent', zh: '运行中', en: 'Running' },
  waiting: { state: 'waiting', icon: '⏳', color: 'info', zh: '等待外部', en: 'Waiting' },
  attention: { state: 'attention', icon: '✋', color: 'warning', zh: '需要你处理', en: 'Needs you' },
  failed: { state: 'failed', icon: '✕', color: 'danger', zh: '失败', en: 'Failed' },
  done: { state: 'done', icon: '✓', color: 'success', zh: '已完成', en: 'Done' },
  offline: { state: 'offline', icon: '⚡', color: 'muted', zh: '失联', en: 'Offline' },
}

export const STATE_ORDER: CanvasState[] = ['attention', 'running', 'failed', 'waiting', 'done', 'idle', 'offline']

/** Raw agent states Orca reports (`working | blocked | waiting | done`) → canvas state.
 *  `blocked` and `waiting` both mean the agent needs a person for some agents; `waiting` maps
 *  to 需要你处理 only when there is an ask/gate, which the worker decides; here it is 等待外部. */
export function fromAgentState(raw: string | null | undefined): CanvasState {
  switch (raw) {
    case 'working':
      return 'running'
    case 'blocked':
      return 'attention'
    case 'waiting':
      return 'waiting'
    case 'done':
      return 'done'
    default:
      return 'idle'
  }
}

/** `done` with a failure outcome reads as 失败, not 已完成. */
export function fromAgentOutcome(state: CanvasState, outcome?: string | null): CanvasState {
  if (state === 'done' && (outcome === 'failure' || outcome === 'interruption')) return 'failed'
  return state
}

export function isLive(s: CanvasState): boolean {
  return s === 'running' || s === 'attention'
}
