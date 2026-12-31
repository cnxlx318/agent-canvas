const fs = require('fs')
const glob = fs.readdirSync('out/renderer/assets').find((n) => n.startsWith('AgentIcon-') && n.endsWith('.js'))
const chunk = fs.readFileSync('out/renderer/assets/' + glob, 'utf8')

// SVG icons: function NAME(e){ ... viewBox:`...` ... d:`...` ... }
const paths = new Map()
const re = /function ([A-Za-z_$]+)\(e\)\{/g
let m
while ((m = re.exec(chunk)) !== null) {
  const seg = chunk.slice(m.index, m.index + 3000)
  const vb = /viewBox:`([^`]+)`/.exec(seg)?.[1]
  const d = /d:`([^`]+)`/.exec(seg)?.[1]
  if (d && vb) paths.set(m[1], { vb, d })
}
const branch = (name) => {
  const re2 = new RegExp('n===`' + name + '`[^{]*\\{let e;return [^{}]*?jsx\\(([A-Za-z_$]+),')
  const hit = re2.exec(chunk)
  return hit ? paths.get(hit[1]) : undefined
}
// Pi uses two paths (evenodd outer + inner square). Grab both.
const piSeg = chunk.slice(chunk.indexOf('function p(e){'), chunk.indexOf('function p(e){') + 1200)
const piPaths = [...piSeg.matchAll(/d:`([^`]+)`/g)].map((x) => x[1])

const out = { svg: {}, png: {} }
const claude = branch('claude')
if (claude) out.svg.claude = { vb: '0 0 24 24', d: claude, fill: '#D97757' }
const codex = branch('codex')
if (codex) out.svg.codex = { vb: '0 0 24 24', d: codex }
const omp = paths.get('m')
if (omp) out.svg.omp = omp
const pi = paths.get('p')
if (pi) out.svg.pi = { vb: pi.vb, d: piPaths[0], d2: piPaths[1] ?? null }
const pngRe = /([a-z-]+):`data:image\/png;base64,([^`]+)`/g
let pm
while ((pm = pngRe.exec(chunk)) !== null) {
  if (['openclaw', 'dsh', 'zcode'].includes(pm[1])) out.png[pm[1]] = pm[2]
}
fs.writeFileSync(require('node:path').join(__dirname, '..', 'orca-icons.json'), JSON.stringify(out))
console.log('svg:', Object.keys(out.svg).join(','), '| png:', Object.keys(out.png).join(','))
