import { assert, test } from "orca/testing";
import { DEMO_IDS as ids, demoSources } from "./demo";
import { buildSnapshot, type RawItem } from "./model";

const NOW = Date.UTC(2030, 0, 1, 12, 0, 0);

test("返事の無い handoff / question と走っている worker を IN FLIGHT に出す", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  assert.deepEqual(
    s.inFlight.map((f) => f.id),
    ["msg_demo_02", "ctx_demo_b", "ctx_demo_a", "msg_demo_01"],
  );
  assert.ok(s.inFlight.every((f) => f.live));
});

test("返事の付いた handoff、status、終わって間もない worker は RECENT に入る", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  assert.deepEqual(
    s.recent.map((f) => f.id),
    ["msg_demo_04", "msg_demo_03", "ctx_demo_c", "msg_demo_05", "msg_demo_06"],
  );
  assert.ok(s.recent.every((f) => !f.live));
});

test("worker の送り元は parentPaneKey の coordinator、件名は taskTitle", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  const a = s.inFlight.find((f) => f.id === "ctx_demo_a");
  assert.equal(a?.from, ids.planner);
  assert.equal(a?.to, ids.builderA);
  assert.equal(a?.type, "worker");
  assert.equal(a?.subject, "ログイン画面のフォームを作る");
});

test("ノードはボット名・表示名で名付け、状態と種類を持つ", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  assert.deepEqual(byId.get("bot:Concierge"), {
    id: "bot:Concierge",
    label: "Concierge",
    kind: "bot",
    state: "done",
    needsYou: false,
  });
  assert.equal(byId.get(ids.planner)?.label, "Planner");
  assert.equal(byId.get(ids.builderA)?.kind, "worker");
  assert.equal(byId.get(ids.builderA)?.state, "blocked");
});

test("相手から後で返事が来た question は IN FLIGHT から外れる", () => {
  const raw = demoSources(NOW);
  raw.messages.push({
    id: "msg_demo_99",
    type: "status",
    from_handle: `orca_session_id:${ids.planner}`,
    to_handle: `orca_session_id:${ids.builderA}`,
    subject: "既存の形式に合わせて",
    created_at: new Date(NOW - 1000).toISOString(),
  });
  const s = buildSnapshot(raw, NOW);
  assert.ok(!s.inFlight.some((f) => f.id === "msg_demo_02"));
});

test("payload.requestId で返事が付いた handoff も完了扱い", () => {
  const raw = demoSources(NOW);
  raw.messages.push({
    id: "msg_demo_98",
    type: "status",
    from_handle: "orca_session_id:someone-else",
    to_handle: `orca_session_id:${ids.concierge}`,
    created_at: new Date(NOW).toISOString(),
    payload: JSON.stringify({ requestId: "msg_demo_01" }),
  });
  assert.ok(
    !buildSnapshot(raw, NOW).inFlight.some((f) => f.id === "msg_demo_01"),
  );
});

test("12 時間より古い返事待ちは出さない", () => {
  const raw = demoSources(NOW);
  const later = NOW + 13 * 60 * 60 * 1000;
  assert.ok(
    !buildSnapshot(raw, later).inFlight.some((f) => f.type === "handoff"),
  );
});

test("ps に居ない送り手は payload のボット名か短い ID で表す", () => {
  const s = buildSnapshot(
    {
      messages: [
        {
          id: "m1",
          type: "handoff",
          from_handle: "orca_session_id:11111111-2222-4333-8444-555555555555",
          to_handle: "orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          created_at: new Date(NOW).toISOString(),
          payload: JSON.stringify({ botRequest: { from: "Helper" } }),
        },
      ],
      workers: [],
      worktrees: [],
      bots: [],
      items: [],
    },
    NOW,
  );
  assert.deepEqual(
    s.nodes.map((n) => [n.label, n.kind]),
    [
      ["Helper", "bot"],
      ["session aaaaaa", "agent"],
    ],
  );
});

test("空のデータでも壊れない", () => {
  const s = buildSnapshot(
    { messages: [], workers: [], worktrees: [], bots: [], items: [] },
    NOW,
  );
  assert.deepEqual(
    [s.nodes, s.inFlight, s.recent, s.needsYou],
    [[], [], [], []],
  );
});

test("許可待ち・Needs you の Item・未読を NEEDS YOU に優先順で出す", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  assert.deepEqual(
    s.needsYou.map((n) => [n.node, n.reason, n.text]),
    [
      [ids.builderA, "permission", "Bash の実行許可を待っています"],
      ["bot:Scheduler", "item", "来週の定例は火曜と木曜のどちらにしますか？"],
    ],
  );
  const needing = s.nodes.filter((n) => n.needsYou).map((n) => n.label);
  assert.deepEqual(needing, ["builder-a", "Scheduler"]);
  // ホームではないボットのチャットの未読は、行にせずノードの弱い印にする。
  assert.equal(s.nodes.find((n) => n.label === "Researcher")?.hint, "unread");
});

/** 未読・許可待ち・返事待ちの出し分けを確かめる、役割の違うエージェントの組。 */
function mixedSources(status: string, unread: boolean) {
  const activity = { status, unread };
  return {
    messages: [],
    workers: [
      { dispatchId: "ctx_w", workspace: "wt-worker", assigneePaneKey: "p-w" },
    ],
    worktrees: [
      {
        worktreeId: "home",
        bot: "Desk",
        botHome: true,
        agents: [{ orcaSessionId: "home-chat", activity }],
      },
      {
        worktreeId: "wt-solo",
        agents: [{ orcaSessionId: "solo", displayName: "solo", activity }],
      },
      {
        worktreeId: "wt-task",
        bot: "Helper",
        agents: [{ orcaSessionId: "task-chat", activity }],
      },
      {
        worktreeId: "wt-worker",
        bot: "Desk",
        agents: [
          { orcaSessionId: "worker", paneKey: "p-w", activity },
          // 担当を引けていない worker も、依頼元（parentPaneKey）があれば worker とみなす。
          { orcaSessionId: "child", parentPaneKey: "p-home", activity },
        ],
      },
    ],
    bots: ["Desk", "Helper"],
    items: [],
  };
}

test("未読を NEEDS YOU に出すのは、ボットのホームのチャットとボットに属さないエージェントだけ", () => {
  const s = buildSnapshot(mixedSources("done", true), NOW);
  assert.deepEqual(
    s.needsYou.map((n) => [n.id, n.reason]),
    [
      ["agent:home-chat", "unread"],
      ["agent:solo", "unread"],
    ],
  );
  // 外した未読は、ノードの弱い印に残す。needs you のノードには付けない。
  assert.deepEqual(
    s.nodes.map((n) => [n.id, n.needsYou, n.hint]),
    [
      ["bot:Desk", true, undefined],
      ["solo", true, undefined],
      ["bot:Helper", false, "unread"],
    ],
  );
});

test("許可待ち・返事待ちは、worker でもホーム以外のチャットでも NEEDS YOU に出す", () => {
  for (const [status, reason] of [
    ["blocked", "permission"],
    ["waiting", "input"],
  ]) {
    const s = buildSnapshot(mixedSources(status, false), NOW);
    assert.deepEqual(
      s.needsYou.map((n) => [n.id, n.reason]).sort(),
      ["home-chat", "solo", "task-chat", "worker", "child"]
        .map((id) => [`agent:${id}`, reason])
        .sort(),
    );
  }
});

test("質問を上げている worker: dispatch: のハンドルを worker に結び、ノードに「依頼元の返事待ち」を付ける", () => {
  const sources = (answered: boolean) => ({
    messages: [
      {
        id: "q1",
        type: "question",
        from_handle: "dispatch:ctx_w",
        to_handle: "run:run_1",
        subject: "どちらの形式にしますか",
        created_at: new Date(NOW - 60_000).toISOString(),
      },
      ...(answered
        ? [
            {
              id: "a1",
              type: "status",
              from_handle: "run:run_1",
              to_handle: "dispatch:ctx_w",
              subject: "Re: Question",
              created_at: new Date(NOW - 30_000).toISOString(),
              thread_id: "q1",
            },
          ]
        : []),
    ],
    workers: [
      {
        dispatchId: "ctx_w",
        workspace: "wt-worker",
        outcome: "in_progress",
        assigneePaneKey: "p-w",
      },
    ],
    worktrees: [
      {
        worktreeId: "wt-worker",
        displayName: "builder",
        createdAt: NOW - 120_000,
        agents: [
          {
            orcaSessionId: "worker",
            paneKey: "p-w",
            activity: { status: "done", unread: true },
            lastAssistantMessage: "質問を送りました",
          },
        ],
      },
    ],
    bots: [],
    items: [],
  });
  const asking = buildSnapshot(sources(false), NOW);
  assert.deepEqual(asking.needsYou, []);
  assert.deepEqual(
    asking.inFlight.map((f) => [f.id, f.from, f.to]),
    [
      ["q1", "worker", "run:run_1"],
      ["ctx_w", "coordinator", "worker"],
    ],
  );
  const hintOf = (s: typeof asking) =>
    s.nodes.find((n) => n.id === "worker")?.hint;
  assert.equal(hintOf(asking), "asking");
  // 返事が付いたら「依頼元の返事待ち」を外す（未読の印は残る）。
  assert.equal(hintOf(buildSnapshot(sources(true), NOW)), "unread");
});

/** 1 つの worker（セッション worker）が担当する dispatch と、その worker に関わるメッセージ。 */
function workerSources(
  dispatches: { id: string; outcome?: string }[],
  messages: {
    id: string;
    type: string;
    from: string;
    to: string;
    ago: number;
    thread_id?: string;
    payload?: unknown;
  }[],
) {
  return {
    messages: messages.map(({ from, to, ago, ...m }) => ({
      ...m,
      from_handle: from,
      to_handle: to,
      subject: m.id,
      created_at: new Date(NOW - ago).toISOString(),
    })),
    workers: dispatches.map((d) => ({
      dispatchId: d.id,
      workspace: "wt-worker",
      outcome: d.outcome,
      assigneePaneKey: "p-w",
    })),
    worktrees: [
      {
        worktreeId: "wt-worker",
        displayName: "builder",
        createdAt: NOW - 600_000,
        agents: [
          {
            orcaSessionId: "worker",
            paneKey: "p-w",
            activity: { status: "done", unread: true },
          },
        ],
      },
    ],
    bots: [],
    items: [],
  };
}

const workerHint = (sources: ReturnType<typeof workerSources>) => {
  const s = buildSnapshot(sources, NOW);
  return {
    hint: s.nodes.find((n) => n.id === "worker")?.hint,
    live: s.inFlight.map((f) => f.id),
  };
};

test("質問が自分の ID を thread_id に持っていても（Orca の実際の形）、返事が無ければ「依頼元の返事待ち」", () => {
  const question = {
    id: "msg_q",
    thread_id: "msg_q",
    type: "question",
    from: "dispatch:ctx_w",
    to: "run:run_1",
    ago: 60_000,
  };
  const dispatches = [{ id: "ctx_w", outcome: "in_progress" }];
  assert.deepEqual(workerHint(workerSources(dispatches, [question])), {
    hint: "asking",
    live: ["msg_q", "ctx_w"],
  });
  // 別のメッセージが同じ thread_id で返事をしたら閉じる。
  const answer = {
    id: "msg_a",
    thread_id: "msg_q",
    type: "status",
    from: "run:run_1",
    to: "dispatch:ctx_w",
    ago: 30_000,
  };
  assert.deepEqual(workerHint(workerSources(dispatches, [question, answer])), {
    hint: "unread",
    live: ["ctx_w"],
  });
});

test("終わった worker の質問には「依頼元の返事待ち」を付けない", () => {
  const question = (dispatch: string) => ({
    id: "msg_q",
    thread_id: "msg_q",
    type: "question",
    from: `dispatch:${dispatch}`,
    to: "run:run_1",
    ago: 60_000,
  });
  const finished = workerHint(
    workerSources([{ id: "ctx_w", outcome: "succeeded" }], [question("ctx_w")]),
  );
  assert.equal(finished.hint, "unread");
  // 同じセッションが新しい dispatch で走っていても、終わった dispatch の質問には付けない。
  const dispatches = [
    { id: "ctx_new", outcome: "in_progress" },
    { id: "ctx_old", outcome: "succeeded" },
  ];
  assert.equal(
    workerHint(workerSources(dispatches, [question("ctx_old")])).hint,
    "unread",
  );
  assert.equal(
    workerHint(workerSources(dispatches, [question("ctx_new")])).hint,
    "asking",
  );
});

test("セッションの形の質問は、payload.dispatchId の dispatch が走っているときだけ「依頼元の返事待ち」", () => {
  const dispatches = [
    { id: "ctx_new", outcome: "in_progress" },
    { id: "ctx_old", outcome: "succeeded" },
  ];
  const question = (payload?: unknown) => ({
    id: "msg_q",
    thread_id: "msg_q",
    type: "question",
    from: "orca_session_id:worker",
    to: "run:run_1",
    ago: 60_000,
    ...(payload === undefined ? {} : { payload }),
  });
  const hintFor = (payload?: unknown) =>
    workerHint(workerSources(dispatches, [question(payload)])).hint;
  // 終わった dispatch の質問には、同じセッションの新しい dispatch が走っていても付けない。
  assert.equal(hintFor({ dispatchId: "ctx_old" }), "unread");
  assert.equal(hintFor({ dispatchId: "ctx_new" }), "asking");
  // payload は JSON の文字列でも来る。一覧に無い dispatch は走っていないものとして扱う。
  assert.equal(hintFor(JSON.stringify({ dispatchId: "ctx_old" })), "unread");
  assert.equal(hintFor({ dispatchId: "ctx_gone" }), "unread");
  // payload に dispatch の ID が無いときだけ、セッションの担当が走っているかで決める。
  assert.equal(hintFor(), "asking");
  // dispatch のハンドルの質問でも、payload.dispatchId を優先する。
  const viaHandle = workerHint(
    workerSources(dispatches, [
      {
        ...question({ dispatchId: "ctx_old" }),
        from: "dispatch:ctx_new",
      },
    ]),
  ).hint;
  assert.equal(viaHandle, "unread");
});

test("同じセッションが担当する別の dispatch 宛ての通知では、質問を閉じない", () => {
  const dispatches = [
    { id: "ctx_new", outcome: "in_progress" },
    { id: "ctx_old", outcome: "succeeded" },
  ];
  const question = {
    id: "msg_q",
    type: "question",
    from: "dispatch:ctx_new",
    to: "run:run_1",
    ago: 60_000,
  };
  const notice = (to: string) => ({
    id: "msg_n",
    type: "status",
    from: "run:run_1",
    to,
    ago: 30_000,
  });
  // 古い dispatch 宛ての通知は、新しい dispatch の質問の返事ではない。
  const other = workerHint(
    workerSources(dispatches, [question, notice("dispatch:ctx_old")]),
  );
  assert.equal(other.hint, "asking");
  assert.ok(other.live.includes("msg_q"));
  // 質問を出した dispatch 宛てなら、後から来た返事として閉じる。
  const same = workerHint(
    workerSources(dispatches, [question, notice("dispatch:ctx_new")]),
  );
  assert.equal(same.hint, "unread");
  assert.ok(!same.live.includes("msg_q"));
  // どちらの dispatch のメッセージも、図では同じ worker のノードに付く。
  const s = buildSnapshot(
    workerSources(dispatches, [question, notice("dispatch:ctx_old")]),
    NOW,
  );
  assert.equal(s.recent.find((f) => f.id === "msg_n")?.to, "worker");
  assert.equal(s.inFlight.find((f) => f.id === "msg_q")?.from, "worker");
});

test("返事待ち（waiting）は input、ps に居ないボットの Item もノードにする", () => {
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [
        {
          worktreeId: "w",
          displayName: "helper",
          agents: [
            {
              orcaSessionId: "abc",
              state: "done",
              activity: { status: "waiting" },
              lastAssistantMessage: "どちらにしますか？\n詳細…",
            },
          ],
        },
      ],
      bots: [],
      items: [
        {
          bot: "Away",
          number: 1,
          title: "確認して",
          status: "needs_you",
          updatedAt: "2030-01-01T00:00:00Z",
        },
      ],
    },
    NOW,
  );
  assert.deepEqual(
    s.needsYou.map((n) => [n.node, n.reason, n.text]),
    [
      ["abc", "input", "どちらにしますか？"],
      ["bot:Away", "item", "確認して"],
    ],
  );
  assert.deepEqual(
    s.nodes.map((n) => [n.label, n.state, n.needsYou]),
    [
      ["helper", "waiting", true],
      ["Away", "unknown", true],
    ],
  );
});

test("未読の行: 最後の返事の 1 行目を本文にし、無ければ本文を空にする", () => {
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [
        {
          worktreeId: "w",
          agents: [
            {
              orcaSessionId: "said",
              displayName: "said",
              activity: { status: "done", unread: true },
              lastAssistantMessage: "表を作りました\n詳細…",
            },
            {
              orcaSessionId: "silent",
              displayName: "silent",
              activity: { status: "working", unread: true },
              lastAssistantMessage: null,
            },
          ],
        },
      ],
      bots: [],
      items: [],
    },
    NOW,
  );
  assert.deepEqual(
    s.needsYou.map((n) => [n.node, n.reason, n.text]),
    [
      ["said", "unread", "表を作りました"],
      ["silent", "unread", ""],
    ],
  );
});

test("ボットは動いていなくても待機中のノードとして出し、セッションは 1 つにまとめる", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  const archivist = s.nodes.find((n) => n.label === "Archivist");
  assert.deepEqual(archivist, {
    id: "bot:Archivist",
    label: "Archivist",
    kind: "bot",
    state: "unknown",
    needsYou: false,
  });
  assert.equal(s.nodes.filter((n) => n.label === "Concierge").length, 1);
  const handoff = s.inFlight.find((f) => f.id === "msg_demo_01");
  assert.equal(handoff?.from, "bot:Concierge");
});

test("終わってから 15 分を過ぎた worker は出さない", () => {
  const later = NOW + 2 * 60 * 1000;
  const s = buildSnapshot(demoSources(NOW), later);
  assert.ok(!s.recent.some((f) => f.id === "ctx_demo_c"));
});

test("ボット名の付いた worker の worktree も worker のノードとして描く", () => {
  const s = buildSnapshot(demoSources(NOW), NOW);
  const b = s.nodes.find((n) => n.id === ids.builderB);
  assert.deepEqual([b?.label, b?.kind], ["builder-b", "worker"]);
  assert.equal(s.nodes.filter((n) => n.label === "Concierge").length, 1);
});

test("別の依頼に結び付いた返事では、この依頼を閉じない", () => {
  const raw = demoSources(NOW);
  raw.messages.push({
    id: "msg_demo_97",
    type: "status",
    from_handle: `orca_session_id:${ids.planner}`,
    to_handle: `orca_session_id:${ids.builderA}`,
    subject: "前の件の返事",
    created_at: new Date(NOW - 1000).toISOString(),
    thread_id: "msg_demo_00",
  });
  const s = buildSnapshot(raw, NOW);
  assert.ok(s.inFlight.some((f) => f.id === "msg_demo_02"));
});

/** coordinator と 2 人の worker が同じ worktree に居る（worker-start --worktree current）。 */
function sharedWorktree(withPaneKeys: boolean) {
  const sid = (n: number) => `00000000-0000-4000-9000-00000000000${n}`;
  return buildSnapshot(
    {
      messages: [],
      bots: [],
      items: [],
      worktrees: [
        {
          worktreeId: "repo::shared",
          displayName: "shared",
          agents: [
            {
              orcaSessionId: sid(1),
              paneKey: "pane-c",
              displayName: "coordinator",
              state: "working",
            },
            {
              orcaSessionId: sid(2),
              paneKey: "pane-a",
              parentPaneKey: "pane-c",
              displayName: "worker-a",
              state: "working",
              taskTitle: "A をやる",
            },
            {
              orcaSessionId: sid(3),
              paneKey: "pane-b",
              parentPaneKey: "pane-c",
              displayName: "worker-b",
              state: "blocked",
              taskTitle: "B をやる",
            },
          ],
        },
      ],
      workers: [
        {
          dispatchId: "ctx_a",
          workspace: "repo::shared",
          outcome: "in_progress",
          assigneePaneKey: withPaneKeys ? "pane-a" : undefined,
        },
        // タブを移して paneKey の後ろが変わっても、含まれるセッション ID で見分ける。
        {
          dispatchId: "ctx_b",
          workspace: "repo::shared",
          outcome: "in_progress",
          assigneePaneKey: withPaneKeys ? `x-${sid(3)}:moved` : undefined,
        },
      ],
    },
    NOW,
  );
}

test("同じ worktree の worker は assigneePaneKey でそれぞれの担当エージェントに結ぶ", () => {
  const s = sharedWorktree(true);
  const label = (id: string) => s.nodes.find((n) => n.id === id)?.label;
  assert.deepEqual(
    s.inFlight.map((f) => [f.id, label(f.from), label(f.to), f.subject]).sort(),
    [
      ["ctx_a", "coordinator", "worker-a", "A をやる"],
      ["ctx_b", "coordinator", "worker-b", "B をやる"],
    ],
  );
  assert.deepEqual(s.nodes.map((n) => [n.label, n.kind]).sort(), [
    ["coordinator", "agent"],
    ["worker-a", "worker"],
    ["worker-b", "worker"],
  ]);
});

test("担当を決められない worker は、先頭のエージェントに結ばずに出さない", () => {
  const s = sharedWorktree(false);
  assert.deepEqual(s.inFlight, []);
  assert.ok(
    !s.nodes.some((n) => n.label === "coordinator" && n.kind === "worker"),
  );
});

test("終わった dispatch は担当キーで結び、ペインが消えた worker を残った worker に結ばない", () => {
  const sid = (n: number) => `00000000-0000-4000-9000-00000000000${n}`;
  const s = buildSnapshot(
    {
      messages: [],
      bots: [],
      items: [],
      worktrees: [
        {
          worktreeId: "repo::shared",
          agents: [
            {
              orcaSessionId: sid(1),
              paneKey: "pane-c",
              displayName: "coordinator",
              state: "working",
            },
            // worker-b のペインは閉じていて、worker-a だけが残っている。
            {
              orcaSessionId: sid(2),
              paneKey: "pane-a",
              parentPaneKey: "pane-c",
              displayName: "worker-a",
              state: "done",
              stateStartedAt: NOW - 60_000,
            },
          ],
        },
      ],
      workers: [
        {
          dispatchId: "ctx_a",
          workspace: "repo::shared",
          outcome: "succeeded",
          assigneePaneKey: "pane-a",
        },
        {
          dispatchId: "ctx_b",
          workspace: "repo::shared",
          outcome: "succeeded",
          assigneePaneKey: "pane-b",
        },
        // 担当を引けていない終わった dispatch も、残った worker に結ばない。
        {
          dispatchId: "ctx_c",
          workspace: "repo::shared",
          outcome: "succeeded",
        },
      ],
    },
    NOW,
  );
  const label = (id: string) => s.nodes.find((n) => n.id === id)?.label;
  assert.deepEqual(
    s.recent.map((f) => [f.id, label(f.from), label(f.to)]),
    [["ctx_a", "coordinator", "worker-a"]],
  );
});

test("Need You の行に開く先を付ける（チャットはワークスペース、ターミナルはペインまで）", () => {
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [
        {
          worktreeId: "repo::/w/chat",
          agents: [
            {
              orcaSessionId: "chat",
              paneKey: "structured-agent-session-chat:tab1",
              activity: { status: "waiting" },
            },
          ],
        },
        {
          worktreeId: "repo::/w/term",
          agents: [
            {
              orcaSessionId: "term",
              paneKey: "tab2:leaf2",
              activity: { status: "blocked" },
            },
          ],
        },
        {
          worktreeId: "folder:home-1",
          bot: "Home",
          botHome: true,
          agents: [],
        },
        // ボットの名前が付いた worktree でも、ホームでないものは開く先にしない。
        { worktreeId: "repo::/w/side", bot: "Home", agents: [] },
      ],
      bots: ["Home", "Homeless"],
      items: [
        { bot: "Home", number: 7, title: "見て", status: "needs_you" },
        { bot: "Homeless", number: 8, title: "見て", status: "needs-you" },
      ],
    },
    NOW,
  );
  const byId = new Map(s.needsYou.map((n) => [n.id, n]));
  assert.deepEqual(byId.get("agent:term")?.target, {
    workspaceId: "repo::/w/term",
    paneKey: "tab2:leaf2",
  });
  assert.deepEqual(byId.get("agent:chat")?.target, {
    workspaceId: "repo::/w/chat",
  });
  assert.deepEqual(byId.get("item:Home:7")?.target, {
    workspaceId: "folder:home-1",
  });
  assert.equal(byId.get("item:Home:7")?.item, 7);
  assert.equal(byId.get("item:Homeless:8")?.target, undefined);
  assert.equal(byId.get("item:Homeless:8")?.item, 8);
});

test("worktreeId の無いエージェントの Need には開く先を付けない", () => {
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [
        {
          agents: [{ orcaSessionId: "x", activity: { status: "waiting" } }],
        },
      ],
      bots: [],
      items: [],
    },
    NOW,
  );
  assert.equal(s.needsYou[0]?.target, undefined);
});

test("ノードの開く先: エージェントと worker はそのペインかワークスペース、ボットはホーム", () => {
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [
        {
          worktreeId: "repo::/w/term",
          agents: [{ orcaSessionId: "term", paneKey: "tab2:leaf2" }],
        },
        {
          worktreeId: "repo::/w/chat",
          agents: [
            {
              orcaSessionId: "chat",
              paneKey: "structured-agent-session-chat:leaf",
            },
          ],
        },
        // ワークスペースの分からないエージェントは開けない。
        { agents: [{ orcaSessionId: "lost", paneKey: "tab9:leaf9" }] },
        { worktreeId: "folder:home-1", bot: "Home", botHome: true, agents: [] },
        // ボットの名前が付いた worktree でも、ホームでないものは開く先にしない。
        {
          worktreeId: "repo::/w/side",
          bot: "Side",
          agents: [{ orcaSessionId: "side", paneKey: "tab3:leaf3" }],
        },
      ],
      bots: ["Home", "Side"],
      items: [],
    },
    NOW,
  );
  assert.deepEqual(s.targets, {
    term: { workspaceId: "repo::/w/term", paneKey: "tab2:leaf2" },
    chat: { workspaceId: "repo::/w/chat" },
    "bot:Home": { workspaceId: "folder:home-1" },
  });
});

test("Item は http(s) のリンクだけを持ち、ファイルなどのリンクは持たない", () => {
  const item = (number: number, links: RawItem["links"]) => ({
    bot: "Away",
    number,
    title: "見て",
    status: "needs_you",
    links,
  });
  const s = buildSnapshot(
    {
      messages: [],
      workers: [],
      worktrees: [],
      bots: [],
      items: [
        item(1, [
          { kind: "pr", pr: { url: "https://example.com/demo/pull/1" } },
        ]),
        item(2, [
          { kind: "file", url: "/tmp/demo.txt" },
          { kind: "url", url: "https://example.com/demo/2" },
        ]),
        item(3, [{ kind: "url", url: "javascript:alert(1)" }]),
        item(4, [{ kind: "url", url: "HTTPS://example.com/demo/4" }]),
      ],
    },
    NOW,
  );
  const byItem = new Map(s.needsYou.map((n) => [n.item, n]));
  assert.equal(byItem.get(1)?.url, "https://example.com/demo/pull/1");
  assert.equal(byItem.get(2)?.url, "https://example.com/demo/2");
  assert.equal(byItem.get(3)?.url, undefined);
  assert.equal(byItem.get(4)?.url, "HTTPS://example.com/demo/4");
  // Orca で開く先（ボットのホーム）が無いので、target は無い。
  assert.equal(byItem.get(1)?.target, undefined);
});
