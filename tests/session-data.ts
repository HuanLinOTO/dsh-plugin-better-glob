/**
 * In-memory `sessionData` provider for tests (dsh 0.3.0).
 *
 * `SessionProjectionRegistry` injects `sessionData`, so a test that mounts it
 * must provide one first. Local rather than the published testkit: the testkit
 * re-exports the PTC tool registry, whose exact-version peers would have to be
 * installed in this plugin only for a test harness.
 */
import type { Context } from '@deepseek-ai/cordis'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData, SessionData, SessionDataCreateOptions, SessionDataReadOptions, SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'

/** `SessionDataService` whose data stays in memory; no stored Session exists to open. */
export class TestSessionDataService extends SessionDataService {
  constructor(ctx: Context) {
    super(ctx)
  }

  protected override createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    return Promise.resolve(new ArraySessionData(
      checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot'),
      this,
    ))
  }

  open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<ReadonlySessionData> {
    return Promise.reject(new Error(`no stored session ${String(id)} in this test`))
  }
}
