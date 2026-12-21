import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { MessageReader, encodeMessage } from './framing.ts'

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }

type Message = {
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string }
}

export class LspConnection {
  private nextId = 1
  private readonly pending = new Map<number | string, Pending>()
  private readonly notificationHandlers = new Map<string, (params: unknown) => void>()
  private readonly requestHandlers = new Map<string, (params: unknown) => unknown>()
  private closed = false

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly log: (message: string) => void
  ) {
    const reader = new MessageReader(
      (message) => this.dispatch(message as Message),
      (error) => log(`framing: ${error.message}`)
    )
    child.stdout.on('data', (chunk: Buffer) => reader.push(chunk))
    child.on('exit', () => this.fail(new Error('language server exited')))
    child.stdin.on('error', (error) => this.fail(error))
  }

  request<T = unknown>(method: string, params: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('language server is not running'))
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`${method}: cancelled`))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
      }
      const giveUp = (error: Error) => {
        if (this.pending.delete(id)) {
          this.notify('$/cancelRequest', { id })
          done()
          reject(error)
        }
      }
      const abort = () => giveUp(new Error(`${method}: cancelled`))
      const timer = options.timeoutMs
        ? setTimeout(() => giveUp(new Error(`${method}: no answer in ${options.timeoutMs} ms`)), options.timeoutMs)
        : undefined
      options.signal?.addEventListener('abort', abort)
      this.pending.set(id, {
        resolve: (value) => {
          done()
          resolve(value as T)
        },
        reject: (error) => {
          done()
          reject(error)
        },
        method
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  get running(): boolean {
    return !this.closed
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) {
      this.write({ jsonrpc: '2.0', method, params })
    }
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    this.notificationHandlers.set(method, handler)
  }

  onRequest(method: string, handler: (params: unknown) => unknown): void {
    this.requestHandlers.set(method, handler)
  }

  private write(message: unknown): void {
    this.child.stdin.write(encodeMessage(message))
  }

  private dispatch(message: Message): void {
    if (message.method !== undefined && message.id !== undefined) {
      void this.answer(message.id, message.method, message.params)
      return
    }
    if (message.method !== undefined) {
      this.notificationHandlers.get(message.method)?.(message.params)
      return
    }
    if (message.id === undefined) {
      return
    }
    const pending = this.pending.get(message.id)
    if (!pending) {
      return
    }
    this.pending.delete(message.id)
    if (message.error) {
      pending.reject(Object.assign(new Error(`${pending.method}: ${message.error.message}`), { code: message.error.code }))
    } else {
      pending.resolve(message.result ?? null)
    }
  }

  // Servers block on some requests (workspace/configuration, client/registerCapability) until
  // the client answers, so every server request gets a reply, null when unhandled.
  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.requestHandlers.get(method)
    try {
      const result = handler ? await handler(params) : null
      this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      this.write({ jsonrpc: '2.0', id, error: { code: -32603, message: text } })
    }
  }

  private fail(error: Error): void {
    if (this.closed) {
      return
    }
    this.closed = true
    for (const pending of this.pending.values()) {
      pending.reject(error)
    }
    this.pending.clear()
    this.log(error.message)
  }
}
