// node create-admin-regional.js — accès de secours si admin.html est inaccessible
require('dotenv').config();
const readline = require('readline');
const bcrypt = require('bcrypt');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const demander = (q) => new Promise((resolve) => rl.question(q, resolve));

async function main() {
  console.log('=== Création d\'un compte représentant régional ===\n');
  const nom = await demander('Nom du représentant : ');
  const telephone = await demander('Téléphone : ');
  const region = await demander('Région (ex: Zinder, Dosso, Maradi...) : ');
  const code = await demander('Code (8 caractères minimum) : ');

  if (code.length < 8) { console.log('\n❌ Code trop court.'); rl.close(); return; }

  const hash = await bcrypt.hash(code, 12);
  const { data, error } = await supabase
    .from('admins_regionaux')
    .insert({ nom, telephone: telephone.trim(), region, code_hash: hash })
    .select().single();

  if (error) console.log('\n❌ Erreur :', error.message);
  else console.log(`\n✅ Compte créé pour ${data.nom} (${data.region}) — téléphone : ${data.telephone}`);
  rl.close();
}
main();
