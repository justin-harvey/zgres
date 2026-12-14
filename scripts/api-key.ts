/** Usage: pnpm api:key <tenant uuid> <actor>. Prints a token and its ZG_API_KEYS entry. */
import { newApiKey } from "@zgres/api";

const [tenant, actor] = process.argv.slice(2);
if (!tenant || !actor) {
  console.error("usage: pnpm api:key <tenant uuid> <actor>");
  process.exit(2);
}
const { token, entry } = newApiKey(tenant, actor);
console.log(`token (give to the client, shown once): ${token}`);
console.log(`ZG_API_KEYS entry (server config):      ${entry}`);
