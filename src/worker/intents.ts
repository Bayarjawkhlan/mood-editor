import type { Range } from '../protocol.ts'

export type NavigationIntent = { path: string; range: Range; until: number }

export const INTENT_MS = 30_000

// The path and range the worker remembers after it calls editor.open, so the tab that opens next
// can claim them without locate. A newer intent for the same path replaces the older one.
export class NavigationIntents {
  private readonly intents = new Map<string, NavigationIntent>()

  constructor(
    private readonly ttlMs = INTENT_MS,
    private readonly now: () => number = Date.now
  ) {}

  add(path: string, range: Range): void {
    this.intents.delete(path)
    this.intents.set(path, { path, range, until: this.now() + this.ttlMs })
  }

  // Newest first: two quick Cmd+Clicks open two tabs, and the later one is the likelier opener.
  pending(): NavigationIntent[] {
    const now = this.now()
    for (const [path, intent] of this.intents) {
      if (intent.until <= now) {
        this.intents.delete(path)
      }
    }
    return [...this.intents.values()].reverse()
  }

  take(intent: NavigationIntent): boolean {
    if (this.intents.get(intent.path) !== intent || intent.until <= this.now()) {
      return false
    }
    this.intents.delete(intent.path)
    return true
  }
}
