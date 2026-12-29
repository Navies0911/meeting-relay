import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, userInfo } from 'node:os'
import { dirname } from 'node:path'
import type { SecretKeyName, SecretStatus } from '@shared/types'
import {
  atomicWriteFileSync,
  ensureBaseDirectories,
  getSecretsKeyPath,
  getSecretsPath,
  resolveDefaultStorageRoot
} from './paths'

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface SecretStoreOptions {
  dataRoot?: string
  secretsPath?: string
  keyPath?: string
  /**
   * Optional explicit adapter for Electron `safeStorage`.
   * Pass `null` to force encrypted-file fallback (useful in tests).
   */
  safeStorage?: SafeStorageAdapter | null
}

type SecretBackend = 'safeStorage' | 'encryptedFile'

interface StoredSecretEntry {
  backend: SecretBackend
  payload: string
}

interface SecretsEnvelope {
  version: 1
  entries: Partial<Record<SecretKeyName, StoredSecretEntry>>
}

const AES_ALGORITHM = 'aes-256-gcm'
const AES_IV_BYTES = 12
const AES_AUTH_TAG_BYTES = 16
const KEY_FILE_BYTES = 32
const HKDF_INFO = Buffer.from('meeting-relay:secret-store:v1', 'utf8')

function tryLoadElectronSafeStorage(): SafeStorageAdapter | null {
  // Only load Electron's safeStorage when actually running inside an Electron process.
  // In standalone Node / Vitest, `require('electron')` resolves to the binary path string.
  if (typeof process.versions.electron !== 'string') {
    return null
  }
  try {
    const req = createRequire(import.meta.url)
    const electronMod = req('electron') as { safeStorage?: SafeStorageAdapter } | string
    if (
      typeof electronMod === 'object' &&
      electronMod !== null &&
      electronMod.safeStorage &&
      typeof electronMod.safeStorage.isEncryptionAvailable === 'function' &&
      typeof electronMod.safeStorage.encryptString === 'function' &&
      typeof electronMod.safeStorage.decryptString === 'function'
    ) {
      return electronMod.safeStorage
    }
  } catch {
    // Ignore and fall back to encryptedFile backend
  }
  return null
}

function getMachineUserSalt(): Buffer {
  let username = 'unknown-user'
  try {
    username = userInfo().username || username
  } catch {
    username = process.env.USER || process.env.USERNAME || username
  }
  let host = 'localhost'
  try {
    host = hostname() || host
  } catch {
    // Fallback to default host
  }
  return Buffer.from(`${username}@${host}`, 'utf8')
}

export class SecretStore {
  private readonly secretsPath: string
  private readonly keyPath: string
  private readonly safeStorageAdapter: SafeStorageAdapter | null
  private envelope: SecretsEnvelope

  constructor(options?: SecretStoreOptions) {
    const root = options?.dataRoot ?? resolveDefaultStorageRoot()
    this.secretsPath = options?.secretsPath ?? getSecretsPath(root)
    this.keyPath = options?.keyPath ?? getSecretsKeyPath(root)
    ensureBaseDirectories(dirname(this.secretsPath))

    if (options && 'safeStorage' in options) {
      this.safeStorageAdapter = options.safeStorage ?? null
    } else {
      this.safeStorageAdapter = tryLoadElectronSafeStorage()
    }

    this.envelope = this.loadEnvelope()
  }

  getSecretsPath(): string {
    return this.secretsPath
  }

  getStorageBackend(): SecretBackend {
    if (this.safeStorageAdapter) {
      try {
        if (this.safeStorageAdapter.isEncryptionAvailable()) {
          return 'safeStorage'
        }
      } catch {
        // Fall back safely when OS keyring is unavailable
      }
    }
    return 'encryptedFile'
  }

  getStatus(): SecretStatus {
    return {
      hasAsrApiKey: this.has('asrApiKey'),
      hasAiApiKey: this.has('aiApiKey'),
      hasFeishuAppSecret: this.has('feishuAppSecret'),
      storageBackend: this.getStorageBackend()
    }
  }

  has(key: SecretKeyName): boolean {
    const value = this.get(key)
    return value !== null && value.length > 0
  }

  get(key: SecretKeyName): string | null {
    const entry = this.envelope.entries[key]
    if (!entry || !entry.payload) {
      return null
    }

    try {
      if (entry.backend === 'safeStorage') {
        if (!this.safeStorageAdapter) {
          return null
        }
        const cipherBuf = Buffer.from(entry.payload, 'base64')
        return this.safeStorageAdapter.decryptString(cipherBuf)
      }
      return this.decryptWithLocalKey(key, entry.payload)
    } catch {
      return null
    }
  }

  set(key: SecretKeyName, value: string): SecretStatus {
    const trimmed = value.trim()
    if (!trimmed) {
      return this.delete(key)
    }

    const backend = this.getStorageBackend()
    if (backend === 'safeStorage' && this.safeStorageAdapter) {
      const encrypted = this.safeStorageAdapter.encryptString(trimmed)
      this.envelope.entries[key] = {
        backend: 'safeStorage',
        payload: Buffer.from(encrypted).toString('base64')
      }
    } else {
      this.envelope.entries[key] = {
        backend: 'encryptedFile',
        payload: this.encryptWithLocalKey(key, trimmed)
      }
    }

    this.persistEnvelope()
    return this.getStatus()
  }

  delete(key: SecretKeyName): SecretStatus {
    if (key in this.envelope.entries) {
      delete this.envelope.entries[key]
      this.persistEnvelope()
    }
    return this.getStatus()
  }

  copy(from: SecretKeyName, to: SecretKeyName): SecretStatus {
    if (from === to) {
      return this.getStatus()
    }
    const value = this.get(from)
    if (!value || !value.trim()) {
      return this.getStatus()
    }
    return this.set(to, value)
  }

  private loadEnvelope(): SecretsEnvelope {
    if (!existsSync(this.secretsPath)) {
      return { version: 1, entries: {} }
    }
    try {
      const text = readFileSync(this.secretsPath, 'utf8')
      const parsed = JSON.parse(text) as Partial<SecretsEnvelope>
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return {
          version: 1,
          entries: { ...parsed.entries }
        }
      }
    } catch {
      // Corrupt or unreadable file: start clean without throwing
    }
    return { version: 1, entries: {} }
  }

  private persistEnvelope(): void {
    atomicWriteFileSync(this.secretsPath, `${JSON.stringify(this.envelope, null, 2)}\n`, {
      mode: 0o600
    })
  }

  private getOrCreateDerivedKey(): Buffer {
    let masterKey: Buffer
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, 'utf8').trim()
      const decoded = Buffer.from(hex, 'hex')
      if (decoded.length === KEY_FILE_BYTES) {
        masterKey = decoded
        if (process.platform !== 'win32') {
          try {
            chmodSync(this.keyPath, 0o600)
          } catch {
            // Best-effort permission hardening
          }
        }
      } else {
        masterKey = randomBytes(KEY_FILE_BYTES)
        atomicWriteFileSync(this.keyPath, masterKey.toString('hex'), { mode: 0o600 })
      }
    } else {
      masterKey = randomBytes(KEY_FILE_BYTES)
      atomicWriteFileSync(this.keyPath, masterKey.toString('hex'), { mode: 0o600 })
    }

    const derived = hkdfSync('sha256', masterKey, getMachineUserSalt(), HKDF_INFO, 32)
    return Buffer.from(derived)
  }

  private encryptWithLocalKey(keyName: SecretKeyName, plainText: string): string {
    const aesKey = this.getOrCreateDerivedKey()
    const iv = randomBytes(AES_IV_BYTES)
    const cipher = createCipheriv(AES_ALGORITHM, aesKey, iv)
    cipher.setAAD(Buffer.from(keyName, 'utf8'))

    const ciphertext = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()])
    const authTag = cipher.getAuthTag()
    return Buffer.concat([iv, authTag, ciphertext]).toString('base64')
  }

  private decryptWithLocalKey(keyName: SecretKeyName, payloadBase64: string): string {
    const packed = Buffer.from(payloadBase64, 'base64')
    if (packed.length < AES_IV_BYTES + AES_AUTH_TAG_BYTES) {
      throw new Error('Invalid encrypted secret payload')
    }

    const aesKey = this.getOrCreateDerivedKey()
    const iv = packed.subarray(0, AES_IV_BYTES)
    const authTag = packed.subarray(AES_IV_BYTES, AES_IV_BYTES + AES_AUTH_TAG_BYTES)
    const ciphertext = packed.subarray(AES_IV_BYTES + AES_AUTH_TAG_BYTES)

    const decipher = createDecipheriv(AES_ALGORITHM, aesKey, iv)
    decipher.setAAD(Buffer.from(keyName, 'utf8'))
    decipher.setAuthTag(authTag)

    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return plain.toString('utf8')
  }
}
