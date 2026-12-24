export function formattedTime(time: string | null) {
  return time ? new Date(time).toLocaleString('de-DE') : '—'
}

export function bytes(value: number | null) {
  if (value === null) return 'N/A'
  const unit = value >= 2 ** 30 ? 'GiB' : value >= 2 ** 20 ? 'MiB' : 'B'
  const factor = unit === 'GiB' ? 2 ** 30 : unit === 'MiB' ? 2 ** 20 : 1
  return `${(value / factor).toLocaleString('de-DE', { maximumFractionDigits: 2 })} ${unit}`
}

export function quantity(value: number | null, unit: string) {
  return value === null ? 'N/A' : `${value.toLocaleString('de-DE', { maximumFractionDigits: 1 })} ${unit}`
}
