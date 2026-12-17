/**
 * Public demo corpus (UX-11): the support team memory of Tidewell, a fictional
 * project-planning SaaS company. Every name, number and address here is
 * invented. The corpus is built around the landing page's three hero cards
 * (refund policy, EMEA customers, never share data across customers) and is
 * shaped so the demo can show each part of the product:
 *
 * - chains that are only answerable by following links (EMEA -> Tidewell
 *   Europe -> 45-day refund window; EMEA -> EU region -> Frankfurt);
 * - locked rules, created through the real escalation-resolve path;
 * - two near-duplicates and one contradiction for the clean-up to find;
 * - pending questions in the review queue.
 *
 * Keys are stable: replay transcripts (UX-12) and edges refer to notes by key,
 * and the seed sets each note's title from this file.
 */

export const COMPANY = "Tidewell (fictional)";

export type Ring = "core" | "connective" | "exterior";

export interface DemoNote {
  title: string;
  content: string;
  tags: string[];
  ring?: Ring;
}

export const NOTES: Record<string, DemoNote> = {
  // Refunds and billing
  refund_window: {
    title: "Refund window",
    content: "Customers can get a full refund within 30 days of their first payment, on any plan.",
    tags: ["refunds", "billing"],
    ring: "core",
  },
  refund_annual: {
    title: "Annual plan refunds",
    content:
      "Annual plans cancelled after the refund window get a prorated refund for the unused full months.",
    tags: ["refunds", "billing"],
  },
  refund_approval: {
    title: "Large refunds need approval",
    content:
      "Refunds above 500 dollars must be approved by the billing lead before they are issued.",
    tags: ["refunds", "approvals"],
  },
  billing_lead: {
    title: "Billing lead",
    content: "The billing lead is Priya Raman. She owns refunds, invoice disputes and chargebacks.",
    tags: ["people", "billing"],
  },
  chargebacks: {
    title: "Chargebacks",
    content:
      "If a customer files a card chargeback, stop the refund conversation and hand the case to the billing lead.",
    tags: ["billing", "refunds"],
  },
  invoices: {
    title: "Invoice changes",
    content:
      "Company name, address and VAT number on an invoice can be changed by the workspace owner under Settings, Billing.",
    tags: ["billing"],
  },
  // EMEA chain
  emea_customers: {
    title: "EMEA customers",
    content:
      "Customers with a billing address in Europe, the Middle East or Africa are contracted with Tidewell Europe Ltd, not the US company.",
    tags: ["emea", "contracts"],
    ring: "core",
  },
  tidewell_europe_terms: {
    title: "Tidewell Europe terms",
    content:
      "Tidewell Europe Ltd contracts use the European terms of service, which extend the refund window to 45 days.",
    tags: ["contracts", "refunds"],
  },
  tidewell_europe_region: {
    title: "Tidewell Europe data region",
    content: "Workspaces contracted with Tidewell Europe Ltd are pinned to the EU data region.",
    tags: ["contracts", "data-residency"],
  },
  eu_region: {
    title: "EU data region",
    content: "The EU data region runs in Frankfurt, Germany. Backups stay inside the same region.",
    tags: ["data-residency", "infrastructure"],
  },
  us_region: {
    title: "US data region",
    content: "The US data region runs in Oregon. It holds every workspace not pinned to the EU.",
    tags: ["data-residency", "infrastructure"],
  },
  emea_vat: {
    title: "VAT for EMEA invoices",
    content:
      "Tidewell Europe Ltd charges VAT unless the customer gives a valid VAT number, which turns on reverse charge.",
    tags: ["emea", "billing"],
  },
  // Data handling
  data_export: {
    title: "Data export",
    content:
      "Workspace owners can export all of their data as JSON under Settings, Export. Exports are ready within 24 hours.",
    tags: ["data-handling"],
  },
  data_deletion: {
    title: "Data deletion",
    content: "After a workspace is deleted, its data is purged from backups within 30 days.",
    tags: ["data-handling"],
  },
  support_access: {
    title: "Support access grants",
    content:
      "Support may open a customer workspace only with an access grant the workspace owner approves. Grants expire after 72 hours.",
    tags: ["data-handling", "security"],
    ring: "core",
  },
  screenshots: {
    title: "Screenshots in tickets",
    content:
      "Screenshots attached to a ticket must be cropped to the customer's own workspace before they are shared with engineering.",
    tags: ["data-handling", "tickets"],
  },
  // Plans
  plans: {
    title: "Plans and prices",
    content:
      "Tidewell has three plans: Starter at 8 dollars per user per month, Team at 15 and Business at 24.",
    tags: ["plans", "billing"],
    ring: "core",
  },
  sso: {
    title: "Single sign-on",
    content: "SAML single sign-on is included only on the Business plan.",
    tags: ["plans", "security"],
  },
  seats: {
    title: "Seat changes",
    content:
      "Seats added mid-cycle are billed prorated on the next invoice. Removed seats are credited at renewal.",
    tags: ["plans", "billing"],
  },
  nonprofit: {
    title: "Nonprofit discount",
    content: "Registered nonprofits get 30 percent off the Team and Business plans.",
    tags: ["plans", "discounts"],
  },
  trial: {
    title: "Free trial",
    content: "New workspaces get a 14 day free trial of the Team plan, with no card required.",
    tags: ["plans", "trials"],
  },
  // Contradiction for the clean-up to flag (the trial is 14 days).
  trial_old: {
    title: "Free trial length (old wiki page)",
    content: "New workspaces get a 30 day free trial of the Team plan, with no card required.",
    tags: ["plans", "trials"],
    ring: "exterior",
  },
  // Incidents
  sev1: {
    title: "Severity 1 incidents",
    content:
      "A Severity 1 incident is any outage that stops more than 10 percent of customers from logging in or saving work.",
    tags: ["incidents"],
    ring: "core",
  },
  sev1_response: {
    title: "Severity 1 response",
    content:
      "During a Severity 1 incident the on-call engineer is paged at once, and the status page must be updated within 15 minutes.",
    tags: ["incidents"],
  },
  status_page: {
    title: "Who updates the status page",
    content:
      "Status page updates are written by the support lead on duty, never by the engineers fixing the incident.",
    tags: ["incidents", "support"],
  },
  support_lead_rota: {
    title: "Support lead on duty",
    content:
      "The support lead on duty is listed in the weekly support schedule pinned in the help desk.",
    tags: ["support", "people"],
  },
  oncall: {
    title: "On-call rotation",
    content: "The on-call engineer rotates weekly, on Mondays at 09:00 UTC.",
    tags: ["incidents", "engineering"],
  },
  uptime: {
    title: "Uptime commitment",
    content: "Business plan customers get a 99.9 percent monthly uptime commitment.",
    tags: ["plans", "incidents"],
  },
  service_credit: {
    title: "Service credits",
    content:
      "A month below the uptime commitment earns a credit of 10 percent of that month's fee, if the customer asks within 30 days.",
    tags: ["billing", "incidents"],
  },
  // Support practice
  support_hours: {
    title: "Support hours",
    content:
      "Chat support is staffed 08:00 to 20:00 CET on weekdays. Email is answered within one business day.",
    tags: ["support"],
    ring: "core",
  },
  // Near-duplicate of support_hours for the clean-up to merge.
  support_hours_dup: {
    title: "Chat hours",
    content: "Chat support runs from 08:00 to 20:00 CET, Monday to Friday.",
    tags: ["support"],
    ring: "exterior",
  },
  priority_support: {
    title: "Priority support",
    content:
      "Business plan customers get priority email support with a 4 hour first response time.",
    tags: ["support", "plans"],
  },
  bugs: {
    title: "Blocking bugs",
    content:
      "Bugs that block a customer's work go to engineering as a ticket with the BLOCKER label.",
    tags: ["tickets", "engineering"],
  },
  feature_requests: {
    title: "Feature requests",
    content:
      "Feature requests are logged on the product board. Support thanks the customer and does not give a date.",
    tags: ["product", "support"],
  },
  password_reset: {
    title: "Password resets",
    content:
      "Support never resets a password over chat. Send the customer the self-service reset link.",
    tags: ["security", "support"],
  },
  // Near-duplicate of password_reset for the clean-up to merge.
  password_reset_dup: {
    title: "Resetting passwords",
    content: "Do not reset passwords in chat; send the self-service password reset link instead.",
    tags: ["security", "support"],
    ring: "exterior",
  },
  two_factor: {
    title: "Two-factor resets",
    content: "Resetting two-factor login needs a video call identity check by a support lead.",
    tags: ["security", "support"],
  },
  vuln_reports: {
    title: "Vulnerability reports",
    content:
      "Security vulnerability reports go straight to the security team, who reply within 2 business days.",
    tags: ["security"],
  },
  tone: {
    title: "Reply style",
    content: "Support replies use the customer's first name and end with one clear next step.",
    tags: ["support"],
  },
  churn: {
    title: "Cancellation requests",
    content:
      "When a customer asks to cancel, offer a call with their account manager once; if they still want to cancel, cancel right away.",
    tags: ["support", "billing"],
  },
  account_managers: {
    title: "Account managers",
    content:
      "Every Business plan customer has a named account manager, shown on the customer record.",
    tags: ["people", "plans"],
  },
  guest_users: {
    title: "Guest users",
    content: "Guests can view and comment on shared projects but are never billed as seats.",
    tags: ["plans"],
    ring: "exterior",
  },
  integrations: {
    title: "Integrations",
    content: "Tidewell integrates with Slack, Google Drive and GitHub on every plan.",
    tags: ["product"],
    ring: "exterior",
  },
  api_limits: {
    title: "API rate limits",
    content: "The public API allows 100 requests per minute per workspace.",
    tags: ["product", "engineering"],
    ring: "exterior",
  },
};

/** Explicit links. The walk follows source -> target, so chains run in the order a question needs. */
export const EDGES: Array<[from: string, to: string, relation: string]> = [
  // "What is the refund window for EMEA customers?"
  ["emea_customers", "tidewell_europe_terms", "depends_on"],
  ["tidewell_europe_terms", "refund_window", "extends"],
  ["refund_window", "tidewell_europe_terms", "topical_association"],
  // "Where is data for EMEA customers stored?"
  ["emea_customers", "tidewell_europe_region", "depends_on"],
  ["tidewell_europe_region", "eu_region", "depends_on"],
  ["emea_customers", "emea_vat", "topical_association"],
  // Refunds
  ["refund_approval", "billing_lead", "depends_on"],
  ["chargebacks", "billing_lead", "depends_on"],
  ["refund_window", "refund_annual", "extends"],
  ["refund_window", "refund_approval", "topical_association"],
  // "Who posts the status page update during a Severity 1 outage?"
  ["sev1", "sev1_response", "extends"],
  ["sev1_response", "status_page", "depends_on"],
  ["status_page", "support_lead_rota", "depends_on"],
  ["sev1_response", "oncall", "depends_on"],
  // Uptime
  ["uptime", "service_credit", "extends"],
  ["plans", "uptime", "topical_association"],
  ["plans", "sso", "topical_association"],
  ["priority_support", "plans", "depends_on"],
  ["account_managers", "plans", "depends_on"],
  // Data handling
  ["support_access", "screenshots", "topical_association"],
  ["data_deletion", "data_export", "topical_association"],
  ["password_reset", "two_factor", "topical_association"],
  ["eu_region", "us_region", "topical_association"],
];

export interface DemoEscalation {
  question: string;
  platform: "slack" | "discord" | "email";
  /** Founder's answer; the seed approves it as a locked rule. Omit to leave it pending. */
  answer?: string;
  /** Notes the locked rule should link to. */
  links?: string[];
}

export const ESCALATIONS: DemoEscalation[] = [
  {
    question: "Can I show one customer a screenshot from another customer's workspace?",
    platform: "slack",
    answer:
      "Never share data across customers. One customer's workspace data, screenshots or exports must never be shown or sent to another customer.",
    links: ["screenshots", "support_access"],
  },
  {
    question: "Can I refund a customer to a different card than the one they paid with?",
    platform: "slack",
    answer:
      "Refunds always go back to the original payment method, never to a different card or bank account.",
    links: ["refund_window", "chargebacks"],
  },
  {
    question: "Can support offer a discount above 30 percent to save a cancellation?",
    platform: "discord",
    answer:
      "Support may not offer discounts above 30 percent. Larger discounts need written approval from the head of sales.",
    links: ["nonprofit", "churn"],
  },
  { question: "Do we offer a discount for schools and universities?", platform: "email" },
  {
    question: "Can a customer move their workspace from the EU region to the US region?",
    platform: "slack",
  },
  {
    question: "What happens to shared links when a workspace owner leaves their company?",
    platform: "discord",
  },
];

export interface DemoQuestion {
  /** Shown as a chip on Ask. */
  question: string;
  /** Story beat, for the bench report and the chip tooltip. */
  beat: string;
  /** Case-insensitive substring a correct answer holds (null = expect a refusal). */
  expect: string | null;
}

/** Suggested questions (UX-10); their real-model answers are recorded for replay (UX-12). */
export const SUGGESTED: DemoQuestion[] = [
  {
    question: "What is the refund window for EMEA customers?",
    beat: "Follows two links: EMEA customers, their contract, its refund window.",
    expect: "45",
  },
  {
    question: "Where is data for EMEA customers stored?",
    beat: "Follows three links to the data region.",
    expect: "frankfurt",
  },
  {
    question: "Can I show one customer a screenshot from another customer's workspace?",
    beat: "Answered from a locked rule a founder approved.",
    expect: "never",
  },
  {
    question: "Who updates the status page during a Severity 1 outage?",
    beat: "Follows links from the incident policy to the person responsible.",
    expect: "support lead",
  },
  {
    question: "Do we offer a discount for schools and universities?",
    beat: "Not in memory, so it goes to a person.",
    expect: null,
  },
];
