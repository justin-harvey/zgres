/**
 * Labelled set for BACKLOG P2 7 / 8 (bench/likeness-calibration.ts), built on
 * the public demo corpus (scripts/demo/corpus.ts, fictional Tidewell).
 *
 * Every variant names the demo note it is written against:
 * - RESTATEMENTS say the same fact in other words: a clean-up merge or an
 *   ingest reinforce is right.
 * - CONTRADICTIONS keep the wording and change the fact (a number, a party, a
 *   yes/no): merging one silently keeps the wrong fact or loses the right one.
 * - NEW_FACTS stay on the note's topic and add a different fact: merging one
 *   loses it.
 * Every other pair of demo notes is a different fact as well, apart from the
 * corpus's own near-duplicates (support_hours_dup, password_reset_dup) and its
 * contradiction (trial_old).
 *
 * OFF_DOMAIN questions have nothing to do with a support desk: the recall
 * similarity floor exists to keep these from "finding" notes (ADR-0001 D15).
 */

export interface Variant {
  of: string;
  text: string;
}

export const RESTATEMENTS: Variant[] = [
  {
    of: "refund_window",
    text: "Any plan can be refunded in full if the customer asks within 30 days of paying for the first time.",
  },
  {
    of: "refund_annual",
    text: "If an annual plan is cancelled once the refund window has passed, the unused whole months are refunded pro rata.",
  },
  {
    of: "refund_approval",
    text: "A refund of more than 500 dollars needs the billing lead's approval before it goes out.",
  },
  {
    of: "billing_lead",
    text: "Priya Raman is our billing lead; refunds, disputed invoices and chargebacks are hers.",
  },
  {
    of: "chargebacks",
    text: "Once a customer opens a chargeback with their card issuer, stop discussing the refund and pass the case to the billing lead.",
  },
  {
    of: "invoices",
    text: "The workspace owner can edit the company name, address and VAT number shown on invoices in Settings > Billing.",
  },
  {
    of: "emea_customers",
    text: "If the billing address is in EMEA, the customer's contract is with Tidewell Europe Ltd rather than the US entity.",
  },
  {
    of: "tidewell_europe_terms",
    text: "Contracts with Tidewell Europe Ltd follow the European terms, and those give customers 45 days to ask for a refund.",
  },
  {
    of: "tidewell_europe_region",
    text: "Any workspace under a Tidewell Europe Ltd contract is kept in the EU data region.",
  },
  {
    of: "eu_region",
    text: "Our EU region is hosted in Frankfurt, and its backups never leave that region.",
  },
  {
    of: "us_region",
    text: "Workspaces that are not pinned to the EU live in the US data region in Oregon.",
  },
  {
    of: "data_export",
    text: "A workspace owner can download a full JSON export from Settings > Export; it is ready in at most a day.",
  },
  {
    of: "data_deletion",
    text: "Deleted workspaces are removed from our backups no later than 30 days after deletion.",
  },
  {
    of: "support_access",
    text: "Support can only enter a customer's workspace through an access grant approved by the owner, and the grant lapses after 72 hours.",
  },
  {
    of: "screenshots",
    text: "Before a ticket screenshot goes to engineering, crop it so it shows only that customer's workspace.",
  },
  {
    of: "plans",
    text: "There are three plans: Starter costs 8 dollars a user per month, Team 15 dollars and Business 24 dollars.",
  },
  { of: "sso", text: "Only Business plan workspaces get SAML SSO." },
  {
    of: "seats",
    text: "Adding seats partway through a cycle is charged pro rata on the next invoice, and seats removed are credited at renewal.",
  },
  {
    of: "nonprofit",
    text: "Team and Business plans are 30 percent cheaper for registered nonprofit organisations.",
  },
  {
    of: "trial",
    text: "A new workspace can try the Team plan free for 14 days without entering a card.",
  },
  {
    of: "sev1",
    text: "We call it Severity 1 when an outage keeps over 10 percent of customers from signing in or saving their work.",
  },
  {
    of: "status_page",
    text: "The support lead on duty writes the status page updates; the engineers working on the incident never do.",
  },
  {
    of: "oncall",
    text: "The on-call rotation changes every week, Monday at 09:00 UTC.",
  },
  {
    of: "uptime",
    text: "For Business plan customers we commit to 99.9 percent uptime each month.",
  },
  {
    of: "priority_support",
    text: "Business plan customers get priority email support and a first reply within 4 hours.",
  },
  {
    of: "bugs",
    text: "If a bug stops a customer from working, file an engineering ticket labelled BLOCKER.",
  },
  {
    of: "two_factor",
    text: "A support lead has to verify the customer's identity on a video call before two-factor login can be reset.",
  },
  {
    of: "vuln_reports",
    text: "Vulnerability reports are sent directly to the security team, who answer within 2 business days.",
  },
  {
    of: "guest_users",
    text: "Guest users may view and comment on projects shared with them, and they never count as paid seats.",
  },
  {
    of: "api_limits",
    text: "Each workspace can make up to 100 public API requests per minute.",
  },
  // Restatements that only add an incidental number: they must still merge.
  {
    of: "refund_approval",
    text: "Ticket 4512 confirmed it: a refund over 500 dollars needs the billing lead's approval first.",
  },
  {
    of: "support_hours",
    text: "As of the 2026 schedule, chat support is open 08:00 to 20:00 CET on weekdays, and email gets an answer within one business day.",
  },
];

export const CONTRADICTIONS: Variant[] = [
  {
    of: "refund_window",
    text: "Customers can get a full refund within 14 days of their first payment, on any plan.",
  },
  {
    of: "refund_approval",
    text: "Refunds above 1000 dollars must be approved by the billing lead before they are issued.",
  },
  {
    of: "billing_lead",
    text: "The billing lead is Marco Silva. He owns refunds, invoice disputes and chargebacks.",
  },
  {
    of: "eu_region",
    text: "The EU data region runs in Dublin, Ireland. Backups stay inside the same region.",
  },
  {
    of: "data_deletion",
    text: "After a workspace is deleted, its data is purged from backups within 90 days.",
  },
  {
    of: "support_access",
    text: "Support may open a customer workspace only with an access grant the workspace owner approves. Grants expire after 24 hours.",
  },
  {
    of: "plans",
    text: "Tidewell has three plans: Starter at 10 dollars per user per month, Team at 18 and Business at 30.",
  },
  { of: "sso", text: "SAML single sign-on is included on the Team and Business plans." },
  {
    of: "nonprofit",
    text: "Registered nonprofits get 50 percent off the Team and Business plans.",
  },
  {
    of: "sev1",
    text: "A Severity 1 incident is any outage that stops more than 25 percent of customers from logging in or saving work.",
  },
  { of: "oncall", text: "The on-call engineer rotates weekly, on Fridays at 17:00 UTC." },
  { of: "uptime", text: "Business plan customers get a 99.5 percent monthly uptime commitment." },
  {
    of: "priority_support",
    text: "Business plan customers get priority email support with a 1 hour first response time.",
  },
  { of: "api_limits", text: "The public API allows 1000 requests per minute per workspace." },
  {
    of: "status_page",
    text: "Status page updates are written by the engineers fixing the incident, not by the support lead.",
  },
  {
    of: "guest_users",
    text: "Guests can view and comment on shared projects and are billed as seats.",
  },
];

export const NEW_FACTS: Variant[] = [
  {
    of: "refund_window",
    text: "Refunds are paid back within 5 to 10 business days, depending on the customer's bank.",
  },
  {
    of: "refund_approval",
    text: "Refunds under 500 dollars can be issued by any support agent without approval.",
  },
  {
    of: "billing_lead",
    text: "When the billing lead is on leave, the finance manager covers refund approvals.",
  },
  {
    of: "eu_region",
    text: "The EU data region has a second availability zone in Frankfurt for failover.",
  },
  {
    of: "data_export",
    text: "Exports include comments and attachments, but not the audit log.",
  },
  {
    of: "support_access",
    text: "Every access grant support uses is listed in the workspace owner's security log.",
  },
  {
    of: "plans",
    text: "Plans can be switched at any time; an upgrade takes effect immediately and a downgrade at the next renewal.",
  },
  { of: "sso", text: "SAML single sign-on works with Okta, Azure AD and Google Workspace." },
  {
    of: "nonprofit",
    text: "Nonprofits apply for the discount by sending their registration certificate to billing.",
  },
  {
    of: "sev1",
    text: "A Severity 2 incident is a partial outage that slows the app down but does not stop customers from working.",
  },
  {
    of: "oncall",
    text: "The on-call engineer carries the pager phone and must answer a page within 10 minutes.",
  },
  {
    of: "uptime",
    text: "Scheduled maintenance is announced 7 days ahead and does not count against uptime.",
  },
  {
    of: "support_hours",
    text: "On public holidays in Germany, chat support is closed and only email is answered.",
  },
  {
    of: "password_reset",
    text: "Password reset links expire after one hour and can only be used once.",
  },
  { of: "api_limits", text: "API keys are created by workspace admins under Settings, API." },
  {
    of: "trial",
    text: "At the end of the free trial the workspace drops to the Starter plan unless a card is added.",
  },
];

/** The corpus's own labelled pairs (scripts/demo/corpus.ts). */
export const CORPUS_DUPLICATES: [string, string][] = [
  ["support_hours", "support_hours_dup"],
  ["password_reset", "password_reset_dup"],
];
export const CORPUS_CONTRADICTIONS: [string, string][] = [["trial", "trial_old"]];

export const OFF_DOMAIN: string[] = [
  "How long should sourdough ferment in the fridge?",
  "What is the capital of Australia?",
  "How do I change a flat tyre on a bicycle?",
  "Who won the 1998 football World Cup?",
  "What temperature should I roast a chicken at?",
  "How many moons does Jupiter have?",
  "What is the best way to learn the guitar?",
  "How do I repot an orchid?",
  "What does a recursive CTE do in SQL?",
  "When is the best season to visit Japan?",
  "How do vaccines train the immune system?",
  "What is the plot of Moby Dick?",
];
