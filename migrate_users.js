require('dotenv').config();
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createClient } = require('@supabase/supabase-js');

const serviceAccount = require('./niger-market-467f2-firebase-adminsdk-fbsvc-92100ad35d.json');

const firebaseApp = initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore(firebaseApp);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);

// Noms confirmés dans la console Firebase
const ACHETEUR_COLLECTION = 'clients';
const VENDEUR_COLLECTION = 'users';

async function migrateAcheteurs() {
  const snapshot = await db.collection(ACHETEUR_COLLECTION).get();
  console.log(`\n📦 ${ACHETEUR_COLLECTION} : ${snapshot.size} documents trouvés`);

  let success = 0, failed = 0;
  let testPhoneCounter = 1; // génère un faux numéro pour ces comptes de test

  for (const doc of snapshot.docs) {
    const data = doc.data();

    const cleanedUser = {
      uid: data.uid || doc.id,
      email: data.identifiant || null,   // le champ s'appelle "identifiant" côté Firestore
      phone: data.telephone || `TEST${String(testPhoneCounter++).padStart(8, '0')}`, // comptes de test sans vrai téléphone → faux numéro généré
      nom: data.nom || null,
      quartier: data.quartier || null,
      account_type: 'standard',
      created_at: data.dateInscription || new Date().toISOString()
    };

    const { error } = await supabase.from('app_users').insert(cleanedUser);
    if (error) { failed++; console.error(`  ❌ ${doc.id} :`, error.message); }
    else success++;
  }
  console.log(`  ✅ ${success} importés, ❌ ${failed} échoués`);
}

async function migrateVendeurs() {
  // ⚠️ "users" est un nom très générique — comme le projet Firebase mélange plusieurs
  // sous-projets, on filtre sur role == 'fournisseur' (vu dans l'exemple de document)
  // pour éviter d'importer des comptes d'un autre projet par erreur
  const snapshot = await db.collection(VENDEUR_COLLECTION).where('role', '==', 'fournisseur').get();
  console.log(`\n📦 ${VENDEUR_COLLECTION} : ${snapshot.size} documents trouvés`);

  let success = 0, failed = 0;

  for (const doc of snapshot.docs) {
    const data = doc.data();

    const cleanedSupplier = {
      uid: data.uid || doc.id,
      email: data.email || null,
      nom: data.nom || null,
      prenom: data.prenom || null,
      name: `${data.prenom || ''} ${data.nom || ''}`.trim() || 'Fournisseur sans nom',
      phone: data.telephone || null,
      quartier: data.quartier || null,
      ville: data.ville || null,
      photo_url: data.photoProfil || null,
      created_at: data.timestamp || new Date().toISOString()
    };

    const { error } = await supabase.from('suppliers').insert(cleanedSupplier);
    if (error) { failed++; console.error(`  ❌ ${doc.id} :`, error.message); }
    else success++;
  }
  console.log(`  ✅ ${success} importés, ❌ ${failed} échoués`);
}

async function run() {
  console.log('🚀 Migration comptes acheteurs/vendeurs\n');
  await migrateAcheteurs();
  await migrateVendeurs();
  console.log('\n🎉 Terminé. Lance ensuite la requête UPDATE de schema_users_premium.sql pour lier les produits à leurs fournisseurs.');
}

run().catch((err) => console.error('Erreur fatale :', err));