const HEADER_END = Buffer.from('\r\n\r\n')
const MAX_HEADER = 8192

export function encodeMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

export class MessageReader {
  private buffer: Buffer = Buffer.alloc(0)

  constructor(
    private readonly onMessage: (message: unknown) => void,
    private readonly onError: (error: Error) => void = () => {}
  ) {}

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    for (;;) {
      const headerEnd = this.buffer.indexOf(HEADER_END)
      if (headerEnd < 0) {
        if (this.buffer.length > MAX_HEADER) {
          this.onError(new Error('LSP stream sent bytes with no header end; dropped them'))
          this.buffer = Buffer.alloc(0)
        }
        return
      }
      const length = contentLength(this.buffer.subarray(0, headerEnd).toString('ascii'))
      if (length === null) {
        // Unparseable header: drop it so one bad frame cannot wedge the stream.
        this.onError(new Error('LSP message without a valid Content-Length header'))
        this.buffer = this.buffer.subarray(headerEnd + HEADER_END.length)
        continue
      }
      const start = headerEnd + HEADER_END.length
      if (this.buffer.length < start + length) {
        return
      }
      const body = this.buffer.subarray(start, start + length).toString('utf8')
      this.buffer = this.buffer.subarray(start + length)
      try {
        this.onMessage(JSON.parse(body))
      } catch (error) {
        this.onError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }
}

function contentLength(header: string): number | null {
  for (const line of header.split('\r\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) {
      continue
    }
    if (line.slice(0, colon).trim().toLowerCase() === 'content-length') {
      const value = Number(line.slice(colon + 1).trim())
      return Number.isInteger(value) && value >= 0 ? value : null
    }
  }
  return null
}
