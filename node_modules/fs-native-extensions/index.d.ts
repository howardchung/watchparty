import { BufferEncoding } from './runtime'

interface LockOptions {
  shared?: boolean
}

export function tryLock(fd: number, opts?: LockOptions): boolean
export function tryLock(fd: number, offset: number, opts?: LockOptions): boolean
export function tryLock(fd: number, offset: number, length: number, opts?: LockOptions): boolean

export function waitForLock(fd: number, opts?: LockOptions): Promise<void>
export function waitForLock(fd: number, offset: number, opts?: LockOptions): Promise<void>
export function waitForLock(
  fd: number,
  offset: number,
  length: number,
  opts?: LockOptions
): Promise<void>

export function waitForLockSync(fd: number, opts?: LockOptions): void
export function waitForLockSync(fd: number, offset: number, opts?: LockOptions): void
export function waitForLockSync(
  fd: number,
  offset: number,
  length: number,
  opts?: LockOptions
): void

export function tryDowngradeLock(fd: number, offset?: number, length?: number): boolean

export function waitForDowngradeLock(fd: number, offset?: number, length?: number): Promise<void>

export function waitForDowngradeLockSync(fd: number, offset?: number, length?: number): void

export function tryUpgradeLock(fd: number, offset?: number, length?: number): boolean

export function waitForUpgradeLock(fd: number, offset?: number, length?: number): Promise<void>

export function waitForUpgradeLockSync(fd: number, offset?: number, length?: number): void

export function unlock(fd: number, offset?: number, length?: number): void

export function trim(fd: number, offset: number, length: number): Promise<void>

export function trimSync(fd: number, offset: number, length: number): void

export function sparse(fd: number): Promise<void>

export function sparseSync(fd: number): void

export function swap(from: string, to: string): Promise<void>

export function swapSync(from: string, to: string): void

export function getAttr(fd: number, name: string): Promise<Uint8Array | null>

export function getAttrSync(fd: number, name: string): Uint8Array | null

export function setAttr(fd: number, name: string, value: Uint8Array): Promise<void>
export function setAttr(
  fd: number,
  name: string,
  value: string,
  encoding?: BufferEncoding
): Promise<void>

export function setAttrSync(fd: number, name: string, value: Uint8Array): void
export function setAttrSync(
  fd: number,
  name: string,
  value: string,
  encoding?: BufferEncoding
): void

export function removeAttr(fd: number, name: string): Promise<void>

export function removeAttrSync(fd: number, name: string): void

export function listAttrs(fd: number): Promise<string[]>

export function listAttrsSync(fd: number): string[]

export type { LockOptions }
