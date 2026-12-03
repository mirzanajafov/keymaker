export interface Series {
  name: string
  points: readonly { x: number; y: number }[]
}

export interface LineChart {
  title: string
  subtitle: string
  x: { title: string; ticks: readonly { at: number; label: string }[] }
  y: { title: string; step: number }
  series: readonly Series[]
  value: (y: number) => string
}

export interface Theme {
  name: 'light' | 'dark'
  page: string
  ink: string
  secondaryInk: string
  grid: string
  baseline: string
  series: readonly string[]
}

export const light: Theme = {
  name: 'light',
  page: '#ffffff',
  ink: '#0b0b0b',
  secondaryInk: '#52514e',
  grid: '#e1e0d9',
  baseline: '#c3c2b7',
  series: ['#2a78d6', '#eb6834', '#1baf7a'],
}

const dark: Theme = {
  name: 'dark',
  page: '#0d1117',
  ink: '#f0efec',
  secondaryInk: '#c3c2b7',
  grid: '#2c2c2a',
  baseline: '#383835',
  series: ['#3987e5', '#d95926', '#199e70'],
}

export const themes = [light, dark]

const width = 720
const left = 56
const right = 184
const top = 104
const plotWidth = width - left - right
const plotHeight = 220
const height = top + plotHeight + 56
const labelGap = 15
const font = "system-ui, -apple-system, 'Segoe UI', sans-serif"

const at = (coordinate: number) => coordinate.toFixed(1)
const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function lineChart(chart: LineChart, theme: Theme): string {
  const ys = chart.series.flatMap(({ points }) => points.map(({ y }) => y))
  const yMax = chart.y.step * Math.ceil(Math.max(...ys) / chart.y.step)
  const firstTick = chart.x.ticks[0]
  const lastTick = chart.x.ticks.at(-1)
  if (firstTick === undefined || lastTick === undefined) throw new Error(`"${chart.title}" has no x ticks`)
  const xOf = (x: number) => left + ((x - firstTick.at) / (lastTick.at - firstTick.at)) * plotWidth
  const yOf = (y: number) => top + plotHeight - (y / yMax) * plotHeight

  const colored = chart.series.map((series, index) => {
    const color = theme.series[index]
    const last = series.points.at(-1)
    if (color === undefined || last === undefined) throw new Error(`"${chart.title}" has more series than colours or a series without points`)
    return { ...series, color, last }
  })
  const ends = colored.map(({ name, last }) => ({ name, y: yOf(last.y) })).sort((first, second) => first.y - second.y)
  for (const [index, end] of ends.entries()) {
    const above = ends[index - 1]
    if (above !== undefined && end.y - above.y < labelGap) throw new Error(`"${chart.title}": the end labels of ${above.name} and ${end.name} would overlap`)
  }

  const gridSteps = Array.from({ length: yMax / chart.y.step + 1 }, (_, index) => index * chart.y.step)
  const legend = colored.map(({ name, color }, index) => {
    const x = colored.slice(0, index).reduce((start, before) => start + 42 + before.name.length * 7, 0)
    return `<line x1="${at(x)}" y1="64" x2="${at(x + 16)}" y2="64" stroke="${color}" stroke-width="2" stroke-linecap="round"/><text x="${at(x + 22)}" y="68" font-size="12" fill="${theme.secondaryInk}">${escaped(name)}</text>`
  })

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(width)}" height="${String(height)}" viewBox="0 0 ${String(width)} ${String(height)}" role="img" font-family="${font}">`,
    `<title>${escaped(chart.title)}</title>`,
    `<text x="0" y="20" font-size="15" font-weight="600" fill="${theme.ink}">${escaped(chart.title)}</text>`,
    `<text x="0" y="42" font-size="12" fill="${theme.secondaryInk}">${escaped(chart.subtitle)}</text>`,
    ...legend,
    `<text x="0" y="${at(top - 16)}" font-size="12" fill="${theme.secondaryInk}">${escaped(chart.y.title)}</text>`,
    ...gridSteps.map((step) => {
      const y = at(yOf(step))
      const stroke = step === 0 ? theme.baseline : theme.grid
      return `<line x1="${String(left)}" y1="${y}" x2="${String(left + plotWidth)}" y2="${y}" stroke="${stroke}" stroke-width="1"/><text x="${String(left - 8)}" y="${at(yOf(step) + 4)}" font-size="12" text-anchor="end" style="font-variant-numeric: tabular-nums" fill="${theme.secondaryInk}">${step.toLocaleString('en-US')}</text>`
    }),
    ...chart.x.ticks.map(
      (tick) =>
        `<text x="${at(xOf(tick.at))}" y="${String(top + plotHeight + 20)}" font-size="12" text-anchor="middle" style="font-variant-numeric: tabular-nums" fill="${theme.secondaryInk}">${escaped(tick.label)}</text>`,
    ),
    `<text x="${at(left + plotWidth / 2)}" y="${String(top + plotHeight + 44)}" font-size="12" text-anchor="middle" fill="${theme.secondaryInk}">${escaped(chart.x.title)}</text>`,
    ...colored.map(
      ({ points, color }) =>
        `<polyline points="${points.map(({ x, y }) => `${at(xOf(x))},${at(yOf(y))}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
    ),
    ...colored.flatMap(({ points, color }) =>
      points.map(({ x, y }) => `<circle cx="${at(xOf(x))}" cy="${at(yOf(y))}" r="4" fill="${color}" stroke="${theme.page}" stroke-width="2"/>`),
    ),
    ...colored.map(
      ({ name, last }) =>
        `<text x="${at(xOf(last.x) + 10)}" y="${at(yOf(last.y) + 4)}" font-size="12"><tspan font-weight="600" fill="${theme.ink}">${escaped(name)}</tspan><tspan fill="${theme.secondaryInk}"> ${escaped(chart.value(last.y))}</tspan></text>`,
    ),
    '</svg>',
    '',
  ].join('\n')
}
