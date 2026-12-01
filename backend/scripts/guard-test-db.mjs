/**
 * Refuse to run test:pg / migrate:test against a database that is not a
 * throwaway local one. Run BEFORE those commands, with the same
 * --env-file-if-exists flag, so it judges exactly the env they will see.
 *
 * Why it exists: on 2026-12-01 the repo-root .env pointed TEST_DATABASE_URL at
 * 127.0.0.1:5432 — meant as the SSH tunnel to Lightsail, but 5432 is the local
 * Postgres service port, so the tunnel never bound there and the suite hit the
 * wrong server (40 false failures). Worse failure mode: a tunnel that DID bind
 * would let the suite write test rows into a database on the production box.
 *
 * Override for a deliberate exception: ALLOW_NONLOCAL_TEST_DB=1.
 */

// Hosts that can only ever mean "this machine".
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// 5432: the local postgresql-x64-18 service (holds 1on1_sb's oneonone_dev).
// 15432: the documented SSH-tunnel port to the Lightsail box — localhost-shaped
// but production underneath, so a localhost check alone would wave it through.
const BLOCKED_PORTS = new Set(['5432', '15432']);

// Explicit opt-out wins; anything else must pass every check below.
if (process.env.ALLOW_NONLOCAL_TEST_DB === '1') process.exit(0);

// Both matter: the suite reads TEST_DATABASE_URL, and the server child it
// spawns inherits DATABASE_URL — either one pointing at prod is a write to prod.
const problems = [];
for (const name of ['TEST_DATABASE_URL', 'DATABASE_URL']) {
  // Unset is fine: PG suites skip visibly and memory mode needs no URL.
  const raw = process.env[name];
  if (!raw) continue;
  // URL() parses postgres:// like any scheme; a garbage value is itself a refusal.
  let url;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name} is not a parseable URL`);
    continue;
  }
  // libpq's default port when the URL omits one, so "no port" is judged as 5432.
  const port = url.port || '5432';
  // Report host:port only — never the password inside the URL.
  if (!LOCAL_HOSTS.has(url.hostname)) problems.push(`${name} host ${url.hostname} is not local`);
  if (BLOCKED_PORTS.has(port)) problems.push(`${name} uses port ${port} (local service or prod tunnel)`);
}

// Non-zero exit is what stops the `&&` chain in package.json before any query.
if (problems.length) {
  console.error('[guard-test-db] refusing to run:\n  ' + problems.join('\n  '));
  console.error('  Point both URLs at a throwaway cluster (e.g. localhost:55432),');
  console.error('  or set ALLOW_NONLOCAL_TEST_DB=1 if you really mean it.');
  process.exit(1);
}
