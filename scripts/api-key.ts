/**
 * Usage: pnpm api:key <tenant uuid> <actor> [--admin]. Prints a token and its
 * ZG_API_KEYS entry. --admin scopes the key to resolve the tenant's
 * governance escalations (POST /v1/governance/audit/{id}/resolve).
 */
import { newApiKey } from "@zgres/api";

const args = process.argv.slice(2);
const admin = args.includes("--admin");
const [tenant, actor] = args.filter((a) => a !== "--admin");
if (!tenant || !actor) {
  console.error("usage: pnpm api:key <tenant uuid> <actor> [--admin]");
  process.exit(2);
}
const { token, entry } = newApiKey(tenant, actor, { admin });
console.log(`token (give to the client, shown once): ${token}`);
console.log(`ZG_API_KEYS entry (server config):      ${entry}`);
