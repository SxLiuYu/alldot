/**
 * src/ledger/incremental-verify.ts —— 账本完整性校验的增量版（2026-12-17 提速）。
 *
 * 全量 verifyLedger 要逐条复算 6 万条事件 sha256 + 比对 8 千行步骤快照，实测 1.8–1.9s；
 * 派发器每轮领任务前都跑一次，正好解释「锁释放 → 新工人领到」多等的 1.8s。
 *
 * 这里做两件事：
 * 1. 首次/每 5 分钟做一次全量校验，建立基线（链尾 seq/hash + 每个步骤的最新快照）；
 * 2. 中间每轮增量：只复算新增事件（seq > 上次已验证的最大 seq）、只把新增步骤事件并入
 *    快照表，再把 steps 表逐行与快照表比对（不含旧事件复算）。
 *
 * 安全边界（必须知道）：增量轮不重算旧事件；旧事件在两次全量之间被改写，要等下一轮
 * 全量校验（默认 5 分钟）才抓得住。尾部事件被删、新事件被改、steps 行被改都能在增量轮
 * 立刻发现。发现任何不一致后缓存作废，下一次直接全量重查。
 */
import type { LedgerDb } from "./db.ts";
import { parseJsonOrNull } from "./db.ts";
import { GENESIS_HASH, hashEvent } from "./events.ts";
import {
  STEP_EVENT_TYPES,
  collectStepSnapshots,
  compareStepsWithSnapshots,
  verifyLedger,
  type LedgerVerifyResult,
  type StepLatestEntry,
} from "./chain-view.ts";
import type { ChainStatus, EventRow, StepRow } from "./types.ts";

const DEFAULT_FULL_EVERY_MS = 5 * 60_000;

/** 单条 events 行的指纹（口径与 events.ts 的 verifyChain 相同）。 */
function hashEventRow(row: EventRow): string {
  return hashEvent({
    seq: Number(row.seq),
    ts: String(row.ts),
    task_id: row.task_id === null ? null : String(row.task_id),
    type: String(row.type),
    payload_json: String(row.payload_json),
    prev_hash: String(row.prev_hash),
  });
}

export interface IncrementalVerifierOptions {
  /** 注入时钟，测试用。 */
  now?: () => number;
  /** 多久做一次全量重查（默认 5 分钟）。 */
  fullEveryMs?: number;
}

interface CacheState {
  initialized: boolean;
  lastSeq: number;
  lastHash: string;
  chainCount: number;
  lastFullAtMs: number;
  latest: Map<string, StepLatestEntry>;
}

export class IncrementalLedgerVerifier {
  private readonly db: LedgerDb;
  private readonly now: () => number;
  private readonly fullEveryMs: number;
  private state: CacheState = {
    initialized: false,
    lastSeq: 0,
    lastHash: GENESIS_HASH,
    chainCount: 0,
    lastFullAtMs: 0,
    latest: new Map(),
  };

  constructor(db: LedgerDb, opts: IncrementalVerifierOptions = {}) {
    this.db = db;
    this.now = opts.now ?? (() => Date.now());
    this.fullEveryMs = Math.max(1, opts.fullEveryMs ?? DEFAULT_FULL_EVERY_MS);
  }

  verify(): LedgerVerifyResult {
    const nowMs = this.now();
    if (!this.state.initialized || nowMs - this.state.lastFullAtMs >= this.fullEveryMs) {
      return this.fullCheck(nowMs);
    }
    return this.incrementalCheck();
  }

  private fullCheck(nowMs: number): LedgerVerifyResult {
    const result = verifyLedger(this.db);
    if (!result.ok) {
      this.invalidate();
      return result;
    }
    const tail = this.db
      .prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1")
      .get() as { seq?: number; hash?: string } | undefined;
    const lastSeq = typeof tail?.seq === "number" ? tail.seq : 0;
    const lastHash = typeof tail?.hash === "string" ? tail.hash : GENESIS_HASH;

    const placeholders = STEP_EVENT_TYPES.map(() => "?").join(",");
    const stepEvents = this.db
      .prepare(`SELECT seq, type, payload_json FROM events WHERE type IN (${placeholders}) ORDER BY seq ASC`)
      .all(...STEP_EVENT_TYPES) as Array<{ seq?: number; payload_json?: string }>;
    const latest = collectStepSnapshots(stepEvents);

    this.state = {
      initialized: true,
      lastSeq,
      lastHash,
      chainCount: result.chain.count,
      lastFullAtMs: nowMs,
      latest,
    };
    return result;
  }

  private incrementalCheck(): LedgerVerifyResult {
    const prev = this.state;
    const prevSeq = prev.lastSeq;
    const prevHash = prev.lastHash;

    const maxRow = this.db.prepare("SELECT MAX(seq) AS maxSeq FROM events").get() as { maxSeq?: number | null } | undefined;
    const maxSeq = Number(maxRow?.maxSeq ?? 0);

    let chain: ChainStatus = {
      ok: true,
      brokenAt: null,
      reason: null,
      count: prev.chainCount,
      lastHash: prevHash,
    };
    let newLastSeq = prevSeq;
    let newLastHash = prevHash;

    // 上一轮验证过的最新一条也复核一次：否则改「刚好是库里最新那条」的事件，
    // 下一轮增量（seq > prevSeq 为空）会漏掉。
    if (prevSeq > 0) {
      const tail = this.db
        .prepare(
          `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
           FROM events WHERE seq = ?`,
        )
        .get(prevSeq) as unknown as EventRow | undefined;
      if (tail === undefined) {
        chain = {
          ok: false,
          brokenAt: prevSeq,
          reason: "prev_hash_mismatch",
          count: prev.chainCount,
          lastHash: prevHash,
        };
      } else {
        const expected = hashEventRow(tail);
        if (expected !== prevHash || String(tail.hash) !== prevHash) {
          chain = {
            ok: false,
            brokenAt: prevSeq,
            reason: "hash_mismatch",
            count: prev.chainCount,
            lastHash: prevHash,
          };
        }
      }
    }

    if (!chain.ok) {
      // 尾部已不一致，不再继续按新事件延伸。
    } else if (maxSeq < prevSeq) {
      // 已验证过的尾部被删了：增量不可能从「比它新的事件」里发现，这里直接报断。
      chain = {
        ok: false,
        brokenAt: prevSeq,
        reason: "prev_hash_mismatch",
        count: prev.chainCount,
        lastHash: prevHash,
      };
    } else if (maxSeq > prevSeq) {
      const rows = this.db
        .prepare(
          `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
           FROM events WHERE seq > ? ORDER BY seq ASC`,
        )
        .all(prevSeq) as unknown as EventRow[];
      let hash = prevHash;
      let count = prev.chainCount;
      for (const row of rows) {
        const seq = Number(row.seq);
        if (row.prev_hash !== hash) {
          chain = {
            ok: false,
            brokenAt: seq,
            reason: "prev_hash_mismatch",
            count: count + 1,
            lastHash: hash,
          };
          break;
        }
        const expected = hashEventRow(row);
        if (expected !== row.hash) {
          chain = {
            ok: false,
            brokenAt: seq,
            reason: "hash_mismatch",
            count: count + 1,
            lastHash: hash,
          };
          break;
        }
        hash = expected;
        count += 1;
        newLastSeq = seq;
        newLastHash = expected;
      }
      if (chain.ok) {
        chain = { ok: true, brokenAt: null, reason: null, count, lastHash: hash };
      }
    }

    // 只把本轮新验证过的事件里的步骤快照并进快照表（与链使用同一个上界 newLastSeq）。
    const latest = prev.latest;
    if (chain.ok && newLastSeq > prevSeq) {
      const placeholders = STEP_EVENT_TYPES.map(() => "?").join(",");
      const stepEvents = this.db
        .prepare(
          `SELECT seq, type, payload_json FROM events
           WHERE seq > ? AND seq <= ? AND type IN (${placeholders}) ORDER BY seq ASC`,
        )
        .all(prevSeq, newLastSeq, ...STEP_EVENT_TYPES) as Array<{ seq?: number; payload_json?: string }>;
      for (const [id, entry] of collectStepSnapshots(stepEvents)) {
        latest.set(id, entry);
      }
    }

    const rows = this.db.prepare("SELECT * FROM steps").all() as unknown as StepRow[];
    const steps = compareStepsWithSnapshots(latest, rows);

    const ok = chain.ok && steps.ok;
    if (!ok) {
      this.invalidate();
    } else {
      this.state = {
        ...prev,
        lastSeq: newLastSeq,
        lastHash: newLastHash,
        chainCount: chain.count,
      };
    }
    return { ok, chain, steps };
  }

  private invalidate(): void {
    this.state = {
      initialized: false,
      lastSeq: 0,
      lastHash: GENESIS_HASH,
      chainCount: 0,
      lastFullAtMs: 0,
      latest: new Map(),
    };
  }
}
