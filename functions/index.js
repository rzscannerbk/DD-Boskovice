// Služby DD Boskovice – push notifikace (Firebase Cloud Messaging)
// notifs/{id}            → adresát (výměny, doprovod, rozpis, volno, změna směny)
// swaps (každých 15 min) → zrušení žádostí starších 2 dnů nebo s prošlým termínem
// roster (denně v 19:00) → připomínka zítřejší služby
// myEvents (každou minutu) → připomínka vlastní události jen jejímu majiteli
// chats/{tid}/msgs/{id}  → Všichni / soukromé / vlákno služby (kdo ten den slouží)
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest } = require('firebase-functions/v2/https');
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
// vychovatelé s právy správce dostávají i notifikace pro správce – musí odpovídat ADMIN_STAFF v index.html
const ADMIN_STAFF = ['petrasova'];
async function push(ids, msg, from, ownOnly) {
  if (ids.includes('admin')) ids = [...ids, ...ADMIN_STAFF];
  ids = [...new Set(ids.filter(Boolean))];
  if (!ids.length) return;
  const docs = [];
  for (let i = 0; i < ids.length; i += 30) {
    const part = ids.slice(i, i + 30);
    const [a, b] = await Promise.all([db.collection('pushTokens').where('staff', 'in', part).get(), ownOnly ? Promise.resolve({ docs: [] }) : db.collection('pushTokens').where('as', 'in', part).get()]);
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

// nadpis a kam notifikace otevře – podle typu oznámení
const NT = {
  swap: ['Výměna služby', '/?tab=swaps'],
  event: ['Akce a doprovod', '/?tab=swaps'],
  info: ['Rozpis služeb', '/?tab=home'],
  volno: ['Zadání volna', '/?tab=home'],
  shift: ['Změna směny', '/?tab=home']
};
exports.pushNotif = onDocumentCreated('notifs/{id}', async e => {
  const n = e.data && e.data.data(); if (!n || !n.to) return;
  const [title, url] = NT[n.type] || ['Služby DD', '/'];
  await push([n.to], { title, body: n.text, url, tag: 'n-' + e.params.id });
});

// datum a čas v Praze
const prgDay = (t = Date.now()) => new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' }); // RRRR-MM-DD
function prgMs(key, h) { // RRRR-MM-DD + hodina (desetinně) v pražském čase → ms
  const [y, m, d] = key.split('-').map(Number), guess = Date.UTC(y, m - 1, d) + Math.round(h * 60) * 60000;
  const off = new Date(guess).toLocaleString('en-US', { timeZone: 'Europe/Prague', hour12: false, hour: '2-digit' }) - new Date(guess).getUTCHours();
  return guess - ((off + 24) % 24) * 3600e3;
}
const dmTxt = k => { const [, m, d] = k.split('-').map(Number); return `${d}. ${m}.`; };

// výměny: žádost starší než 2 dny nebo s prošlým termínem se sama zruší, žadatel i žádaný dostanou notifikaci
exports.expireSwaps = onSchedule({ schedule: 'every 15 minutes', timeZone: 'Europe/Prague', region: 'europe-west1' }, async () => {
  const now = Date.now(), snap = await db.collection('swaps').where('status', '==', 'pending').get();
  if (snap.empty) return;
  const { name } = await staffInfo();
  for (const d of snap.docs) {
    const sw = d.data();
    const starts = [[sw.fromDate, sw.fromLabel], [sw.toDate, sw.toLabel]].filter(x => x[0]).map(([k, l]) => { const t = parseT(l); return prgMs(k, t ? t[0] : 0); });
    const old = now - (sw.created || 0) > 2 * 864e5, past = starts.some(t => now >= t);
    if (!old && !past) continue;
    await d.ref.update({ status: 'expired', decided: now });
    const why = past ? 'termín směny už prošel' : 'nikdo ji do 2 dnů nevyřídil';
    const text = `Žádost o výměnu se zrušila (${why}): ${name(sw.from)} ${dmTxt(sw.fromDate)} ⇄ ${name(sw.to)}${sw.toDate ? ' ' + dmTxt(sw.toDate) : ''}`;
    for (const to of [sw.from, sw.to].filter(Boolean)) { const r = db.collection('notifs').doc(); await r.set({ id: r.id, to, type: 'swap', ref: d.id, text, created: now, read: false }); }
  }
});

// připomínka služby den předem v 19:00 – jen tomu, kdo zítra slouží (ze zveřejněného rozpisu)
const DOW = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
exports.remindShifts = onSchedule({ schedule: '0 19 * * *', timeZone: 'Europe/Prague', region: 'europe-west1' }, async () => {
  const k = prgDay(Date.now() + 12 * 3600e3), [y, m, d] = k.split('-').map(Number);
  const r = await db.doc(`roster/${y}-${String(m).padStart(2, '0')}`).get(); if (!r.exists) return;
  const ent = r.data().entries || {}, { list } = await staffInfo();
  const dow = DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  for (const p of list) {
    const e = (ent[p.id] || {})[String(d)]; if (!isShift(e)) continue;
    const byt = Number(e.byt) || p.byt || 0, t = String(e.time || '').replace(/\./g, ':').replace(/\s*[-–]\s*/, '–');
    try { await push([p.id], { title: 'Zítra máš službu', body: `${dow} ${d}. ${m}. · ${byt ? 'Byt ' + byt + ' · ' : ''}${t}`, url: '/?tab=home', tag: 'shift-' + k }, null, true); }
    catch (err) { console.warn('remind', p.id, err.message); }
  }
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

// připomínky vlastních událostí: myEvents/{id}.remindAt (ms) <= teď → notifikace majiteli, pak remindAt smazat
exports.remindMyEvents = onSchedule({ schedule: 'every 1 minutes', timeZone: 'Europe/Prague', region: 'europe-west1' }, async () => {
  const now = Date.now();
  const snap = await db.collection('myEvents').where('remindAt', '<=', now).limit(200).get();
  for (const d of snap.docs) {
    const e = d.data();
    try {
      if (now - e.remindAt < 6 * 3600e3) { // starší než 6 h už neposílat
        const [y, m, day] = String(e.date || '').split('-').map(Number);
        const when = (day ? `${day}. ${m}.` : '') + (e.from ? ` v ${e.from}` : ' (celý den)');
        await push([e.owner], { title: 'Připomínka: ' + (e.title || 'Moje událost'), body: when + (e.note ? ' · ' + e.note : ''), url: '/?mev=' + d.id, tag: 'mev-' + d.id }, null, true);
      }
    } catch (err) { console.warn('mev', d.id, err.message); }
    await d.ref.update({ remindAt: admin.firestore.FieldValue.delete(), remindedAt: now });
  }
});

// odběr kalendáře: /ical/<token>.ics → služby, dovolené, doprovody a vlastní události jednoho vychovatele
// token je tajný (calTokens/{token} = { owner }); jména dětí ani poznámky k akcím se do kalendáře nedávají
const EVL = { zubar: 'Zubař', doktor: 'Doktor', logopedie: 'Logopedie', ospod: 'OSPOD', psycholog: 'Psycholog', jine: 'Akce' };
const VTZ = ['BEGIN:VTIMEZONE', 'TZID:Europe/Prague', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0200', 'TZNAME:CEST', 'DTSTART:19700329T020000', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', 'TZNAME:CET', 'DTSTART:19701025T030000', 'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD', 'END:VTIMEZONE'];
const icEsc = v => String(v || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const pad2 = n => String(n).padStart(2, '0');
function icLocal(y, m, d, h) { const dt = new Date(Date.UTC(y, m - 1, d) + Math.round(h * 60) * 60000); return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}00`; }
function icDate(y, m, d) { const dt = new Date(Date.UTC(y, m - 1, d)); return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}`; }
function icFold(line) { const out = []; let l = line; while (Buffer.byteLength(l) > 74) { let i = 74; while (Buffer.byteLength(l.slice(0, i)) > 74) i--; out.push(l.slice(0, i)); l = ' ' + l.slice(i); } out.push(l); return out.join('\r\n'); }
function parseT(t) { const m = String(t || '').match(/(\d{1,2})[.:,](\d{2})\s*[-–]\s*(\d{1,2})[.:,](\d{2})/); if (!m) return null; const a = +m[1] + +m[2] / 60; let b = +m[3] + +m[4] / 60; if (b <= a) b += 24; return [a, b]; }
exports.ical = onRequest({ region: 'europe-west1', invoker: 'public', cors: false }, async (req, res) => {
  try {
    const token = String((req.path.split('/').pop() || req.query.t || '')).replace(/\.ics$/, '');
    if (!/^[A-Za-z0-9]{16,64}$/.test(token)) { res.status(404).send('Not found'); return; }
    const tk = await db.doc('calTokens/' + token).get();
    if (!tk.exists) { res.status(404).send('Not found'); return; }
    const owner = tk.data().owner;
    const { list } = await staffInfo(); const me = list.find(p => p.id === owner) || { name: '', byt: 0 };
    const now = new Date(), lines = [];
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const ev = (uid, props) => { lines.push('BEGIN:VEVENT', 'UID:' + uid + '@dd-boskovice', 'DTSTAMP:' + stamp, ...props, 'END:VEVENT'); };
    // minulý, aktuální a dva další měsíce
    for (let k = -1; k <= 2; k++) {
      const dt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k, 1)), y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, ym = `${y}-${pad2(m)}`;
      const r = await db.doc('roster/' + ym).get(); if (!r.exists) continue;
      const E = (r.data().entries || {})[owner] || {};
      for (const [d, e] of Object.entries(E)) {
        if (!e) continue; const t = parseT(e.time), byt = +e.byt || me.byt || 0;
        if (t) ev(`s-${owner}-${ym}-${d}`, ['DTSTART;TZID=Europe/Prague:' + icLocal(y, m, +d, t[0]), 'DTEND;TZID=Europe/Prague:' + icLocal(y, m, +d, t[1]), 'SUMMARY:' + icEsc(`Služba${byt ? ' · Byt ' + byt : ''}`), 'DESCRIPTION:' + icEsc(`${String(e.time).replace('-', '–')} · přímá ${+e.pvvc || 0} h + související ${+e.ps || 0} h`), 'TRANSP:OPAQUE']);
        else if (+e.nahr > 0 || e.note === 'D') ev(`d-${owner}-${ym}-${d}`, ['DTSTART;VALUE=DATE:' + icDate(y, m, +d), 'DTEND;VALUE=DATE:' + icDate(y, m, +d + 1), 'SUMMARY:Dovolená', 'TRANSP:TRANSPARENT']);
      }
    }
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    const evs = await db.collection('events').where('with', '==', owner).get();
    for (const d of evs.docs) {
      const e = d.data(); if (!e.date || e.date < from) continue; const [y, m, dd] = e.date.split('-').map(Number), x = String(e.time || '').match(/(\d{1,2}):(\d{2})/); if (!x) continue;
      const h = +x[1] + +x[2] / 60;
      ev('e-' + d.id, ['DTSTART;TZID=Europe/Prague:' + icLocal(y, m, dd, h), 'DTEND;TZID=Europe/Prague:' + icLocal(y, m, dd, h + 1.5), 'SUMMARY:' + icEsc(`Doprovod: ${EVL[e.type] || 'Akce'}${e.byt ? ' · Byt ' + e.byt : ''}`), ...(e.place ? ['LOCATION:' + icEsc(e.place)] : [])]);
    }
    const mine = await db.collection('myEvents').where('owner', '==', owner).get();
    for (const d of mine.docs) {
      const e = d.data(); if (!e.date || e.date < from) continue; const [y, m, dd] = e.date.split('-').map(Number);
      const fx = String(e.from || '').match(/(\d{1,2}):(\d{2})/), tx = String(e.to || '').match(/(\d{1,2}):(\d{2})/);
      const props = fx ? ['DTSTART;TZID=Europe/Prague:' + icLocal(y, m, dd, +fx[1] + +fx[2] / 60), 'DTEND;TZID=Europe/Prague:' + icLocal(y, m, dd, tx ? +tx[1] + +tx[2] / 60 : +fx[1] + +fx[2] / 60 + 1)] : ['DTSTART;VALUE=DATE:' + icDate(y, m, dd), 'DTEND;VALUE=DATE:' + icDate(y, m, dd + 1)];
      ev('m-' + d.id, [...props, 'SUMMARY:' + icEsc(e.title || 'Moje událost'), ...(e.note ? ['DESCRIPTION:' + icEsc(e.note)] : [])]);
    }
    const head = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sluzby DD Boskovice//CS', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:' + icEsc('Služby DD – ' + (me.name || '')), 'X-WR-TIMEZONE:Europe/Prague', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H', ...VTZ];
    const body = [...head, ...lines, 'END:VCALENDAR'].map(icFold).join('\r\n') + '\r\n';
    res.set('Content-Type', 'text/calendar; charset=utf-8');
    res.set('Content-Disposition', 'inline; filename="sluzby-dd.ics"');
    res.set('Cache-Control', 'private, max-age=300');
    res.status(200).send(body);
  } catch (e) { console.error('ical', e); res.status(500).send('Error'); }
});
