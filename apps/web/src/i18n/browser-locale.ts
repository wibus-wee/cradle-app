import type { SupportedLocale } from './locales'
import {
  DEFAULT_LOCALE,
  isRtl,
  LOCALE_COOKIE,
  LOCALE_QUERY_PARAM,
  LOCALE_STORAGE_KEY,
  matchSupportedLocale,
  resolveBrowserLanguage,
} from './locales'

const COOKIE_MAX_AGE_SECONDS = 365 * 86400

function readCookie(name: string): string | null {
  const match = document.cookie
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith(`${name}=`))

  if (!match) {
    return null
  }

  return decodeURIComponent(match.slice(name.length + 1))
}

function readStoredLocale(): string | null {
  try {
    return window.localStorage.getItem(LOCALE_STORAGE_KEY)
  }
  catch {
    return null
  }
}

function writeStoredLocale(locale: SupportedLocale): void {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  }
  catch {
  }
}

export function writeLocaleCookie(locale: SupportedLocale): void {
  const secure = window.location.protocol === 'https:' ? ';secure' : ''
  document.cookie = [
    `${LOCALE_COOKIE}=${encodeURIComponent(locale)}`,
    'path=/',
    `max-age=${COOKIE_MAX_AGE_SECONDS}`,
    'samesite=lax',
  ].join(';') + secure
}

export function writeLocalePreference(locale: SupportedLocale): void {
  writeStoredLocale(locale)
  writeLocaleCookie(locale)
}

export function applyDocumentLocale(locale: SupportedLocale): void {
  document.documentElement.lang = locale
  document.documentElement.dir = isRtl(locale) ? 'rtl' : 'ltr'
}

export function resolveInitialLocale(): SupportedLocale {
  const url = new URL(window.location.href)
  const queryLocale = url.searchParams.get(LOCALE_QUERY_PARAM)
  const storedLocale = readStoredLocale()
  const cookieLocale = readCookie(LOCALE_COOKIE)
  const queryMatch = matchSupportedLocale(queryLocale)
  const storedMatch = matchSupportedLocale(storedLocale)
  const cookieMatch = matchSupportedLocale(cookieLocale)
  const browserLocale = resolveBrowserLanguage(navigator.languages ?? [navigator.language].filter(Boolean))

  const resolvedLocale = queryMatch ?? storedMatch ?? cookieMatch ?? browserLocale ?? DEFAULT_LOCALE

  writeLocalePreference(resolvedLocale)
  applyDocumentLocale(resolvedLocale)
  return resolvedLocale
}
