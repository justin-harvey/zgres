import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { describe, it } from "node:test";
import {
  type ChannelOutboundAction,
  computeTwilioSignature,
  DiscordAdapter,
  EmailAdapter,
  getSlackUrlVerificationChallenge,
  isDiscordPing,
  type OutboundEmailMessage,
  SlackAdapter,
  TwilioAdapter,
  verifyApprovalToken,
} from "../src/index.ts";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const APPROVAL_ID = "22222222-2222-4222-8222-222222222222";
const NOTE_ID = "33333333-3333-4333-8333-333333333333";

function makeEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPubHex = spki.subarray(spki.length - 32).toString("hex");
  return { publicKeyHex: rawPubHex, privateKey };
}

function signDiscord(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  timestamp: string,
  rawBody: string,
): string {
  return sign(null, Buffer.from(`${timestamp}${rawBody}`, "utf8"), privateKey).toString("hex");
}

function signSlack(secret: string, timestamp: string, rawBody: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;
}

describe("SME-3 DiscordAdapter", () => {
  it("verifies Ed25519 signatures and rejects tampered payloads or stale timestamps", async () => {
    const { publicKeyHex, privateKey } = makeEd25519Keypair();
    const adapter = new DiscordAdapter({
      publicKey: publicKeyHex,
      botToken: "bot-tok",
      tenantId: TENANT_ID,
      maxTimestampSkewSeconds: 300,
      now: () => 1_700_000_000,
    });

    const rawBody = JSON.stringify({ type: 1 });
    const ts = "1700000000";
    const sig = signDiscord(privateKey, ts, rawBody);

    assert.equal(
      await adapter.verifySignature({
        headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
        rawBody,
        body: { type: 1 },
      }),
      true,
    );
    assert.equal(isDiscordPing({ type: 1 }), true);

    // Tampered body must fail
    assert.equal(
      await adapter.verifySignature({
        headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
        rawBody: JSON.stringify({ type: 2 }),
        body: { type: 2 },
      }),
      false,
    );

    // Stale timestamp (> 300s) must fail
    const staleTs = "1699999000";
    const staleSig = signDiscord(privateKey, staleTs, rawBody);
    assert.equal(
      await adapter.verifySignature({
        headers: { "x-signature-ed25519": staleSig, "x-signature-timestamp": staleTs },
        rawBody,
        body: { type: 1 },
      }),
      false,
    );
  });

  it("normalizes slash commands, button interactions, and message events", async () => {
    const { publicKeyHex } = makeEd25519Keypair();
    const adapter = new DiscordAdapter({
      publicKey: publicKeyHex,
      botToken: "bot-tok",
      tenantId: TENANT_ID,
      botUserId: "BOT_99",
    });

    const slashEvent = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        id: "inter_1",
        type: 2,
        guild_id: "g_1",
        channel_id: "thr_42",
        channel: { id: "thr_42", type: 11, parent_id: "chan_ops" },
        member: { user: { id: "disc_emp_1" } },
        data: {
          name: "ask",
          options: [{ name: "question", value: "What is our hardware stipend?" }],
        },
      },
    });
    assert.equal(slashEvent.platform, "discord");
    assert.equal(slashEvent.event_type, "direct_query");
    assert.equal(slashEvent.channel_id, "chan_ops");
    assert.equal(slashEvent.thread_id, "thr_42");
    assert.equal(slashEvent.platform_user_id, "disc_emp_1");
    assert.equal(slashEvent.text, "What is our hardware stipend?");

    const buttonEvent = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        id: "inter_2",
        type: 3,
        channel_id: "dm_chan_1",
        user: { id: "disc_founder_1" },
        data: {
          custom_id: `sme:approve:${APPROVAL_ID}`,
          content: "Hardware stipend is $2,500 per engineer.",
        },
      },
    });
    assert.equal(buttonEvent.event_type, "approval_action");
    assert.equal(buttonEvent.raw_metadata?.approval_id, APPROVAL_ID);
    assert.equal(buttonEvent.raw_metadata?.action, "approve");

    const mentionEvent = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        id: "msg_1",
        channel_id: "chan_ops",
        author: { id: "disc_emp_1" },
        content: "<@BOT_99> What is the refund cap?",
        mentions: [{ id: "BOT_99" }],
      },
    });
    assert.equal(mentionEvent.event_type, "direct_query");
    assert.equal(mentionEvent.text, "What is the refund cap?");
  });

  it("dispatches Rich Embed approval cards and falls back to channel mention if thread is 404", async () => {
    const { publicKeyHex } = makeEd25519Keypair();
    const calls: { url: string; body: Record<string, unknown> }[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });

      if (url.endsWith("/users/@me/channels")) {
        return new Response(JSON.stringify({ id: "dm_channel_99" }), { status: 200 });
      }
      if (url.includes("/channels/thr_archived/messages")) {
        return new Response("Unknown Channel", { status: 404 });
      }
      return new Response(JSON.stringify({ id: `msg_${calls.length}` }), { status: 200 });
    };

    const adapter = new DiscordAdapter({
      publicKey: publicKeyHex,
      botToken: "bot-tok",
      tenantId: TENANT_ID,
      fetch: mockFetch,
    });

    // 1. Approval card to founder DM
    const card: ChannelOutboundAction = {
      action_type: "approval_card",
      target_platform: "discord",
      channel_id: "dm:disc_founder_1",
      recipient_user_id: "disc_founder_1",
      body_markdown: "**Employee Question:** Refund cap?",
      interactive_payload: {
        approval_id: APPROVAL_ID,
        callbacks: {
          approve_action: `sme:approve:${APPROVAL_ID}`,
          edit_action: `sme:edit:${APPROVAL_ID}`,
          reject_action: `sme:reject:${APPROVAL_ID}`,
        },
      },
    };
    const dmDelivery = await adapter.dispatchOutbound(card);
    assert.ok(dmDelivery.delivery_id);
    assert.equal(calls[0]?.url, "https://discord.com/api/v10/users/@me/channels");
    assert.equal(calls[1]?.url, "https://discord.com/api/v10/channels/dm_channel_99/messages");
    assert.ok(Array.isArray(calls[1]?.body.embeds));
    assert.ok(Array.isArray(calls[1]?.body.components));

    // 2. Thread reply falls back to channel mention on 404
    const reply: ChannelOutboundAction = {
      action_type: "thread_reply",
      target_platform: "discord",
      channel_id: "chan_ops",
      thread_id: "thr_archived",
      recipient_user_id: "disc_emp_1",
      body_markdown: "Refunds above $500 require founder approval.",
      citations: [{ node_id: NOTE_ID, title: "Refund Cap", ring_tier: "core" }],
    };
    await adapter.dispatchOutbound(reply);
    assert.equal(calls[2]?.url, "https://discord.com/api/v10/channels/thr_archived/messages");
    assert.equal(calls[3]?.url, "https://discord.com/api/v10/channels/chan_ops/messages");
    assert.ok(String(calls[3]?.body.content).startsWith("<@disc_emp_1> "));
  });
});

describe("SME-3 SlackAdapter", () => {
  it("verifies HMAC-SHA256 signatures within 300s replay window and handles url_verification", async () => {
    const secret = "slack-signing-secret";
    const adapter = new SlackAdapter({
      signingSecret: secret,
      botToken: "xoxb-test",
      tenantId: TENANT_ID,
      now: () => 1_700_000_000,
    });

    const rawBody = JSON.stringify({ type: "url_verification", challenge: "ch_xyz" });
    const ts = "1700000000";
    const sig = signSlack(secret, ts, rawBody);

    assert.equal(
      await adapter.verifySignature({
        headers: { "x-slack-signature": sig, "x-slack-request-timestamp": ts },
        rawBody,
        body: JSON.parse(rawBody),
      }),
      true,
    );
    assert.deepEqual(getSlackUrlVerificationChallenge(JSON.parse(rawBody)), {
      challenge: "ch_xyz",
    });

    // Replay > 300s must be rejected
    const staleTs = "1699999600";
    const staleSig = signSlack(secret, staleTs, rawBody);
    assert.equal(
      await adapter.verifySignature({
        headers: { "x-slack-signature": staleSig, "x-slack-request-timestamp": staleTs },
        rawBody,
        body: JSON.parse(rawBody),
      }),
      false,
    );
  });

  it("normalizes Events API thread_ts messages and URL-encoded Block Kit button callbacks", async () => {
    const adapter = new SlackAdapter({
      signingSecret: "sec",
      botToken: "xoxb-test",
      tenantId: TENANT_ID,
    });

    const mention = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        type: "event_callback",
        event_id: "Ev_123",
        event_time: 1_700_000_000,
        event: {
          type: "app_mention",
          user: "U_EMP_1",
          channel: "C_OPS",
          ts: "1700000000.000200",
          thread_ts: "1700000000.000100",
          text: "<@U_BOT> What is our travel per diem?",
        },
      },
    });
    assert.equal(mention.event_type, "direct_query");
    assert.equal(mention.thread_id, "1700000000.000100");
    assert.equal(mention.text, "What is our travel per diem?");

    const blockPayload = {
      type: "block_actions",
      trigger_id: "trig_99",
      user: { id: "U_FOUNDER_1" },
      channel: { id: "D_FOUNDER_DM" },
      message: { ts: "1700000010.000100" },
      state: {
        values: {
          [`sme_ruling_input:${APPROVAL_ID}`]: {
            ruling_text: { value: "Travel per diem is $75/day." },
          },
        },
      },
      actions: [
        {
          action_id: `sme:approve:${APPROVAL_ID}`,
          value: `sme:approve:${APPROVAL_ID}`,
          action_ts: "1700000011.000100",
        },
      ],
    };
    const rawForm = `payload=${encodeURIComponent(JSON.stringify(blockPayload))}`;
    const approvalEvent = await adapter.normalizeInbound({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: rawForm,
      body: { payload: JSON.stringify(blockPayload) },
    });
    assert.equal(approvalEvent.event_type, "approval_action");
    assert.equal(approvalEvent.platform_user_id, "U_FOUNDER_1");
    assert.equal(approvalEvent.text, "Travel per diem is $75/day.");
    assert.equal(approvalEvent.raw_metadata?.approval_id, APPROVAL_ID);
    assert.equal(approvalEvent.raw_metadata?.action, "approve");
  });

  it("opens founder DM and dispatches Block Kit approval cards via chat.postMessage", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith("/conversations.open")) {
        return new Response(JSON.stringify({ ok: true, channel: { id: "D_FOUNDER_1" } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true, ts: "1700000099.000100" }), { status: 200 });
    };

    const adapter = new SlackAdapter({
      signingSecret: "sec",
      botToken: "xoxb-test",
      tenantId: TENANT_ID,
      fetch: mockFetch,
    });

    const delivery = await adapter.dispatchOutbound({
      action_type: "approval_card",
      target_platform: "slack",
      channel_id: "dm:U_FOUNDER_1",
      recipient_user_id: "U_FOUNDER_1",
      body_markdown: "**Employee Question:** Travel per diem?",
      interactive_payload: {
        approval_id: APPROVAL_ID,
        callbacks: {
          approve_action: `sme:approve:${APPROVAL_ID}`,
          edit_action: `sme:edit:${APPROVAL_ID}`,
          reject_action: `sme:reject:${APPROVAL_ID}`,
        },
      },
    });

    assert.equal(delivery.delivery_id, "1700000099.000100");
    assert.equal(calls[0]?.url, "https://slack.com/api/conversations.open");
    assert.equal(calls[1]?.url, "https://slack.com/api/chat.postMessage");
    assert.equal(calls[1]?.body.channel, "D_FOUNDER_1");
    assert.ok(Array.isArray(calls[1]?.body.blocks));
  });
});

describe("SME-3 TwilioAdapter & EmailAdapter (follow-on spokes)", () => {
  it("TwilioAdapter verifies X-Twilio-Signature, threads by daily window, and signs approval links", async () => {
    const authToken = "twilio-auth-secret";
    const webhookUrl = "https://sme.example.com/api/v1/webhooks/twilio";
    const sentForms: string[] = [];

    const adapter = new TwilioAdapter({
      authToken,
      accountSid: "AC123",
      fromNumber: "+15550001111",
      tenantId: TENANT_ID,
      webhookUrl,
      approvalBaseUrl: "https://sme.example.com/approve",
      now: () => 1_700_000_000,
      fetch: async (_input, init) => {
        sentForms.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ sid: "SM_1" }), { status: 201 });
      },
    });

    const params = {
      MessageSid: "SM_IN_1",
      From: "+15559998888",
      To: "+15550001111",
      Body: `APPROVE ${APPROVAL_ID} Travel per diem is $75/day.`,
    };
    const sig = computeTwilioSignature(authToken, webhookUrl, params);

    assert.equal(
      await adapter.verifySignature({
        headers: { "x-twilio-signature": sig },
        rawBody: new URLSearchParams(params).toString(),
        body: params,
        url: "/api/v1/webhooks/twilio",
      }),
      true,
    );

    const event = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: params,
    });
    assert.equal(event.event_type, "approval_action");
    assert.equal(event.thread_id, "sms_window:+15559998888:2023-11-14");
    assert.equal(event.raw_metadata?.approval_id, APPROVAL_ID);
    assert.equal(event.text, "Travel per diem is $75/day.");

    const delivery = await adapter.dispatchOutbound({
      action_type: "approval_card",
      target_platform: "sms",
      channel_id: "dm:+15559998888",
      recipient_user_id: "+15559998888",
      body_markdown: "**Policy Escalation:** Travel per diem?",
      interactive_payload: {
        approval_id: APPROVAL_ID,
        callbacks: {
          approve_action: `sme:approve:${APPROVAL_ID}`,
          edit_action: `sme:edit:${APPROVAL_ID}`,
          reject_action: `sme:reject:${APPROVAL_ID}`,
        },
      },
    });
    assert.equal(delivery.delivery_id, "SM_1");
    const sentBody = new URLSearchParams(sentForms[0]).get("Body") ?? "";
    const tokenMatch = /token=([^&\s]+)/.exec(sentBody);
    assert.ok(tokenMatch?.[1], "SMS approval card must contain signed approval link");
    const verified = verifyApprovalToken(
      authToken,
      decodeURIComponent(tokenMatch[1]),
      1_700_000_100,
    );
    assert.equal(verified?.approvalId, APPROVAL_ID);
    assert.equal(verified?.action, "approve");
  });

  it("EmailAdapter verifies HMAC + SPF/DKIM/DMARC, preserves RFC threading, and renders HTML + plain text", async () => {
    const secret = "email-webhook-secret";
    const sentEmails: OutboundEmailMessage[] = [];
    const adapter = new EmailAdapter({
      webhookSecret: secret,
      fromAddress: "sme@company.com",
      tenantId: TENANT_ID,
      approvalBaseUrl: "https://sme.example.com/approve",
      now: () => 1_700_000_000,
      sendMail: async (mail) => {
        sentEmails.push(mail);
        return { messageId: `<out-${sentEmails.length}@company.com>` };
      },
    });

    const payload = {
      message_id: "<msg-2@company.com>",
      from: "Alice <Alice@Company.com>",
      to: "sme@company.com",
      subject: "Re: Travel Policy",
      text: "What is our travel per diem?",
      in_reply_to: "<msg-1@company.com>",
      references: ["<msg-0@company.com>", "<msg-1@company.com>"],
      auth_results: { spf: "pass", dkim: "pass", dmarc: "pass" },
    };
    const rawBody = JSON.stringify(payload);
    const sig = createHmac("sha256", secret).update(rawBody).digest("hex");

    assert.equal(
      await adapter.verifySignature({
        headers: { "x-email-signature": `sha256=${sig}` },
        rawBody,
        body: payload,
      }),
      true,
    );

    // Failed SPF must be rejected
    const badAuth = { ...payload, auth_results: { spf: "fail", dkim: "pass", dmarc: "pass" } };
    const badRaw = JSON.stringify(badAuth);
    const badSig = createHmac("sha256", secret).update(badRaw).digest("hex");
    assert.equal(
      await adapter.verifySignature({
        headers: { "x-email-signature": badSig },
        rawBody: badRaw,
        body: badAuth,
      }),
      false,
    );

    const event = await adapter.normalizeInbound({
      headers: {},
      rawBody,
      body: payload,
    });
    assert.equal(event.platform_user_id, "alice@company.com");
    assert.equal(event.thread_id, "<msg-0@company.com>");
    assert.equal(event.event_type, "direct_query");

    await adapter.dispatchOutbound({
      action_type: "approval_card",
      target_platform: "email",
      channel_id: "dm:founder@company.com",
      thread_id: "<msg-0@company.com>",
      recipient_user_id: "founder@company.com",
      body_markdown: "**Policy Escalation:** Travel per diem?",
      interactive_payload: {
        approval_id: APPROVAL_ID,
        callbacks: {
          approve_action: `sme:approve:${APPROVAL_ID}`,
          edit_action: `sme:edit:${APPROVAL_ID}`,
          reject_action: `sme:reject:${APPROVAL_ID}`,
        },
      },
    });
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0]?.headers["In-Reply-To"], "<msg-0@company.com>");
    assert.equal(sentEmails[0]?.headers.References, "<msg-0@company.com>");
    assert.ok(sentEmails[0]?.html.includes("Approve Policy"));
    assert.ok(sentEmails[0]?.text.includes("Approve Policy:"));
  });
});
