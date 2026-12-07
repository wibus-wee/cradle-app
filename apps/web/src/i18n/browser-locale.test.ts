import { afterEach, describe, expect, it } from 'vitest'

import { resolveInitialLocale } from './browser-locale'
import { LOCALE_COOKIE, LOCALE_QUERY_PARAM, LOCALE_STORAGE_KEY } from './locales'

function setNavigatorLanguages(languages: readonly string[]): void {
  Object.defineProperty(window.navigator, 'languages', {
    configurable: true,
    value: languages,
  })
}

function setUrl(query: string): void {
  window.history.replaceState(null, '', `/${query}`)
}

function setLocaleCookie(value: string): void {
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(value)};path=/`
}

afterEach(() => {
  window.localStorage.clear()
  document.cookie = `${LOCALE_COOKIE}=;path=/;max-age=0`
  document.documentElement.lang = ''
  document.documentElement.dir = ''
  setUrl('')
  setNavigatorLanguages(['en-US'])
})

describe('browser locale bootstrap', () => {
  it('lets query locale override a valid stored locale', () => {
    setUrl(`?${LOCALE_QUERY_PARAM}=zh-CN`)
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    setNavigatorLanguages(['ja-JP'])

    expect(resolveInitialLocale()).toBe('zh-CN')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(document.cookie).toContain(`${LOCALE_COOKIE}=zh-CN`)
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('lets a stored locale override cookie and browser language', () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
    setLocaleCookie('en-US')
    setNavigatorLanguages(['ja-JP'])

    expect(resolveInitialLocale()).toBe('zh-CN')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(document.cookie).toContain(`${LOCALE_COOKIE}=zh-CN`)
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('lets a valid cookie override browser language and migrates it into local storage', () => {
    setLocaleCookie('es-ES')
    setNavigatorLanguages(['zh-CN'])

    expect(resolveInitialLocale()).toBe('es-ES')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('es-ES')
    expect(document.cookie).toContain(`${LOCALE_COOKIE}=es-ES`)
    expect(document.documentElement.lang).toBe('es-ES')
  })

  it('falls through unsupported stored and cookie locales to browser language', () => {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'fr-FR')
    setLocaleCookie('fr-FR')
    setNavigatorLanguages(['ja-JP'])

    expect(resolveInitialLocale()).toBe('ja-JP')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('ja-JP')
    expect(document.cookie).toContain(`${LOCALE_COOKIE}=ja-JP`)
    expect(document.documentElement.lang).toBe('ja-JP')
  })

  it('falls through unsupported query to a supported locale before writing the preference', () => {
    setUrl(`?${LOCALE_QUERY_PARAM}=fr-FR`)
    window.localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
    setNavigatorLanguages(['ja-JP'])

    expect(resolveInitialLocale()).toBe('zh-CN')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN')
    expect(document.cookie).toContain(`${LOCALE_COOKIE}=zh-CN`)
    expect(document.documentElement.lang).toBe('zh-CN')
  })
})
