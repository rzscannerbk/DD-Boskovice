// Ověření e-mailu vychovatele správcem (když ověřovací e-mail nedorazí).
// Ověří jen e-mail, který je přiřazený k vychovateli v meta/staff.
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const email = (process.env.EMAIL || '').trim().toLowerCase();
if (!email) { console.error('Chybí e-mail.'); process.exit(1); }
initializeApp({ credential: applicationDefault(), projectId: 'dd-boskovice-31bf7' });

const staff = await getFirestore().doc('meta/staff').get();
const staffId = staff.exists ? (staff.data().emails || {})[email] : null;
if (!staffId) { console.error(`Tento e-mail není přiřazený k žádnému vychovateli (Lidé a byty). Nic jsem neověřil.`); process.exit(1); }

let user;
try { user = await getAuth().getUserByEmail(email); }
catch (e) { console.error(`Účet s tímto e-mailem neexistuje – vychovatel si ho musí nejdřív vytvořit (Vytvořit účet).`); process.exit(1); }
if (user.emailVerified) { console.log(`E-mail už ověřený je (${staffId}).`); process.exit(0); }
await getAuth().updateUser(user.uid, { emailVerified: true });
console.log(`Hotovo: účet vychovatele ${staffId} je ověřený. Ať v aplikaci klepne na „Už jsem ověřil(a)“.`);
