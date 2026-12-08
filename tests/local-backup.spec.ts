import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { BACKUP_FORMAT, MAX_BACKUP_BYTES, type ProfileBackup } from '../src/backup.ts'
import { trustedLocalFolderRequest } from '../src/restart.ts'
import {
  clearLocalBackupConfig,
  LOCAL_BACKUP_FILENAME,
  LocalBackupError,
  localBackupConfigFile,
  readLocalBackupState,
  readLocalFolderBackup,
  saveLocalBackupDir,
  validateLocalBackupDir,
  writeLocalFolderBackup,
} from '../src/local-backup.ts'

function sampleBackup(): ProfileBackup {
  return {
    format: BACKUP_FORMAT,
    version: 0.2,
    createdAt: '2026-12-08T00:00:00.000Z',
    profile: 'default',
    files: [
      { path: 'package.json', json: { name: 'dsh-profile', dependencies: { dshmarket: '^1.0.0' } } },
    ],
  }
}

function expectCode(fn: () => unknown, code: LocalBackupError['code']): void {
  try {
    fn()
    throw new Error(`expected LocalBackupError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(LocalBackupError)
    expect((error as LocalBackupError).code).toBe(code)
  }
}

describe('local folder backup (#1336)', () => {
  let root: string
  let homeDir: string
  let configFile: string
  let backupDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dsh-local-backup-'))
    homeDir = join(root, 'dsh-home')
    configFile = localBackupConfigFile(homeDir)
    backupDir = join(root, 'sync-folder')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('validates backup directories strictly', () => {
    expectCode(() => validateLocalBackupDir(''), 'invalid-path')
    expectCode(() => validateLocalBackupDir('relative/path'), 'invalid-path')
    expectCode(() => validateLocalBackupDir(parse(backupDir).root), 'invalid-path')
    expectCode(() => validateLocalBackupDir(join(root, 'does-not-exist')), 'not-found')

    const filePath = join(root, 'not-a-dir.txt')
    writeFileSync(filePath, 'hi')
    expectCode(() => validateLocalBackupDir(filePath), 'not-directory')

    const valid = validateLocalBackupDir(backupDir, { requireWritable: true })
    expect(valid).toContain('sync-folder')
  })

  it('stores config outside the profile under <DSH_HOME>/dsh-market/local-backup.json', () => {
    expect(configFile).toBe(join(homeDir, 'dsh-market', 'local-backup.json'))
    expect(readLocalBackupState(configFile)).toEqual({
      dir: null,
      hasFile: false,
      lastBackupAt: null,
    })

    const saved = saveLocalBackupDir(backupDir, configFile)
    expect(saved.dir).toContain('sync-folder')
    expect(saved.hasFile).toBe(false)
    expect(saved.lastBackupAt).toBeNull()

    const state = readLocalBackupState(configFile)
    expect(state).toEqual(saved)

    clearLocalBackupConfig(configFile)
    expect(readLocalBackupState(configFile)).toEqual({
      dir: null,
      hasFile: false,
      lastBackupAt: null,
    })
  })

  it('writes atomically, reads back validated backup, and tracks lastBackupAt', () => {
    const written = writeLocalFolderBackup(backupDir, sampleBackup(), configFile)
    expect(written.file).toBe(join(written.dir, LOCAL_BACKUP_FILENAME))
    expect(lstatSync(written.file).isFile()).toBe(true)
    if (process.platform !== 'win32') {
      expect(lstatSync(written.file).mode & 0o777).toBe(0o600)
    }

    const state = readLocalBackupState(configFile)
    expect(state).toMatchObject({ dir: written.dir, hasFile: true, lastBackupAt: written.lastBackupAt })

    const read = readLocalFolderBackup(backupDir)
    expect(read.backup.profile).toBe('default')
    expect(read.backup.files[0]).toMatchObject({ path: 'package.json' })
  })

  it('refuses symlink targets on write and read', () => {
    const outside = join(root, 'outside.json')
    writeFileSync(outside, JSON.stringify(sampleBackup()))
    const linkTarget = join(backupDir, LOCAL_BACKUP_FILENAME)
    symlinkSync(outside, linkTarget)

    expectCode(() => writeLocalFolderBackup(backupDir, sampleBackup(), configFile), 'symlink')
    expect(readFileSync(outside, 'utf8')).toContain('default')

    expectCode(() => readLocalFolderBackup(backupDir), 'symlink')
  })

  it('refuses oversized backups on write and read, and handles missing or corrupt files', () => {
    expectCode(() => readLocalFolderBackup(backupDir), 'no-backup')

    const hugeDoc: ProfileBackup = {
      ...sampleBackup(),
      files: [{ path: 'big.txt', lines: ['a'.repeat(MAX_BACKUP_BYTES + 128)] }],
    }
    expectCode(() => writeLocalFolderBackup(backupDir, hugeDoc, configFile), 'too-large')

    writeFileSync(join(backupDir, LOCAL_BACKUP_FILENAME), '{not-json')
    expectCode(() => readLocalFolderBackup(backupDir), 'invalid-backup')

    writeFileSync(join(backupDir, LOCAL_BACKUP_FILENAME), 'x'.repeat(MAX_BACKUP_BYTES + 20 * 1024))
    expectCode(() => readLocalFolderBackup(backupDir), 'too-large')
  })

  it('allows Desktop headerless proxy and direct loopback, while refusing remote and cross-site requests', () => {
    expect(trustedLocalFolderRequest({
      socket: { remoteAddress: '127.0.0.1' } as never,
      headers: {},
    })).toBe(true)
    expect(trustedLocalFolderRequest({
      socket: { remoteAddress: '127.0.0.1' } as never,
      headers: { host: '127.0.0.1:4310', origin: 'http://127.0.0.1' },
    })).toBe(true)
    expect(trustedLocalFolderRequest({
      socket: { remoteAddress: '127.0.0.1' } as never,
      headers: { host: '127.0.0.1:4310', 'sec-fetch-site': 'cross-site' },
    })).toBe(false)
    expect(trustedLocalFolderRequest({
      socket: { remoteAddress: '10.0.0.5' } as never,
      headers: { host: 'dsh.example.com' },
    })).toBe(false)
  })
})
