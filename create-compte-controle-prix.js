// ============================================
// create-compte-controle-prix.js
// Lancer avec : node create-compte-controle-prix.js
// Jamais appelé depuis le site — la création d'un compte RECA ou association
// avicole passe uniquement par toi, comme pour les comptes admin.
// ============================================
require('dotenv').config();
const readline = require('readline');
const bcrypt = require('bcrypt');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function demander(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

async function main() {
  console.log('=== Création d\'un compte de contrôle des prix ===\n');

  const nom = await demander('Nom de l\'organisme (ex: RECA, Association Avicole du Niger) : ');
  const email = await demander('Email : ');
  const typeMarche = await demander('Type de marché (agricole / avicole) : ');
  const motDePasse = await demander('Mot de passe (8 caractères minimum) : ');

  if (!['agricole', 'avicole'].includes(typeMarche)) {
    console.log('\n❌ Type invalide. Utilise exactement : agricole ou avicole.');
    rl.close();
    return;
  }
  if (motDePasse.length < 8) {
    console.log('\n❌ Mot de passe trop court (8 caractères minimum).');
    rl.close();
    return;
  }

  const hash = await bcrypt.hash(motDePasse, 12);

  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .insert({ nom, email: email.trim().toLowerCase(), mot_de_passe_hash: hash, type_marche: typeMarche })
    .select()
    .single();

  if (error) {
    console.log('\n❌ Erreur :', error.message);
  } else {
    console.log(`\n✅ Compte créé pour ${data.nom} (${data.type_marche}) — email : ${data.email}`);
  }
  rl.close();
}

main();
