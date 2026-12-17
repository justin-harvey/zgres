import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type BackfillMessage,
  ClickUpBackfillSource,
  DiscordBackfillSource,
  discordSnowflakeAt,
  evaluateBackfillMessage,
  groupBackfillMessages,
  SlackBackfillSource,
} from "../src/index.ts";

type Route = (
  url: URL,
  init: RequestInit,
) => { status?: number; body: unknown; headers?: Record<string, string> };

function fakeFetch(route: Route) {
  const calls: Array<{ url: string; body: string }> = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), body: typeof init.body === "string" ? init.body : "" });
    const r = route(url, init);
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fn, calls };
}

function form(init: RequestInit): URLSearchParams {
  return new URLSearchParams(typeof init.body === "string" ? init.body : "");
}

const WINDOW = {
  oldest: new Date("2026-12-01T00:00:00Z"),
  latest: new Date("2026-12-08T00:00:00Z"),
};

describe("CC-5 SlackBackfillSource", () => {
  it("verifies the workspace and lists public channels only by default (never DMs)", async () => {
    const { fn, calls } = fakeFetch((url, init) => {
      if (url.pathname.endsWith("/auth.test"))
        return { body: { ok: true, team_id: "T1", team: "Tidewell" } };
      if (url.pathname.endsWith("/conversations.list")) {
        const types = form(init).get("types");
        return {
          body: {
            ok: true,
            channels: [
              { id: "C1", name: "support", is_private: false },
              { id: "G1", name: "leads", is_private: true },
              { id: "D1", name: "dm", is_im: true },
            ].filter((c) => types?.includes("private") || !c.is_private),
          },
        };
      }
      return { status: 404, body: {} };
    });
    const src = new SlackBackfillSource({
      botToken: "xoxb-test",
      fetch: fn,
      apiBaseUrl: "https://slack.test/api",
    });
    assert.deepEqual(await src.verifyConnection(), {
      external_workspace_id: "T1",
      external_workspace_name: "Tidewell",
    });
    const pub = await src.listChannels();
    assert.deepEqual(
      pub.map((c) => c.id),
      ["C1"],
    );
    const all = await src.listChannels({ includePrivate: true });
    assert.deepEqual(all.map((c) => `${c.id}:${c.kind}`).sort(), ["C1:public", "G1:private"]);
    assert.equal(form({ body: calls[1]!.body }).get("types"), "public_channel");
  });

  it("pages history, pulls thread replies, skips bots and join noise, and refuses DMs", async () => {
    const { fn } = fakeFetch((url, init) => {
      const p = form(init);
      if (url.pathname.endsWith("/conversations.history")) {
        if (!p.get("cursor")) {
          return {
            body: {
              ok: true,
              has_more: true,
              response_metadata: { next_cursor: "page2" },
              messages: [
                {
                  ts: "1764806400.000100",
                  user: "U1",
                  text: "Refunds are always 30 days",
                  reply_count: 1,
                },
                { ts: "1764806500.000100", bot_id: "B1", user: "U9", text: "bot noise" },
              ],
            },
          };
        }
        return {
          body: {
            ok: true,
            has_more: false,
            messages: [
              { ts: "1764806600.000100", user: "U2", subtype: "channel_join", text: "joined" },
            ],
          },
        };
      }
      if (url.pathname.endsWith("/conversations.replies")) {
        return {
          body: {
            ok: true,
            messages: [
              { ts: "1764806400.000100", user: "U1", text: "Refunds are always 30 days" },
              { ts: "1764806450.000100", user: "U2", text: "Even for annual plans?" },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    const src = new SlackBackfillSource({
      botToken: "xoxb",
      fetch: fn,
      apiBaseUrl: "https://slack.test/api",
    });
    const msgs = await src.fetchHistory("C1", WINDOW);
    assert.deepEqual(
      msgs.map((m) => [m.id, m.thread_id]),
      [
        ["1764806400.000100", "1764806400.000100"],
        ["1764806450.000100", "1764806400.000100"],
      ],
    );
    await assert.rejects(() => src.fetchHistory("D123", WINDOW), /direct messages/);
  });

  it("honours 429 Retry-After before giving up", async () => {
    let n = 0;
    const waits: number[] = [];
    const { fn } = fakeFetch(() => {
      n++;
      if (n === 1) return { status: 429, body: {}, headers: { "retry-after": "2" } };
      return { body: { ok: true, team_id: "T1", team: "X" } };
    });
    const src = new SlackBackfillSource({
      botToken: "x",
      fetch: fn,
      apiBaseUrl: "https://slack.test/api",
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    await src.verifyConnection();
    assert.deepEqual(waits, [2000]);
  });
});

describe("CC-5 DiscordBackfillSource", () => {
  it("lists text channels, hides @everyone-denied channels, and stops at the window start", async () => {
    const guild = "900";
    const { fn, calls } = fakeFetch((url) => {
      if (url.pathname.endsWith("/users/@me")) return { body: { id: "bot" } };
      if (url.pathname.endsWith(`/guilds/${guild}`))
        return { body: { id: guild, name: "Tidewell" } };
      if (url.pathname.endsWith(`/guilds/${guild}/channels`)) {
        return {
          body: [
            { id: "1", type: 0, name: "general", permission_overwrites: [] },
            {
              id: "2",
              type: 0,
              name: "staff",
              permission_overwrites: [{ id: guild, type: 0, deny: "1024" }],
            },
            { id: "3", type: 2, name: "voice" },
          ],
        };
      }
      if (url.pathname.endsWith("/channels/1/messages")) {
        return {
          body: [
            {
              id: "30",
              type: 0,
              timestamp: "2026-12-05T10:00:00Z",
              content: "Policy: escalate P1 in 15 min",
              author: { id: "u1" },
            },
            {
              id: "20",
              type: 0,
              timestamp: "2026-12-04T10:00:00Z",
              content: "beep",
              author: { id: "b", bot: true },
            },
            {
              id: "10",
              type: 0,
              timestamp: "2026-11-20T10:00:00Z",
              content: "too old",
              author: { id: "u1" },
            },
          ],
        };
      }
      return { status: 404, body: {} };
    });
    const src = new DiscordBackfillSource({
      botToken: "t",
      guildId: guild,
      fetch: fn,
      apiBaseUrl: "https://discord.test/api",
    });
    assert.equal((await src.verifyConnection()).external_workspace_name, "Tidewell");
    assert.deepEqual(
      (await src.listChannels()).map((c) => c.name),
      ["general"],
    );
    assert.deepEqual(
      (await src.listChannels({ includePrivate: true })).map((c) => c.name),
      ["general", "staff"],
    );
    const msgs = await src.fetchHistory("1", WINDOW);
    assert.deepEqual(
      msgs.map((m) => m.id),
      ["30"],
    );
    assert.ok(calls.some((c) => c.url.includes(`before=${discordSnowflakeAt(WINDOW.latest)}`)));
  });
});

describe("CC-5 ClickUpBackfillSource", () => {
  it("lists folderless and foldered lists plus docs, and reads tasks in the window", async () => {
    const { fn } = fakeFetch((url) => {
      const p = url.pathname;
      if (p.endsWith("/v2/team")) return { body: { teams: [{ id: "W1", name: "Tidewell" }] } };
      if (p.endsWith("/v2/team/W1/space")) return { body: { spaces: [{ id: "S1", name: "Ops" }] } };
      if (p.endsWith("/v2/space/S1/list"))
        return { body: { lists: [{ id: "L1", name: "Support" }] } };
      if (p.endsWith("/v2/space/S1/folder")) {
        return { body: { folders: [{ name: "Billing", lists: [{ id: "L2", name: "Refunds" }] }] } };
      }
      if (p.endsWith("/v3/workspaces/W1/docs"))
        return { body: { docs: [{ id: "D1", name: "Handbook" }] } };
      if (p.endsWith("/v2/list/L1/task")) {
        return {
          body: {
            last_page: true,
            tasks: [
              {
                id: "t1",
                name: "Refund rule",
                text_content: "Always refund within 30 days",
                date_updated: String(Date.parse("2026-12-03T00:00:00Z")),
                creator: { id: 77 },
                list: { name: "Support" },
              },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    const src = new ClickUpBackfillSource({
      apiToken: "pk",
      workspaceId: "W1",
      fetch: fn,
      apiBaseUrl: "https://cu.test/api",
    });
    assert.equal((await src.verifyConnection()).external_workspace_name, "Tidewell");
    const chans = await src.listChannels();
    assert.deepEqual(
      chans.map((c) => `${c.id}:${c.kind}`),
      ["L1:list", "L2:list", "doc:D1:doc"],
    );
    const msgs = await src.fetchHistory("L1", WINDOW);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.artifact?.type, "ticket");
    assert.match(msgs[0]!.text, /^Refund rule\n\nAlways refund/);
  });

  it("rejects a token without access to the chosen workspace", async () => {
    const { fn } = fakeFetch(() => ({ body: { teams: [{ id: "OTHER" }] } }));
    const src = new ClickUpBackfillSource({
      apiToken: "pk",
      workspaceId: "W1",
      fetch: fn,
      apiBaseUrl: "https://cu.test/api",
    });
    await assert.rejects(() => src.verifyConnection(), /no access/);
  });
});

describe("CC-5 backfill gate and chunking", () => {
  const msg = (over: Partial<BackfillMessage>): BackfillMessage => ({
    id: "m1",
    channel_id: "C1",
    thread_id: null,
    user_id: "U1",
    text: "Refunds must be approved by a lead within 30 days.",
    timestamp: "2026-12-03T14:05:00.000Z",
    ...over,
  });

  it("drops member messages unless the admin opts in, and always drops guests", () => {
    assert.equal(
      evaluateBackfillMessage(msg({}), "slack", "employee").reason,
      "non_leadership_role",
    );
    assert.equal(
      evaluateBackfillMessage(msg({}), "slack", "employee", { includeAllMembers: true }).capture,
      true,
    );
    assert.equal(
      evaluateBackfillMessage(msg({}), "slack", "external", { includeAllMembers: true }).capture,
      false,
    );
    assert.equal(evaluateBackfillMessage(msg({}), "slack", "founder").capture, true);
    assert.equal(
      evaluateBackfillMessage(msg({ text: "thanks" }), "slack", "founder").capture,
      false,
    );
  });

  it("groups by thread or channel-day with stable refs and role labels only", () => {
    const chunks = groupBackfillMessages(
      [
        { message: msg({ id: "a" }), role: "founder", tags: ["platform:slack"] },
        {
          message: msg({ id: "b", user_id: "U2", text: "Weekend on-call rotates weekly." }),
          role: "employee",
          tags: [],
        },
        {
          message: msg({ id: "c", thread_id: "T9", text: "Thread start: SLA is 4h" }),
          role: "admin",
          tags: [],
        },
      ],
      { platform: "slack", workspaceId: "T1", channelNames: new Map([["C1", "support"]]) },
    );
    assert.equal(chunks.length, 2);
    const day = chunks.find((c) => c.externalRefId.endsWith(":d-2026-12-03"));
    assert.ok(day, chunks.map((c) => c.externalRefId).join());
    assert.equal(day.heading, "support on 2026-12-03");
    assert.match(day.content, /\] founder: Refunds/);
    assert.match(day.content, /\] team member: Weekend/);
    assert.doesNotMatch(day.content, /U1|U2/);
    assert.deepEqual(day.tags, ["platform:slack"]);
    const again = groupBackfillMessages(
      [{ message: msg({ id: "a" }), role: "founder", tags: [] }],
      { platform: "slack", workspaceId: "T1", channelNames: new Map() },
    );
    assert.equal(again[0]!.externalRefId, day.externalRefId);
  });
});
