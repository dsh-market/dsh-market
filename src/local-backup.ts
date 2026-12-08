/**
 * Local-folder profile backup (#1336): write and read a single canonical
 * backup file (`dsh-profile-backup.json`) inside a user-chosen local directory
 * (e.g. a Syncthing, Nutstore, or Qsync sync folder) so backups stay synced
 * across machines without giving the market any cloud credentials.
 *
 * Security boundaries:
 * - The remembered directory path lives under `<DSH_HOME>/dsh-market/local-backup.json`
 *   (outside the profile, mode 0600), so exported backups never carry machine paths.
 * - The target directory must already exist, be absolute (after `~` expansion),
 *   and must not be a filesystem root.
 * - The backup file name is fixed (`dsh-profile-backup.json`) and symlinks at
 *   that target path are refused on both write and read.
 * - Writes go through a same-directory temp file + rename (0600) so sync tools
 *   never upload a half-written file.
 */

import { randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { MAX_BACKUP_BYTES, validatedBackup, type ProfileBackup } from './backup.ts'
import { expandHomePath, resolveDshHome } from './home-paths.ts'

export const LOCAL_BACKUP_FILENAME = 'dsh-profile-backup.json'

export interface LocalBackupConfig {
  dir: string
  lastBackupAt?: string
}

export interface LocalBackupState {
  dir: string | null
  hasFile: boolean
  lastBackupAt: string | null
}

export class LocalBackupError extends Error {
  readonly code: 'invalid-path' | 'not-found' | 'not-directory' | 'not-writable' | 'symlink' | 'no-backup' | 'too-large' | 'invalid-backup'
  constructor(code: LocalBackupError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export function localBackupConfigFile(home: string = resolveDshHome()): string {
  return join(home, 'dsh-market', 'local-backup.json')
}

/** Validate a user-supplied local folder path and return its canonical absolute path. */
export function validateLocalBackupDir(rawDir: unknown, options: { requireWritable?: boolean } = {}): string {
  if (typeof rawDir !== 'string') {
    throw new LocalBackupError('invalid-path', '请先填写或选择一个本地目录。 / Choose or enter a local folder path first.')
  }
  const trimmed = rawDir.trim()
  if (trimmed === '' || trimmed.includes('\0')) {
    throw new LocalBackupError('invalid-path', '目录路径无效。请填写完整的本地目录路径。 / Invalid folder path. Enter a full local directory path.')
  }
  const expanded = expandHomePath(trimmed)
  if (!isAbsolute(expanded)) {
    throw new LocalBackupError('invalid-path', '请填写绝对路径（例如 ~/Sync/dsh 或 /Users/…）。 / Enter an absolute path (for example ~/Sync/dsh).')
  }
  const normalized = resolve(expanded)
  if (normalized === parse(normalized).root) {
    throw new LocalBackupError('invalid-path', '不能直接备份到系统根目录，请在下面新建或选择一个子目录。 / Cannot back up directly to the filesystem root; pick a subfolder instead.')
  }
  let stat
  try {
    stat = statSync(normalized)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new LocalBackupError('not-found', `目录不存在：${normalized}。请先创建该目录，或重新选择一个已存在的目录。 / Folder does not exist: ${normalized}. Create it first or pick an existing folder.`)
    }
    throw new LocalBackupError('not-writable', `无法访问目录：${normalized}。请检查权限后重试。 / Cannot access folder: ${normalized}. Check permissions and try again.`)
  }
  if (!stat.isDirectory()) {
    throw new LocalBackupError('not-directory', `这不是一个文件夹：${normalized}。请选择目录而不是文件。 / Not a folder: ${normalized}. Choose a directory, not a file.`)
  }
  const real = realpathSync(normalized)
  if (real === parse(real).root) {
    throw new LocalBackupError('invalid-path', '不能直接备份到系统根目录，请选择子目录。 / Cannot back up directly to the filesystem root; pick a subfolder instead.')
  }
  if (options.requireWritable === true) {
    try {
      accessSync(real, constants.W_OK)
    } catch {
      throw new LocalBackupError('not-writable', `这个目录没有写入权限：${real}。请换一个可写目录或调整权限。 / Folder is not writable: ${real}. Choose a writable folder or check permissions.`)
    }
  }
  return real
}

export function readLocalBackupConfig(file: string = localBackupConfigFile()): LocalBackupConfig | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    if (typeof raw.dir === 'string' && raw.dir.trim() !== '') {
      return {
        dir: raw.dir.trim(),
        ...(typeof raw.lastBackupAt === 'string' && raw.lastBackupAt !== '' ? { lastBackupAt: raw.lastBackupAt } : {}),
      }
    }
  } catch { /* absent or unreadable */ }
  return null
}

function writeLocalBackupConfig(value: LocalBackupConfig, file: string = localBackupConfigFile()): void {
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch { /* filesystems without POSIX modes */ }
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* ignore cleanup error */ }
    throw error
  }
}

export function clearLocalBackupConfig(file: string = localBackupConfigFile()): void {
  rmSync(file, { force: true })
}

function hasRegularBackupFile(dir: string): boolean {
  try {
    const stat = lstatSync(join(dir, LOCAL_BACKUP_FILENAME))
    return !stat.isSymbolicLink() && stat.isFile()
  } catch {
    return false
  }
}

export function readLocalBackupState(file: string = localBackupConfigFile()): LocalBackupState {
  const saved = readLocalBackupConfig(file)
  if (saved === null) return { dir: null, hasFile: false, lastBackupAt: null }
  return {
    dir: saved.dir,
    hasFile: hasRegularBackupFile(saved.dir),
    lastBackupAt: saved.lastBackupAt ?? null,
  }
}

export function saveLocalBackupDir(rawDir: unknown, file: string = localBackupConfigFile()): LocalBackupState {
  const dir = validateLocalBackupDir(rawDir, { requireWritable: true })
  const existing = readLocalBackupConfig(file)
  const lastBackupAt = existing?.dir === dir ? existing.lastBackupAt : undefined
  writeLocalBackupConfig({ dir, ...(lastBackupAt === undefined ? {} : { lastBackupAt }) }, file)
  return {
    dir,
    hasFile: hasRegularBackupFile(dir),
    lastBackupAt: lastBackupAt ?? null,
  }
}

export function writeLocalFolderBackup(
  rawDir: unknown,
  backup: ProfileBackup,
  configFile: string = localBackupConfigFile(),
): { dir: string; file: string; lastBackupAt: string } {
  const dir = validateLocalBackupDir(rawDir, { requireWritable: true })
  const target = join(dir, LOCAL_BACKUP_FILENAME)
  try {
    const existing = lstatSync(target)
    if (existing.isSymbolicLink()) {
      throw new LocalBackupError('symlink', `目标文件是符号链接，已拒绝覆盖：${target}。请移除该链接或更换目录。 / Refusing to write through a symbolic link: ${target}. Remove the symlink or choose another folder.`)
    }
    if (existing.isDirectory()) {
      throw new LocalBackupError('not-directory', `目标位置存在同名文件夹：${target}。请改名或更换目录。 / A folder already exists at ${target}. Rename it or choose another folder.`)
    }
  } catch (error) {
    if (error instanceof LocalBackupError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const text = JSON.stringify(backup, null, 2)
  if (Buffer.byteLength(text, 'utf8') > MAX_BACKUP_BYTES) {
    throw new LocalBackupError('too-large', '备份体积超出限制，无法写入。请尝试只导出已选插件。 / Backup is too large to write. Try exporting selected plugins instead.')
  }
  const temp = join(dir, `.${LOCAL_BACKUP_FILENAME}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
  try {
    writeFileSync(temp, text, { mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch { /* filesystems without POSIX modes */ }
    renameSync(temp, target)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* ignore cleanup error */ }
    if (error instanceof LocalBackupError) throw error
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOSPC') {
      throw new LocalBackupError('not-writable', `磁盘空间不足，无法写入备份到 ${target}。请清理空间或换一个目录后重试。 / Not enough disk space to save the backup to ${target}. Free up space or choose another folder and try again.`)
    }
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      throw new LocalBackupError('not-writable', `无法写入 ${target}，可能是同步软件正在占用文件或目录没有写入权限。请稍候重试或更换目录。 / Could not write ${target}; a sync tool may be locking the file or the folder is read-only. Wait a moment and try again, or choose another folder.`)
    }
    throw new LocalBackupError('not-writable', `写入备份失败（${target}）。请检查目录权限与磁盘空间后重试。 / Failed to save backup to ${target}. Check folder permissions and disk space, then try again.`)
  }
  const lastBackupAt = new Date().toISOString()
  writeLocalBackupConfig({ dir, lastBackupAt }, configFile)
  return { dir, file: target, lastBackupAt }
}

export function readLocalFolderBackup(rawDir: unknown): { dir: string; file: string; backup: ProfileBackup } {
  const dir = validateLocalBackupDir(rawDir)
  const target = join(dir, LOCAL_BACKUP_FILENAME)
  let rawText: string
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  if (noFollow !== 0) {
    let fd: number
    try {
      fd = openSync(target, constants.O_RDONLY | noFollow)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        throw new LocalBackupError('no-backup', `这个目录里还没有备份文件（${LOCAL_BACKUP_FILENAME}）。请先点击「写入目录」创建备份。 / No backup file (${LOCAL_BACKUP_FILENAME}) was found in this folder yet. Save a backup to it first.`)
      }
      if (code === 'ELOOP') {
        throw new LocalBackupError('symlink', `拒绝读取符号链接文件：${target}。请移除该链接或更换目录。 / Refusing to read a symbolic link: ${target}. Remove the symlink or choose another folder.`)
      }
      throw new LocalBackupError('not-writable', `无法读取备份文件：${target}。请检查权限后重试。 / Cannot read backup file: ${target}. Check permissions and try again.`)
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) {
        throw new LocalBackupError('invalid-backup', `目标不是有效文件：${target}。请移走同名文件夹或更换目录。 / Target is not a regular file: ${target}. Move the conflicting item or choose another folder.`)
      }
      if (stat.size > MAX_BACKUP_BYTES + 16 * 1024) {
        throw new LocalBackupError('too-large', `备份文件过大，已拒绝读取（${LOCAL_BACKUP_FILENAME}）。请改用仅含已选插件的备份，或确认目录下是正确的备份文件。 / Backup file is too large to read (${LOCAL_BACKUP_FILENAME}). Use a smaller selected-plugins backup or verify the file in this folder.`)
      }
      rawText = readFileSync(fd, 'utf8')
    } finally {
      try { closeSync(fd) } catch { /* ignore close error */ }
    }
  } else {
    let stat
    try {
      stat = lstatSync(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LocalBackupError('no-backup', `这个目录里还没有备份文件（${LOCAL_BACKUP_FILENAME}）。请先点击「写入目录」创建备份。 / No backup file (${LOCAL_BACKUP_FILENAME}) was found in this folder yet. Save a backup to it first.`)
      }
      throw new LocalBackupError('not-writable', `无法读取备份文件：${target}。请检查权限后重试。 / Cannot read backup file: ${target}. Check permissions and try again.`)
    }
    if (stat.isSymbolicLink()) {
      throw new LocalBackupError('symlink', `拒绝读取符号链接文件：${target}。请移除该链接或更换目录。 / Refusing to read a symbolic link: ${target}. Remove the symlink or choose another folder.`)
    }
    if (!stat.isFile()) {
      throw new LocalBackupError('invalid-backup', `目标不是有效文件：${target}。请移走同名文件夹或更换目录。 / Target is not a regular file: ${target}. Move the conflicting item or choose another folder.`)
    }
    if (stat.size > MAX_BACKUP_BYTES + 16 * 1024) {
      throw new LocalBackupError('too-large', `备份文件过大，已拒绝读取（${LOCAL_BACKUP_FILENAME}）。请改用仅含已选插件的备份，或确认目录下是正确的备份文件。 / Backup file is too large to read (${LOCAL_BACKUP_FILENAME}). Use a smaller selected-plugins backup or verify the file in this folder.`)
    }
    try {
      rawText = readFileSync(target, 'utf8')
    } catch {
      throw new LocalBackupError('not-writable', `无法读取备份文件：${target}。请检查权限后重试。 / Cannot read backup file: ${target}. Check permissions and try again.`)
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new LocalBackupError('invalid-backup', `备份文件不是合法的 JSON（${LOCAL_BACKUP_FILENAME}）。请检查文件是否同步完整后重试。 / The backup file is not valid JSON (${LOCAL_BACKUP_FILENAME}). Wait for syncing to finish and try again.`)
  }
  try {
    return { dir, file: target, backup: validatedBackup(parsed) }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new LocalBackupError('invalid-backup', `备份文件格式无效：${reason} / Invalid backup format: ${reason}`)
  }
}
