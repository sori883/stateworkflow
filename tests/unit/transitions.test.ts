import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { applyRetry, beginAttempt, finishRetry, retryWaitMs, settle, skipStep } from "../../skills/stateworkflow/scripts/run.ts";

// 段の移り方の関数を、ランダムなワークフローと、段ごとの成功・失敗のランダムな並びで確かめる。
// 子プロセスも保存も使わず、execute・attempt・runParallel と同じ順に関数を呼ぶ。

type Step = {
  id: string;
  kind: "script" | "gate" | "parallel";
  parallel?: Step[];
  on_fail?: string;
  max_retries?: number;
  retry_wait_seconds?: number;
  retry_backoff?: number;
};
type St = { status: string; attempt: number; retries: number; failure?: { output: string; error: string; count: number }; stdout?: string };
type State = { cursor: number; steps: Record<string, St>; next?: { kind: "retry"; from: string; to: string; wait_until?: string } };

// 段の並び。on_fail の戻り先は、その段自身か前の段
const workflowArb = fc
  .array(
    fc.record({
      kind: fc.constantFrom("script", "gate", "parallel"),
      back: fc.option(fc.nat(4), { nil: undefined }),
      max: fc.integer({ min: 1, max: 2 }),
    }),
    { minLength: 1, maxLength: 5 },
  )
  .map((specs) =>
    specs.map((spec, i): Step => {
      const id = `s${i}`;
      const step: Step = { id, kind: spec.kind as Step["kind"] };
      if (spec.kind === "parallel") step.parallel = [{ id: `${id}a`, kind: "script" }, { id: `${id}b`, kind: "script" }];
      if (spec.back !== undefined && spec.kind !== "gate") {
        step.on_fail = `s${Math.max(0, i - spec.back)}`;
        step.max_retries = spec.max;
      }
      return step;
    }),
  );

const all = (steps: Step[]) => steps.flatMap((s) => (s.parallel ? [s, ...s.parallel] : [s]));
const initial = (steps: Step[]): State => ({ cursor: 0, steps: Object.fromEntries(all(steps).map((s) => [s.id, { status: "pending", attempt: 0, retries: 0 }])) });
const clone = (state: State): State => structuredClone(state);

// execute と同じ順に移り方の関数を呼ぶ。outcomes が尽きたら成功にする
function simulate(steps: Step[], outcomes: boolean[], check: (event: string, before: State, after: State) => void) {
  const wf = { name: "w", steps } as never;
  const state = initial(steps);
  let i = 0;
  const outcome = () => (outcomes[i++] ?? true ? { status: "success" as const, result: { stdout: `run${i}` } } : { status: "failure" as const, error: `e${i}`, output: `o${i}` });
  let attempts = 0;
  for (let loop = 0; loop < 10_000; loop++) {
    if (state.cursor >= steps.length) return { state, attempts, finished: "success" };
    if (state.next) {
      const before = clone(state);
      applyRetry(wf, state as never);
      check("apply", before, state);
      const again = clone(state);
      applyRetry(wf, state as never);
      expect(state).toEqual(again);
      finishRetry(state as never);
      continue;
    }
    const step = steps[state.cursor]!;
    const st = state.steps[step.id]!;
    if (st.status === "success" || st.status === "skipped") {
      state.cursor++;
      continue;
    }
    beginAttempt(step as never, st as never);
    attempts++;
    let next;
    if (step.kind === "parallel") {
      let settled = null;
      for (const m of step.parallel!) {
        const ms = state.steps[m.id]!;
        if (ms.status === "success" || ms.status === "skipped") continue;
        beginAttempt(m as never, ms as never);
        attempts++;
        const o = outcome();
        const before = clone(state);
        settle(state as never, m as never, o as never, false, 0);
        if (o.status === "failure" && !settled) settled = settle(state as never, step as never, { status: "failure", error: "m", output: o.output } as never, true, 0);
        check(o.status, before, state);
      }
      next = settled ?? settle(state as never, step as never, { status: "success" } as never, true, 0);
    } else {
      const o = outcome();
      const before = clone(state);
      next = settle(state as never, step as never, o as never, true, 0);
      check(o.status, before, state);
    }
    if (next.kind === "stop") return { state, attempts, finished: next.status };
  }
  throw new Error("終わらなかった");
}

const totalRetries = (steps: Step[]) => steps.reduce((n, s) => n + (s.max_retries ?? 0), 0);

describe("段の移り方", () => {
  test("どんな失敗の並びでも終わり、段を動かす回数は 段の数 ×（1 + max_retries の合計）を超えず、戻った回数は max_retries を超えない", () => {
    fc.assert(
      fc.property(workflowArb, fc.array(fc.boolean()), (steps, outcomes) => {
        const { state, attempts } = simulate(steps, outcomes, () => {});
        expect(attempts).toBeLessThanOrEqual(all(steps).length * (1 + totalRetries(steps)));
        for (const s of steps) expect(state.steps[s.id]!.retries).toBeLessThanOrEqual(s.max_retries ?? 0);
      }),
      { numRuns: 3000 },
    );
  });

  test("戻るときは、戻り先から戻した段までだけを未実行に戻し、前の段の結果は残し、parallel の中の段は結果を消して試行の回数を残す", () => {
    fc.assert(
      fc.property(workflowArb, fc.array(fc.boolean()), (steps, outcomes) => {
        simulate(steps, outcomes, (event, before, after) => {
          if (event !== "apply") return;
          const from = steps.findIndex((s) => s.id === before.next!.from);
          const to = steps.findIndex((s) => s.id === before.next!.to);
          expect(after.cursor).toBe(to);
          steps.forEach((s, k) => {
            if (k < to || k > from) {
              expect(after.steps[s.id]).toEqual(before.steps[s.id]!);
              for (const m of s.parallel ?? []) expect(after.steps[m.id]).toEqual(before.steps[m.id]!);
              return;
            }
            // gate も未実行に戻るので、もう一度承認を待つ
            expect(after.steps[s.id]!.status).toBe("pending");
            for (const m of s.parallel ?? []) expect(after.steps[m.id]).toEqual({ status: "pending", attempt: before.steps[m.id]!.attempt, retries: 0 });
          });
        });
      }),
      { numRuns: 3000 },
    );
  });

  test("戻ると決めたら、回数・失敗の記録・戻る予定を同じときに書き、戻した段が成功したら失敗の記録を消す", () => {
    fc.assert(
      fc.property(workflowArb, fc.array(fc.boolean()), (steps, outcomes) => {
        simulate(steps, outcomes, (event, before, after) => {
          if (event === "apply") return;
          for (const s of steps) {
            const b = before.steps[s.id]!;
            const a = after.steps[s.id]!;
            if (a.retries > b.retries) {
              expect(a.retries).toBe(b.retries + 1);
              expect(a.failure?.count).toBe(a.retries);
              expect(after.next).toMatchObject({ kind: "retry", from: s.id, to: s.on_fail });
            }
            if (b.status !== "success" && a.status === "success") expect(a.failure).toBeUndefined();
          }
        });
      }),
      { numRuns: 3000 },
    );
  });

  test("承認待ちの gate をもう一度評価しても試行の回数は増えず、ほかの段は始めるたびに1つ増える", () => {
    const gate = { id: "g", kind: "gate" };
    const st = { status: "waiting", attempt: 1, retries: 0 };
    beginAttempt(gate as never, st as never);
    expect(st).toMatchObject({ status: "running", attempt: 1 });
    const script = { id: "s", kind: "script" };
    const ss: { status: string; attempt: number; retries: number; error?: string } = { status: "cancelled", attempt: 2, retries: 0, error: "x" };
    beginAttempt(script as never, ss as never);
    expect(ss).toEqual({ status: "running", attempt: 3, retries: 0 });
  });

  test("飛ばした段は、ワークフローの段なら位置を進め、parallel の中の段なら位置を変えない", () => {
    const state = { cursor: 0, steps: { a: { status: "running", attempt: 1, retries: 0 } } };
    skipStep(state as never, { id: "a" } as never, false);
    expect(state.cursor).toBe(0);
    skipStep(state as never, { id: "a" } as never, true);
    expect(state).toMatchObject({ cursor: 1, steps: { a: { status: "skipped" } } });
  });

  test("待ち時間は戻るたびに減らず、1回は1時間を超えない", () => {
    fc.assert(
      fc.property(fc.double({ min: 0.001, max: 3600, noNaN: true }), fc.double({ min: 1, max: 10, noNaN: true }), fc.integer({ min: 1, max: 30 }), (wait, backoff, n) => {
        const step = { retry_wait_seconds: wait, retry_backoff: backoff };
        const a = retryWaitMs(step as never, n);
        expect(a).toBeLessThanOrEqual(retryWaitMs(step as never, n + 1));
        expect(a).toBeLessThanOrEqual(3_600_000);
        expect(a).toBeGreaterThan(0);
      }),
      { numRuns: 2000 },
    );
  });
});
