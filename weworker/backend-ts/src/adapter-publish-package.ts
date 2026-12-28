import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { encodeAdapterHubArchive } from '../../../webcli/adapterhub-archive.js'
import { assertPackagePath, validatePackageFiles } from '../../../webcli/adapter-package-files.js'
import { getDesktopAdapterCatalog } from './adapter-catalog-cache.js'
import { isAdapterId, isUpdateVersion, readAdapterUpdateArchive } from './adapter-update-source.js'

export const ADAPTER_PUBLISH_PACKAGE_LIMIT = 32 * 1024 * 1024

export interface AdapterPublishPackage {
  bytes: Buffer
  name: string
  version: string
  description: string
  commands: { id: string; description: string }[]
  sha256: string
}

function prepare({ manifest, commands, files: validated }: ReturnType<typeof validatePackageFiles>, archive?: Buffer): AdapterPublishPackage {
  if (!isAdapterId(manifest.name) || !isUpdateVersion(manifest.version)) {
    throw new Error('Adapter 名称或版本无效。')
  }
  // Hub compares the archive SHA-256, not the digest of its extracted files.
  // Only wrapped directories and installed packages need a new archive.
  const bytes = archive ?? encodeAdapterHubArchive(validated)
  if (bytes.length > ADAPTER_PUBLISH_PACKAGE_LIMIT) throw new Error('Adapter 上传包不得超过 32 MiB。')
  return {
    bytes,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    commands: commands.map(({ id, description }) => ({ id, description })),
    sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  }
}

export async function prepareAdapterPublishPackage(bytes: Buffer): Promise<AdapterPublishPackage> {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > ADAPTER_PUBLISH_PACKAGE_LIMIT) {
    throw new Error('请选择不超过 32 MiB 的 Adapter ZIP 包。')
  }
  const snapshot = Buffer.from(bytes)
  const files = await readAdapterUpdateArchive(snapshot)
  if (files.has('manifest.json')) return prepare(validatePackageFiles(files), snapshot)

  // ZIPs made by compressing an Adapter directory typically contain one wrapping folder.
  const first = files.keys().next().value
  const prefix = first?.slice(0, first.indexOf('/') + 1)
  if (!prefix || !files.has(prefix + 'manifest.json') || [...files.keys()].some(name => !name.startsWith(prefix))) {
    throw new Error('ZIP 包中缺少 Adapter manifest.json。')
  }
  const unwrapped = new Map([...files].map(([name, data]) => [name.slice(prefix.length), data]))
  return prepare(validatePackageFiles(unwrapped))
}

async function readInstalledFiles(root: string): Promise<Map<string, Buffer>> {
  const base = path.resolve(root)
  if (path.relative(base, await realpath(base))) throw new Error('Adapter 目录路径包含链接。')
  const files = new Map<string, Buffer>()
  let expanded = 0
  let directories = 0

  async function visit(directory: string, prefix: string, depth: number) {
    for await (const item of await opendir(directory)) {
      const name = assertPackagePath(prefix + item.name)
      const target = path.join(directory, item.name)
      const entry = await lstat(target)
      if (entry.isDirectory()) {
        if (++directories > 512 || depth >= 32 || path.relative(target, await realpath(target))) {
          throw new Error('Adapter 目录不安全或超过大小限制。')
        }
        await visit(target, name + '/', depth + 1)
        continue
      }
      if (!entry.isFile() || entry.nlink !== 1 || files.size >= 512 || expanded + entry.size > ADAPTER_PUBLISH_PACKAGE_LIMIT) {
        throw new Error('Adapter 文件不安全或超过大小限制。')
      }
      if (path.relative(target, await realpath(target))) throw new Error('Adapter 文件路径包含链接。')
      const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const current = await file.stat()
        if (!current.isFile() || current.nlink !== 1 || current.dev !== entry.dev || current.ino !== entry.ino || current.size !== entry.size) {
          throw new Error('Adapter 文件已变化，请重试。')
        }
        const bytes = Buffer.alloc(current.size + 1)
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset !== current.size) throw new Error('Adapter 文件已变化，请重试。')
        expanded += offset
        files.set(name, bytes.subarray(0, offset))
      } finally {
        await file.close()
      }
    }
  }
  await visit(base, '', 0)
  return files
}

export async function prepareInstalledAdapterPublishPackage(id: string): Promise<AdapterPublishPackage> {
  if (!isAdapterId(id)) throw new Error('Adapter ID 无效。')
  const entry = getDesktopAdapterCatalog().effective.find(adapter => adapter.name === id)
  if (!entry || !('root' in entry) || typeof entry.root !== 'string' || entry.source === 'unmanaged') {
    throw new Error('无法找到可发布的已安装 Adapter。')
  }
  const files = await readInstalledFiles(entry.root)
  const validated = validatePackageFiles(files)
  if (validated.name !== id || validated.digest !== entry.digest || validated.manifest.version !== entry.version) {
    throw new Error('Adapter 内容已变化，请刷新后重试。')
  }
  return prepare(validated)
}
