// Orca 官方 agent 图标快照：SVG 路径取自 Orca renderer 的 AgentIcon chunk，
// PNG base64 是同 chunk 里 openclaw/dsh/zcode 的内嵌 data URI。
// Orca 更新后 worker 会重新扒取并覆盖 storage（modelIcons），这里只做兜底。
/* global orca */
'use strict'

export const CLAUDE_ICON =
  '<svg viewBox="0 0 24 24" fill="#D97757" aria-hidden="true">' +
  '<path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/>' +
  '</svg>'

export const CODEX_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
  '<path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/>' +
  '</svg>'

export const OMP_ICON =
  '<svg viewBox="0 0 64 64" aria-hidden="true">' +
  '<defs><linearGradient id="ompIconGrad" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0" stop-color="oklch(0.7 0.24 340)"/>' +
  '<stop offset=".5" stop-color="oklch(0.62 0.21 295)"/>' +
  '<stop offset="1" stop-color="oklch(0.81 0.14 200)"/>' +
  '</linearGradient></defs>' +
  '<path fill="url(#ompIconGrad)" d="M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z"/>' +
  '</svg>'

export const PI_ICON =
  '<svg viewBox="0 0 800 800" fill="currentColor" aria-hidden="true">' +
  '<path fillRule="evenodd" d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"/>' +
  '<path d="M517.36 400 H634.72 V634.72 H517.36 Z"/>' +
  '</svg>'

export const OPENCLAW_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAWlBMVEVHcEz1SEjmQEC6KyvVODjePDy2KSnMNDS5KirnQUH/TU3PNTXVODjFMDC8LCzaOjrBLi62KSnKMjLsQ0PlQEDfPT2wJiYAAAX+TEx/IyYaIiQBs6EA8tgDf3Rl2xrHAAAAC3RSTlMAwubmHmfFQqad5G1EcGwAAAKASURBVFiF7Zbbdp0gEIa3BkXkJKCoO+37v2Y5KKJBIW2vujoXWZno989Rwuv1zxns+6q5e9hUfQ8zAtVSLUsPUo9Av5iHVUEWzbLYJABskLMGguOvZVYtCNVKqdHYNE7TVCNUFDvKYdn40fITV4sqjw9N8DNvBBQhda6Be/7KW8RPnBNOCOkKcHDCA88tbyw5n1P6SsUKFx5jnCkD+uqv+R98RiHkn4zvBeRTFXUQcDkcvNPwvPy451HA+bqSmKfrSonnJb6dBQzx2Ty/ZzEGXltfE8dLSe/acBQwz58/PueNNwLe9wlIeldEE8aHPUD3BjLvC88bS291HwQmk/HP90z2AWDvU+z5gSZTgMf81TobW8MAufc3ng7DkOoCCgmMk1rf7zVaIGL9iB9SgzgtkP0RLyDxDdx5xi7Zowqh8wfAvyzg1kCHDxIZJNRRWXCyb8cnQJq3Am5P7fttKN4w3LxIcQHPxj0elq4VIPCSDgXxh4OnA3DjO3gW8dEXjGOeRTyzbYARLwt4xsfwvrAC4OAFT50gF57R433tzgbrS+cPYwHPBN55IfwUXDnWL4nvFDZebwvpXJMPL+SF2Hi9L6LjBR9LeSE8H1YRth9t97gAF94kb5DzJwlyC3TideJorjMLeOJTJ0rzDV6nzgOQWcAgYHid4M1XneNDfN0mBWBxfH3zj6Eq4B8SMF0o5FMz9IbK+Id7Sp1YwGsDkztwFJFbgKcCrME8n7njNDk+e1tsnhaogDcKDwtUwps+3POFV9VXl+ZL7ql7Eu3XBWpLw3sDju+6tu06x2fvuFdzAi4ovD8BcgLCC+jfEmB/QUD8kUBnzDcetvb3bwv8t3L7BfNfgkFrlV5BAAAAAElFTkSuQmCC'
export const DSH_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAJFBMVEVHcExNa/5Na/5Nav1Na/5Na/5Na/5Na/5Na/5Na/5Na/5Na/5wJ/S4AAAAC3RSTlMAx94TQvSsdluSJwUKMW4AAAIOSURBVFiF7VZJgsQgCHTB/f//najRAGI6mTlOc0pUyqIAVamvfe2l2T/6xJLfOUMypRQz/01Jn51yhghw7ATelWoO5tTxcx9ETqY7HSvHB2IdKx2GAOgfTBFMXwtCG/BUFT8+rZbcsQIqnUOAIQcAyO6HRcagR2Vj8k2kdIW3s6n83MRPMqWED/u3KM6o7RhwKNxMZjY2MinIZHYTzGBHNBJxbqxL6flwT/ID/8GBlUpX5wmBiUCiPdUVC3CLcCXQ9QzWFnloEVWM8bPAQv9PXn+kkqaOuK39ZHfUp3e3CC5atwDUfXFPLkXhQljGMIAruL/U2tYVHRizyADw/5JYH456zxQBGECgAMoSEqaup8lSDMArbqhog2rzuOMNBzALAC4Y3RkiJcnh3NgK530qzAEFQUTXRRCBRcG63q07CTGQJtEZK0sl6+JIdxY5qHChg7BszYPaHrWcrt5SWE+gZqzsxoUjASiptxa9rIzbTDrvYVnVMy5fvGnxF274k4JeZ9R64IkJP7vvkiEWPYjyE09+IBjGruZP5+v7TgCyzYiiBxUIv73SeBt9MuzanW+Jqxpkmeg2AVEYt+qF4NL2nTYRTMjWJoqHo9AbGXY3XF8fcUlKvV+Nn7yTtk4paDS5VXL3zmpEbA7H3eWM9lv/ynR3u+1YP4Twrx7ZwO5HE96/0SHq0xL85oX/tX9oPzfJQBauYBFiAAAAAElFTkSuQmCC'
export const ZCODE_ICON = 'data:image/png;base64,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'

export const PNG_FALLBACK = { openclaw: OPENCLAW_ICON, dsh: DSH_ICON, zcode: ZCODE_ICON }

export const GLYPH_FALLBACK = { claude: CLAUDE_ICON, codex: CODEX_ICON, omp: OMP_ICON, pi: PI_ICON }

let cache = null

/** Orca 安装目录（worker 会从这里重新扒图标）；panel 侧只读 storage 里的同步结果。 */
async function loadIcons() {
  if (cache) return cache
  try {
    const synced = await orca.storage.get('modelIcons')
    cache = synced && typeof synced === 'object' && Object.keys(synced).length > 0 ? synced : GLYPH_FALLBACK
  } catch {
    cache = GLYPH_FALLBACK
  }
  return cache
}

/** SVG 字符串，按 agent 键（claude/codex/omp/pi…）返回；没有则 null。 */
export async function iconFor(agent) {
  const icons = await loadIcons()
  return icons[agent] ?? null
}

/** 无 SVG 路径的 agent（openclaw/dsh/zcode）用 PNG data URI；有 SVG 优先 SVG。 */
export async function iconUri(agent) {
  const svg = await iconFor(agent)
  if (svg) return svg
  return PNG_FALLBACK[agent] ?? null
}

/** 模型 id → 显示名（Orca 的 label 优先，其次按 id 猜）。 */
const MODEL_NAMES = [
  [/^claude-opus/, 'Opus'],
  [/^claude-sonnet/, 'Sonnet'],
  [/^claude-haiku/, 'Haiku'],
  [/^claude-fable/, 'Fable'],
  [/^opus/, 'Opus'],
  [/^sonnet/, 'Sonnet'],
  [/^haiku/, 'Haiku'],
  [/^fable/, 'Fable'],
  [/^gpt-5\./, 'GPT-5'],
  [/^gpt/, 'GPT'],
  [/^deepseek/, 'DeepSeek'],
  [/^grok/, 'Grok'],
  [/^kimi/, 'Kimi'],
  [/^qwen/, 'Qwen'],
  [/^glm/, 'GLM'],
  [/^minimax/, 'MiniMax'],
  [/^omp/, 'OMP'],
]

export function modelLabel(modelId) {
  const id = String(modelId ?? '').toLowerCase()
  const hit = MODEL_NAMES.find(([re]) => re.test(id))
  return hit ? hit[1] : String(modelId ?? '')
}
