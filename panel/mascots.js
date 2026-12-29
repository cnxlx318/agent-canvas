// Orca 官方 bot 吉祥物头像（mascot:A1…T1，共 20 款，webp 原图 base64 快照，取自 Orca 安装包
// app.asar.unpacked/renderer/assets/bot-mascots/）。bot.json 里存的是 `mascot:<键>`，画布按
// 这个键渲染头像。Orca 更新后 worker 会重扒新图覆盖 storage（见 worker.ts syncBotMascots）。
/* global orca */
'use strict'

import {
  MASCOT_A1, MASCOT_B1, MASCOT_D1, MASCOT_E1, MASCOT_F1, MASCOT_G1, MASCOT_H1, MASCOT_H2,
  MASCOT_I1, MASCOT_J1, MASCOT_K2, MASCOT_L2, MASCOT_M1, MASCOT_N1, MASCOT_O1, MASCOT_P3,
  MASCOT_Q1, MASCOT_R3, MASCOT_S2, MASCOT_T1,
} from './mascot-data.js'

const FALLBACK = {
  A1: MASCOT_A1, B1: MASCOT_B1, D1: MASCOT_D1, E1: MASCOT_E1, F1: MASCOT_F1,
  G1: MASCOT_G1, H1: MASCOT_H1, H2: MASCOT_H2, I1: MASCOT_I1, J1: MASCOT_J1,
  K2: MASCOT_K2, L2: MASCOT_L2, M1: MASCOT_M1, N1: MASCOT_N1, O1: MASCOT_O1,
  P3: MASCOT_P3, Q1: MASCOT_Q1, R3: MASCOT_R3, S2: MASCOT_S2, T1: MASCOT_T1,
}

let cache = null

async function loadMascots() {
  if (cache) return cache
  try {
    const synced = await orca.storage.get('botMascots')
    cache = synced && typeof synced === 'object' && Object.keys(synced).length > 0 ? synced : FALLBACK
  } catch {
    cache = FALLBACK
  }
  return cache
}

/** bot.json 的 avatar 字段（`mascot:F1`）→ data URI；没有则 null。 */
export async function mascotAvatar(avatar) {
  const m = /^mascot:([A-Za-z0-9]+)$/.exec(String(avatar ?? ''))
  if (!m) return null
  const mascots = await loadMascots()
  const b64 = mascots[m[1]]
  return b64 ? `data:image/webp;base64,${b64}` : null
}
