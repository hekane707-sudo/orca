import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as PairingKeychainModule from './pairing-keychain'

const fake = vi.hoisted(() => {
  const keychain = new Map<string, string>()
  const asyncStorage = new Map<string, string>()
  const platform: { OS: 'ios' | 'android' | 'web' } = { OS: 'ios' }
  const gets: { key: string; options?: Record<string, unknown> }[] = []
  const sets: { key: string; value: string; options?: Record<string, unknown> }[] = []
  let failNextSet = false
  let holdRead: { key: string; released: Promise<void>; release: () => void } | null = null
  const storeKey = (key: string, options?: { keychainService?: string }) =>
    `${options?.keychainService ?? ''}\0${key}`
  const secure = {
    getItemAsync: async (key: string, options?: { keychainService?: string }) => {
      gets.push({ key, ...(options ? { options } : {}) })
      const value = keychain.get(storeKey(key, options)) ?? null
      if (holdRead?.key === key) {
        const held = holdRead
        holdRead = null
        await held.released
      }
      return value
    },
    setItemAsync: async (key: string, value: string, options?: Record<string, unknown>) => {
      sets.push({ key, value, ...(options ? { options } : {}) })
      if (failNextSet) {
        failNextSet = false
        throw new Error('keychain busy')
      }
      keychain.set(storeKey(key, options as { keychainService?: string }), value)
    },
    deleteItemAsync: async (key: string, options?: { keychainService?: string }) => {
      keychain.delete(storeKey(key, options))
    }
  }
  const asyncStorageMock = {
    getItem: async (key: string) => asyncStorage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      asyncStorage.set(key, value)
    },
    removeItem: async (key: string) => {
      asyncStorage.delete(key)
    }
  }
  return {
    keychain,
    asyncStorage,
    platform,
    gets,
    sets,
    secure,
    asyncStorageMock,
    storeKey,
    failNextSet: (value: boolean) => {
      failNextSet = value
    },
    holdNextRead: (key: string) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      holdRead = { key, released: promise, release: resolve }
      return resolve
    },
    reset: () => {
      keychain.clear()
      asyncStorage.clear()
      gets.length = 0
      sets.length = 0
      platform.OS = 'ios'
      failNextSet = false
      holdRead = null
    }
  }
})

vi.mock('react-native', () => ({ Platform: fake.platform }))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: fake.asyncStorageMock }))
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  ...fake.secure
}))

const KEY = 'orca.test-item'
const AFTER_FIRST_UNLOCK = 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY'

async function loadKeychain(): Promise<typeof PairingKeychainModule> {
  vi.resetModules()
  return import('./pairing-keychain')
}

function flush(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setImmediate(resolve)
  return promise
}

beforeEach(() => {
  fake.reset()
})

describe('pairing keychain accessibility migration', () => {
  it('writes new items with AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY', async () => {
    const { writePairingKeychainItem } = await loadKeychain()
    await writePairingKeychainItem(KEY, 'secret')
    expect(fake.sets).toEqual([
      {
        key: KEY,
        value: 'secret',
        options: { keychainAccessible: AFTER_FIRST_UNLOCK }
      }
    ])
  })

  it('resaves a read item with the current accessibility once per launch', async () => {
    fake.keychain.set(fake.storeKey(KEY), 'secret')
    const { readPairingKeychainItem } = await loadKeychain()
    expect(await readPairingKeychainItem(KEY)).toBe('secret')
    await flush()
    expect(fake.sets).toEqual([
      {
        key: KEY,
        value: 'secret',
        options: { keychainAccessible: AFTER_FIRST_UNLOCK }
      }
    ])
    expect(await readPairingKeychainItem(KEY)).toBe('secret')
    await flush()
    expect(fake.sets).toHaveLength(1)
  })

  it('does not resurrect an item deleted while its read was in flight', async () => {
    fake.keychain.set(fake.storeKey(KEY), 'secret')
    const release = fake.holdNextRead(KEY)
    const { deletePairingKeychainItem, readPairingKeychainItem } = await loadKeychain()
    const reading = readPairingKeychainItem(KEY)
    await flush()
    await deletePairingKeychainItem(KEY)
    release()
    expect(await reading).toBe('secret')
    await flush()
    expect(fake.sets).toHaveLength(0)
    expect(fake.keychain.has(fake.storeKey(KEY))).toBe(false)
  })

  it('retries the resave on a later read after a keychain write failure', async () => {
    fake.keychain.set(fake.storeKey(KEY), 'secret')
    const { readPairingKeychainItem } = await loadKeychain()
    fake.failNextSet(true)
    expect(await readPairingKeychainItem(KEY)).toBe('secret')
    await flush()
    expect(fake.sets).toHaveLength(1)
    expect(await readPairingKeychainItem(KEY)).toBe('secret')
    await flush()
    expect(fake.sets).toHaveLength(2)
    expect(fake.keychain.get(fake.storeKey(KEY))).toBe('secret')
  })

  it('does not rewrite read items on Android', async () => {
    fake.platform.OS = 'android'
    fake.keychain.set(fake.storeKey(KEY), 'secret')
    const { readPairingKeychainItem } = await loadKeychain()
    expect(await readPairingKeychainItem(KEY)).toBe('secret')
    await flush()
    expect(fake.sets).toHaveLength(0)
  })
})
