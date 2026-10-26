/**
 * Scheduler: runs a round of checks every 5 minutes from a Durable Object
 * alarm, independent of Cron Triggers (which stopped firing on this account
 * in October 2026). The cron still calls in as a second trigger; rounds
 * closer than 4 minutes apart are skipped, so both together don't double up.
 *
 * The alarm chain starts on the first `ensure()` call (dashboard views,
 * heartbeats, the cron) and re-arms itself before every round.
 */

import { DurableObject } from 'cloudflare:workers'
import { runChecks } from './checks'
import type { RunSummary } from './checks'
import type { Env } from './types'

const INTERVAL_MS = 5 * 60_000
const MIN_GAP_MS = 4 * 60_000

export interface SchedulerStatus {
  lastRun: number | null
  lastSource: string | null
  nextAlarm: number | null
}

export class Scheduler extends DurableObject<Env> {
  /** Starts the alarm chain if it isn't running */
  async ensure(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 5_000)
    }
  }

  /** Runs one round unless one ran in the last 4 minutes */
  async tick(source: 'alarm' | 'cron'): Promise<RunSummary | null> {
    const last = (await this.ctx.storage.get<number>('lastRun')) ?? 0
    if (Date.now() - last < MIN_GAP_MS) return null
    await this.ctx.storage.put({ lastRun: Date.now(), lastSource: source })
    return runChecks(this.env)
  }

  async alarm(): Promise<void> {
    // Re-arm first, so a failing round can't break the chain
    await this.ctx.storage.setAlarm(Date.now() + INTERVAL_MS)
    await this.tick('alarm')
  }

  async status(): Promise<SchedulerStatus> {
    const [lastRun, lastSource, nextAlarm] = await Promise.all([
      this.ctx.storage.get<number>('lastRun'),
      this.ctx.storage.get<string>('lastSource'),
      this.ctx.storage.getAlarm(),
    ])
    return { lastRun: lastRun ?? null, lastSource: lastSource ?? null, nextAlarm }
  }
}

export function scheduler(env: Env): DurableObjectStub<Scheduler> {
  return env.SCHEDULER.get(env.SCHEDULER.idFromName('checks'))
}
