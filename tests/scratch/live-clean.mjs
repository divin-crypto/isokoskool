// Removes every file the temporary test accounts uploaded (run before the SQL
// that deletes those accounts).
//   node scratch/live-clean.mjs
const BASE = 'https://dcpxafpdyclafbmlvztw.supabase.co';
const KEY = 'sb_publishable_HRNoJZOIhQ1UIBRXo6-q5A_kYuN763h';
const UIDS = process.argv.slice(2);
const token = await fetch(BASE + '/auth/v1/token?grant_type=password', {
  method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'adelte@sokoskool.app', password: 'MAB.2010' })
}).then((r) => r.json());
if (!token.access_token) { console.log('login failed', token); process.exit(1); }
const H = { apikey: KEY, Authorization: 'Bearer ' + token.access_token, 'content-type': 'application/json' };
let removed = 0;
for (const root of ['media', 'chat', 'games']) {
  for (const uid of UIDS) {
    const list = await fetch(BASE + '/storage/v1/object/list/files', {
      method: 'POST', headers: H,
      body: JSON.stringify({ prefix: root + '/' + uid, limit: 1000, offset: 0 })
    }).then((r) => r.json());
    const paths = (Array.isArray(list) ? list : []).filter((e) => e.id).map((e) => root + '/' + uid + '/' + e.name);
    if (!paths.length) continue;
    const del = await fetch(BASE + '/storage/v1/object/files', { method: 'DELETE', headers: H, body: JSON.stringify({ prefixes: paths }) });
    console.log(root + '/' + uid, paths.length, 'files ->', del.status);
    removed += paths.length;
  }
}
console.log('removed', removed, 'files');
