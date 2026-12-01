import { assert, hostError, mockHost, mountWorker, test } from "orca/testing";
import type { OrcaWorkerApi } from "orca/worker";
import { demoSources } from "./demo";
import { heldCli } from "./test-helpers";
import * as main from "./worker";
import {
  botsReader,
  createLoader,
  needsYouItems,
  openTarget,
  type OrcaPathEnv,
  parseTarget,
  type RunCli,
  resolveOrcaPath,
  workersReader,
} from "./worker";

const NOW = Date.UTC(2030, 0, 1);

/** demoSources を返す偽の orca CLI。`fail` に挙げたコマンドは失敗させる。 */
function fakeCli(
  calls: string[][] = [],
  fail: Set<string> = new Set(),
): RunCli {
  const raw = demoSources(NOW);
  return async (args) => {
    calls.push(args);
    if (fail.has(args[1])) throw new Error("not reachable");
    if (args[1] === "inbox") return { messages: raw.messages };
    // 本物の worker-list と同じく、担当の paneKey は付けずに返す。
    if (args[1] === "worker-list")
      return {
        workers: raw.workers.map(({ assigneePaneKey: _, ...w }) => w),
      };
    if (args[0] === "worktree") return { worktrees: raw.worktrees };
    if (args[1] === "list") return { bots: raw.bots.map((name) => ({ name })) };
    if (args[1] === "worker-show") {
      const w = raw.workers.find((x) => x.dispatchId === args[3]);
      return { dispatch: { assigneePaneKey: w?.assigneePaneKey } };
    }
    const bot = args[args.indexOf("--bot") + 1];
    return {
      items: raw.items.filter((i) => i.bot === bot && i.status === "needs_you"),
    };
  };
}

test("デモ設定ならダミーデータを返す", async () => {
  const host = mockHost({ settings: { demo: true } });
  const worker = await mountWorker(main, { host });
  const snapshot = await worker.request("map.snapshot");
  assert.equal(snapshot.demo, true);
  assert.ok(snapshot.nodes.some((n) => n.label === "Concierge"));
  assert.ok(snapshot.inFlight.length > 0);
  assert.deepEqual(worker.refusals, []);
  await worker.deactivate();
});

test("CLI の結果を 1 つのスナップショットにまとめる", async () => {
  const calls: string[][] = [];
  const snapshot = await createLoader(fakeCli(calls))(NOW);
  assert.deepEqual(calls.slice(0, 4), [
    ["orchestration", "inbox", "--full", "--limit", "100"],
    ["orchestration", "worker-list"],
    ["worktree", "ps"],
    ["bot", "list"],
  ]);
  assert.equal(calls.filter((c) => c[1] === "item").length, 4);
  assert.equal(snapshot.inFlight.length, 4);
  assert.deepEqual(
    snapshot.needsYou.map((n) => n.reason),
    ["permission", "item"],
  );
  assert.ok(snapshot.nodes.some((n) => n.label === "Archivist"));
  assert.deepEqual(snapshot.errors, []);
});

test("取得に失敗したら最後に取れた値で描き、失敗を errors に載せる", async () => {
  const fail = new Set<string>();
  const load = createLoader(fakeCli([], fail));
  const first = await load(NOW);
  fail.add("worker-list");
  fail.add("inbox");
  const second = await load(NOW);
  assert.deepEqual(second.errors, [
    "orca orchestration inbox: not reachable",
    "orca orchestration worker-list: not reachable",
  ]);
  assert.deepEqual(second.inFlight, first.inFlight);
  assert.deepEqual(second.recent, first.recent);
});

test("一度も取れていないデータの元は空として描く", async () => {
  const snapshot = await createLoader(fakeCli([], new Set(["worker-list"])))(
    NOW,
  );
  assert.deepEqual(snapshot.errors, [
    "orca orchestration worker-list: not reachable",
  ]);
  assert.ok(snapshot.recent.length > 0);
});

test("ボットの一覧と Item は 15 秒のあいだ読み直さない", async () => {
  let calls = 0;
  const read = botsReader(async (args) => {
    calls++;
    return args[1] === "list"
      ? { bots: [{ name: "Scheduler" }] }
      : { items: [] };
  });
  await read(0);
  await read(10_000);
  assert.equal(calls, 2);
  await read(15_000);
  assert.equal(calls, 4);
});

test("worker の担当は worker-show で引き、dispatch ごとに覚える", async () => {
  const calls: string[][] = [];
  const read = workersReader(fakeCli(calls));
  const first = await read();
  const shown = () =>
    calls.filter((c) => c[1] === "worker-show").map((c) => c[3]);
  assert.deepEqual(shown().sort(), ["ctx_demo_a", "ctx_demo_b", "ctx_demo_c"]);
  assert.deepEqual(
    first.workers.map((w) => [w.dispatchId, w.assigneePaneKey]),
    [
      ["ctx_demo_a", "pane-4"],
      ["ctx_demo_b", "pane-5"],
      ["ctx_demo_c", "pane-6"],
    ],
  );
  await read();
  assert.equal(shown().length, 3);
});

test("worker-show に失敗しても worker-list は描き、次の更新で引き直す", async () => {
  let fail = true;
  const calls: string[][] = [];
  const cli = fakeCli(calls);
  const read = workersReader(async (args) => {
    if (args[1] === "worker-show" && fail) throw new Error("timeout");
    return cli(args);
  });
  const first = await read();
  assert.equal(first.workers.length, 3);
  assert.ok(first.workers.every((w) => w.assigneePaneKey === undefined));
  fail = false;
  const second = await read();
  assert.equal(second.workers[0].assigneePaneKey, "pane-4");
});

test("Needs you の Item は nextCursor を辿って全ページ読む", async () => {
  const calls: string[][] = [];
  const pages: Record<
    string,
    { items: { number: number }[]; nextCursor?: string }
  > = {
    "": {
      items: Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })),
      nextCursor: "p2",
    },
    p2: { items: [{ number: 101 }, { number: 102 }] },
  };
  const { items, incomplete } = await needsYouItems(async (args) => {
    calls.push(args);
    const i = args.indexOf("--cursor");
    return pages[i < 0 ? "" : args[i + 1]];
  }, "Scheduler");
  assert.equal(incomplete, undefined);
  assert.equal(items.length, 102);
  assert.deepEqual(items[101], { number: 102, bot: "Scheduler" });
  assert.deepEqual(calls[1].slice(-2), ["--cursor", "p2"]);
  assert.ok(calls[0].includes("--limit"));
});

/** 終わった worker を、worker-show を引かない位置（21 件目以降）に置いた worker-list。 */
function workerListWith(outcome: string, liveness: string) {
  const older = Array.from({ length: 20 }, (_, i) => ({
    dispatchId: `ctx_old_${i}`,
    workspace: "repo::old",
    outcome: "succeeded",
  }));
  return {
    workers: [
      ...older,
      { dispatchId: "ctx_x", workspace: "repo::shared", outcome, liveness },
    ],
  };
}

test("走っている間に引いた担当は、終わった後も使う", async () => {
  let state: [string, string] = ["in_progress", "live"];
  const shown: string[] = [];
  const read = workersReader(async (args) => {
    if (args[1] === "worker-list") return workerListWith(...state);
    shown.push(args[3]);
    return {
      dispatch: { assigneePaneKey: args[3] === "ctx_x" ? "pane-x" : null },
    };
  });
  await read();
  state = ["succeeded", "exited"];
  const after = await read();
  assert.equal(after.workers.at(-1)?.assigneePaneKey, "pane-x");
  assert.equal(shown.filter((id) => id === "ctx_x").length, 1);
});

test("一覧から消えた dispatch の担当は忘れる", async () => {
  let listed = true;
  const shown: string[] = [];
  const read = workersReader(async (args) => {
    if (args[1] === "worker-list")
      return listed ? workerListWith("in_progress", "live") : { workers: [] };
    shown.push(args[3]);
    return { dispatch: { assigneePaneKey: "pane-x" } };
  });
  await read();
  listed = false;
  await read();
  listed = true;
  await read();
  assert.equal(shown.filter((id) => id === "ctx_x").length, 2);
});

/** ページごとに決まった応答を返す偽の CLI。 */
function pagedCli(next: (cursor: string | undefined) => string | undefined) {
  const calls: (string | undefined)[] = [];
  const run: RunCli = async (args) => {
    const i = args.indexOf("--cursor");
    const cursor = i < 0 ? undefined : args[i + 1];
    calls.push(cursor);
    return { items: [{ number: calls.length }], nextCursor: next(cursor) };
  };
  return { run, calls };
}

test("ページの上限に達しても続きがあれば、未取得ありとして返す", async () => {
  let n = 0;
  const { run, calls } = pagedCli(() => `c${++n}`);
  const result = await needsYouItems(run, "Scheduler");
  assert.equal(calls.length, 50);
  assert.equal(result.items.length, 50);
  assert.match(result.incomplete ?? "", /50 ページを超えた/);
});

test("同じカーソルが続けて返ったら止め、未取得ありとして返す", async () => {
  const { run, calls } = pagedCli(() => "same");
  const result = await needsYouItems(run, "Scheduler");
  assert.deepEqual(calls, [undefined, "same"]);
  assert.equal(result.items.length, 2);
  assert.match(result.incomplete ?? "", /繰り返された/);
});

test("カーソルが A → B → A と巡ったら、同じページを読み直さずに止める", async () => {
  const { run, calls } = pagedCli((c) => (c === "A" ? "B" : "A"));
  const result = await needsYouItems(run, "Scheduler");
  assert.deepEqual(calls, [undefined, "A", "B"]);
  assert.equal(result.items.length, 3);
  assert.match(result.incomplete ?? "", /繰り返された/);
});

test("途中のページで失敗したら、ボットの取得の失敗として伝える", async () => {
  const run: RunCli = async (args) => {
    if (args.includes("--cursor")) throw new Error("timeout");
    return { items: [{ number: 1 }], nextCursor: "p2" };
  };
  await assert.rejects(needsYouItems(run, "Scheduler"), /timeout/);
});

test("未取得のある Item は読めた分を出し、errors にも載せる", async () => {
  let n = 0;
  const run: RunCli = async (args) => {
    if (args[1] === "list" && args[0] === "bot")
      return { bots: [{ name: "Scheduler" }] };
    if (args[1] === "item")
      return {
        items: [{ number: ++n, status: "needs_you", title: `t${n}` }],
        nextCursor: `c${n}`,
      };
    if (args[1] === "inbox") return { messages: [] };
    if (args[1] === "worker-list") return { workers: [] };
    return { worktrees: [] };
  };
  const snapshot = await createLoader(run)(NOW);
  assert.equal(snapshot.needsYou.length, 50);
  assert.equal(snapshot.errors.length, 1);
  assert.match(snapshot.errors[0], /^orca bot: Scheduler: .*50 ページを超えた/);
});

/** host.call を記録する偽の host。`results` に無いメソッドは失敗させる。 */
function fakeHost(results: Record<string, unknown>, has = true) {
  const calls: [string, unknown][] = [];
  const host = {
    has: () => has,
    call: async (method: string, params: unknown) => {
      calls.push([method, params]);
      if (!(method in results)) throw hostError("action_failed", method);
      return results[method];
    },
  } as unknown as OrcaWorkerApi["host"];
  return { host, calls };
}

const terminals: RunCli = async (args) => {
  assert.deepEqual(args, ["terminal", "list", "--worktree", "id:repo::/w"]);
  return {
    terminals: [
      { handle: "term_other", worktreeId: "repo::/x", tabId: "t", leafId: "l" },
      { handle: "term_1", worktreeId: "repo::/w", tabId: "t", leafId: "l" },
    ],
  };
};

test("ターミナルのエージェントは、そのペインのターミナルにフォーカスする", async () => {
  const { host, calls } = fakeHost({ "terminal.focus": { focused: true } });
  const result = await openTarget(host, terminals, {
    workspaceId: "repo::/w",
    paneKey: "t:l",
  });
  assert.deepEqual(result, { opened: true, pane: true });
  assert.deepEqual(calls, [["terminal.focus", { terminalId: "term_1" }]]);
});

test("ペインが見つからない・フォーカスできないときはワークスペースを開く", async () => {
  for (const [paneKey, focused] of [
    ["gone:pane", true],
    ["t:l", false],
  ] as const) {
    const { host, calls } = fakeHost({
      "terminal.focus": { focused },
      "workspace.open": { opened: true },
    });
    const result = await openTarget(host, terminals, {
      workspaceId: "repo::/w",
      paneKey,
    });
    assert.deepEqual(result, { opened: true, pane: false });
    assert.deepEqual(calls.at(-1), [
      "workspace.open",
      { workspaceId: "repo::/w" },
    ]);
  }
});

test("CLI が失敗しても、terminal.focus の無い Orca でも、ワークスペースは開く", async () => {
  const broken: RunCli = async () => {
    throw new Error("timeout");
  };
  const a = fakeHost({ "workspace.open": { opened: true } });
  await openTarget(a.host, broken, { workspaceId: "repo::/w", paneKey: "t:l" });
  assert.deepEqual(a.calls, [["workspace.open", { workspaceId: "repo::/w" }]]);

  const b = fakeHost({ "workspace.open": { opened: true } }, false);
  let ran = false;
  await openTarget(
    b.host,
    async () => {
      ran = true;
      return {};
    },
    { workspaceId: "repo::/w", paneKey: "t:l" },
  );
  assert.equal(ran, false);
  assert.deepEqual(b.calls, [["workspace.open", { workspaceId: "repo::/w" }]]);
});

test("ボットのホーム（folder ワークスペース）は folder: のセレクタでターミナルを引く", async () => {
  const { host } = fakeHost({ "workspace.open": { opened: true } });
  const seen: string[][] = [];
  await openTarget(
    host,
    async (args) => {
      seen.push(args);
      return { terminals: [] };
    },
    { workspaceId: "folder:home", paneKey: "t:l" },
  );
  assert.deepEqual(seen, [["terminal", "list", "--worktree", "folder:home"]]);
});

test("パネルから来た開く先は確かめてから使う", () => {
  assert.deepEqual(parseTarget({ workspaceId: "w" }), { workspaceId: "w" });
  assert.deepEqual(parseTarget({ workspaceId: "w", paneKey: "p" }), {
    workspaceId: "w",
    paneKey: "p",
  });
  for (const bad of [null, {}, { workspaceId: "" }, { workspaceId: 1 }]) {
    assert.throws(() => parseTarget(bad), /workspaceId/);
  }
  assert.throws(() => parseTarget({ workspaceId: "w", paneKey: 1 }), /paneKey/);
});

test("map.open はワークスペースを開き、Orca が受け付ける呼び方をする", async () => {
  const host = mockHost({ results: { "workspace.open": { opened: true } } });
  const worker = await mountWorker(main, { host });
  const result = await worker.request("map.open", {
    workspaceId: "folder:home",
  });
  assert.deepEqual(result, { opened: true, pane: false });
  assert.deepEqual(host.callsOf("workspace.open"), [
    { workspaceId: "folder:home" },
  ]);
  assert.deepEqual(worker.refusals, []);
  await assert.rejects(
    worker.request("map.open", { workspaceId: "" } as never),
    /workspaceId/,
  );
  await worker.deactivate();
});

/**
 * 本物の activate の map.open を、偽の orca で動かす。settings.get は hold() した回だけ
 * release() まで答えない（要求が設定の読み込みで待たされている状態）。
 */
function activated() {
  const handlers = new Map<
    string,
    (input: unknown, context: unknown) => Promise<unknown>
  >();
  const calls: unknown[] = [];
  let holding = false;
  const released: (() => void)[] = [];
  const orca = {
    panels: {
      handle: (
        name: string,
        fn: (input: unknown, context: unknown) => Promise<unknown>,
      ) => handlers.set(name, fn),
    },
    settings: {
      get: () =>
        holding
          ? new Promise((resolve) => released.push(() => resolve({})))
          : Promise.resolve({}),
    },
    host: {
      has: () => true,
      call: async (method: string, params: unknown) => {
        calls.push([method, params]);
        return { opened: true };
      },
    },
  } as unknown as OrcaWorkerApi;
  main.default(orca);
  const open = (input: unknown, signal = new AbortController().signal) =>
    (handlers.get("map.open") as (i: unknown, c: unknown) => Promise<unknown>)(
      input,
      { panel: { id: "panel-1" }, signal },
    );
  return {
    calls,
    open,
    hold: (on: boolean) => {
      holding = on;
    },
    release: () => released.shift()?.(),
  };
}

test("時間切れで中断された map.open は、待っていた設定の読み込みが終わっても host を呼ばない", async () => {
  const w = activated();
  const a = new AbortController();
  w.hold(true);
  const first = w.open({ workspaceId: "repo::/a" }, a.signal);
  w.hold(false);
  // A の要求が時間切れになり、Orca が signal を止める。その後で C を開く。
  a.abort();
  assert.deepEqual(await w.open({ workspaceId: "repo::/c" }), {
    opened: true,
    pane: false,
  });
  w.release();
  await assert.rejects(first, (error: unknown) => {
    return (error as { code?: string }).code === "cancelled";
  });
  assert.deepEqual(w.calls, [["workspace.open", { workspaceId: "repo::/c" }]]);
});

test("端末を引くあいだに中断されたら、CLI が成功しても失敗しても host を呼ばない", async () => {
  for (const fails of [false, true]) {
    const { host, calls } = fakeHost({
      "terminal.focus": { focused: true },
      "workspace.open": { opened: true },
    });
    const cli = heldCli(fails);
    const abort = new AbortController();
    const result = openTarget(
      host,
      cli.run,
      { workspaceId: "repo::/w", paneKey: "t:l" },
      abort.signal,
    );
    abort.abort();
    cli.answer();
    await assert.rejects(result, /中断/);
    assert.deepEqual(calls, []);
  }
});

/** Windows の実行環境の偽物。files にあるパスだけが存在する（大文字小文字は区別しない）。 */
function winEnv(
  path: string,
  files: string[],
  execPath = "C:\\node\\node.exe",
): OrcaPathEnv {
  const set = new Set(files.map((f) => f.toLowerCase()));
  return {
    platform: "win32",
    path,
    execPath,
    exists: (file) => set.has(file.toLowerCase()),
  };
}

const APP = "C:\\Programs\\orca";
const APP_EXE = `${APP}\\Orca.exe`;
const CLI = `${APP}\\resources\\bin\\orca.exe`;

test("Windows では Orca.exe の隣にある同梱の orca.exe を使う", () => {
  assert.equal(resolveOrcaPath("", winEnv("", [APP_EXE, CLI], APP_EXE)), CLI);
});

test("Windows で PATH の先に Orca 本体のフォルダがあっても Orca.exe を呼ばない", () => {
  const env = winEnv(`${APP};${APP}\\resources\\bin`, [APP_EXE, CLI]);
  assert.equal(resolveOrcaPath("", env), CLI);
});

test("Windows では PATH から orca.exe を探す（orca.cmd は使わない）", () => {
  const dir = "D:\\tools\\orca";
  const env = winEnv(`C:\\Windows;"${dir}"`, [
    `${dir}\\orca.cmd`,
    `${dir}\\orca.exe`,
  ]);
  assert.equal(resolveOrcaPath("", env), `${dir}\\orca.exe`);
});

test("Windows で設定に orca.cmd を指定されたら隣の orca.exe を使う", () => {
  const env = winEnv("", [CLI]);
  assert.equal(resolveOrcaPath(CLI.replace(/exe$/, "cmd"), env), CLI);
  assert.equal(resolveOrcaPath("E:\\orca.cmd", env), "E:\\orca.cmd");
});

test("Windows 以外では設定か PATH の orca をそのまま使う", () => {
  const env: OrcaPathEnv = {
    platform: "darwin",
    path: "/usr/bin",
    execPath: "/Applications/Orca.app/Contents/MacOS/Orca",
    exists: () => true,
  };
  assert.equal(resolveOrcaPath("", env), "orca");
  assert.equal(resolveOrcaPath("/opt/orca", env), "/opt/orca");
  assert.equal(resolveOrcaPath("", { ...env, platform: "linux" }), "orca");
});
