// Služby DD Boskovice – push notifikace (Firebase Cloud Messaging)
// notifs/{id}            → adresát (výměny, doprovod)
// chats/{tid}/msgs/{id}  → Všichni / soukromé / vlákno služby (kdo ten den slouží)
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

admin.initializeApp();
setGlobalOptions({ region: 'europe-west1', maxInstances: 5 });
const db = admin.firestore();

const BAD = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'];

async function staffInfo() {
  const s = await db.doc('meta/staff').get();
  const list = (s.exists && s.data().list) || [];
  return { list, name: id => id === 'admin' ? 'Správce' : (list.find(p => p.id === id) || {}).name || 'Někdo' };
}

// pošle data-zprávu všem zařízením vybraných lidí; neplatné tokeny smaže
// zařízení správce v náhledu „Zobrazit jako“ (pole as) dostává i notifikace toho, za koho se dívá
async function push(ids, msg, from) {
  ids = [...new Set(ids.filter(Boolean))];
  if (!ids.length) return;
  const docs = [];
  for (let i = 0; i < ids.length; i += 30) {
    const part = ids.slice(i, i + 30);
    const [a, b] = await Promise.all([db.collection('pushTokens').where('staff', 'in', part).get(), db.collection('pushTokens').where('as', 'in', part).get()]);
    for (const d of [...a.docs, ...b.docs]) if (!docs.some(x => x.id === d.id) && (!from || d.data().staff !== from)) docs.push(d);
  }
  if (!docs.length) return;
  const data = { title: String(msg.title || 'Služby DD'), body: String(msg.body || '').slice(0, 180), url: String(msg.url || '/'), tag: String(msg.tag || '') };
  const tokens = docs.map(d => d.id);
  for (let i = 0; i < tokens.length; i += 500) {
    const part = tokens.slice(i, i + 500);
    const r = await admin.messaging().sendEachForMulticast({ tokens: part, data, webpush: { headers: { Urgency: 'high', TTL: '86400' } } });
    await Promise.all(r.responses.map((x, j) => !x.success && BAD.includes(x.error?.code) ? db.collection('pushTokens').doc(part[j]).delete().catch(() => {}) : null));
  }
}

exports.pushNotif = onDocumentCreated('notifs/{id}', async e => {
  const n = e.data && e.data.data(); if (!n || !n.to) return;
  await push([n.to], { title: n.type === 'swap' ? 'Výměna služby' : 'Akce a doprovod', body: n.text, url: '/?tab=swaps', tag: 'n-' + e.params.id });
});

const isShift = x => !!x && ((typeof x.time === 'string' && /\d[.:]\d\d\s*[-–]\s*\d/.test(x.time)) || Number(x.pvvc) > 0);

exports.pushChat = onDocumentCreated('chats/{tid}/msgs/{mid}', async e => {
  const m = e.data && e.data.data(); if (!m || !m.from) return;
  const tid = e.params.tid, { list, name } = await staffInfo();
  const from = name(m.from), body = m.text ? m.text : (m.image ? '📷 Fotka' : m.sticker ? 'poslal(a) samolepku' : '');
  let to = [], title = from;
  if (tid === 'vsichni') { to = [...list.map(p => p.id), 'admin']; title = `Všichni · ${from}`; }
  else if (tid.startsWith('dm_')) { const t = await db.doc('chats/' + tid).get(); to = (t.exists && t.data().members) || []; }
  else if (/^d_\d{4}-\d{2}-\d{2}$/.test(tid)) {
    const [y, mo, d] = tid.slice(2).split('-');
    const r = await db.doc(`roster/${y}-${mo}`).get(), ent = (r.exists && r.data().entries) || {};
    to = list.map(p => p.id).filter(id => isShift((ent[id] || {})[String(+d)]));
    title = `Služba ${+d}. ${+mo}. · ${from}`;
  } else return;
  to = to.filter(id => id && id !== m.from);
  // ztlumené chaty (chatPrefs/{id}.muted[tid]) notifikaci nedostanou
  if (to.length) {
    const prefs = await db.getAll(...to.map(id => db.doc('chatPrefs/' + id)));
    const muted = new Set(prefs.filter(d => d.exists && (d.data().muted || {})[tid]).map(d => d.id));
    to = to.filter(id => !muted.has(id));
  }
  const fw = m.fwd ? 'Přeposláno: ' : '';
  await push(to, { title, body: fw + body, url: '/?chat=' + encodeURIComponent(tid), tag: 'c-' + tid }, m.from);
});
