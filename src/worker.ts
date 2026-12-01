/// <reference types="node" />
// プラグインの worker。Orca の plugin API には orchestration の inbox や worker 一覧を読む
// メソッドが無いので、Node から orca CLI を呼んで JSON を読む。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 } from "node:path";
import type { OrcaWorkerApi } from "orca/worker";
import { demoSources } from "./demo";
import {
  buildSnapshot,
  type NeedTarget,
  type RawItem,
  type RawSources,
  type RawWorker,
  type Snapshot,
} from "./model";
import type { OpenResult } from "./protocol";

export type RunCli = (args: string[]) => Promise<unknown>;

const MAC_ORCA = "/Applications/Orca.app/Contents/Resources/bin/orca";
const CLI_TIMEOUT_MS = 10_000;
/** 複数のパネルが同時に開いていても CLI を呼ぶのは一度だけにする。 */
const CACHE_MS = 1_500;

function execJson(file: string, args: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args, "--json"],
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => {
        // 失敗しても --json は stdout にエラーの JSON を出すので、まずそれを読む。
        try {
          const parsed = JSON.parse(stdout) as {
            ok?: boolean;
            result?: unknown;
            error?: { message?: string };
          };
          if (parsed.ok) return resolve(parsed.result);
          return reject(
            new Error(parsed.error?.message ?? `orca ${args.join(" ")} failed`),
          );
        } catch {
          reject(
            error ?? new Error(`orca ${args.join(" ")}: unreadable output`),
          );
        }
      },
    );
  });
}

/** resolveOrcaPath が見る実行環境。テストでは偽物を渡す。 */
export interface OrcaPathEnv {
  platform: NodeJS.Platform;
  /** 環境変数 PATH の値。 */
  path: string | undefined;
  /** worker を動かしている実行ファイル（Windows の Orca なら Orca.exe）。 */
  execPath: string;
  exists: (file: string) => boolean;
}

const processEnv = (): OrcaPathEnv => ({
  platform: process.platform,
  path: process.env.PATH ?? process.env.Path,
  execPath: process.execPath,
  exists: existsSync,
});

/** Orca.exe の隣にある、同梱の orca CLI（Windows）。 */
const bundledWinOrca = (appDir: string) =>
  win32.join(appDir, "resources", "bin", "orca.exe");

/**
 * 呼び出す orca CLI の実行ファイルを決める。
 *
 * Windows では "orca" のまま execFile に渡さない。worker の PATH には Orca 本体のフォルダが
 * 入ることがあり、名前の大文字小文字を区別しないので "orca" が Orca.exe（Electron）に当たる。
 * worker から受け継いだ ELECTRON_RUN_AS_NODE で Orca.exe は Node として動き、
 * `orchestration` などの引数をスクリプトのパスとして読んで MODULE_NOT_FOUND で落ちる。
 * また orca.cmd は shell 無しの execFile では起動できない。
 */
export function resolveOrcaPath(
  configuredPath: string,
  env: OrcaPathEnv = processEnv(),
): string {
  if (env.platform !== "win32") return configuredPath || "orca";

  if (configuredPath) {
    // orca.cmd を指定されても、隣の orca.exe を直接呼ぶ。
    if (/\.(cmd|bat)$/i.test(configuredPath)) {
      const exe = configuredPath.replace(/\.(cmd|bat)$/i, ".exe");
      if (env.exists(exe)) return exe;
    }
    return configuredPath;
  }

  const bundled = bundledWinOrca(win32.dirname(env.execPath));
  if (env.exists(bundled)) return bundled;

  for (const raw of (env.path ?? "").split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const candidate = win32.join(dir, "orca.exe");
    if (!env.exists(candidate)) continue;
    // Orca 本体のフォルダなら、Orca.exe ではなく同梱の CLI を使う。
    const inApp = bundledWinOrca(dir);
    if (env.exists(inApp)) return inApp;
    return candidate;
  }
  return "orca.exe";
}

export function cliRunner(
  configuredPath: string,
  env: OrcaPathEnv = processEnv(),
): RunCli {
  let file = resolveOrcaPath(configuredPath, env);
  return async (args) => {
    // 並列の呼び出しが途中で file を替えても、失敗した呼び出しが使った実行ファイルで判断する。
    const used = file;
    try {
      return await execJson(used, args);
    } catch (error) {
      // Finder から起動した Orca の PATH には orca が無いことがある。
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (
        !missing ||
        configuredPath ||
        env.platform !== "darwin" ||
        used === MAC_ORCA
      )
        throw error;
      file = MAC_ORCA;
      return execJson(MAC_ORCA, args);
    }
  };
}

function list<T>(value: unknown, key: string): T[] {
  const items = (value as Record<string, unknown> | null)?.[key];
  return Array.isArray(items) ? (items as T[]) : [];
}

const BOTS_TTL_MS = 15_000;

/** ページを辿りすぎないための上限（100 件 × 50 ページ）。 */
const MAX_ITEM_PAGES = 50;

export interface ItemsResult {
  items: RawItem[];
  /** 全ページを読めなかったとき、その理由。パネルに出す。 */
  incomplete?: string;
}

/**
 * 1 つのボットの Needs you の Item を、nextCursor を辿って全ページ読む。上限に達しても
 * 続きがある、または一度見たカーソルがまた返ってきたときは、読めた分に「未取得あり」を添える。
 */
export async function needsYouItems(
  run: RunCli,
  bot: string,
): Promise<ItemsResult> {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page === MAX_ITEM_PAGES) {
      return {
        items,
        incomplete: `${bot}: Needs you の Item が ${MAX_ITEM_PAGES} ページを超えたので、続きを読んでいません`,
      };
    }
    const args = [
      "bot",
      "item",
      "list",
      "--bot",
      bot,
      "--status",
      "needs-you",
      "--limit",
      "100",
    ];
    if (cursor) args.push("--cursor", cursor);
    const out = await run(args);
    for (const item of list<Omit<RawItem, "bot">>(out, "items"))
      items.push({ ...item, bot });
    const next = (out as { nextCursor?: unknown } | null)?.nextCursor;
    if (typeof next !== "string" || !next) return { items };
    if (cursor) seen.add(cursor);
    if (next === cursor || seen.has(next)) {
      return {
        items,
        incomplete: `${bot}: Needs you の Item のページが繰り返されたので、読むのを止めました`,
      };
    }
    cursor = next;
  }
}

/** 終わった worker のうち、担当を引いておく新しいものの数（worker-list は新しい順）。 */
const RECENT_FINISHED_WORKERS = 20;

/**
 * worker-list を読み、worker に担当エージェントの paneKey を足す。
 * worker-list には dispatch とエージェントを結ぶ情報が無いので worker-show で引く。
 * 引くのは走っている worker と、終わった worker のうち新しい RECENT_FINISHED_WORKERS 件。
 * dispatch の担当は変わらないので、引けた値は dispatch ごとに覚え、終わった後も使う。
 */
export function workersReader(
  run: RunCli,
): () => Promise<{ workers: RawWorker[] }> {
  const paneOf = new Map<string, string | null>();
  return async () => {
    const workers = list<RawWorker>(
      await run(["orchestration", "worker-list"]),
      "workers",
    );
    // いまの一覧に無い dispatch は覚えておかない。
    const listed = new Set(workers.map((w) => w.dispatchId));
    for (const id of paneOf.keys()) if (!listed.has(id)) paneOf.delete(id);
    await Promise.all(
      workers
        .filter(
          (w, i) =>
            w.outcome === "in_progress" ||
            w.liveness === "live" ||
            i < RECENT_FINISHED_WORKERS,
        )
        .map(async (w) => {
          if (!paneOf.has(w.dispatchId)) {
            try {
              const out = (await run([
                "orchestration",
                "worker-show",
                "--dispatch",
                w.dispatchId,
                "--full",
              ])) as { dispatch?: { assigneePaneKey?: unknown } } | null;
              const key = out?.dispatch?.assigneePaneKey;
              paneOf.set(w.dispatchId, typeof key === "string" ? key : null);
            } catch {
              // 引けなければ今回はその worker を出さず、次の更新で引き直す。
            }
          }
        }),
    );
    for (const w of workers) {
      const key = paneOf.get(w.dispatchId);
      if (key) w.assigneePaneKey = key;
    }
    return { workers };
  };
}

interface BotsAndItems {
  bots: string[];
  items: RawItem[];
  /** 全ページを読めなかったボットの理由。 */
  incomplete: string[];
}

/**
 * ボットの一覧と、ボットごとの Needs you の Item を読む。ボットの数だけ CLI を呼ぶので、
 * 結果は BOTS_TTL_MS のあいだ使い回す。
 */
export function botsReader(
  run: RunCli,
): (now: number) => Promise<BotsAndItems> {
  let cached: { at: number; value: Promise<BotsAndItems> } | null = null;
  const read = async (): Promise<BotsAndItems> => {
    const listed = list<{ name?: string }>(await run(["bot", "list"]), "bots");
    const bots = listed
      .map((b) => b.name)
      .filter((name): name is string => Boolean(name));
    const lists = await Promise.all(bots.map((bot) => needsYouItems(run, bot)));
    return {
      bots,
      items: lists.flatMap((l) => l.items),
      incomplete: lists.flatMap((l) => (l.incomplete ? [l.incomplete] : [])),
    };
  };
  return (now) => {
    if (!cached || now - cached.at >= BOTS_TTL_MS)
      cached = { at: now, value: read() };
    return cached.value;
  };
}

type Source = "messages" | "workers" | "worktrees" | "bots";

/**
 * CLI を並列に呼んでスナップショットを作る関数を返す。失敗したデータの元は最後に取れた値を使い、
 * 失敗を errors に載せる（パネルは「更新できませんでした」と出す）。
 */
export function createLoader(run: RunCli): (now: number) => Promise<Snapshot> {
  const readBots = botsReader(run);
  const readWorkers = workersReader(run);
  const last: Partial<RawSources> = {};
  const sources: [Source, string, () => Promise<unknown>][] = [
    [
      "messages",
      "orca orchestration inbox",
      () => run(["orchestration", "inbox", "--full", "--limit", "100"]),
    ],
    ["workers", "orca orchestration worker-list", readWorkers],
    ["worktrees", "orca worktree ps", () => run(["worktree", "ps"])],
    ["bots", "orca bot", () => readBots(Date.now())],
  ];
  return async (now) => {
    const results = await Promise.allSettled(
      sources.map(([, , load]) => load()),
    );
    const errors: string[] = [];
    results.forEach((r, i) => {
      const [key, label] = sources[i];
      if (r.status === "rejected") {
        errors.push(`${label}: ${(r.reason as Error).message}`);
        return;
      }
      if (key === "bots") {
        const { bots, items, incomplete } = r.value as BotsAndItems;
        Object.assign(last, { bots, items });
        for (const reason of incomplete) errors.push(`${label}: ${reason}`);
      } else last[key] = list(r.value, key) as never;
    });
    const raw: RawSources = {
      messages: last.messages ?? [],
      workers: last.workers ?? [],
      worktrees: last.worktrees ?? [],
      bots: last.bots ?? [],
      items: last.items ?? [],
    };
    return { ...buildSnapshot(raw, now), errors };
  };
}

/** `orca terminal list --json` の terminals[]（使う項目だけ）。 */
interface RawTerminal {
  handle?: string;
  worktreeId?: string;
  tabId?: string;
  leafId?: string;
}

function invalidTarget(message: string): Error {
  return Object.assign(new Error(message), { code: "invalid_params" });
}

/** パネルから来た開く先を確かめる。パネルの入力はそのまま信じない。 */
export function parseTarget(input: unknown): NeedTarget {
  const value = (input ?? {}) as Record<string, unknown>;
  const { workspaceId, paneKey } = value;
  if (typeof workspaceId !== "string" || !workspaceId)
    throw invalidTarget("workspaceId がありません");
  if (paneKey !== undefined && (typeof paneKey !== "string" || !paneKey))
    throw invalidTarget("paneKey が文字列ではありません");
  return paneKey ? { workspaceId, paneKey } : { workspaceId };
}

/** worktree ps の worktreeId を、CLI の --worktree に渡すセレクタにする。 */
function worktreeSelector(workspaceId: string): string {
  return workspaceId.startsWith("folder:") ? workspaceId : `id:${workspaceId}`;
}

/**
 * ペインの paneKey（`<tabId>:<leafId>`）から、terminal.focus に渡すターミナルの handle を探す。
 * Orca の plugin API にはペインからターミナルを引くメソッドが無いので、CLI の terminal list で引く。
 */
export async function terminalOf(
  run: RunCli,
  target: NeedTarget,
): Promise<string | null> {
  if (!target.paneKey) return null;
  const terminals = list<RawTerminal>(
    await run([
      "terminal",
      "list",
      "--worktree",
      worktreeSelector(target.workspaceId),
    ]),
    "terminals",
  );
  const found = terminals.find(
    (t) =>
      t.worktreeId === target.workspaceId &&
      t.handle &&
      `${t.tabId}:${t.leafId}` === target.paneKey,
  );
  return found?.handle ?? null;
}

/**
 * 行やノードの開く先を表示する。ターミナルのエージェントはペインまでフォーカスし、
 * 引けない・フォーカスできないとき（ペインが閉じた等）とチャットは、ワークスペースを開く。
 */
export async function openTarget(
  host: OrcaWorkerApi["host"],
  run: RunCli,
  target: NeedTarget,
  signal?: AbortSignal,
): Promise<OpenResult> {
  // 要求が時間切れなどで中断されたら（Orca が signal を止める）、この先 host を呼ばない。
  // 中断しても JavaScript の処理は止まらないので、host を呼ぶ前に毎回確かめる。
  const stopIfAborted = () => {
    if (signal?.aborted)
      throw Object.assign(new Error("移動を中断しました"), {
        code: "cancelled",
      });
  };
  if (target.paneKey && host.has("terminal.focus")) {
    try {
      const terminalId = await terminalOf(run, target);
      stopIfAborted();
      if (terminalId) {
        const { focused } = await host.call(
          "terminal.focus",
          { terminalId },
          { signal },
        );
        if (focused) return { opened: true, pane: true };
      }
    } catch {
      // ペインまで行けなくても、ワークスペースは開く（中断されていたら開かない）。
    }
  }
  stopIfAborted();
  await host.call(
    "workspace.open",
    { workspaceId: target.workspaceId },
    { signal },
  );
  return { opened: true, pane: false };
}

export default function activate(orca: OrcaWorkerApi): void {
  let cached: { at: number; snapshot: Promise<Snapshot> } | null = null;
  let loader: {
    path: string;
    run: RunCli;
    load: (now: number) => Promise<Snapshot>;
  } | null = null;

  const loaderFor = async () => {
    const settings = await orca.settings.get();
    const path = typeof settings.orcaPath === "string" ? settings.orcaPath : "";
    if (loader?.path !== path) {
      const run = cliRunner(path);
      loader = { path, run, load: createLoader(run) };
    }
    return { settings, loader };
  };

  orca.panels.handle("map.snapshot", async () => {
    const now = Date.now();
    if (cached && now - cached.at < CACHE_MS) return cached.snapshot;
    const { settings, loader } = await loaderFor();
    const snapshot =
      settings.demo === true
        ? Promise.resolve({
            ...buildSnapshot(demoSources(now), now),
            demo: true,
          })
        : loader.load(now);
    cached = { at: now, snapshot };
    return snapshot;
  });

  orca.panels.handle("map.open", async (input, { signal }) => {
    const target = parseTarget(input);
    const { loader } = await loaderFor();
    return openTarget(orca.host, loader.run, target, signal);
  });
}
