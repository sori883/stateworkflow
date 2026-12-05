#!/usr/bin/env bun
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { dlopen, FFIType } from "bun:ffi";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

type AgentDef = {
  prompt: string;
  // claude の代わりに動かす CLI（1行のシェル）。権限はその CLI の設定と、ここに書いたフラグで決まる
  command?: string;
  allowed_tools?: string[];
  permission_mode?: string;
  model?: string;
  max_budget_usd?: number;
  schema?: { [key: string]: Json };
};

type StepBody =
  | { kind: "script"; script: string; env: Record<string, string> }
  | { kind: "agent"; agent: AgentDef }
  | { kind: "gate"; gate: string }
  // 中の段を同時に動かすまとまり。中に置けるのは script と、読むだけの claude の agent
  | { kind: "parallel"; parallel: StepDef[] };

type StepDef = StepBody & {
  id: string;
  when?: string;
  whenExpr?: Expr;
  on_fail?: string;
  max_retries?: number;
  retry_wait_seconds?: number;
  retry_backoff?: number;
  timeout_minutes?: number;
};

type Workflow = { name: string; steps: StepDef[] };

type StepStatus = "pending" | "running" | "success" | "failure" | "skipped" | "waiting" | "cancelled";
type RunStatus = "running" | "success" | "failure" | "waiting" | "cancelled";

type StepState = {
  status: StepStatus;
  attempt: number;
  retries: number;
  stdout?: string;
  outputs?: Record<string, string>;
  output?: string;
  structured?: Json;
  error?: string;
  pgid?: number;
  // on_fail で戻したときの失敗。戻り先の段が {{failure:id.output}} などで読む。この段が成功したら消す
  failure?: FailureRecord;
};

type FailureRecord = { output: string; error: string; count: number };

type RunState = {
  version: 1;
  run_id: string;
  name: string;
  cwd: string;
  status: RunStatus;
  cursor: number;
  masks: string[];
  workflow_path?: string;
  // on_fail で戻ると決めたこと。失敗した段の結果と同じ保存で書き、行って待ち終えたら消す
  next?: Pending;
  steps: Record<string, StepState>;
  created: string;
  updated: string;
};

// on_fail で戻る予定。from から to へ戻し、wait_until（ISO 8601）まで待ってから to を始める
type Pending = { kind: "retry"; from: string; to: string; wait_until?: string };

// 段が後の段に渡す結果。段を動かす関数は段の状態に直接書かず、ここに入れて返す
type StepResult = Pick<StepState, "stdout" | "outputs" | "output" | "structured">;

// commit で、状態を保存したあとに書く出来事
type CommitEvent = [event: string, fields: Record<string, unknown>];

type Outcome = {
  status: "success" | "failure" | "waiting" | "cancelled";
  error?: string;
  exit_code?: number;
  cost_usd?: number;
  timed_out?: boolean;
  // 段の出力（script は標準出力と標準エラーを見た順に、agent は返事）。戻り先へ渡すため、失敗したときも残す
  output?: string;
  result?: StepResult;
};

const EXIT = { success: 0, failure: 1, usage: 2, waiting: 3 } as const;
const ID_PATTERN = /^[a-z0-9_-]+$/;
const NAME_PATTERN = /^[a-z0-9-]+$/;
const TEMPLATE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const FAILURE_REF = "failure:";
const FAILURE_FIELDS = ["output", "error", "count"];
// 戻り先へ渡す失敗の出力は、最後のこの文字数だけ残す
const MAX_FAILURE_OUTPUT = 20_000;
const SECRET_NAME = /TOKEN|SECRET|KEY|PASSWORD/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// bash や動的リンカが、値をコードやコードの在りかとして読む環境変数。ここに前の段の値（AIの文章など）が入ると、
// script の本文に {{...}} が無くてもコードとして動く。どのコードが動くかを変えるものは、script の本文に書かせる。
const CODE_ENV = /^(BASH_ENV|ENV|SHELLOPTS|BASHOPTS|PS4|PROMPT_COMMAND|IFS|CDPATH|GLOBIGNORE|BASH_XTRACEFD|PATH|LD_\w*|DYLD_\w*|BASH_FUNC_\w*|STATEWORKFLOW_\w*)$/;
// {{...}} の値（前の段の結果、AIの文章）を入れてはいけない変数。処理系やよく使う道具が、値を起動の設定やコードとして読む。
// どのプログラムがどの変数を読むかは数えきれないので、名前を1つずつではなく、よく知られた系統ごとに止める。
// 書いた人が決めた固定の値（NODE_ENV: production など）は、ここに当たっても書ける。
const INTERPRETED_ENV = [
  /^(NODE|PYTHON|PERL\d*|RUBY|JAVA|_JAVA|JDK|GIT|BUN|NPM|YARN|PNPM|DENO|CARGO|RUSTC?|GO|LUA|PHP|TCL|SSH|SUDO|XDG)_\w*$/,
  /^\w*(OPTIONS|OPTS|OPT|FLAGS|PATH|LIB|PRELOAD|STARTUP|RC)$/,
  /^(EDITOR|VISUAL|PAGER|MANPAGER|LESS\w*|BROWSER|SHELL|HOME|TMPDIR|TERMINFO|PROMPT\w*)$/,
];
// 引き継いだ環境のうち、bash が起動の時点でコードとして読むもの。--noprofile --norc で起動ファイルを読まないのと同じ理由で外す。
const STARTUP_ENV = /^(BASH_ENV|ENV|SHELLOPTS|BASHOPTS|BASH_FUNC_.*)$/;
const COMMON_KEYS = ["id", "when", "on_fail", "max_retries", "retry_wait_seconds", "retry_backoff"];
const MAX_RETRY_WAIT_SECONDS = 3600;
const MAX_RETRY_BACKOFF = 10;
// 人が見ていない実行で、固まった段をいつまでも待たないための既定の上限（GitHub Actions の timeout-minutes と同じ考え）
const DEFAULT_TIMEOUT_MINUTES = 60;
// setTimeout は約24.8日を超えるとすぐに発火するので、上限を7日にする
const MAX_TIMEOUT_MINUTES = 7 * 24 * 60;
const AGENT_KEYS = ["prompt", "command", "allowed_tools", "permission_mode", "model", "max_budget_usd", "schema"];
// claude の段にだけ効く項目。command の段では、その CLI の設定とフラグで決まるので書けない
// parallel の中の agent に許す、読むだけの道具
const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];
const CLAUDE_ONLY_KEYS = ["allowed_tools", "permission_mode", "model", "max_budget_usd"];

class UsageError extends Error {}

function now(): string {
  return new Date().toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// キーは id・出力の名前・AIのJSONの項目など外から来るので、継承した項目（__proto__、constructor）を値として読まない。
function own(record: Record<string, unknown> | undefined, key: string): unknown {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function dict<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

// 段を id で探す（parallel の中の段も）
function findStep(workflow: Workflow, id: string): StepDef | undefined {
  return allSteps(workflow).find((s) => s.id === id);
}

// すべての段（parallel のまとまりと、その中の段）
function allSteps(workflow: Workflow): StepDef[] {
  return workflow.steps.flatMap((s) => (s.kind === "parallel" ? [s, ...s.parallel] : [s]));
}

function templateRefs(text: string): string[] {
  return [...text.matchAll(TEMPLATE)].map((m) => m[1]!);
}

// ---------- 読み込みと検証 ----------

function parseWorkflow(text: string): Workflow {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(text);
  } catch (e) {
    throw new UsageError(`YAMLを読めません: ${(e as Error).message}`);
  }
  const errors: string[] = [];
  if (!isRecord(raw)) throw new UsageError("YAMLの一番上はマップにしてください");
  const name = raw.name;
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    errors.push("name: 英小文字・数字・ハイフンの文字列が必要です");
  }
  for (const key of Object.keys(raw)) {
    if (key !== "name" && key !== "steps") errors.push(`知らない項目です: ${key}`);
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    errors.push("steps: 1段以上の配列が必要です");
    throw new UsageError(errors.join("\n"));
  }

  const steps: StepDef[] = [];
  // 参照できる段（前の段と、前の parallel の中の段）の種類
  const kinds = new Map<string, StepBody["kind"]>();
  // on_fail の戻り先にできる段（前の段。parallel の中の段は入れない）
  const topIds = new Set<string>();
  // 使った id（parallel の中の段も）。ログのフォルダと参照がぶつからないよう、全体で重ねない
  const seen = new Set<string>();
  // {{failure:...}} は後ろの段を指すので、全部の段を読んでから確かめる
  const failureRefs: { index: number; label: string; ref: string }[] = [];
  // 段を1つ読む。inGroup なら parallel の中の段で、置ける種類と項目が狭い
  const parseStep = (rawStep: unknown, at: string, inGroup: boolean): StepDef | null => {
    if (!isRecord(rawStep)) {
      errors.push(`${at}: マップが必要です`);
      return null;
    }
    const id = rawStep.id;
    const label = typeof id === "string" ? `${at}（${id}）` : at;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) {
      errors.push(`${label}: id には英小文字・数字・ハイフン・アンダースコアの文字列が必要です`);
      return null;
    }
    if (seen.has(id)) errors.push(`${label}: id が重複しています`);
    seen.add(id);

    const bodyKeys = ["script", "agent", "gate", "parallel"].filter((k) => k in rawStep);
    if (bodyKeys.length !== 1) {
      errors.push(`${label}: script・agent・gate・parallel のどれか1つだけを書いてください`);
      return null;
    }
    const kind = bodyKeys[0] as StepBody["kind"];
    if (inGroup && (kind === "gate" || kind === "parallel")) {
      errors.push(`${label}: parallel の中に ${kind} は置けません`);
      return null;
    }
    const runs = kind === "script" || kind === "agent";
    const allowed = new Set([...(inGroup ? ["id", "when"] : COMMON_KEYS), kind, ...(kind === "script" ? ["env"] : []), ...(runs ? ["timeout_minutes"] : [])]);
    for (const key of Object.keys(rawStep)) {
      if (allowed.has(key)) continue;
      if (inGroup && COMMON_KEYS.includes(key)) errors.push(`${label}: ${key} は parallel の中の段には書けません。parallel のまとまりに書いてください`);
      else if (kind === "parallel" && key === "timeout_minutes") errors.push(`${label}: timeout_minutes は parallel の中の段ごとに書いてください`);
      else errors.push(`${label}: 知らない項目です: ${key}`);
    }

    let body: StepBody;
    if (kind === "script") {
      const script = rawStep.script;
      const env = rawStep.env ?? {};
      if (typeof script !== "string" || script.trim() === "") {
        errors.push(`${label}: script にはコマンドの文字列が必要です`);
        return null;
      }
      if (script.includes("{{")) {
        errors.push(`${label}: script のコマンドには {{...}} を書けません。env で環境変数として渡し、"$NAME" で参照してください`);
      }
      if (!isRecord(env) || Object.values(env).some((v) => typeof v !== "string")) {
        errors.push(`${label}: env は文字列の値のマップにしてください`);
        return null;
      }
      for (const key of Object.keys(env)) {
        if (!ENV_NAME.test(key)) errors.push(`${label}: env の名前は英字・数字・アンダースコアにしてください: ${key}`);
        else if (CODE_ENV.test(key)) errors.push(`${label}: env に ${key} は書けません。実行するコードを変える変数なので、script の本文で設定してください`);
        else if (String(env[key]).includes("{{") && INTERPRETED_ENV.some((r) => r.test(key))) {
          errors.push(`${label}: env の ${key} に {{...}} の値は渡せません。プログラムが起動の設定やコードとして読む変数なので、別の名前で渡し、script の本文で使ってください`);
        }
      }
      body = { kind, script, env: env as Record<string, string> };
    } else if (kind === "agent") {
      const agent = rawStep.agent;
      if (!isRecord(agent)) {
        errors.push(`${label}: agent はマップにしてください`);
        return null;
      }
      for (const key of Object.keys(agent)) {
        if (!AGENT_KEYS.includes(key)) errors.push(`${label}: agent の知らない項目です: ${key}`);
      }
      if (typeof agent.prompt !== "string" || agent.prompt.trim() === "") {
        errors.push(`${label}: agent.prompt には文字列が必要です`);
      }
      if (agent.command !== undefined) {
        if (typeof agent.command !== "string" || agent.command.trim() === "") {
          errors.push(`${label}: agent.command にはコマンドの文字列が必要です`);
        } else {
          if (agent.command.includes("{{")) {
            errors.push(`${label}: agent.command には {{...}} を書けません。前の段の値は prompt に書いてください（標準入力で渡します）`);
          }
          if (commandName(agent.command) === "claude") {
            errors.push(`${label}: agent.command に claude は書けません。claude を使うときは command を書かず、allowed_tools で道具を絞ってください`);
          }
        }
        for (const key of CLAUDE_ONLY_KEYS) {
          if (agent[key] !== undefined) errors.push(`${label}: agent.${key} は command と一緒に書けません。command の段の権限や予算は、その CLI の設定とフラグで決まります`);
        }
      }
      if (agent.allowed_tools !== undefined && (!Array.isArray(agent.allowed_tools) || agent.allowed_tools.some((t) => typeof t !== "string"))) {
        errors.push(`${label}: agent.allowed_tools は文字列の配列にしてください`);
      }
      for (const key of ["permission_mode", "model"] as const) {
        if (agent[key] !== undefined && typeof agent[key] !== "string") errors.push(`${label}: agent.${key} は文字列にしてください`);
      }
      if (agent.max_budget_usd !== undefined && (typeof agent.max_budget_usd !== "number" || !Number.isFinite(agent.max_budget_usd) || agent.max_budget_usd <= 0)) {
        errors.push(`${label}: agent.max_budget_usd は正の数にしてください`);
      }
      if (agent.schema !== undefined && !isRecord(agent.schema)) {
        errors.push(`${label}: agent.schema はJSON Schemaのマップにしてください`);
      } else if (agent.schema !== undefined) {
        for (const problem of checkSchema(agent.schema)) errors.push(`${label}: agent.schema${problem}`);
      }
      if (inGroup) {
        if (agent.command !== undefined) {
          errors.push(`${label}: parallel の中に command の agent は置けません。読むだけかどうかを確かめられないためです`);
        } else if (!Array.isArray(agent.allowed_tools) || agent.allowed_tools.some((t) => !READ_ONLY_TOOLS.includes(t))) {
          errors.push(`${label}: parallel の中の agent は、allowed_tools を読むだけの道具（${READ_ONLY_TOOLS.join("・")}）で書いてください`);
        }
      }
      body = { kind, agent: agent as unknown as AgentDef };
    } else if (kind === "parallel") {
      const list = rawStep.parallel;
      if (!Array.isArray(list) || list.length === 0) {
        errors.push(`${label}: parallel には中の段を1つ以上並べてください`);
        return null;
      }
      const members = list.map((m: unknown, j: number) => parseStep(m, `${label}.parallel[${j}]`, true));
      body = { kind, parallel: members.filter((m): m is StepDef => m !== null) };
    } else {
      if (typeof rawStep.gate !== "string" || rawStep.gate.trim() === "") {
        errors.push(`${label}: gate には人に見せる文が必要です`);
        return null;
      }
      body = { kind, gate: rawStep.gate };
    }

    const step: StepDef = { ...body, id };
    if (rawStep.when !== undefined) {
      if (typeof rawStep.when === "boolean") step.when = String(rawStep.when);
      else if (typeof rawStep.when === "string") step.when = rawStep.when;
      else errors.push(`${label}: when は文字列か true・false にしてください`);
      if (step.when !== undefined) {
        try {
          step.whenExpr = parseWhen(step.when);
        } catch (e) {
          errors.push(`${label}: when の式が読めません: ${(e as Error).message}`);
        }
      }
    }
    if (rawStep.on_fail !== undefined) {
      const target = rawStep.on_fail;
      if (typeof target !== "string" || (target !== id && !topIds.has(target))) {
        errors.push(`${label}: on_fail の戻り先は、この段自身か前の段の id にしてください`);
      } else {
        step.on_fail = target;
      }
      const max = rawStep.max_retries;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
        errors.push(`${label}: on_fail を書くときは max_retries に1以上の整数が必要です`);
      } else {
        step.max_retries = max;
      }
      const wait = rawStep.retry_wait_seconds;
      if (wait !== undefined) {
        if (typeof wait !== "number" || !Number.isFinite(wait) || wait <= 0 || wait > MAX_RETRY_WAIT_SECONDS) {
          errors.push(`${label}: retry_wait_seconds は ${MAX_RETRY_WAIT_SECONDS} 以下の正の数にしてください`);
        } else {
          step.retry_wait_seconds = wait;
        }
      }
      const backoff = rawStep.retry_backoff;
      if (backoff !== undefined) {
        if (wait === undefined) errors.push(`${label}: retry_backoff は retry_wait_seconds と一緒に書いてください`);
        else if (typeof backoff !== "number" || !Number.isFinite(backoff) || backoff < 1 || backoff > MAX_RETRY_BACKOFF) {
          errors.push(`${label}: retry_backoff は 1 以上 ${MAX_RETRY_BACKOFF} 以下の数にしてください`);
        } else {
          step.retry_backoff = backoff;
        }
      }
    } else {
      for (const key of ["max_retries", "retry_wait_seconds", "retry_backoff"]) {
        if (rawStep[key] !== undefined) errors.push(`${label}: ${key} は on_fail と一緒に書いてください`);
      }
    }
    if (rawStep.timeout_minutes !== undefined && runs) {
      const t = rawStep.timeout_minutes;
      if (typeof t !== "number" || !Number.isFinite(t) || t <= 0 || t > MAX_TIMEOUT_MINUTES) {
        errors.push(`${label}: timeout_minutes は ${MAX_TIMEOUT_MINUTES} 以下の正の数にしてください`);
      }
      else step.timeout_minutes = t;
    }

    for (const text of templateSources(step)) {
      for (const ref of templateRefs(text)) {
        if (ref.startsWith(FAILURE_REF)) {
          failureRefs.push({ index: steps.length, label, ref });
          continue;
        }
        const refId = ref.split(".")[0]!;
        const problem = inGroup && seen.has(refId) && !kinds.has(refId) ? "の参照先は、同じ parallel の中の段にはできません" : checkRef(ref, kinds);
        if (problem) errors.push(`${label}: {{${ref}}} ${problem}`);
      }
    }
    return step;
  };

  raw.steps.forEach((rawStep: unknown, index: number) => {
    const step = parseStep(rawStep, `steps[${index}]`, false);
    if (!step) return;
    kinds.set(step.id, step.kind);
    if (step.kind === "parallel") for (const m of step.parallel) kinds.set(m.id, m.kind);
    topIds.add(step.id);
    steps.push(step);
  });

  for (const { index, label, ref } of failureRefs) {
    const problem = checkFailureRef(ref, index, steps);
    if (problem) errors.push(`${label}: {{${ref}}} ${problem}`);
  }

  if (errors.length > 0) throw new UsageError(errors.join("\n"));
  return { name: name as string, steps };
}

// command の最初の語（先頭の VAR=値 を飛ばし、パスは名前だけ）。書き間違いを見つけるためのもので、すり抜けは防がない
function commandName(command: string): string {
  const words = command.trim().split(/\s+/);
  const first = words.find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? "";
  return basename(first.replace(/^["']|["']$/g, ""));
}

function templateSources(step: StepDef): string[] {
  const sources = step.whenExpr ? whenRefs(step.whenExpr).map((r) => `{{${r}}}`) : [];
  if (step.kind === "script") sources.push(...Object.values(step.env));
  if (step.kind === "agent") sources.push(step.agent.prompt);
  if (step.kind === "gate") sources.push(step.gate);
  return sources;
}

function checkRef(ref: string, earlier: Map<string, StepBody["kind"]>): string | null {
  const [id, ...rest] = ref.split(".");
  const kind = earlier.get(id!);
  if (!kind) return "の参照先は、この段より前の段にしてください";
  if (rest.length === 0) return "には項目名が必要です（例: {{id.stdout}}）";
  if (kind === "gate") return "gate 段の結果は参照できません";
  if (kind === "parallel") return "parallel のまとまりの結果は参照できません。中の段を id で参照してください";
  if (kind === "script" && !(rest.length === 1 && rest[0] === "stdout") && !(rest.length === 2 && rest[0] === "outputs")) {
    return "script 段で参照できるのは stdout か outputs.<key> です";
  }
  return null;
}

// {{failure:judge.output}} は、judge の on_fail で戻る範囲（戻り先から judge の前まで）の段にだけ書ける
function checkFailureRef(ref: string, index: number, steps: StepDef[]): string | null {
  const [id, field, ...rest] = ref.slice(FAILURE_REF.length).split(".");
  if (field === undefined || rest.length > 0 || !FAILURE_FIELDS.includes(field)) return "の項目は output・error・count のどれかにしてください";
  const source = steps.findIndex((s) => s.id === id);
  const step = steps[source];
  if (!step?.on_fail) return `の ${id} は、on_fail を持つ段にしてください`;
  const target = steps.findIndex((s) => s.id === step.on_fail);
  if (index < target || index >= source) {
    return `は、${id} の on_fail で戻る範囲（${step.on_fail} から ${id} の前まで）の段にだけ書けます`;
  }
  return null;
}

// ---------- テンプレートの置き換え ----------

function lookup(ref: string, workflow: Workflow, state: RunState): string {
  const value = lookupValue(ref, workflow, state);
  return typeof value === "string" ? value : JSON.stringify(value);
}

// 参照の値を、型を保ったまま返す（when の式で比べるため）
function lookupValue(ref: string, workflow: Workflow, state: RunState): unknown {
  if (ref.startsWith(FAILURE_REF)) {
    // まだ戻していないときと、戻した段が成功したあとは、空の文字（count は 0）
    const [id, field] = ref.slice(FAILURE_REF.length).split(".") as [string, keyof FailureRecord];
    const failure = (own(state.steps, id) as StepState).failure;
    return failure?.[field] ?? (field === "count" ? 0 : "");
  }
  const [id, ...rest] = ref.split(".");
  const def = findStep(workflow, id!)!;
  const st = own(state.steps, id!) as StepState;
  if (st.status !== "success") throw new Error(`{{${ref}}} の参照先 ${id} は成功していません（状態: ${st.status}）`);
  let value: unknown;
  if (def.kind === "script") {
    value = rest[0] === "stdout" ? st.stdout : own(st.outputs, rest[1]!);
  } else if (rest.length === 1 && rest[0] === "output") {
    value = st.output;
  } else {
    value = rest.reduce<unknown>((v, key) => (isRecord(v) ? own(v, key) : undefined), st.structured);
  }
  if (value === undefined) throw new Error(`{{${ref}}} の値がありません`);
  return value;
}

function render(text: string, workflow: Workflow, state: RunState): string {
  return text.replace(TEMPLATE, (_, ref: string) => lookup(ref, workflow, state));
}

// ---------- when の式 ----------
// 式の形は実行の前に YAML から読んでおき、前の段の値は葉として当てはめるだけにする。値を式として読み直さないので、
// AI の文章が「true || ...」でも式の形は変わらない。eval は使わない。

export type Expr =
  | { k: "lit"; v: null | boolean | number | string }
  | { k: "ref"; ref: string }
  | { k: "not"; e: Expr }
  | { k: "bin"; op: "&&" | "||" | "==" | "!=" | "<" | "<=" | ">" | ">="; l: Expr; r: Expr };

const WHEN_TOKEN = /\s*(?:(\{\{\s*[^{}]+?\s*\}\})|('(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)(?![\w.])|(&&|\|\||==|!=|<=|>=|<|>|!|\(|\))|(true|false|null)(?![\w-]))/y;

export function parseWhen(text: string): Expr {
  const tokens: { t: string; v?: Expr }[] = [];
  WHEN_TOKEN.lastIndex = 0;
  let pos = 0;
  while (pos < text.length) {
    if (/^\s*$/.test(text.slice(pos))) break;
    WHEN_TOKEN.lastIndex = pos;
    const m = WHEN_TOKEN.exec(text);
    if (!m) throw new Error(`${pos + 1}文字目から読めません: ${JSON.stringify(text.slice(pos).trim().slice(0, 20))}`);
    pos = WHEN_TOKEN.lastIndex;
    if (m[1]) tokens.push({ t: "v", v: { k: "ref", ref: m[1].replace(/^\{\{\s*|\s*\}\}$/g, "") } });
    else if (m[2]) tokens.push({ t: "v", v: { k: "lit", v: m[2].slice(1, -1).replace(/\\(.)/g, "$1") } });
    else if (m[3]) tokens.push({ t: "v", v: { k: "lit", v: Number(m[3]) } });
    else if (m[4]) tokens.push({ t: m[4] });
    else tokens.push({ t: "v", v: { k: "lit", v: m[5] === "null" ? null : m[5] === "true" } });
  }
  let i = 0;
  const peek = () => tokens[i]?.t;
  const fail = (what: string): never => {
    throw new Error(`${what}（${i + 1}番目の語）`);
  };
  const primary = (): Expr => {
    const tok = tokens[i++];
    if (!tok) throw new Error("式が途中で終わっています");
    if (tok.t === "v") return tok.v!;
    if (tok.t === "(") {
      const e = or();
      if (tokens[i++]?.t !== ")") throw new Error("かっこが閉じていません");
      return e;
    }
    return fail(`ここに ${tok.t} は書けません`);
  };
  const unary = (): Expr => (peek() === "!" ? (i++, { k: "not", e: unary() }) : primary());
  const rel = (): Expr => {
    const l = unary();
    const op = peek();
    if (op === "<" || op === "<=" || op === ">" || op === ">=") {
      i++;
      return { k: "bin", op, l, r: unary() };
    }
    return l;
  };
  const eq = (): Expr => {
    let l = rel();
    for (let op = peek(); op === "==" || op === "!="; op = peek()) {
      i++;
      l = { k: "bin", op, l, r: rel() };
    }
    return l;
  };
  const and = (): Expr => {
    let l = eq();
    while (peek() === "&&") {
      i++;
      l = { k: "bin", op: "&&", l, r: eq() };
    }
    return l;
  };
  const or = (): Expr => {
    let l = and();
    while (peek() === "||") {
      i++;
      l = { k: "bin", op: "||", l, r: and() };
    }
    return l;
  };
  if (tokens.length === 0) throw new Error("式が空です");
  const e = or();
  if (i < tokens.length) fail(`${tokens[i]!.t === "v" ? "値" : tokens[i]!.t} の前に演算子が要ります`);
  return e;
}

export function whenRefs(e: Expr): string[] {
  if (e.k === "ref") return [e.ref];
  if (e.k === "not") return whenRefs(e.e);
  if (e.k === "bin") return [...whenRefs(e.l), ...whenRefs(e.r)];
  return [];
}

function describeValue(v: unknown): string {
  return `${JSON.stringify(v)}（${typeOf(v) === "integer" ? "number" : typeOf(v)}）`;
}

// 真偽は、真偽値か文字の "true"・"false"（outputs はいつも文字なので）
function asBool(v: unknown): boolean {
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw new Error(`真偽が必要です（実際: ${describeValue(v)}）`);
}

function asNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  throw new Error(`数が必要です（実際: ${describeValue(v)}）`);
}

// 型が同じときだけ比べる。型が違えば、黙って偽にせず誤りにする
function same(a: unknown, b: unknown): boolean {
  const ta = typeOf(a) === "integer" ? "number" : typeOf(a);
  const tb = typeOf(b) === "integer" ? "number" : typeOf(b);
  if (ta === "array" || ta === "object" || tb === "array" || tb === "object") throw new Error("配列やオブジェクトは比べられません");
  if (ta !== tb) throw new Error(`型が違うので比べられません: ${describeValue(a)} と ${describeValue(b)}`);
  return a === b;
}

export function evalWhen(e: Expr, value: (ref: string) => unknown): unknown {
  switch (e.k) {
    case "lit":
      return e.v;
    case "ref":
      return value(e.ref);
    case "not":
      return !asBool(evalWhen(e.e, value));
    case "bin": {
      if (e.op === "&&") return asBool(evalWhen(e.l, value)) && asBool(evalWhen(e.r, value));
      if (e.op === "||") return asBool(evalWhen(e.l, value)) || asBool(evalWhen(e.r, value));
      const l = evalWhen(e.l, value);
      const r = evalWhen(e.r, value);
      if (e.op === "==") return same(l, r);
      if (e.op === "!=") return !same(l, r);
      const [a, b] = [asNumber(l), asNumber(r)];
      return e.op === "<" ? a < b : e.op === "<=" ? a <= b : e.op === ">" ? a > b : a >= b;
    }
  }
}

// 参照1つだけの when は今までどおり、置き換えた文字の前後の空白を除いて true か false
export function whenResult(e: Expr, value: (ref: string) => unknown): boolean {
  if (e.k === "ref") {
    const v = value(e.ref);
    const text = (typeof v === "string" ? v : JSON.stringify(v)).trim();
    if (text !== "true" && text !== "false") throw new Error(`when の結果は true か false にしてください（実際: ${JSON.stringify(text)}）`);
    return text === "true";
  }
  return asBool(evalWhen(e, value));
}

// ---------- JSON Schema（使う範囲だけ） ----------

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

const SCHEMA_KEYS = new Set(["type", "enum", "required", "properties", "additionalProperties", "items", "description", "title", "$schema"]);
const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

// validateが確かめられない書き方を、実行の前に誤りにする。黙って無視すると、確かめたつもりになる。
function checkSchema(schema: { [key: string]: unknown }, path = ""): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYS.has(key)) {
      problems.push(`${path}.${key} はランナーが確かめられない書き方です（使えるのは ${[...SCHEMA_KEYS].join("・")}）`);
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0 || !types.every((t) => typeof t === "string" && SCHEMA_TYPES.has(t))) {
      problems.push(`${path}.type は ${[...SCHEMA_TYPES].join("・")} のどれかにしてください`);
    }
  }
  if (schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.every((e) => e === null || typeof e === "string" || typeof e === "boolean" || (typeof e === "number" && Number.isFinite(e))))) {
    problems.push(`${path}.enum は文字列・有限の数・真偽値・null の配列にしてください`);
  }
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every((k) => typeof k === "string"))) {
    problems.push(`${path}.required は文字列の配列にしてください`);
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") {
    problems.push(`${path}.additionalProperties は true か false にしてください`);
  }
  if (schema.properties !== undefined) {
    if (!isRecord(schema.properties)) {
      problems.push(`${path}.properties はマップにしてください`);
    } else {
      for (const [key, sub] of Object.entries(schema.properties)) {
        if (isRecord(sub)) problems.push(...checkSchema(sub, `${path}.properties.${key}`));
        else problems.push(`${path}.properties.${key} はマップにしてください`);
      }
    }
  }
  if (schema.items !== undefined) {
    if (isRecord(schema.items)) problems.push(...checkSchema(schema.items, `${path}.items`));
    else problems.push(`${path}.items はマップにしてください`);
  }
  return problems;
}

function validate(schema: unknown, value: unknown, path = "$"): string | null {
  if (!isRecord(schema)) return null;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = typeOf(value);
    if (!types.includes(actual) && !(actual === "integer" && types.includes("number"))) {
      return `${path} は ${types.join("|")} が必要です（実際: ${actual}）`;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path} は ${JSON.stringify(schema.enum)} のどれかが必要です`;
  }
  if (isRecord(value)) {
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, key)) return `${path}.${key} がありません`;
    }
    const props = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, sub] of Object.entries(value)) {
      if (Object.hasOwn(props, key)) {
        const problem = validate(props[key], sub, `${path}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) {
        return `${path}.${key} は許されていない項目です`;
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (const [i, item] of value.entries()) {
      const problem = validate(schema.items, item, `${path}[${i}]`);
      if (problem) return problem;
    }
  }
  return null;
}

// ---------- 記録 ----------

// 記録と端末へ出すものは、すべて maskText か redactValue を通す。state.json だけは、後の段で使うために元の値を持つ。
export function maskText(text: string, masks: string[]): string {
  // 秘密の値がエラーの文などにJSONの形で埋め込まれた場合（"a\"b"）も伏せる
  const forms = new Set(masks.flatMap((m) => [m, JSON.stringify(m).slice(1, -1)]));
  let out = text;
  for (const secret of [...forms].sort((a, b) => b.length - a.length)) {
    if (secret) out = out.split(secret).join("***");
  }
  return out;
}

// 秘密の値は、文字列の中だけでなく、JSONのキーや数（PASSWORD: "1234" が 1234 や 51234 として返る）にも現れる。
// 数と真偽も文字列と同じく、書き方の一部に秘密の値があれば伏せ、伏せた文字列にする。
export function redactValue<T>(value: T, masks: string[]): T {
  if (typeof value === "string") return maskText(value, masks) as T;
  if (typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    const masked = maskText(text, masks);
    return (masked === text ? value : masked) as T;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, masks)) as T;
  if (isRecord(value)) {
    const out = dict<unknown>();
    for (const [k, v] of Object.entries(value)) out[maskText(k, masks)] = redactValue(v, masks);
    return out as T;
  }
  return value;
}

class Run {
  constructor(
    readonly dir: string,
    readonly workflow: Workflow,
    readonly state: RunState,
  ) {}

  mask(text: string): string {
    return maskText(text, this.state.masks);
  }

  // 構造のある値は、文字列にする前に中の文字列を伏せる。文字列にしてから伏せると、
  // JSONの逃がし（\" など）で形が変わった秘密の値を見落とし、逆に短い値がJSONの記号まで潰す。
  redact<T>(value: T): T {
    return redactValue(value, this.state.masks);
  }

  addMask(value: string): void {
    // ログは行ごとに書くので、複数行の値は行ごとにも伏せる（GitHub Actions と同じ）
    let added = false;
    for (const part of [value, ...value.split(/\r?\n/)]) {
      if (part.trim() && !this.state.masks.includes(part)) {
        this.state.masks.push(part);
        added = true;
      }
    }
    // 段の途中でも logs やランナーの強制終了のあとに伏せられるよう、すぐに保存する
    if (added) this.save();
  }

  // 状態の保存はすべてここを通す。状態を変える関数（「移り方」の節）で1つの移り変わりを書いたら、1回だけ呼ぶ。
  // 出来事は、保存したあとに書く。記録に残る出来事は、いつも保存された事実である
  commit(...events: CommitEvent[]): void {
    this.save();
    for (const [event, fields] of events) this.event(event, fields);
  }

  private save(): void {
    this.state.updated = now();
    const path = join(this.dir, "state.json");
    writeFileSync(`${path}.tmp`, `${JSON.stringify(this.state, null, 2)}\n`);
    renameSync(`${path}.tmp`, path);
  }

  event(event: string, fields: Record<string, unknown> = {}): void {
    const line = JSON.stringify(this.redact({ time: now(), event, ...fields }));
    appendFileSync(join(this.dir, "events.jsonl"), `${line}\n`);
  }

  attemptDir(id: string, attempt: number): string {
    const dir = join(this.dir, "steps", id, String(attempt));
    mkdirSync(dir, { recursive: true });
    return dir;
  }
}

// 実行のフォルダを作れたプロセスだけが、その run-id を持つ。存在を確かめてから作ると、同時の run が同じフォルダを使う。
function claimRunDir(name: string, runsDir: string): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const base = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${name}`;
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    try {
      mkdirSync(join(runsDir, id));
      return id;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

// 1つの実行を進めるプロセスは1つだけにする。実行のフォルダの lock に OS のファイルロック（flock）をかける。
// ロックはプロセスが終わるとOSが外すので、強制終了で残ったロックを取り直す処理が要らない（取り直しには競合の隙間ができる）。
// 子プロセスはこのファイルを引き継がないので、裏に残った子がロックを持ち続けることもない。lock の中身は表示用のpidである。
const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
let flockSymbol: ((fd: number, operation: number) => number) | null = null;

function flock(fd: number, operation: number): number {
  if (!flockSymbol) {
    const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockSymbol = libc.symbols.flock as (fd: number, operation: number) => number;
  }
  return flockSymbol(fd, operation);
}

function tryLock(path: string, operation: number): number | null {
  const fd = openSync(path, "a+");
  if (flock(fd, operation | LOCK_NB) === 0) return fd;
  closeSync(fd);
  return null;
}

// status が覗くあいだは共有ロックを一瞬持つので、取れなくてもすぐには諦めずに少し待つ。
async function acquireLock(dir: string): Promise<() => void> {
  const path = join(dir, "lock");
  const deadline = Date.now() + 1000;
  for (;;) {
    const fd = tryLock(path, LOCK_EX);
    if (fd !== null) {
      ftruncateSync(fd, 0);
      writeSync(fd, String(process.pid));
      return () => closeSync(fd);
    }
    if (Date.now() > deadline) {
      const owner = readFileSync(path, "utf8").trim() || "不明";
      throw new UsageError(`この実行は別のプロセス（pid ${owner}）が進めています: ${basename(dir)}`);
    }
    await Bun.sleep(50);
  }
}

function isLocked(path: string): boolean {
  if (!existsSync(path)) return false;
  const fd = tryLock(path, LOCK_SH);
  if (fd === null) return true;
  closeSync(fd);
  return false;
}

async function withRun(runsDir: string, runId: string, body: (run: Run) => Promise<number>): Promise<number> {
  const dir = join(runsDir, runId);
  if (!existsSync(join(dir, "state.json"))) throw new UsageError(`実行が見つかりません: ${runId}（${runsDir}）`);
  const release = await acquireLock(dir);
  try {
    const run = loadRun(runsDir, runId);
    for (const [id, st] of Object.entries(run.state.steps)) {
      const childLock = join(dir, "steps", id, String(st.attempt), CHILD_LOCK);
      const groupAlive = st.pgid !== undefined && signalGroup(st.pgid, 0);
      if (groupAlive || (st.status === "running" && isLocked(childLock))) {
        const how = groupAlive ? `プロセスグループ ${st.pgid}。kill -TERM -${st.pgid} で止められます` : `lsof ${childLock} で見つかります`;
        throw new UsageError(`前に止まった実行の段 ${id} のプロセスがまだ動いています（${how}）。終わるのを待つか、止めてから再開してください`);
      }
      delete st.pgid;
    }
    return await body(run);
  } finally {
    release();
  }
}

function loadRun(runsDir: string, runId: string): Run {
  const dir = join(runsDir, runId);
  if (!existsSync(join(dir, "state.json"))) throw new UsageError(`実行が見つかりません: ${runId}（${runsDir}）`);
  const workflow = parseWorkflow(readFileSync(join(dir, "workflow.yaml"), "utf8"));
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as RunState;
  return new Run(dir, workflow, state);
}

function say(text: string): void {
  process.stderr.write(`${text}\n`);
}

// ---------- 子プロセス ----------

// 段の子プロセスは自分のプロセスグループで動かし、止めるときはグループごと止める。
// bash は前面の子が終わるまで SIGINT を後回しにし、裏で動かした子は SIGINT を無視するので、bash だけに送っても止まらない。
const GRACE_MS = 3000;
// 動いている段の子を、段の id ごとに覚える（parallel では同時に複数ある）
const running = new Map<string, Subprocess>();
// parallel のまとまりが止めると決めた段。止められた段は cancelled になる
const stopping = new Set<string>();
let interrupted = false;
let interruptedAt = 0;
let notifyInterrupt = () => {};
const interruption = new Promise<void>((done) => (notifyInterrupt = done));

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

// notBefore までは、グループが自分で終わるのを待つ（Ctrl-C のあとの後始末の時間を、SIGINT を送った時刻から数える）
async function stopGroup(pid: number, notBefore = 0): Promise<void> {
  while (Date.now() < notBefore) {
    if (!signalGroup(pid, 0)) return;
    await Bun.sleep(50);
  }
  if (!signalGroup(pid, "SIGTERM")) return;
  const deadline = Date.now() + GRACE_MS;
  while (Date.now() < deadline) {
    await Bun.sleep(50);
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, "SIGKILL");
}

// Ctrl-C は止める合図として扱い、ここでは終了しない。段の結果を cancelled にして状態を保存する道は execute が持つ。
// 2回目の Ctrl-C だけはすぐに終える。そのときの状態は running のまま残り、resume でやり直せる。
function onInterrupt(): void {
  if (interrupted) {
    for (const proc of running.values()) signalGroup(proc.pid, "SIGKILL");
    process.exit(130);
  }
  interrupted = true;
  interruptedAt = Date.now();
  notifyInterrupt();
  say("中断しています。もう一度 Ctrl-C を押すとすぐに終了します");
  for (const { pid } of running.values()) {
    signalGroup(pid, "SIGINT");
    setTimeout(() => signalGroup(pid, "SIGTERM"), GRACE_MS).unref();
    setTimeout(() => signalGroup(pid, "SIGKILL"), GRACE_MS * 2).unref();
  }
}

// parallel のまとまりが、ほかの段を止める。まだ起動していない段は、起動したところで止める
function stopStep(id: string): void {
  stopping.add(id);
  const proc = running.get(id);
  if (proc) void stopGroup(proc.pid);
}

// 子プロセスの終わらせ方をここに集める。どう終わっても（正常、失敗、ログの書き込みの例外）、
// 段を終える前にプロセスグループを止める。bash が終わったあとに裏の子が出力のパイプを持ったまま残ると、
// 読み終わらずに段が終わらないので、bash の終了を待ってから残りを止め、それから読み終わりを待つ。
// 子のプロセスグループを状態に残す。ランナーが kill -9 などで後始末できずに死ぬと子は残るので、
// 次に resume するときに、まだ動いている段を二重に起動しないよう確かめる。
// 時間切れも同じ道で止める。グループに SIGTERM を送り、残れば SIGKILL を送る。
async function supervise(
  run: Run,
  step: StepDef,
  st: StepState,
  proc: Subprocess,
  readers: Promise<void>[],
): Promise<{ code: number; timedOut: boolean; stopped: boolean }> {
  running.set(step.id, proc);
  st.pgid = proc.pid;
  if (stopping.has(step.id)) void stopGroup(proc.pid);
  let readError: unknown = null;
  const reading = Promise.all(readers).catch((e: unknown) => {
    readError = e;
    signalGroup(proc.pid, "SIGKILL");
  });
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      void stopGroup(proc.pid);
    },
    (step.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
  );
  try {
    run.commit();
    const code = await proc.exited;
    clearTimeout(timer);
    await stopGroup(proc.pid, interrupted ? interruptedAt + GRACE_MS : 0);
    await reading;
    if (readError) throw readError;
    return { code, timedOut, stopped: interrupted || stopping.has(step.id) };
  } finally {
    clearTimeout(timer);
    running.delete(step.id);
    // 例外で抜けたときも、グループが消えたのを確かめてから pgid を外す。消えなければ残し、resume が二重に起動しないようにする
    if (await stopForSure(proc.pid)) delete st.pgid;
  }
}

// 段の子に引き継がせるロック。ランナーは子を起動してから pgid を保存するので、その間に kill -9 で死ぬと
// 状態には pgid が残らない。ロックは起動の前に取り、子は起動と同時に引き継ぐので、子が1つでも生きていれば
// 持たれたままになる。resume はこれで、pgid を保存する前に死んだときも残った子に気づく。
const CHILD_LOCK = "child.lock";

function spawnStep(dir: string, cmd: string[], options: { cwd: string; env?: Record<string, string | undefined>; stdin: "ignore" | Blob }): Subprocess<"ignore", "pipe", "pipe"> {
  const fd = tryLock(join(dir, CHILD_LOCK), LOCK_EX);
  if (fd === null) throw new Error(`${CHILD_LOCK} を取れませんでした`);
  try {
    // 4番目に置いたものが子の fd 3 になる。子が持てばランナーの分は要らないので、起動したらすぐ閉じる
    return Bun.spawn(cmd, { cwd: options.cwd, env: options.env, stdio: [options.stdin, "pipe", "pipe", fd], detached: true }) as Subprocess<"ignore", "pipe", "pipe">;
  } finally {
    closeSync(fd);
  }
}

async function stopForSure(pid: number): Promise<boolean> {
  signalGroup(pid, "SIGKILL");
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (!signalGroup(pid, 0)) return true;
    await Bun.sleep(20);
  }
  return !signalGroup(pid, 0);
}

function timeoutOutcome(step: StepDef, code: number): Outcome {
  return { status: "failure", exit_code: code, timed_out: true, error: `${step.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES}分で時間切れになりました` };
}

async function eachLine(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      onLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) onLine(buffer);
}

function parseOutputFile(path: string): Record<string, string> {
  const outputs = dict<string>();
  if (!existsSync(path)) return outputs;
  const lines = readFileSync(path, "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heredoc = line.match(/^([A-Za-z0-9_-]+)<<(.+)$/);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2]!, i + 1);
      if (end < 0) throw new Error(`STATEWORKFLOW_OUTPUT の ${heredoc[1]} に終わりの ${heredoc[2]} がありません`);
      outputs[heredoc[1]!] = lines.slice(i + 1, end).join("\n");
      i = end;
    } else if (line.includes("=")) {
      const eq = line.indexOf("=");
      outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return outputs;
}

async function runScript(run: Run, step: StepDef & { kind: "script" }, st: StepState, dir: string): Promise<Outcome> {
  const env = dict<string>();
  for (const [key, template] of Object.entries(step.env)) {
    env[key] = render(template, run.workflow, run.state);
    if (SECRET_NAME.test(key)) run.addMask(env[key]);
  }
  // 段が値を書き込むファイルは伏せる前の値を含むので、記録のフォルダの外に置き、読んだら消す
  const scratch = mkdtempSync(join(tmpdir(), "stateworkflow-step-"));
  try {
    return await runScriptIn(run, step, st, dir, env, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function runScriptIn(
  run: Run,
  step: StepDef & { kind: "script" },
  st: StepState,
  dir: string,
  env: Record<string, string>,
  scratch: string,
): Promise<Outcome> {
  const outputPath = join(scratch, "outputs.env");
  const summaryPath = join(scratch, "summary.md");
  writeFileSync(outputPath, "");
  writeFileSync(summaryPath, "");
  writeFileSync(join(dir, "command.sh"), run.mask(step.script));

  const log = join(dir, "output.log");
  writeFileSync(log, "");
  const proc = spawnStep(dir, ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step.script], {
    cwd: run.state.cwd,
    env: { ...inheritedEnv(), ...env, STATEWORKFLOW_OUTPUT: outputPath, STATEWORKFLOW_STEP_SUMMARY: summaryPath },
    stdin: "ignore",
  });
  const stdout: string[] = [];
  // 標準出力と標準エラーを、ランナーが見た順に並べたもの。戻り先へ渡す失敗の出力になる
  const seen: string[] = [];
  const { code, timedOut, stopped } = await supervise(run, step, st, proc, [
    eachLine(proc.stdout, (line) => {
      const mask = line.match(/^::add-mask::(.*)$/);
      if (mask) run.addMask(mask[1]!);
      else {
        stdout.push(line);
        seen.push(line);
      }
      appendFileSync(log, `${now()} ${run.mask(line)}\n`);
    }),
    eachLine(proc.stderr, (line) => {
      seen.push(line);
      appendFileSync(log, `${now()} [stderr] ${run.mask(line)}\n`);
    }),
  ]);
  const output = seen.join("\n");

  const summary = readFileSync(summaryPath, "utf8");
  if (summary.trim()) appendFileSync(join(run.dir, "summary.md"), `${run.mask(summary.trimEnd())}\n\n`);
  if (stopped) return { status: "cancelled", exit_code: code };
  if (timedOut) return { ...timeoutOutcome(step, code), output };
  const result: StepResult = { stdout: stdout.join("\n") };
  try {
    result.outputs = parseOutputFile(outputPath);
  } catch (e) {
    return { status: "failure", exit_code: code, error: (e as Error).message, output, result };
  }
  return code === 0 ? { status: "success", exit_code: 0, result } : { status: "failure", exit_code: code, error: `終了コード ${code}`, output, result };
}

function inheritedEnv(): Record<string, string | undefined> {
  const env = dict<string | undefined>();
  for (const [key, value] of Object.entries(process.env)) if (!STARTUP_ENV.test(key)) env[key] = value;
  return env;
}

function describeStreamEvent(event: Record<string, unknown>): string[] {
  const lines: string[] = [];
  const content = isRecord(event.message) && Array.isArray(event.message.content) ? event.message.content : [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (event.type === "assistant" && item.type === "text") lines.push(`assistant: ${item.text}`);
    if (event.type === "assistant" && item.type === "tool_use") lines.push(`tool_use: ${item.name} ${JSON.stringify(item.input)}`);
    if (event.type === "user" && item.type === "tool_result") lines.push(`tool_result${item.is_error ? " (error)" : ""}`);
  }
  if (event.type === "result") lines.push(`result: ${event.subtype} cost=${event.total_cost_usd}`);
  return lines;
}

async function runAgent(run: Run, step: StepDef & { kind: "agent" }, st: StepState, dir: string): Promise<Outcome> {
  const a = step.agent;
  const prompt = render(a.prompt, run.workflow, run.state);
  writeFileSync(join(dir, "prompt.txt"), run.mask(prompt));
  if (a.command !== undefined) return runCommandAgent(run, step, st, dir, a.command, prompt);
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""];
  if (a.allowed_tools) {
    const names = [...new Set(a.allowed_tools.map((t) => t.replace(/\(.*$/, "")))];
    args.push("--tools", names.join(","));
    if (a.allowed_tools.length > 0) args.push("--allowedTools", a.allowed_tools.join(","));
  }
  args.push("--permission-mode", a.permission_mode ?? "dontAsk");
  if (a.model) args.push("--model", a.model);
  if (a.max_budget_usd !== undefined) args.push("--max-budget-usd", String(a.max_budget_usd));
  if (a.schema) args.push("--json-schema", JSON.stringify(a.schema));

  const log = join(dir, "output.log");
  const stream = join(dir, "stream.jsonl");
  writeFileSync(log, "");
  writeFileSync(stream, "");
  const proc = spawnStep(dir, [process.env.STATEWORKFLOW_CLAUDE || "claude", ...args], {
    cwd: run.state.cwd,
    stdin: new Blob([prompt]),
  });
  let result: Record<string, unknown> | null = null;
  // result の行が来ないまま終わったときに、戻り先へ渡す返事の代わり
  const said: string[] = [];
  const { code, timedOut, stopped } = await supervise(run, step, st, proc, [
    eachLine(proc.stdout, (line) => {
      if (!line.trim()) return;
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        appendFileSync(stream, `${run.mask(line)}\n`);
        appendFileSync(log, `${now()} ${run.mask(line)}\n`);
        return;
      }
      const shown = run.redact(event);
      appendFileSync(stream, `${JSON.stringify(shown)}\n`);
      if (!isRecord(event) || !isRecord(shown)) return;
      if (event.type === "result") result = event;
      for (const item of isRecord(event.message) && Array.isArray(event.message.content) ? event.message.content : []) {
        if (event.type === "assistant" && isRecord(item) && item.type === "text" && typeof item.text === "string") said.push(item.text);
      }
      for (const text of describeStreamEvent(shown)) appendFileSync(log, `${now()} ${run.mask(text)}\n`);
    }),
    eachLine(proc.stderr, (line) => appendFileSync(log, `${now()} [stderr] ${run.mask(line)}\n`)),
  ]);
  const res = result as Record<string, unknown> | null;
  // 返事。schema があればその JSON、無ければ result の文、result の行が無ければ途中の発言
  const output =
    res?.structured_output !== undefined ? JSON.stringify(res.structured_output) : typeof res?.result === "string" ? res.result : said.join("\n");
  if (stopped) return { status: "cancelled", exit_code: code };
  if (timedOut) return { ...timeoutOutcome(step, code), output };

  if (res) writeFileSync(join(dir, "result.json"), `${JSON.stringify(run.redact(res), null, 2)}\n`);
  const cost = typeof res?.total_cost_usd === "number" ? res.total_cost_usd : undefined;
  const fail = (error: string): Outcome => ({ status: "failure", exit_code: code, cost_usd: cost, error, output });
  if (res?.is_error) return fail(`claude がエラーを返しました: ${res.subtype}`);
  if (code !== 0) return fail(`claude の終了コード ${code}`);
  if (!res) return fail("claude の出力に result の行がありません");
  const reply: StepResult = { output: typeof res.result === "string" ? res.result : "" };
  if (a.schema) {
    if (res.structured_output === undefined) return fail("structured_output がありません");
    const problem = validate(a.schema, res.structured_output);
    if (problem) return fail(`schema に合いません: ${problem}`);
    reply.structured = res.structured_output as Json;
  }
  return { status: "success", exit_code: 0, cost_usd: cost, result: reply };
}

// claude 以外の AI の段。command を bash で動かし、prompt を標準入力で渡し、標準出力を返事にする。
// schema はファイルに書いて $STATEWORKFLOW_SCHEMA_FILE で渡し、段が終わったら消す
async function runCommandAgent(run: Run, step: StepDef & { kind: "agent" }, st: StepState, dir: string, command: string, prompt: string): Promise<Outcome> {
  const schema = step.agent.schema;
  const scratch = mkdtempSync(join(tmpdir(), "stateworkflow-step-"));
  try {
    const env: Record<string, string | undefined> = inheritedEnv();
    if (schema) {
      env.STATEWORKFLOW_SCHEMA_FILE = join(scratch, "schema.json");
      writeFileSync(env.STATEWORKFLOW_SCHEMA_FILE, JSON.stringify(schema));
    }
    writeFileSync(join(dir, "command.sh"), run.mask(command));
    const log = join(dir, "output.log");
    writeFileSync(log, "");
    const proc = spawnStep(dir, ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", command], { cwd: run.state.cwd, env, stdin: new Blob([prompt]) });
    const stdout: string[] = [];
    const { code, timedOut, stopped } = await supervise(run, step, st, proc, [
      eachLine(proc.stdout, (line) => {
        stdout.push(line);
        appendFileSync(log, `${now()} ${run.mask(line)}\n`);
      }),
      eachLine(proc.stderr, (line) => appendFileSync(log, `${now()} [stderr] ${run.mask(line)}\n`)),
    ]);
    const output = stdout.join("\n");
    if (stopped) return { status: "cancelled", exit_code: code };
    if (timedOut) return { ...timeoutOutcome(step, code), output };
    if (code !== 0) return { status: "failure", exit_code: code, error: `command の終了コード ${code}`, output };
    const result: StepResult = { output };
    if (schema) {
      let value: unknown;
      try {
        value = JSON.parse(output);
      } catch {
        return { status: "failure", exit_code: code, error: "command の標準出力が JSON ではありません", output };
      }
      const problem = validate(schema, value);
      if (problem) return { status: "failure", exit_code: code, error: `schema に合いません: ${problem}`, output };
      result.structured = value as Json;
    }
    return { status: "success", exit_code: 0, result };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function runGate(run: Run, step: StepDef & { kind: "gate" }): Promise<Outcome> {
  const message = render(step.gate, run.workflow, run.state);
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    say(`[waiting] ${step.id}: ${run.mask(message)}`);
    say(`承認するには: bun ${process.argv[1]} approve ${run.state.run_id}`);
    return { status: "waiting" };
  }
  process.stderr.write(`${run.mask(message)} [y/N] `);
  const readAnswer = async () => {
    for await (const line of console) return line;
    return "";
  };
  const answer = await Promise.race([readAnswer(), interruption.then(() => null)]);
  if (answer === null) return { status: "cancelled" };
  return /^y(es)?$/i.test(answer.trim()) ? { status: "success" } : { status: "failure", error: "承認されませんでした" };
}

// ---------- 移り方 ----------
// 段の状態がどう移るかを、ここに集める。どれもプロセスもファイルも触らず、渡された状態だけを読み書きする。
// 1つの関数が1つの移り変わりで、呼んだ側はその直後に run.commit() を1回だけ呼ぶ。
// 保存・子プロセス・待ち時間は execute・attempt・runParallel が受け持つ。

type Next =
  | { kind: "advance" }
  | { kind: "stop"; status: Exclude<RunStatus, "running" | "success"> }
  | { kind: "retry" };

// 段を始める。承認待ちの gate をもう一度評価するときは、回数を増やさない
export function beginAttempt(step: StepDef, st: StepState): void {
  if (!(st.status === "waiting" && step.kind === "gate" && st.attempt > 0)) st.attempt++;
  st.status = "running";
  delete st.error;
}

// when が偽の段を飛ばす。top（parallel の中の段でない）なら位置を次へ進める
export function skipStep(state: RunState, step: StepDef, top: boolean): void {
  (own(state.steps, step.id) as StepState).status = "skipped";
  if (top) state.cursor++;
}

// 段が終わったあと、次に何をするかを決める
export function decide(step: StepDef, st: StepState, outcome: Outcome): Next {
  if (outcome.status === "success") return { kind: "advance" };
  if (outcome.status === "waiting" || outcome.status === "cancelled") return { kind: "stop", status: outcome.status };
  if (step.on_fail && st.retries < step.max_retries!) return { kind: "retry" };
  return { kind: "stop", status: "failure" };
}

// 段の結果を段の状態に書き、次に何をするかを決めて、それも状態に書く。
// 進むなら（top のとき）位置を次へ移す。戻るなら、戻った回数・失敗の記録・戻る予定（next と待つ期限）を書く。
// 戻る予定を結果と同じ保存で書くので、どこで落ちても resume は決めたとおりに戻る。
// 戻る範囲を未実行に戻すのは applyRetry で、parallel の中の段が止まりきってから行う
export function settle(state: RunState, step: StepDef, outcome: Outcome, top: boolean, nowMs: number): Next {
  const st = own(state.steps, step.id) as StepState;
  st.status = outcome.status;
  if (outcome.error) st.error = outcome.error;
  Object.assign(st, outcome.result);
  if (outcome.status === "success") delete st.failure;
  const next = decide(step, st, outcome);
  if (next.kind === "advance" && top) state.cursor++;
  if (next.kind === "retry") {
    st.retries++;
    st.failure = { output: (outcome.output ?? "").slice(-MAX_FAILURE_OUTPUT), error: outcome.error ?? "", count: st.retries };
    const waitMs = retryWaitMs(step, st.retries);
    state.next = { kind: "retry", from: step.id, to: step.on_fail!, ...(waitMs > 0 ? { wait_until: new Date(nowMs + waitMs).toISOString() } : {}) };
  }
  return next;
}

// 戻る予定のとおり、戻り先から戻した段までを未実行に戻し、位置を戻り先へ移す。戻る予定は待ち終えるまで残す。
// 何度行っても同じ結果になるので、行ったあとに落ちても、resume はもう一度行えばよい
export function applyRetry(workflow: Workflow, state: RunState): void {
  const next = state.next!;
  const target = workflow.steps.findIndex((s) => s.id === next.to);
  const from = workflow.steps.findIndex((s) => s.id === next.from);
  for (let i = target; i <= from; i++) {
    const s = workflow.steps[i]!;
    (own(state.steps, s.id) as StepState).status = "pending";
    // parallel の中の段は、前の回の結果を消してから全部やり直す（古い結果で分岐しないため）。試行の回数は残す
    if (s.kind === "parallel") {
      for (const m of s.parallel) state.steps[m.id] = { status: "pending", attempt: (own(state.steps, m.id) as StepState).attempt, retries: 0 };
    }
  }
  state.cursor = target;
}

// 待ち終えて、戻る予定を消す
export function finishRetry(state: RunState): void {
  delete state.next;
}

// 承認待ちの gate を承認し、次の段へ進める
export function approveGate(state: RunState, step: StepDef): void {
  (own(state.steps, step.id) as StepState).status = "success";
  state.cursor++;
}

// n 回目に戻るときの待ち時間。retry_wait_seconds × retry_backoff の n−1 乗で、1回は1時間まで
export function retryWaitMs(step: StepDef, retry: number): number {
  if (step.retry_wait_seconds === undefined) return 0;
  const seconds = step.retry_wait_seconds * (step.retry_backoff ?? 1) ** (retry - 1);
  return Math.min(seconds, MAX_RETRY_WAIT_SECONDS) * 1000;
}

// ---------- 進行 ----------

async function execute(run: Run): Promise<number> {
  const { workflow, state } = run;
  state.status = "running";
  run.commit();

  while (state.cursor < workflow.steps.length) {
    if (interrupted) return finish(run, "cancelled");
    if (state.next) {
      applyRetry(workflow, state);
      run.commit();
      const until = state.next.wait_until;
      const remaining = until === undefined ? 0 : Date.parse(until) - Date.now();
      if (remaining > 0) {
        say(`[wait] ${(remaining / 1000).toFixed(1)}秒待ってから ${workflow.steps[state.cursor]!.id} を始めます`);
        await Promise.race([Bun.sleep(remaining), interruption]);
        // Ctrl-C で抜けたときは戻る予定を残し、resume で残りの時間を待つ
        if (interrupted) return finish(run, "cancelled");
      }
      finishRetry(state);
      run.commit();
      continue;
    }
    const step = workflow.steps[state.cursor]!;
    const st = own(state.steps, step.id) as StepState;
    if (st.status === "success" || st.status === "skipped") {
      state.cursor++;
      continue;
    }
    const next = await attempt(run, step, st, true);
    if (next.kind === "stop") return finish(run, next.status, next.status === "waiting" ? [["waiting", { step: step.id }]] : []);
  }
  return finish(run, "success");
}

// 段の結果を settle で書き、出来事と端末の行を作る（commit は呼んだ側がする）
function settleStep(run: Run, step: StepDef, outcome: Outcome, top: boolean, started: number): { next: Next; events: CommitEvent[]; lines: string[] } {
  const next = settle(run.state, step, outcome, top, Date.now());
  const st = own(run.state.steps, step.id) as StepState;
  const duration_ms = Date.now() - started;
  const events: CommitEvent[] = [
    ["step_finished", { step: step.id, attempt: st.attempt, status: outcome.status, duration_ms, exit_code: outcome.exit_code, cost_usd: outcome.cost_usd, timed_out: outcome.timed_out, error: outcome.error }],
  ];
  const lines = [`[${outcome.status}] ${step.id} ${(duration_ms / 1000).toFixed(1)}s${outcome.error ? ` - ${run.mask(outcome.error)}` : ""}`];
  if (next.kind === "retry") {
    const wait_seconds = run.state.next?.wait_until === undefined ? undefined : retryWaitMs(step, st.retries) / 1000;
    events.push(["retry", { step: step.id, to: step.on_fail, retry: st.retries, max_retries: step.max_retries, wait_seconds }]);
    lines.push(`[retry] ${step.id} -> ${step.on_fail} (${st.retries}/${step.max_retries})${wait_seconds === undefined ? "" : ` ${wait_seconds}秒待ちます`}`);
  }
  return { next, events, lines };
}

// 段を1回動かし、結果と次にすることを1回の commit で書く。top は parallel の中の段でないこと。
// alsoSettle は、parallel の中の段が失敗したときに、まとまりの結果も同じ commit で書くためのもの
async function attempt(
  run: Run,
  step: StepDef,
  st: StepState,
  top: boolean,
  alsoSettle?: (outcome: Outcome) => { events: CommitEvent[]; lines: string[] },
): Promise<Next> {
  const { workflow, state } = run;
  beginAttempt(step, st);
  run.commit();

  let outcome: Outcome;
  const started = Date.now();
  try {
    if (step.whenExpr !== undefined && !whenResult(step.whenExpr, (ref) => lookupValue(ref, workflow, state))) {
      skipStep(state, step, top);
      run.commit(["step_skipped", { step: step.id, attempt: st.attempt }]);
      say(`[skipped] ${step.id}`);
      return { kind: "advance" };
    }
    run.event("step_started", { step: step.id, attempt: st.attempt, kind: step.kind });
    say(`[start] ${step.id} (${step.kind}) attempt ${st.attempt}`);
    if (step.kind === "parallel") {
      const ran = await runParallel(run, step, started);
      if ("settled" in ran) return ran.settled;
      outcome = ran;
    } else {
      const dir = run.attemptDir(step.id, st.attempt);
      if (step.kind === "script") outcome = await runScript(run, step, st, dir);
      else if (step.kind === "agent") outcome = await runAgent(run, step, st, dir);
      else outcome = await runGate(run, step);
    }
  } catch (e) {
    outcome = { status: "failure", error: (e as Error).message };
  }

  const own_ = settleStep(run, step, outcome, top, started);
  const also = alsoSettle?.(outcome) ?? { events: [], lines: [] };
  run.commit(...own_.events, ...also.events);
  for (const line of [...own_.lines, ...also.lines]) say(line);
  return own_.next;
}

// parallel のまとまり。成功も飛ばしもしていない中の段を一斉に始める（resume では成功した段を残す）。
// 中の段が1つ失敗したら、その段の結果と、まとまりの失敗・次にすること（戻る予定）を1回の commit で書き、
// それからほかの段を止める。中の段は、どれも同期の処理だけで起動まで進むので、ふつうは1つ目が終わる前に全部が起動している。
// ただし when の評価の誤りのように起動の前に失敗した段は、同期の処理のうちに結果を書くので、それより後の段は始めない
// （戻ると決めたあとに中の段を始めると、戻り先より先に段を動かすことになる）。
// まとまりの結果を書いたら { settled } を返す。書いていなければ、まとまりの結果を返す
async function runParallel(run: Run, group: StepDef & { kind: "parallel" }, started: number): Promise<Outcome | { settled: Next }> {
  const todo = group.parallel.filter((m) => {
    const status = (own(run.state.steps, m.id) as StepState).status;
    return status !== "success" && status !== "skipped";
  });
  for (const m of group.parallel) stopping.delete(m.id);
  let settled: Next | null = null;
  let failer: StepDef | null = null;
  await Promise.all(
    todo.map(async (member) => {
      if (settled) return;
      const settleGroup = (outcome: Outcome) => {
        if (outcome.status !== "failure" || settled) return { events: [], lines: [] };
        failer = member;
        const groupOutcome: Outcome = { status: "failure", error: `${member.id} が失敗しました: ${outcome.error ?? ""}`, output: outcome.output };
        const done = settleStep(run, group, groupOutcome, true, started);
        settled = done.next;
        return done;
      };
      await attempt(run, member, own(run.state.steps, member.id) as StepState, false, settleGroup);
      if (failer === member) for (const other of group.parallel) if (other !== member) stopStep(other.id);
    }),
  );
  if (settled) return { settled };
  if (interrupted) return { status: "cancelled" };
  return { status: "success" };
}

function finish(run: Run, status: RunStatus, events: CommitEvent[] = []): number {
  run.state.status = status;
  run.commit(...events, ["run_finished", { status }]);
  say(`[run ${status}] ${run.state.run_id}`);
  if (status === "success") return EXIT.success;
  if (status === "waiting") return EXIT.waiting;
  return EXIT.failure;
}

// ---------- コマンド ----------

async function cmdRun(yamlPath: string, runsDir: string): Promise<number> {
  if (!existsSync(yamlPath)) throw new UsageError(`YAMLが見つかりません: ${yamlPath}`);
  const text = readFileSync(yamlPath, "utf8");
  const workflow = parseWorkflow(text);
  mkdirSync(runsDir, { recursive: true });
  const runId = claimRunDir(workflow.name, runsDir);
  const dir = join(runsDir, runId);
  const release = await acquireLock(dir);
  try {
    writeFileSync(join(dir, "workflow.yaml"), text);
    writeFileSync(join(dir, "events.jsonl"), "");
    const steps = dict<StepState>();
    for (const s of allSteps(workflow)) steps[s.id] = { status: "pending", attempt: 0, retries: 0 };
    const time = now();
    const workflowPath = resolve(yamlPath);
    const state: RunState = { version: 1, run_id: runId, name: workflow.name, cwd: process.cwd(), status: "running", cursor: 0, masks: [], workflow_path: workflowPath, steps, created: time, updated: time };
    const run = new Run(dir, workflow, state);
    run.event("run_started", { run_id: runId, workflow: workflowPath });
    say(`[run] ${runId}`);
    return await execute(run);
  } finally {
    release();
  }
}

// ドライランで段ごとに出す項目
function describeStep(step: StepDef): string[] {
  const parts: string[] = [step.kind];
  if (step.when !== undefined) parts.push(`条件 ${step.when}`);
  if (step.kind === "parallel") parts.push(`中の段 ${step.parallel.map((m) => m.id).join(", ")} を同時に動かし、1つでも失敗したら全部止める`);
  if (step.kind === "agent" && step.agent.command !== undefined) {
    parts.push("command（権限はその CLI の設定に従う）");
    if (step.agent.schema !== undefined) parts.push("返事 schema");
  } else if (step.kind === "agent") {
    const a = step.agent;
    parts.push(`道具 ${a.allowed_tools === undefined ? "既定" : a.allowed_tools.length === 0 ? "なし" : a.allowed_tools.join(", ")}`);
    parts.push(`予算 ${a.max_budget_usd === undefined ? "上限なし" : `$${a.max_budget_usd}`}`);
    if (a.schema !== undefined) parts.push("返事 schema");
  }
  if (step.kind === "script" && Object.keys(step.env).length > 0) parts.push(`env ${Object.keys(step.env).join(", ")}`);
  if (step.kind === "script" || step.kind === "agent") parts.push(`時間 ${step.timeout_minutes ?? DEFAULT_TIMEOUT_MINUTES}分`);
  if (step.on_fail !== undefined) {
    const wait = step.retry_wait_seconds === undefined ? "" : step.retry_backoff === undefined || step.retry_backoff === 1 ? `、${step.retry_wait_seconds}秒待つ` : `、${step.retry_wait_seconds}秒から${step.retry_backoff}倍ずつ待つ`;
    parts.push(`失敗したら ${step.on_fail} へ戻る（${step.max_retries}回まで${wait}）`);
  }
  if (step.kind === "gate") parts.push(`「${step.gate.trim().replace(/\s*\n\s*/g, " ")}」`);
  return parts;
}

// run --dry-run：run と同じ検証だけをし、何も実行せず記録も作らずに、段の並びを出す
function cmdDryRun(yamlPath: string): number {
  if (!existsSync(yamlPath)) throw new UsageError(`YAMLが見つかりません: ${yamlPath}`);
  const workflow = parseWorkflow(readFileSync(yamlPath, "utf8"));
  console.log(`[dry-run] ${workflow.name}：誤りはありません。段は${workflow.steps.length}つです（何も実行していません）`);
  workflow.steps.forEach((step, i) => {
    console.log(`  ${[`${i + 1}. ${step.id}`, ...describeStep(step)].join("  ")}`);
    if (step.kind === "parallel") for (const m of step.parallel) console.log(`       - ${[m.id, ...describeStep(m)].join("  ")}`);
  });
  return EXIT.success;
}

// resume と approve は、実行を始めたときのYAMLの写しで続ける（途中で段の並びが変わると、記録と合わなくなる）。
// 元のYAMLを直してから resume すると、直したつもりで古い中身が動くので、食い違いを知らせる。
function warnIfWorkflowChanged(run: Run): void {
  const path = run.state.workflow_path;
  if (!path || !existsSync(path)) return;
  if (readFileSync(path, "utf8") === readFileSync(join(run.dir, "workflow.yaml"), "utf8")) return;
  say(`注意: ${path} は実行を始めたあとに変わっています。この実行は始めたときの写しで続けます。変更を使うには run で新しく始めてください`);
  run.event("workflow_changed", { workflow: path });
}

async function cmdResume(runId: string, runsDir: string): Promise<number> {
  return withRun(runsDir, runId, async (run) => {
    if (run.state.status === "success") {
      say(`この実行は完了しています: ${runId}`);
      return EXIT.success;
    }
    warnIfWorkflowChanged(run);
    run.event("run_resumed", { from: run.workflow.steps[run.state.cursor]?.id });
    return execute(run);
  });
}

async function cmdApprove(runId: string, runsDir: string): Promise<number> {
  return withRun(runsDir, runId, async (run) => {
    const step = run.workflow.steps[run.state.cursor];
    const st = step && (own(run.state.steps, step.id) as StepState | undefined);
    if (run.state.status !== "waiting" || !step || step.kind !== "gate" || st?.status !== "waiting") {
      throw new UsageError(`承認待ちではありません: ${runId}（状態: ${run.state.status}）`);
    }
    warnIfWorkflowChanged(run);
    approveGate(run.state, step);
    run.commit(["approved", { step: step.id }]);
    say(`[approved] ${step.id}`);
    return execute(run);
  });
}

function cmdStatus(runsDir: string): number {
  if (!existsSync(runsDir)) {
    say(`実行の記録がありません: ${runsDir}`);
    return EXIT.success;
  }
  const rows = readdirSync(runsDir)
    .filter((id) => existsSync(join(runsDir, id, "state.json")))
    .sort()
    .map((id) => {
      const state = JSON.parse(readFileSync(join(runsDir, id, "state.json"), "utf8")) as RunState;
      const wf = parseWorkflow(readFileSync(join(runsDir, id, "workflow.yaml"), "utf8"));
      const at = state.status === "success" ? "-" : (wf.steps[state.cursor]?.id ?? "-");
      const error = state.status === "success" ? "" : ((own(state.steps, at) as StepState | undefined)?.error ?? "");
      // running なのに進めているプロセスがいないのは、強制終了などで止まった実行
      const status = state.status === "running" && !isLocked(join(runsDir, id, "lock")) ? "running（止まっています。resume で再開）" : state.status;
      return [state.run_id, status, at, state.updated, maskText(error, state.masks)];
    });
  console.log(["run_id", "status", "step", "updated", "error"].join("\t"));
  for (const row of rows) console.log(row.join("\t"));
  return EXIT.success;
}

function cmdLogs(runId: string, stepId: string | undefined, runsDir: string): number {
  const dir = join(runsDir, runId);
  if (!existsSync(join(dir, "events.jsonl"))) throw new UsageError(`実行が見つかりません: ${runId}（${runsDir}）`);
  // 記録は書いた時点の伏せ字で書いてある。あとから伏せた値（後の段の ::add-mask::）も、出すときに伏せ直す。
  const statePath = join(dir, "state.json");
  const masks = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as RunState).masks : [];
  if (!stepId) {
    for (const line of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) {
      if (!line) continue;
      const { time, event, ...rest } = redactValue(JSON.parse(line) as Record<string, unknown>, masks);
      const extra = Object.entries(rest)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join(" ");
      console.log(`${time} ${event} ${extra}`);
    }
    const summary = join(dir, "summary.md");
    if (existsSync(summary)) console.log(`\n${maskText(readFileSync(summary, "utf8"), masks)}`);
    return EXIT.success;
  }
  const stepDir = join(dir, "steps", stepId);
  if (!existsSync(stepDir)) throw new UsageError(`段のログがありません: ${stepId}`);
  const attempts = readdirSync(stepDir).sort((a, b) => Number(a) - Number(b));
  for (const attempt of attempts) {
    console.log(`== ${stepId} attempt ${attempt} ==`);
    for (const file of ["command.sh", "prompt.txt", "output.log"]) {
      const path = join(stepDir, attempt, file);
      if (existsSync(path)) console.log(`-- ${file}\n${maskText(readFileSync(path, "utf8").trimEnd(), masks)}`);
    }
  }
  return EXIT.success;
}

const USAGE = `使い方:
  bun run.ts run <yaml> [--dry-run] [--runs-dir <dir>]
  bun run.ts resume <run-id> [--runs-dir <dir>]
  bun run.ts approve <run-id> [--runs-dir <dir>]
  bun run.ts status [--runs-dir <dir>]
  bun run.ts logs <run-id> [<step-id>] [--runs-dir <dir>]`;

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  let runsDir = resolve(".stateworkflow/runs");
  const flag = args.indexOf("--runs-dir");
  if (flag >= 0) {
    if (!args[flag + 1]) throw new UsageError("--runs-dir にフォルダを指定してください");
    runsDir = resolve(args[flag + 1]!);
    args.splice(flag, 2);
  }
  const dryRunFlag = args.indexOf("--dry-run");
  if (dryRunFlag >= 0) args.splice(dryRunFlag, 1);
  const [command, ...rest] = args;
  if (dryRunFlag >= 0 && command !== "run") throw new UsageError("--dry-run は run にだけ付けられます");
  const need = (n: number) => {
    if (rest.length < n) throw new UsageError(USAGE);
  };
  switch (command) {
    case "run":
      need(1);
      return dryRunFlag >= 0 ? cmdDryRun(rest[0]!) : cmdRun(rest[0]!, runsDir);
    case "resume":
      need(1);
      return cmdResume(rest[0]!, runsDir);
    case "approve":
      need(1);
      return cmdApprove(rest[0]!, runsDir);
    case "status":
      return cmdStatus(runsDir);
    case "logs":
      need(1);
      return cmdLogs(rest[0]!, rest[1], runsDir);
    default:
      throw new UsageError(USAGE);
  }
}

// テストが伏せる処理などを読み込めるよう、直接実行されたときだけ動かす
if (import.meta.main) {
  process.on("SIGINT", onInterrupt);
  let exitCode: number;
  try {
    exitCode = await main(Bun.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    say(e.message);
    exitCode = EXIT.usage;
  }
  // gate の入力待ちを中断したときなど、読みかけの標準入力でプロセスが終わらないので、ここで終える
  process.exit(exitCode);
}
