export const MAX_DEVICE_NAME_LENGTH = 64
export const UNNAMED_DEVICE = 'Nearby device'

// Control characters, unpaired surrogates, and the marks that change the
// direction of the text around them.
const UNPRINTABLE = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u

// Makes the name another device gave itself fit to show in menus,
// notifications and logs. Only for display: signatures cover the name as sent.
export function sanitizeDeviceName(value, fallback = UNNAMED_DEVICE) {
  if (typeof value !== 'string') {
    return fallback
  }
  const text = value.replace(/\s+/g, ' ').replace(UNPRINTABLE, '').trim()
  // By code point, so an emoji is never cut in half.
  const name = [...text].slice(0, MAX_DEVICE_NAME_LENGTH).join('').trim()
  return VISIBLE.test(name) ? name : fallback
}
