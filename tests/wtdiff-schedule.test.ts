import { describe, expect, it } from 'vitest'
import { Library } from '../src/store/library.js'
import { DAY_MS, dueChecks, setSchedule } from '../src/wtdiff/schedule.js'
import { readWtdiff, writeWtdiff } from '../src/wtdiff/store.js'
import { tempDir } from './helpers.js'

const NOW = new Date('2026-11-10T12:00:00Z')

async function seed(library: Library, id: string, source: 'agent' | 'person', mode?: 'off' | 'daily' | 'head', lastRunAt?: string): Promise<void> {
  await library.save({ formrec: 1, id, title: id, summary: '', source, createdAt: NOW.toISOString(), durationMs: 1000, chapters: [] })
  await writeWtdiff(library, id, {
    v: 1,
    walkKey: 'a'.repeat(64),
    baseline: { at: NOW.toISOString(), steps: [] },
    versions: [],
    schedule: { mode: mode ?? 'off', ...(lastRunAt ? { lastRunAt } : {}) },
  })
}

describe('which scheduled checks are due', () => {
  it('runs a daily check never run or a day old, and skips off, recent and person recordings', async () => {
    const library = new Library(await tempDir())
    await seed(library, 'never', 'agent', 'daily')
    await seed(library, 'old', 'agent', 'daily', new Date(NOW.getTime() - DAY_MS - 1000).toISOString())
    await seed(library, 'recent', 'agent', 'daily', new Date(NOW.getTime() - DAY_MS / 2).toISOString())
    await seed(library, 'off', 'agent', 'off')
    await seed(library, 'human', 'person', 'daily')
    const due = await dueChecks(library, NOW, [])
    expect(due.map((d) => d.id).sort()).toEqual(['never', 'old'])
    expect(due.every((d) => d.why === 'daily')).toBe(true)
  })

  it('keeps the last run when the mode changes and forgets an earlier error', async () => {
    const library = new Library(await tempDir())
    await seed(library, 'one', 'agent', 'daily', NOW.toISOString())
    const wt = await readWtdiff(library, 'one')
    await writeWtdiff(library, 'one', { ...wt!, schedule: { ...wt!.schedule, lastError: 'site was down' } })
    const schedule = await setSchedule(library, 'one', 'head')
    expect(schedule).toEqual({ mode: 'head', lastRunAt: NOW.toISOString() })
    await expect(setSchedule(library, 'missing', 'daily')).rejects.toThrow()
  })
})
