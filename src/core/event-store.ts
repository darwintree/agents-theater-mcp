import fs from 'node:fs'
import path from 'node:path'
import { IDENTIFIER_PATTERN, type TheaterEvent } from './types.js'

export interface EventStore {
  load(): TheaterEvent[]
  append(event: TheaterEvent): void
}

export class MemoryEventStore implements EventStore {
  private readonly events: TheaterEvent[] = []

  load(): TheaterEvent[] {
    return [...this.events]
  }

  append(event: TheaterEvent): void {
    this.events.push(event)
  }
}

export class JsonlEventStore implements EventStore {
  readonly filePath: string

  constructor(dataDir: string, theaterId: string) {
    if (!IDENTIFIER_PATTERN.test(theaterId)) {
      throw new Error(`Invalid theaterId ${JSON.stringify(theaterId)}: must match ${IDENTIFIER_PATTERN.source}`)
    }
    this.filePath = path.join(path.resolve(dataDir), theaterId, 'events.jsonl')
  }

  load(): TheaterEvent[] {
    if (!fs.existsSync(this.filePath)) return []
    const raw = fs.readFileSync(this.filePath, 'utf8')
    const events: TheaterEvent[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      events.push(JSON.parse(trimmed) as TheaterEvent)
    }
    return events
  }

  append(event: TheaterEvent): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
  }
}
