/**
 * Universal device name validation, visual-width measurement, and truncation.
 * Mirrors `linxiq-remote/products/remote-server/src/util/device-name.ts`:
 * - Max 7 Chinese/wide characters OR 16 ASCII/half-width characters (wide=2, narrow=1, width<=16 & wideCount<=7)
 * - No '/' or ASCII control characters (0x00..0x1F, 0x7F)
 */

export const MAX_DEVICE_NAME_WIDE = 7
export const MAX_DEVICE_NAME_WIDTH = 16

export function isWideDeviceNameChar(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

export function measureDeviceName(raw) {
  const trimmed = String(raw ?? '').trim()
  let wideCount = 0
  let width = 0
  let codePoints = 0
  for (const ch of trimmed) {
    const cp = ch.codePointAt(0)
    codePoints += 1
    if (isWideDeviceNameChar(cp)) {
      wideCount += 1
      width += 2
    } else {
      width += 1
    }
  }
  return { trimmed, wideCount, width, codePoints }
}

export function validateDeviceName(raw) {
  const { trimmed, wideCount, width } = measureDeviceName(raw)
  if (!trimmed) {
    return {
      ok: false,
      code: 'EMPTY',
      message: '设备名称不能为空（最多 7 个汉字或 16 个英文/数字字符）。',
      wideCount,
      width,
    }
  }
  if (/[\x00-\x1f\x7f/]/.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_CHAR',
      message: '设备名称不能包含 "/" 或控制字符。',
      wideCount,
      width,
    }
  }
  if (wideCount > MAX_DEVICE_NAME_WIDE || width > MAX_DEVICE_NAME_WIDTH) {
    return {
      ok: false,
      code: 'TOO_LONG',
      message: `设备名称过长：最多 ${MAX_DEVICE_NAME_WIDE} 个汉字或 ${MAX_DEVICE_NAME_WIDTH} 个英文/数字字符（当前 ${wideCount} 汉字 / 宽度 ${width}）。`,
      wideCount,
      width,
    }
  }
  return { ok: true, value: trimmed, wideCount, width }
}

export function truncateDeviceName(raw, reserveWidth = 0) {
  const cleaned = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\//g, '-')
    .trim()
  if (!cleaned) return 'linxiq-device'.slice(0, Math.max(1, MAX_DEVICE_NAME_WIDTH - Math.max(0, reserveWidth)))
  const maxWidth = Math.max(2, MAX_DEVICE_NAME_WIDTH - Math.max(0, reserveWidth))
  let out = ''
  let wideCount = 0
  let width = 0
  let truncated = false
  for (const ch of cleaned) {
    const cp = ch.codePointAt(0)
    const wide = isWideDeviceNameChar(cp)
    const nextWide = wideCount + (wide ? 1 : 0)
    const nextWidth = width + (wide ? 2 : 1)
    if (nextWide > MAX_DEVICE_NAME_WIDE || nextWidth > maxWidth) {
      truncated = true
      break
    }
    out += ch
    wideCount = nextWide
    width = nextWidth
  }
  const normalized = truncated ? out.replace(/[-\s._]+$/, '').trim() || out.trim() : out.trim()
  return normalized || 'linxiq-device'
}
