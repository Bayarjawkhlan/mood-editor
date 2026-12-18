import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

// kotlin-lsp answers a definition in a library with a file inside its sources jar:
// jar:///…/kotlin-stdlib-2.1.0-sources.jar!/commonMain/kotlin/collections/Collections.kt
// (Java's own spelling is jar:file:///…!/…).
export function parseJarUri(uri: string): { jar: string; entry: string } | null {
  const match = /^jar:(?:file:)?(\/[^!]+)!\/(.+)$/.exec(uri)
  if (!match) {
    return null
  }
  try {
    const jar = fileURLToPath(`file:///${match[1].replace(/^\/+/, '')}`)
    return { jar, entry: decodeURIComponent(match[2]) }
  } catch {
    return null
  }
}

const END_OF_DIRECTORY = 0x06054b50
const DIRECTORY_ENTRY = 0x02014b50
const LOCAL_HEADER = 0x04034b50
const MAX_ENTRY_BYTES = 16 * 1024 * 1024

// Reads one entry of a zip without reading the whole archive. Zip64 archives (over 4 GiB or
// 65,535 entries) are not handled; source jars are far smaller.
export async function readZipEntry(zip: string, name: string): Promise<Buffer | null> {
  const handle = await open(zip, 'r')
  try {
    const { size } = await handle.stat()
    const tail = Buffer.alloc(Math.min(size, 22 + 0xffff))
    await handle.read(tail, 0, tail.length, size - tail.length)
    let end = tail.length - 22
    while (end >= 0 && tail.readUInt32LE(end) !== END_OF_DIRECTORY) {
      end--
    }
    if (end < 0) {
      return null
    }
    const directory = Buffer.alloc(tail.readUInt32LE(end + 12))
    await handle.read(directory, 0, directory.length, tail.readUInt32LE(end + 16))
    for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === DIRECTORY_ENTRY; ) {
      const method = directory.readUInt16LE(at + 10)
      const compressed = directory.readUInt32LE(at + 20)
      const uncompressed = directory.readUInt32LE(at + 24)
      const nameLength = directory.readUInt16LE(at + 28)
      const local = directory.readUInt32LE(at + 42)
      if (directory.toString('utf8', at + 46, at + 46 + nameLength) === name) {
        if (uncompressed > MAX_ENTRY_BYTES || (method !== 0 && method !== 8)) {
          return null
        }
        const header = Buffer.alloc(30)
        await handle.read(header, 0, 30, local)
        if (header.readUInt32LE(0) !== LOCAL_HEADER) {
          return null
        }
        const data = Buffer.alloc(compressed)
        await handle.read(data, 0, compressed, local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28))
        return method === 0 ? data : inflateRawSync(data)
      }
      at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
    }
    return null
  } finally {
    await handle.close()
  }
}
