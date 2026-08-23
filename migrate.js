require('dotenv').config();
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createClient } = require('@supabase/supabase-js');

const serviceAccount = require('./niger-market-467f2-firebase-adminsdk-fbsvc-92100ad35d.json');

const firebaseApp = initializeApp({
  credential: cert(serviceAccount)
});

const db = getFirestore(firebaseApp);
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY);

function parseNumeric(rawValue) {
  if (typeof rawValue === 'number') return rawValue;
  if (!rawValue) return null;
  const cleaned = String(rawValue).replace(/[^\d.,]/g, '').replace(',', '.');
  const parsed = parseFloat(cleaned);
  return isNaN(parsed) ? null : parsed;
}

const collections = [
  {
    name: 'posteAnimaux',
    category: 'animal',
    getUnit: () => 'unite',
    getStock: () => null,
    specificFields: ['age', 'race', 'sexe', 'typeCategorie']
  },
  {
    name: 'posteVégétaux',
    category: 'vegetal',
    getUnit: (d) => d.typePrix || 'unite',
    getStock: () => null,
    specificFields: ['dateRecolte', 'dureeFraicheur', 'typePrix']
  },
  {
    name: 'posteCéréales',
    category: 'cereale',
    getUnit: (d) => d.uniteVente || 'unite',
    getStock: (d) => parseNumeric(d.stock),
    specificFields: ['categorie', 'forme', 'uniteVente']
  },
  {
    name: 'posteFruitsDeMer',
    category: 'fruits_de_mer',
    getUnit: () => 'unite',
    getStock: (d) => parseNumeric(d.quantite),
    specificFields: ['categorie', 'etat', 'origine']
  },
  {
    name: 'posteVolaille',
    category: 'volaille',
    getUnit: () => 'unite',
    getStock: (d) => parseNumeric(d.quantite),
    specificFields: ['age', 'categorieType', 'poids', 'typeVente']
  }
];

async function migrateCollection({ name, category, getUnit, getStock, specificFields }) {
  const snapshot = await db.collection(name).get();
  console.log(`\n📦 ${name} : ${snapshot.size} documents trouvés`);

  if (snapshot.size === 0) {
    console.warn(`  ⚠️  Aucun document trouvé — vérifie le nom exact de la collection "${name}"`);
    return;
  }

  let success = 0;
  let failed = 0;

  for (const doc of snapshot.docs) {
    const data = doc.data();

    const attributes = {};
    for (const field of specificFields) {
      if (data[field] !== undefined) attributes[field] = data[field];
    }

    const cleanedProduct = {
      name: data.nom || 'Sans nom',
      category: category,
      unit: getUnit(data),
      price: parseNumeric(data.prix),
      prix_initial: parseNumeric(data.prixInitial),
      prix_promo: parseNumeric(data.prixPromo),
      promotion: data.promotion === true,
      date_fin_promo: data.dateFinPromo || null,
      stock: getStock(data),
      image_url: data.image || null,
      contact: data.contact || null,
      vendeur_uid: data.vendeurUid || null,
      vendeur_nom: data.vendeurNom || null,
      fournisseur_nom: data.fournisseur || null,
      ville: data.ville || null,
      source_collection: name,
      source_doc_id: doc.id,
      attributes: Object.keys(attributes).length > 0 ? attributes : null
    };

    const { error } = await supabase.from('products').insert(cleanedProduct);

    if (error) {
      failed++;
      console.error(`  ❌ Erreur sur ${doc.id} :`, error.message);
    } else {
      success++;
    }
  }

  console.log(`  ✅ ${success} importés, ❌ ${failed} échoués`);
}

async function migrateAll() {
  console.log('🚀 Début de la migration Firestore → Supabase\n');
  for (const collectionConfig of collections) {
    await migrateCollection(collectionConfig);
  }
  console.log('\n🎉 Migration terminée.');
}

migrateAll().catch((err) => {
  console.error('Erreur fatale pendant la migration :', err);
});