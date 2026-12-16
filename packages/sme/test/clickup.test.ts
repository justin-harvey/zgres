import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import {
  ClickUpAdapter,
  chunkMarkdownByHeading,
  computeSectionContentHash,
  evaluatePassiveMessage,
  isClickUpEscalationStatus,
  isClickUpReviewReworkTransition,
} from "../src/index.ts";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SECRET = "clickup-webhook-secret-test";

function signClickUp(rawBody: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

describe("SME-5 ClickUpAdapter", () => {
  it("verifies HMAC-SHA256 X-Signature and rejects tampered or malformed signatures", async () => {
    const adapter = new ClickUpAdapter({
      webhookSecret: SECRET,
      apiToken: "pk_test",
      tenantId: TENANT,
    });
    const rawBody = JSON.stringify({ event: "taskCommentPosted", task_id: "cu-1" });
    const sig = signClickUp(rawBody);

    assert.equal(
      await adapter.verifySignature({ headers: { "x-signature": sig }, rawBody, body: {} }),
      true,
    );
    assert.equal(
      await adapter.verifySignature({
        headers: { "x-signature": sig },
        rawBody: `${rawBody} `,
        body: {},
      }),
      false,
    );
    assert.equal(
      await adapter.verifySignature({ headers: { "x-signature": "not-hex" }, rawBody, body: {} }),
      false,
    );
    assert.equal(await adapter.verifySignature({ headers: {}, rawBody, body: {} }), false);
  });

  it("normalizes taskCommentPosted with List/Folder, priority, severity and custom fields for Flow A", async () => {
    const adapter = new ClickUpAdapter({
      webhookSecret: SECRET,
      apiToken: "pk_test",
      tenantId: TENANT,
      now: () => Date.parse("2026-12-16T12:00:00Z"),
    });

    const payload = {
      event: "taskCommentPosted",
      webhook_id: "wh-1",
      task_id: "cu-42",
      task: {
        id: "cu-42",
        name: "Enterprise Refund Request",
        folder: { name: "Finance" },
        list: { name: "Refund Approvals" },
        priority: { priority: "urgent" },
        custom_fields: [
          { name: "Severity", value: "sev1" },
          { name: "Region", value: "EMEA" },
        ],
      },
      history_items: [
        {
          id: "hist-9",
          date: "1797422400000",
          user: { id: 9001, username: "founder" },
          comment: {
            id: "cmt-99",
            text_content: "Policy update: EMEA refunds above $500 always require founder approval.",
          },
        },
      ],
      resolved_role: "founder",
    };

    const event = await adapter.normalizeInbound({
      headers: {},
      rawBody: JSON.stringify(payload),
      body: payload,
    });

    assert.equal(event.platform, "clickup");
    assert.equal(event.event_type, "passive_message");
    assert.equal(event.channel_id, "task:cu-42");
    assert.equal(event.thread_id, "cu-42");
    assert.equal(event.platform_user_id, "9001");
    assert.equal(event.artifact_context?.artifact_type, "ticket");
    assert.equal(event.artifact_context?.external_id, "cu-42");
    assert.equal(event.artifact_context?.list_or_folder, "Finance/Refund Approvals");
    assert.equal(event.artifact_context?.priority, "urgent");
    assert.equal(event.artifact_context?.severity, "sev1");
    assert.deepEqual(event.artifact_context?.custom_fields, { Severity: "sev1", Region: "EMEA" });

    const gate = evaluatePassiveMessage(event);
    assert.equal(gate.capture, true);
    assert.equal(gate.explicitPriority, 4);
    assert.ok(gate.extractedTags.includes("folder:finance-refund-approvals"));
    assert.ok(gate.extractedTags.includes("artifact:ticket"));
    assert.ok(gate.extractedTags.includes("cf:region:emea"));
    assert.ok(gate.extractedTags.includes("priority:urgent"));
  });

  it("maps taskCreated and Blocked/Needs Founder status updates to Flow B/C direct_query and Review->Rework to workflow friction", async () => {
    const adapter = new ClickUpAdapter({
      webhookSecret: SECRET,
      apiToken: "pk_test",
      tenantId: TENANT,
    });

    assert.equal(isClickUpEscalationStatus("Needs Founder"), true);
    assert.equal(isClickUpEscalationStatus("blocked"), true);
    assert.equal(isClickUpEscalationStatus("In Progress"), false);
    assert.equal(isClickUpReviewReworkTransition("In Review", "Rework"), true);
    assert.equal(isClickUpReviewReworkTransition("Review", "Changes Requested"), true);
    assert.equal(isClickUpReviewReworkTransition("Open", "In Progress"), false);

    // 1. taskCreated -> direct_query
    const created = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        event: "taskCreated",
        task_id: "cu-100",
        task: {
          id: "cu-100",
          name: "Custom SLA exception for Acme",
          description: "Can we grant 60-day payment terms without legal sign-off?",
          list: { name: "Deals" },
          priority: { priority: "high" },
          creator: { id: 501 },
        },
      },
    });
    assert.equal(created.event_type, "direct_query");
    assert.match(created.text, /60-day payment terms/);

    // 2. taskStatusUpdated -> Needs Founder -> direct_query
    const needsFounder = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        event: "taskStatusUpdated",
        task_id: "cu-101",
        task: {
          id: "cu-101",
          name: "Refund $750 for annual plan",
          list: { name: "Support" },
        },
        history_items: [
          {
            id: "h-1",
            field: "status",
            before: { status: "in progress" },
            after: { status: "Needs Founder" },
            user: { id: 502 },
          },
        ],
      },
    });
    assert.equal(needsFounder.event_type, "direct_query");
    assert.equal(needsFounder.artifact_context?.status_from, "in progress");
    assert.equal(needsFounder.artifact_context?.status_to, "Needs Founder");

    // 3. taskStatusUpdated -> Review -> Rework -> workflow_friction
    const rework = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        event: "taskStatusUpdated",
        task_id: "cu-102",
        task: { id: "cu-102", name: "API Migration PR", list: { name: "Engineering" } },
        history_items: [
          {
            id: "h-2",
            field: "status",
            before: { status: "In Review" },
            after: { status: "Rework" },
            user: { id: 503 },
          },
        ],
      },
    });
    assert.equal(rework.event_type, "passive_message");
    const friction = rework.raw_metadata?.workflow_friction as Record<string, unknown>;
    assert.equal(friction?.friction_type, "review_rework_loop");
    assert.equal(friction?.task_id, "cu-102");

    // 4. taskStatusUpdated -> Open -> In Progress -> ignored
    const ignored = await adapter.normalizeInbound({
      headers: {},
      rawBody: "",
      body: {
        event: "taskStatusUpdated",
        task_id: "cu-103",
        task: { id: "cu-103", name: "Routine task", list: { name: "Ops" } },
        history_items: [
          {
            id: "h-3",
            field: "status",
            before: { status: "Open" },
            after: { status: "In Progress" },
            user: { id: 504 },
          },
        ],
      },
    });
    assert.equal(ignored.raw_metadata?.ignored_status_transition, true);
  });

  it("dispatches cited outbound comments and interacts with Docs API v3", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/v2/task/cu-42/comment")) {
        return new Response(JSON.stringify({ id: "cmt-out-1" }), { status: 200 });
      }
      if (url.endsWith("/v3/workspaces/ws-1/docs")) {
        return new Response(
          JSON.stringify({
            docs: [
              { id: "doc-old", name: "Old", date_updated: 1000 },
              { id: "doc-new", name: "Refund SOP", date_updated: 5000 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/v3/workspaces/ws-1/docs/doc-new/pages")) {
        return new Response(
          JSON.stringify([
            { id: "pg-1", name: "Main", content: "# Policy\nRule A", date_updated: 5000 },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/v3/workspaces/ws-1/docs/doc-new/pages/pg-1/comments")) {
        return new Response(JSON.stringify({ id: "doc-cmt-1" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const adapter = new ClickUpAdapter({
      webhookSecret: SECRET,
      apiToken: "pk_test",
      workspaceId: "ws-1",
      tenantId: TENANT,
      fetch: mockFetch,
    });

    const delivery = await adapter.dispatchOutbound({
      action_type: "thread_reply",
      target_platform: "clickup",
      channel_id: "task:cu-42",
      thread_id: "cu-42",
      body_markdown: "Refunds above $500 require founder approval.",
      citations: [
        {
          node_id: "22222222-2222-4222-8222-222222222222",
          title: "Refund Cap",
          ring_tier: "core",
        },
      ],
    });
    assert.equal(delivery.delivery_id, "cmt-out-1");
    const commentBody = calls[0]?.body as { comment_text: string };
    assert.match(commentBody.comment_text, /Refund Cap/);

    const docs = await adapter.listUpdatedDocs("ws-1", 2000);
    assert.equal(docs.length, 1);
    assert.equal(docs[0]?.id, "doc-new");

    const pages = await adapter.getDocPages("doc-new", "ws-1");
    assert.equal(pages.length, 1);
    assert.equal(pages[0]?.id, "pg-1");

    const inline = await adapter.postDocInlineComment("doc-new", "pg-1", "Proposed update", "ws-1");
    assert.equal(inline.delivery_id, "doc-cmt-1");
  });
});

describe("SME-5 ClickUp Doc heading chunker", () => {
  it("chunks markdown by heading with deterministic SHA-256 hashes and disambiguates duplicate headings", () => {
    const md = [
      "Intro paragraph before any heading.",
      "",
      "# Refund Policy",
      "Refunds up to $500 are self-serve.",
      "",
      "## Exceptions",
      "Enterprise contracts require CFO sign-off.",
      "",
      "## Exceptions",
      "Non-profit discounts require founder sign-off.",
    ].join("\n");

    const sections = chunkMarkdownByHeading("doc-7", "page-3", "Finance Handbook", md);
    assert.equal(sections.length, 4);
    assert.equal(sections[0]?.externalRefId, "clickup:doc:doc-7:page-3#finance-handbook");
    assert.equal(sections[1]?.externalRefId, "clickup:doc:doc-7:page-3#refund-policy");
    assert.equal(sections[2]?.externalRefId, "clickup:doc:doc-7:page-3#exceptions");
    assert.equal(sections[3]?.externalRefId, "clickup:doc:doc-7:page-3#exceptions-2");
    assert.equal(
      sections[1]?.contentHash,
      computeSectionContentHash("# Refund Policy\nRefunds up to $500 are self-serve."),
    );
    assert.notEqual(sections[2]?.contentHash, sections[3]?.contentHash);
  });
});
