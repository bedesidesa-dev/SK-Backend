// ============================================
// create-admin.js
// Lancer avec : node create-admin.js
// Ce script n'est JAMAIS appelé depuis le site — c'est la seule façon de créer
// un compte administrateur, exactement comme demandé (la création passe par toi).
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
  console.log('=== Création d\'un compte administrateur Sarkin Kasuwa ===\n');

  const nom = await demander('Nom complet : ');
  const email = await demander('Email : ');
  const role = await demander('Rôle (DG / PDG / comptable) : ');
  const motDePasse = await demander('Mot de passe (12 caractères minimum recommandé) : ');

  if (!['DG', 'PDG', 'comptable'].includes(role)) {
    console.log('\n❌ Rôle invalide. Utilise exactement : DG, PDG ou comptable.');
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
    .from('comptes_admin')
    .insert({ nom, email, mot_de_passe_hash: hash, role })
    .select()
    .single();

  if (error) {
    console.log('\n❌ Erreur :', error.message);
  } else {
    console.log(`\n✅ Compte créé pour ${data.nom} (${data.role}). Il peut maintenant se connecter sur admin-connexion.html.`);
  }

  rl.close();
}

main();
