require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);

const app = express();
app.use(cors()); // autorise le frontend (servi sur un autre port) à appeler cette API
app.use(express.json());

// ============================================
// PRODUITS
// ============================================

// GET /products?category=animal&ville=Niamey (les deux optionnels)
// Supprime définitivement tout poste dont la date d'expiration (fraîcheur/péremption) est dépassée
async function nettoyerProduitsExpires() {
  await supabase.from('products').delete().not('expire_le', 'is', null).lt('expire_le', new Date().toISOString());
}

// GET /products/premium-aleatoire — 5 produits Premium tirés au sort, stables pendant 1h
// (même sélection pour tout le monde pendant l'heure en cours, change à l'heure suivante —
// calculé à la volée avec une graine dérivée de l'heure, sans rien stocker en base)
app.get('/products/premium-aleatoire', async (req, res) => {
  await nettoyerProduitsExpires();
  const { data } = await supabase
    .from('products')
    .select('*, suppliers!inner(id, name, plan, photo_profil_url)')
    .eq('suppliers.plan', 'premium')
    .eq('est_evenement', false);

  const produits = (data || []).map(({ contact, ...r }) => r);
  if (!produits.length) return res.json([]);

  const heureActuelle = Math.floor(Date.now() / 3600000); // change automatiquement chaque heure
  let graine = heureActuelle;
  function prochainAleatoire() {
    graine = (graine * 1664525 + 1013904223) % 4294967296;
    return graine / 4294967296;
  }

  const melange = produits.slice();
  for (let i = melange.length - 1; i > 0; i--) {
    const j = Math.floor(prochainAleatoire() * (i + 1));
    [melange[i], melange[j]] = [melange[j], melange[i]];
  }
  res.json(melange.slice(0, 5));
});

app.get('/products', async (req, res) => {
  await nettoyerProduitsExpires();
  const { category, ville, type_vente } = req.query;

  // On inclut le plan du fournisseur (pour trier Premium en premier côté frontend),
  // mais JAMAIS son contact/téléphone — select() ne demande que "plan"
  // .eq('statut','publie') : les pré-postes créés par un représentant régional restent
  // invisibles tant qu'ils ne sont pas explicitement publiés (ou remis "en veille")
  let query = supabase.from('products').select('*, suppliers(id, nom, prenom, name, plan, photo_profil_url)').eq('statut', 'publie');
  if (category) query = query.eq('category', category);
  if (ville) query = query.eq('ville', ville);
  if (type_vente) query = query.eq('type_vente', type_vente);

  const { data, error } = await query;
  if (error) return res.status(500).json({ erreur: error.message });

  // Sécurité supplémentaire : on retire explicitement tout champ contact avant renvoi
  const donneesSures = (data || []).map(({ contact, ...reste }) => reste);
  res.json(donneesSures);
});

// GET /zone-b2b — réservé côté frontend aux acheteurs Diamond : produits des vendeurs
// Professionnelle et Premium uniquement (jamais Standard), jamais le contact
app.get('/zone-b2b', async (req, res) => {
  await nettoyerProduitsExpires();
  const { category, ville, prix_max } = req.query;

  let query = supabase
    .from('products')
    .select('*, suppliers!inner(id, name, plan, photo_profil_url)')
    .in('suppliers.plan', ['professionnelle', 'premium'])
    .eq('est_evenement', false);
  if (category) query = query.eq('category', category);
  if (ville) query = query.eq('ville', ville);
  if (prix_max) query = query.lte('price', prix_max);

  const { data, error } = await query;
  if (error) return res.status(500).json({ erreur: error.message });
  res.json((data || []).map(({ contact, ...reste }) => reste));
});

// POST /products — création réelle d'un produit par un vendeur (via poster-produit.html)
// ⚠️ RÈGLES DE SÉCURITÉ ALIMENTAIRE — basées sur des recherches agronomiques et sanitaires réelles,
// imposées ici et nulle part ailleurs, pour protéger les acheteurs ET la plateforme juridiquement.
// Les revendeurs (contrairement aux producteurs) disposent souvent d'un vrai lieu de stockage —
// leurs plafonds sont donc un peu plus généreux. Exception volontaire : les deux fenêtres les plus
// sensibles (poisson frais, lait non pasteurisé) ne bougent JAMAIS, le risque sanitaire y est lié
// à la nature du produit lui-même, pas à la capacité de stockage déclarée par le vendeur.
const LIMITES_SECURITE = {
  vegetal: { max_duree_fraicheur_jours: 20, max_duree_fraicheur_jours_revendeur: 35 },
  fruits_de_mer: { max_duree_fraicheur_frais: 3, max_duree_fraicheur_congele: 180 }, // jamais prolongé
  produit_mix: { champ_obligatoire: 'composition', max_jours_peremption: 180, max_jours_peremption_revendeur: 240, allergenes_obligatoires: true },
  transforme: { champ_obligatoire: 'ingredients', max_jours_peremption: 90, max_jours_peremption_revendeur: 135, allergenes_obligatoires: true },
  jus_naturel: { champ_obligatoire: 'typeJus', max_jours_peremption: 30, max_jours_peremption_revendeur: 45, allergenes_obligatoires: true },
  produit_laitier: { champ_obligatoire: 'typeProduit', max_jours_si_non_pasteurise: 2, max_jours_si_pasteurise: 21, max_jours_si_pasteurise_revendeur: 30 } // non pasteurisé jamais prolongé
};

app.post('/products', async (req, res) => {
  const {
    supplier_id, name, category, price, unit, stock, image_url, ville, description,
    attributes, duree_fraicheur_jours, date_peremption, allergenes, declaration_exactitude, type_vente, type_vendeur
  } = req.body;

  if (!supplier_id || !name || !category || !price || !image_url) {
    return res.status(400).json({ erreur: 'Fournisseur, nom, catégorie, prix et image sont obligatoires' });
  }

  const estRevendeur = type_vendeur === 'revendeur';

  const { data: vendeur } = await supabase.from('suppliers').select('types_produits').eq('id', supplier_id).single();
  if (!vendeur || !(vendeur.types_produits || []).includes(category)) {
    return res.status(403).json({ erreur: 'Ce compte n\'est pas autorisé à poster dans cette catégorie' });
  }

  const limites = LIMITES_SECURITE[category];
  const attrs = attributes || {};

  // ---------- Règles communes : ingrédients + allergènes obligatoires pour les produits transformés/mix/jus ----------
  if (limites?.champ_obligatoire && !attrs[limites.champ_obligatoire]) {
    return res.status(400).json({ erreur: `Le champ "${limites.champ_obligatoire}" est obligatoire pour cette catégorie (transparence envers les acheteurs)` });
  }
  if (limites?.allergenes_obligatoires) {
    if (!Array.isArray(allergenes) || allergenes.length === 0) {
      return res.status(400).json({ erreur: 'Déclare les allergènes présents, ou "Aucun allergène connu" — obligatoire pour ce type de produit' });
    }
    if (!declaration_exactitude) {
      return res.status(400).json({ erreur: 'Tu dois certifier l\'exactitude de la composition déclarée avant de publier' });
    }
  }

  // ---------- Plafonds de fraîcheur/péremption — jamais laissés au client, calculés et vérifiés ici ----------
  let expire_le = null;

  if (category === 'vegetal' && duree_fraicheur_jours) {
    const jours = parseInt(duree_fraicheur_jours);
    const plafondVegetal = estRevendeur ? limites.max_duree_fraicheur_jours_revendeur : limites.max_duree_fraicheur_jours;
    if (jours > plafondVegetal) {
      return res.status(400).json({ erreur: `Durée de fraîcheur irréaliste : ${plafondVegetal} jours maximum ${estRevendeur ? 'pour un revendeur' : 'pour un producteur'} (même les plus résistants comme les pommes de terre ne dépassent pas ce seuil)` });
    }
    expire_le = new Date(Date.now() + jours * 24 * 60 * 60 * 1000).toISOString();
  }

  if (category === 'fruits_de_mer' && duree_fraicheur_jours) {
    const jours = parseInt(duree_fraicheur_jours);
    const plafond = attrs.etat === 'Congelé' ? limites.max_duree_fraicheur_congele : limites.max_duree_fraicheur_frais;
    if (jours > plafond) {
      return res.status(400).json({ erreur: `Durée irréaliste pour un produit ${attrs.etat || 'frais'} : ${plafond} jours maximum` });
    }
    expire_le = new Date(Date.now() + jours * 24 * 60 * 60 * 1000).toISOString();
  }

  if (['produit_mix', 'transforme', 'jus_naturel'].includes(category) && date_peremption) {
    const joursRestants = Math.ceil((new Date(date_peremption) - Date.now()) / (24 * 60 * 60 * 1000));
    const plafondPeremption = estRevendeur ? limites.max_jours_peremption_revendeur : limites.max_jours_peremption;
    if (joursRestants > plafondPeremption) {
      return res.status(400).json({ erreur: `Date de péremption trop éloignée : ${plafondPeremption} jours maximum ${estRevendeur ? 'pour un revendeur' : ''} pour ce type de produit sans conservation industrielle` });
    }
    expire_le = new Date(date_peremption).toISOString();
  }

  if (category === 'produit_laitier') {
    if (!attrs.pasteurise) {
      return res.status(400).json({ erreur: 'Précise si le produit est pasteurisé ou non — obligatoire (risque sanitaire du lait cru : listériose, brucellose)' });
    }
    if (date_peremption) {
      const joursRestants = Math.ceil((new Date(date_peremption) - Date.now()) / (24 * 60 * 60 * 1000));
      const plafond = attrs.pasteurise === 'Non'
        ? limites.max_jours_si_non_pasteurise // jamais prolongé, même pour un revendeur
        : (estRevendeur ? limites.max_jours_si_pasteurise_revendeur : limites.max_jours_si_pasteurise);
      if (joursRestants > plafond) {
        return res.status(400).json({ erreur: `Durée trop longue pour un produit ${attrs.pasteurise === 'Non' ? 'non pasteurisé (risque sanitaire élevé)' : 'laitier pasteurisé'} : ${plafond} jours maximum` });
      }
      expire_le = new Date(date_peremption).toISOString();
    }
    if (attrs.chaineFroid !== true) {
      return res.status(400).json({ erreur: 'Tu dois confirmer que la chaîne du froid est respectée pour poster un produit laitier' });
    }
  }

  const { data, error } = await supabase
    .from('products')
    .insert({
      supplier_id, name, category, price, unit: unit || 'unite', stock: stock ?? null,
      image_url, ville: ville || null, description: description || null, attributes: attrs, expire_le,
      allergenes: allergenes || [], declaration_exactitude: !!declaration_exactitude,
      type_vente: ['gros', 'detail'].includes(type_vente) ? type_vente : 'detail',
      type_vendeur: estRevendeur ? 'revendeur' : 'producteur'
    })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// GET /products/:id
// GET /suppliers/:id/profil-public — infos partageables uniquement, jamais le contact/téléphone
app.get('/suppliers/:id/profil-public', async (req, res) => {
  const { data: vendeur, error } = await supabase
    .from('suppliers')
    .select('id, nom, prenom, name, plan, photo_profil_url, ville, types_produits, plan_since')
    .eq('id', req.params.id)
    .single();
  if (error) return res.status(404).json({ erreur: 'Vendeur introuvable' });

  const { data: produits } = await supabase
    .from('products')
    .select('*')
    .eq('supplier_id', req.params.id);
  const produitsSurs = (produits || []).map(({ contact, ...reste }) => reste);

  res.json({ vendeur, produits: produitsSurs });
});

// POST /evenements-recolte — poste d'événement (future récolte), accessible à tous les vendeurs
app.post('/evenements-recolte', async (req, res) => {
  const { supplier_id, name, category, price, unit, ville, image_url, date_recolte_prevue } = req.body;

  if (!supplier_id || !name || !category || !price || !image_url || !date_recolte_prevue) {
    return res.status(400).json({ erreur: 'Tous les champs (photo, nom, catégorie, prix, date de récolte) sont obligatoires' });
  }
  if (new Date(date_recolte_prevue) <= new Date()) {
    return res.status(400).json({ erreur: 'La date de récolte doit être dans le futur — sinon c\'est un produit normal, pas un événement' });
  }

  const { data: vendeur } = await supabase.from('suppliers').select('types_produits').eq('id', supplier_id).single();
  if (!vendeur || !(vendeur.types_produits || []).includes(category)) {
    return res.status(403).json({ erreur: 'Ce compte n\'est pas autorisé à poster dans cette catégorie' });
  }

  const expire_le = new Date(new Date(date_recolte_prevue).getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabase
    .from('products')
    .insert({
      supplier_id, name, category, price, unit: unit || 'unite',
      ville: ville || null, image_url, est_evenement: true, date_recolte_prevue, expire_le
    })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// GET /zone-premium — contenu réservé Premium/Diamond : populaires, vendeurs Premium, événements
app.get('/zone-premium', async (req, res) => {
  await nettoyerProduitsExpires();
  const { categorie, region, prix_max } = req.query;

  function appliquerFiltres(query) {
    if (categorie) query = query.eq('category', categorie);
    if (region) query = query.eq('ville', region);
    if (prix_max) query = query.lte('price', prix_max);
    return query;
  }

  const depuis = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data: evenementsPanier } = await supabase.from('evenements_panier').select('product_id').gte('created_at', depuis);
  const compteur = {};
  (evenementsPanier || []).forEach(e => { if (e.product_id) compteur[e.product_id] = (compteur[e.product_id] || 0) + 1; });
  const idsPopulaires = Object.entries(compteur).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id]) => id);

  let populaires = [];
  if (idsPopulaires.length) {
    let q = supabase.from('products').select('*, suppliers(id, name, plan, photo_profil_url)').in('id', idsPopulaires).eq('est_evenement', false);
    q = appliquerFiltres(q);
    const { data } = await q;
    populaires = (data || []).sort((a, b) => idsPopulaires.indexOf(a.id) - idsPopulaires.indexOf(b.id));
  }

  let qPremium = supabase.from('products').select('*, suppliers!inner(id, name, plan, photo_profil_url)').eq('suppliers.plan', 'premium').eq('est_evenement', false);
  qPremium = appliquerFiltres(qPremium);
  const { data: premium } = await qPremium;

  let qEvenements = supabase.from('products').select('*, suppliers(id, name, plan, photo_profil_url)').eq('est_evenement', true);
  qEvenements = appliquerFiltres(qEvenements);
  const { data: evenements } = await qEvenements;

  res.json({
    populaires: populaires.map(({ contact, ...r }) => r),
    premium: (premium || []).map(({ contact, ...r }) => r),
    evenements: (evenements || []).map(({ contact, ...r }) => r)
  });
});

app.get('/products/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('products')
    .select('*, suppliers(id, nom, prenom, name, plan, photo_profil_url, ville)')
    .eq('id', req.params.id)
    .single();

  if (error) return res.status(404).json({ erreur: 'Produit introuvable' });
  const { contact, ...donneesSures } = data; // jamais le contact fournisseur côté acheteur
  res.json(donneesSures);
});

// DELETE /products/:id — suppression définitive (utilisé par le vendeur pour retirer un poste)
app.delete('/products/:id', async (req, res) => {
  const { supplier_id } = req.query;
  if (!supplier_id) return res.status(400).json({ erreur: 'supplier_id requis' });

  // Vérifie que le produit appartient bien à celui qui demande la suppression —
  // absent avant cette correction, n'importe quel vendeur pouvait supprimer le produit d'un autre
  const { data: produit } = await supabase.from('products').select('supplier_id').eq('id', req.params.id).maybeSingle();
  if (!produit) return res.status(404).json({ erreur: 'Produit introuvable' });
  if (produit.supplier_id !== supplier_id) return res.status(403).json({ erreur: 'Ce produit ne t\'appartient pas' });

  const { error } = await supabase.from('products').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ erreur: error.message });
  res.sendStatus(204);
});

// PATCH /products/:id — modifier un produit déjà posté (jamais construit jusqu'ici,
// un vendeur devait tout supprimer et reposter pour la moindre correction)
app.patch('/products/:id', async (req, res) => {
  const { supplier_id, name, price, description, stock, unit, ville, image_url } = req.body;
  if (!supplier_id) return res.status(400).json({ erreur: 'supplier_id requis' });

  const { data: produit } = await supabase.from('products').select('supplier_id').eq('id', req.params.id).maybeSingle();
  if (!produit) return res.status(404).json({ erreur: 'Produit introuvable' });
  if (produit.supplier_id !== supplier_id) return res.status(403).json({ erreur: 'Ce produit ne t\'appartient pas' });

  const misesAJour = {};
  if (name !== undefined) misesAJour.name = name;
  if (price !== undefined) misesAJour.price = price;
  if (description !== undefined) misesAJour.description = description;
  if (stock !== undefined) misesAJour.stock = stock;
  if (unit !== undefined) misesAJour.unit = unit;
  if (ville !== undefined) misesAJour.ville = ville;
  if (image_url !== undefined) misesAJour.image_url = image_url;

  if (Object.keys(misesAJour).length === 0) return res.status(400).json({ erreur: 'Aucun champ valide à mettre à jour' });

  const { data, error } = await supabase.from('products').update(misesAJour).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /suppliers/:id/plan — passage à une formule supérieure (gratuit tant que le paiement n'est pas branché)
// PATCH /suppliers/:id — mise à jour de champs simples du profil (ex: email avant passage Premium)
app.patch('/suppliers/:id', async (req, res) => {
  const champsAutorises = ['email', 'nom', 'prenom', 'ville', 'quartier', 'photo_profil_url'];
  const misesAJour = {};
  for (const champ of champsAutorises) {
    if (req.body[champ] !== undefined) misesAJour[champ] = req.body[champ];
  }
  if (Object.keys(misesAJour).length === 0) return res.status(400).json({ erreur: 'Aucun champ valide à mettre à jour' });

  const { data, error } = await supabase.from('suppliers').update(misesAJour).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/suppliers/:id/plan', async (req, res) => {
  const { plan } = req.body;
  if (!['standard', 'professionnelle', 'premium'].includes(plan)) return res.status(400).json({ erreur: 'Formule invalide' });

  const { data: vendeur } = await supabase.from('suppliers').select('email').eq('id', req.params.id).single();
  if (plan === 'premium' && !vendeur?.email) return res.status(400).json({ erreur: 'Email requis pour la formule Premium — mets-le d\'abord à jour' });

  const { data, error } = await supabase
    .from('suppliers')
    .update({ plan, plan_since: new Date().toISOString().split('T')[0] })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// POST /suppliers/:id/enregistrer-activite — met à jour le streak de jours consécutifs actifs
app.post('/suppliers/:id/enregistrer-activite', async (req, res) => {
  const { data: vendeur, error: erreurLecture } = await supabase.from('suppliers').select('derniere_activite, streak_jours').eq('id', req.params.id).single();
  if (erreurLecture) return res.status(404).json({ erreur: 'Vendeur introuvable' });

  const aujourdHui = new Date().toISOString().split('T')[0];
  const hier = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  let nouveauStreak = vendeur.streak_jours || 0;
  if (vendeur.derniere_activite === aujourdHui) {
    // déjà compté aujourd'hui, rien à changer
  } else if (vendeur.derniere_activite === hier) {
    nouveauStreak += 1;
  } else {
    nouveauStreak = 1;
  }

  const { data, error } = await supabase
    .from('suppliers')
    .update({ derniere_activite: aujourdHui, streak_jours: nouveauStreak })
    .eq('id', req.params.id)
    .select('streak_jours')
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// GET /communaute/activite-recente — preuve sociale honnête (vrais chiffres, pas inventés)
app.get('/communaute/activite-recente', async (req, res) => {
  const depuis = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { data } = await supabase.from('products').select('supplier_id').gte('created_at', depuis);
  const vendeursDistincts = new Set((data || []).map(p => p.supplier_id).filter(Boolean));
  res.json({ vendeurs_actifs_semaine: vendeursDistincts.size, produits_postes_semaine: (data || []).length });
});

// ============================================
// PRIVILÈGES PROFESSIONNEL — équipe, contrats prix bloqués, remises volume
// ============================================

app.get('/suppliers/:id/equipe', async (req, res) => {
  const { data, error } = await supabase.from('membres_equipe_vendeur').select('*').eq('supplier_id', req.params.id).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

const ROLES_EQUIPE_VALIDES = ['gerant', 'comptable', 'vendeur', 'responsable_logistique', 'responsable_commercial', 'assistant', 'superviseur'];
const SECTIONS_PRO = ['produits', 'commandes', 'contrats', 'tracabilite'];
const SECTIONS_PREMIUM = ['approvisionnements', 'produits', 'commandes', 'contrats', 'tracabilite'];

app.post('/suppliers/:id/equipe', async (req, res) => {
  const { nom, prenom, telephone, role, sections } = req.body;

  if (!nom || !prenom || !telephone || !ROLES_EQUIPE_VALIDES.includes(role)) {
    return res.status(400).json({ erreur: 'Nom, prénom, téléphone et un rôle valide sont requis' });
  }
  if (!Array.isArray(sections) || sections.length === 0 || sections.length > 2) {
    return res.status(400).json({ erreur: 'Choisis 1 ou 2 sections maximum' });
  }

  const { data: vendeur } = await supabase.from('suppliers').select('plan').eq('id', req.params.id).single();
  if (!vendeur) return res.status(404).json({ erreur: 'Vendeur introuvable' });

  const sectionsAutorisees = vendeur.plan === 'premium' ? SECTIONS_PREMIUM : SECTIONS_PRO;
  const sectionsInvalides = sections.filter(s => !sectionsAutorisees.includes(s));
  if (sectionsInvalides.length > 0) {
    return res.status(400).json({ erreur: `Section(s) non autorisée(s) pour cette formule : ${sectionsInvalides.join(', ')}` });
  }

  // Chaque section ne peut être détenue que par UN SEUL membre à la fois pour ce vendeur
  const { data: membresExistants } = await supabase
    .from('membres_equipe_vendeur')
    .select('sections, nom')
    .eq('supplier_id', req.params.id)
    .eq('actif', true);

  const sectionsDejaPrises = {};
  (membresExistants || []).forEach(m => (m.sections || []).forEach(s => { sectionsDejaPrises[s] = m.nom; }));

  const conflits = sections.filter(s => sectionsDejaPrises[s]);
  if (conflits.length > 0) {
    return res.status(409).json({ erreur: `Déjà attribuée(s) à un autre membre : ${conflits.map(s => `${s} (${sectionsDejaPrises[s]})`).join(', ')}` });
  }

  // Un même numéro ne peut pas être membre d'équipe de deux vendeurs différents à la fois
  const { data: dejaMembreAilleurs } = await supabase.from('membres_equipe_vendeur').select('id').eq('telephone', telephone).eq('actif', true).maybeSingle();
  if (dejaMembreAilleurs) return res.status(409).json({ erreur: 'Ce numéro est déjà membre d\'une autre équipe' });

  const { data, error } = await supabase
    .from('membres_equipe_vendeur')
    .insert({ supplier_id: req.params.id, nom, prenom, telephone, role, sections })
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// GET /equipe/by-phone/:phone — connexion d'un membre d'équipe (Pro/Premium uniquement)
app.get('/equipe/by-phone/:phone', async (req, res) => {
  const { data: membre, error } = await supabase
    .from('membres_equipe_vendeur')
    .select('*, suppliers(id, name, plan)')
    .eq('telephone', req.params.phone)
    .eq('actif', true)
    .maybeSingle();

  if (error) return res.status(500).json({ erreur: error.message });
  if (!membre) return res.status(404).json({ erreur: 'Aucun membre d\'équipe avec ce numéro' });
  res.json(membre);
});

app.delete('/equipe/:id', async (req, res) => {
  const { error } = await supabase.from('membres_equipe_vendeur').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ erreur: error.message });
  res.sendStatus(204);
});

app.get('/suppliers/:id/contrats', async (req, res) => {
  const { data, error } = await supabase.from('contracts').select('*, products(name)').eq('supplier_id', req.params.id).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.post('/suppliers/:id/contrats', async (req, res) => {
  const { client_phone, client_nom, produit_id, prix_bloque, locked_price_start, locked_price_end, volume_discount_pct } = req.body;
  if (!client_phone || !produit_id || !prix_bloque || !locked_price_start || !locked_price_end) return res.status(400).json({ erreur: 'Champs obligatoires manquants' });

  const { data, error } = await supabase.from('contracts').insert({
    supplier_id: req.params.id, client_phone, client_nom, produit_id, prix_bloque,
    locked_price_start, locked_price_end, volume_discount_pct: volume_discount_pct || 0
  }).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

app.patch('/products/:id/remise-volume', async (req, res) => {
  const { remise_volume_seuil, remise_volume_pourcentage } = req.body;
  const { data, error } = await supabase.from('products').update({ remise_volume_seuil, remise_volume_pourcentage }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ============================================
// LISTES D'APPROVISIONNEMENT — réservé aux acheteurs Premium/Diamond
// ============================================

app.post('/listes-approvisionnement', async (req, res) => {
  const { user_id, date_livraison, recurrent, lignes, vendeurs_preferes_ids } = req.body;

  if (!user_id || !date_livraison || !Array.isArray(lignes) || lignes.length === 0) {
    return res.status(400).json({ erreur: 'user_id, date_livraison et au moins une ligne sont requis' });
  }

  const { data: acheteur } = await supabase.from('app_users').select('niveau_acheteur').eq('id', user_id).single();
  if (!acheteur || !['premium', 'diamond'].includes(acheteur.niveau_acheteur)) {
    return res.status(403).json({ erreur: 'Fonctionnalité réservée aux comptes Premium et Diamond' });
  }

  if (vendeurs_preferes_ids && vendeurs_preferes_ids.length > 0) {
    if (vendeurs_preferes_ids.length > 3) return res.status(400).json({ erreur: 'Maximum 3 vendeurs préférés' });
    const { data: vendeursValides } = await supabase.from('suppliers').select('id').in('id', vendeurs_preferes_ids).eq('plan', 'premium');
    if (!vendeursValides || vendeursValides.length !== vendeurs_preferes_ids.length) {
      return res.status(400).json({ erreur: 'Seuls des vendeurs Premium peuvent être choisis comme préférés' });
    }
  }

  const { data: liste, error: erreurListe } = await supabase
    .from('listes_approvisionnement')
    .insert({ user_id, date_livraison, recurrent: !!recurrent })
    .select()
    .single();
  if (erreurListe) return res.status(500).json({ erreur: erreurListe.message });

  const lignesAInserer = lignes.map(l => ({
    liste_id: liste.id, nom_produit: l.nom_produit, categorie: l.categorie,
    quantite: l.quantite, unite: l.unite || null, region: l.region
  }));
  const { error: erreurLignes } = await supabase.from('lignes_approvisionnement').insert(lignesAInserer);
  if (erreurLignes) return res.status(500).json({ erreur: erreurLignes.message });

  if (vendeurs_preferes_ids && vendeurs_preferes_ids.length > 0) {
    await supabase.from('listes_vendeurs_preferes').insert(
      vendeurs_preferes_ids.map(id => ({ liste_id: liste.id, supplier_id: id }))
    );
  }

  res.status(201).json(liste);
});

app.get('/users/:id/listes-approvisionnement', async (req, res) => {
  const { data: listes, error } = await supabase
    .from('listes_approvisionnement')
    .select('*, lignes_approvisionnement(*, suppliers(name))')
    .eq('user_id', req.params.id)
    .order('date_livraison', { ascending: true });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(listes);
});

app.get('/admin/listes-approvisionnement', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('listes_approvisionnement')
    .select('*, app_users(nom, phone), lignes_approvisionnement(*, suppliers(name, phone)), listes_vendeurs_preferes(supplier_id, suppliers(name))')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/lignes-approvisionnement/:id', verifierAdmin, async (req, res) => {
  const { vendeur_assigne_id } = req.body;
  if (vendeur_assigne_id) {
    const { data: vendeur } = await supabase.from('suppliers').select('plan').eq('id', vendeur_assigne_id).single();
    if (!vendeur || vendeur.plan !== 'premium') return res.status(400).json({ erreur: 'Seul un compte vendeur Premium peut être assigné' });
  }
  const { data, error } = await supabase.from('lignes_approvisionnement').update({ vendeur_assigne_id }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/listes-approvisionnement/:id', verifierAdmin, async (req, res) => {
  const { statut } = req.body;
  if (!['en_validation', 'validee', 'refusee'].includes(statut)) return res.status(400).json({ erreur: 'Statut invalide' });

  if (statut === 'validee') {
    const { data: lignes } = await supabase.from('lignes_approvisionnement').select('vendeur_assigne_id').eq('liste_id', req.params.id);
    const toutesAssignees = (lignes || []).every(l => l.vendeur_assigne_id);
    if (!toutesAssignees) return res.status(400).json({ erreur: 'Toutes les lignes doivent avoir un vendeur assigné avant validation' });
  }

  const { data, error } = await supabase.from('listes_approvisionnement').update({ statut }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.get('/suppliers/:id/approvisionnements-futurs', async (req, res) => {
  const { data, error } = await supabase
    .from('lignes_approvisionnement')
    .select('*, listes_approvisionnement(date_livraison, statut, recurrent, app_users(nom, phone))')
    .eq('vendeur_assigne_id', req.params.id);
  if (error) return res.status(500).json({ erreur: error.message });
  res.json((data || []).filter(l => l.listes_approvisionnement?.statut === 'validee'));
});

app.get('/listes-approvisionnement/vendeurs-premium', async (req, res) => {
  const { data, error } = await supabase.from('suppliers').select('id, name, ville').eq('plan', 'premium');
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ============================================
// UTILISATEURS (identification simple par téléphone — temporaire, sans OTP)
// ============================================

// GET /users/by-phone/:phone — utilisé pour la connexion (ne crée rien)
app.get('/users/by-phone/:phone', async (req, res) => {
  const { data, error } = await supabase
    .from('app_users')
    .select('*')
    .eq('phone', req.params.phone)
    .maybeSingle();

  if (error) return res.status(500).json({ erreur: error.message });
  if (!data) return res.status(404).json({ erreur: 'Aucun compte avec ce numéro' });
  res.json(data);
});

function genererCodeParrainage() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

// POST /users — utilisé pour l'inscription (échoue si le numéro existe déjà)
app.post('/users', async (req, res) => {
  const { phone, account_type, nom, ville, quartier, code_parrain } = req.body;
  if (!phone) return res.status(400).json({ erreur: 'Numéro de téléphone requis' });

  const { data: existing } = await supabase
    .from('app_users')
    .select('id')
    .eq('phone', phone)
    .maybeSingle();

  if (existing) return res.status(409).json({ erreur: 'Un compte existe déjà avec ce numéro' });

  // Si un code de parrain est fourni, on retrouve le parrain (silencieusement ignoré si invalide)
  let referred_by = null;
  if (code_parrain) {
    const { data: parrain } = await supabase
      .from('app_users')
      .select('id')
      .eq('referral_code', code_parrain.trim().toUpperCase())
      .maybeSingle();
    if (parrain) referred_by = parrain.id;
  }

  // Génère un code unique (retente si collision, rare mais possible)
  let referral_code = genererCodeParrainage();
  for (let tentative = 0; tentative < 5; tentative++) {
    const { data: collision } = await supabase.from('app_users').select('id').eq('referral_code', referral_code).maybeSingle();
    if (!collision) break;
    referral_code = genererCodeParrainage();
  }

  const { data: created, error } = await supabase
    .from('app_users')
    .insert({ phone, account_type: account_type || 'standard', nom, ville, quartier, referral_code, referred_by })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(created);
});

// GET /users/:id — profil complet (pour le tableau de bord)
// PATCH /users/:id/niveau — changement de niveau acheteur (gratuit tant que le paiement n'est pas branché)
// PATCH /users/:id — mise à jour de champs simples (ex: infos de facturation pour Diamond)
app.patch('/users/:id', async (req, res) => {
  const champsAutorises = ['nom', 'ville', 'quartier', 'raison_sociale', 'nif', 'rccm'];
  const misesAJour = {};
  for (const champ of champsAutorises) {
    if (req.body[champ] !== undefined) misesAJour[champ] = req.body[champ];
  }
  if (Object.keys(misesAJour).length === 0) return res.status(400).json({ erreur: 'Aucun champ valide à mettre à jour' });

  const { data, error } = await supabase.from('app_users').update(misesAJour).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/users/:id/niveau', async (req, res) => {
  const { niveau_acheteur } = req.body;
  if (!['standard', 'premium', 'diamond'].includes(niveau_acheteur)) return res.status(400).json({ erreur: 'Niveau invalide' });

  const { data, error } = await supabase
    .from('app_users')
    .update({ niveau_acheteur, is_premium: ['premium', 'diamond'].includes(niveau_acheteur) })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.get('/users/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('app_users')
    .select('*')
    .eq('id', req.params.id)
    .single();
  if (error) return res.status(404).json({ erreur: 'Utilisateur introuvable' });
  res.json(data);
});

// GET /users/:id/parrainages — nombre de comptes créés grâce à son code
app.get('/users/:id/parrainages', async (req, res) => {
  const { count, error } = await supabase
    .from('app_users')
    .select('id', { count: 'exact', head: true })
    .eq('referred_by', req.params.id);
  if (error) return res.status(500).json({ erreur: error.message });
  res.json({ nombre: count || 0 });
});

// ============================================
// LIVRAISON
// ============================================
const COMMISSION_PCT = 5; // corrigé : la vraie décision tranchée était 5%, pas 11% (bug trouvé en revue finale)

// Calcule la livraison pour un panier pouvant contenir des articles de plusieurs régions —
// chaque région d'origine présente dans le panier compte pour un trajet séparé vers Niamey.
async function calculerCoutLivraisonV2(regionsPresentes, typeTransport) {
  const { data: tarifs } = await supabase
    .from('tarifs_transport')
    .select('*')
    .eq('type_transport', typeTransport)
    .in('region', regionsPresentes);

  const tarifParRegion = Object.fromEntries((tarifs || []).map(t => [t.region, t.prix]));
  const regionsSansTarif = regionsPresentes.filter(r => tarifParRegion[r] === undefined);
  const cout = regionsPresentes.reduce((s, r) => s + (tarifParRegion[r] || 0), 0);

  return { cout: Math.round(cout), detail: tarifParRegion, regions_sans_tarif: regionsSansTarif };
}

// GET /livraison/tarifs-transport — toute la grille de tarifs, pour que le frontend calcule lui-même
app.get('/livraison/tarifs-transport', async (req, res) => {
  const { data, error } = await supabase.from('tarifs_transport').select('*');
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});


async function obtenirDistance(villeOrigine, villeDestination) {
  if (villeOrigine === villeDestination) return 5; // trajet intra-urbain par défaut

  const { data } = await supabase
    .from('distances_villes')
    .select('distance_km')
    .or(`and(ville_origine.eq.${villeOrigine},ville_destination.eq.${villeDestination}),and(ville_origine.eq.${villeDestination},ville_destination.eq.${villeOrigine})`)
    .maybeSingle();

  return data ? data.distance_km : 300; // valeur par défaut si le trajet n'est pas encore dans la table
}

async function calculerCoutLivraison({ villeOrigine, villeDestination, nombreArticles, tier }) {
  const distance = await obtenirDistance(villeOrigine, villeDestination);
  const tarifBase = tier === 'express' ? 2000 : 1200;
  const tarifParKm = tier === 'express' ? 35 : 15;
  const seuilSurcharge = 5;
  const tarifSurcharge = tier === 'express' ? 350 : 200;

  let cout = tarifBase + distance * tarifParKm;
  if (nombreArticles > seuilSurcharge) cout += (nombreArticles - seuilSurcharge) * tarifSurcharge;

  return { cout: Math.round(cout), distance_km: distance };
}

// GET /livraison/estimer?ville_origine=Niamey&ville_destination=Maradi&nombre_articles=3&tier=standard
app.get('/livraison/estimer', async (req, res) => {
  const { ville_origine, ville_destination, nombre_articles, tier } = req.query;
  if (!ville_origine || !ville_destination || !tier) {
    return res.status(400).json({ erreur: 'ville_origine, ville_destination et tier requis' });
  }
  const resultat = await calculerCoutLivraison({
    villeOrigine: ville_origine,
    villeDestination: ville_destination,
    nombreArticles: parseInt(nombre_articles) || 1,
    tier
  });
  res.json({ cout_livraison: resultat.cout, distance_km: resultat.distance_km, tier });
});

// ============================================
// VENDEURS/FOURNISSEURS
// ============================================

// GET /suppliers/by-phone/:phone — connexion vendeur (ne crée rien)
app.get('/suppliers/by-phone/:phone', async (req, res) => {
  const { data, error } = await supabase
    .from('suppliers')
    .select('*')
    .eq('phone', req.params.phone)
    .maybeSingle();

  if (error) return res.status(500).json({ erreur: error.message });
  if (!data) return res.status(404).json({ erreur: 'Aucun compte vendeur avec ce numéro' });
  res.json(data);
});

// POST /suppliers désactivée volontairement : la création d'un compte vendeur ne se fait
// plus directement, elle passe obligatoirement par /demandes-vendeurs puis validation admin.
app.post('/suppliers', (req, res) => {
  res.status(410).json({ erreur: 'Inscription directe désactivée — utilisez /demandes-vendeurs' });
});

// GET /suppliers/:id — profil complet (pour le tableau de bord vendeur)
// GET /suppliers/:id/public — profil PUBLIC d'un vendeur, pour la vitrine côté acheteur.
// Ne renvoie JAMAIS le téléphone ni l'email — uniquement des informations partageables.
app.get('/suppliers/:id/public', async (req, res) => {
  const { data, error } = await supabase
    .from('suppliers')
    .select('id, nom, prenom, name, ville, quartier, plan, photo_profil_url, types_produits, plan_since')
    .eq('id', req.params.id)
    .single();
  if (error || !data) return res.status(404).json({ erreur: 'Vendeur introuvable' });
  res.json(data);
});

app.get('/suppliers/:id', async (req, res) => {
  const { data, error } = await supabase
    .from('suppliers')
    .select('*')
    .eq('id', req.params.id)
    .single();
  if (error) return res.status(404).json({ erreur: 'Fournisseur introuvable' });
  res.json(data);
});

// GET /suppliers/:id/products — les produits d'un vendeur (pour son tableau de bord)
app.get('/suppliers/:id/products', async (req, res) => {
  const { data, error } = await supabase.from('products').select('*').eq('supplier_id', req.params.id).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// GET /suppliers/:id/commandes — commandes contenant au moins un produit de ce vendeur
// GET /suppliers/:id/evolution-ventes — évolution des ventes sur X jours (statistiques Premium)
app.get('/suppliers/:id/evolution-ventes', async (req, res) => {
  const jours = parseInt(req.query.jours) || 30;
  const { data: mesProduits } = await supabase.from('products').select('id').eq('supplier_id', req.params.id);
  const idsProduits = (mesProduits || []).map(p => p.id);
  if (!idsProduits.length) return res.json([]);

  const depuis = new Date(Date.now() - jours * 24 * 60 * 60 * 1000).toISOString();
  const { data: lignes } = await supabase
    .from('order_items')
    .select('quantity, unit_price, created_at')
    .in('product_id', idsProduits)
    .gte('created_at', depuis);

  const parJour = {};
  for (let i = 0; i < jours; i++) {
    const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    parJour[d] = { date: d, montant: 0 };
  }
  (lignes || []).forEach(l => {
    const j = l.created_at.split('T')[0];
    if (parJour[j]) parJour[j].montant += l.unit_price * l.quantity;
  });

  res.json(Object.values(parJour).sort((a, b) => a.date.localeCompare(b.date)));
});

// GET /suppliers/:id/top-produits — produits les plus vendus (statistiques Premium)
app.get('/suppliers/:id/top-produits', async (req, res) => {
  const { data: mesProduits } = await supabase.from('products').select('id, name').eq('supplier_id', req.params.id);
  const idsProduits = (mesProduits || []).map(p => p.id);
  if (!idsProduits.length) return res.json([]);

  const { data: lignes } = await supabase.from('order_items').select('product_id, quantity').in('product_id', idsProduits);
  const compteur = {};
  (lignes || []).forEach(l => { compteur[l.product_id] = (compteur[l.product_id] || 0) + l.quantity; });

  const resultat = mesProduits
    .map(p => ({ nom: p.name, quantite_vendue: compteur[p.id] || 0 }))
    .sort((a, b) => b.quantite_vendue - a.quantite_vendue)
    .slice(0, 8);

  res.json(resultat);
});

// ⚠️ Taux financiers — provisoires, à ajuster selon ce que la discussion finance tranche définitivement
const TAUX_COMMISSION_PLATEFORME = 0.05; // 5%
// Taux CONFIRMÉ par la doc officielle iPay (page "Frais liés aux opérations") :
// 3% prélevés à l'encaissement (Mobile Money ET carte Visa/Mastercard, même taux) ;
// 0% de frais au reversement puisque BEDESI/DESA est basé au Niger (le reversement
// hors Niger a des frais variables selon le pays, mais ne nous concerne pas).
const TAUX_FRAIS_AGREGATEUR_TOTAL = 0.03; // confirmé — ne PAS modifier sans nouvelle doc iPay
const TAUX_FRAIS_AGREGATEUR_PART_VENDEUR = 0.015; // répartition 50/50 : reste un choix business, pas une contrainte iPay — à trancher avec la partie finance

// GET /suppliers/:id/solde-mensuel — gains nets du vendeur pour le mois en cours (ou ?mois=YYYY-MM)
app.get('/suppliers/:id/solde-mensuel', async (req, res) => {
  const mois = req.query.mois || moisActuel();
  const debutMois = `${mois}-01`;

  const { data: mesProduits } = await supabase.from('products').select('id').eq('supplier_id', req.params.id);
  const idsProduits = (mesProduits || []).map(p => p.id);
  if (!idsProduits.length) return res.json({ mois, montant_brut: 0, montant_commission: 0, montant_frais_cinetpay: 0, montant_net: 0 });

  const { data: lignes } = await supabase
    .from('order_items')
    .select('unit_price, quantity, created_at')
    .in('product_id', idsProduits)
    .gte('created_at', debutMois);

  const montantBrut = (lignes || []).reduce((s, l) => s + l.unit_price * l.quantity, 0);
  const montantCommission = montantBrut * TAUX_COMMISSION_PLATEFORME;
  const montantFrais = montantBrut * TAUX_FRAIS_AGREGATEUR_PART_VENDEUR;
  const montantNet = montantBrut - montantCommission - montantFrais;

  res.json({
    mois,
    montant_brut: Math.round(montantBrut),
    montant_commission: Math.round(montantCommission),
    montant_frais_cinetpay: Math.round(montantFrais),
    montant_net: Math.round(montantNet)
  });
});

// GET /admin/versements — pour l'admin : le solde de TOUS les vendeurs pour un mois donné
app.get('/admin/versements', verifierAdmin, async (req, res) => {
  const mois = req.query.mois || moisActuel();
  const { data: vendeurs } = await supabase.from('suppliers').select('id, name, phone');

  const soldes = await Promise.all((vendeurs || []).map(async (v) => {
    const { data: mesProduits } = await supabase.from('products').select('id').eq('supplier_id', v.id);
    const idsProduits = (mesProduits || []).map(p => p.id);
    if (!idsProduits.length) return null;

    const { data: lignes } = await supabase
      .from('order_items').select('unit_price, quantity')
      .in('product_id', idsProduits).gte('created_at', `${mois}-01`);

    const montantBrut = (lignes || []).reduce((s, l) => s + l.unit_price * l.quantity, 0);
    if (montantBrut === 0) return null;

    const montantCommission = montantBrut * TAUX_COMMISSION_PLATEFORME;
    const montantFrais = montantBrut * TAUX_FRAIS_AGREGATEUR_PART_VENDEUR;

    const { data: versementExistant } = await supabase.from('versements_vendeurs').select('statut').eq('supplier_id', v.id).eq('mois', mois).maybeSingle();

    return {
      supplier_id: v.id, nom: v.name, phone: v.phone, mois,
      montant_brut: Math.round(montantBrut),
      montant_commission: Math.round(montantCommission),
      montant_frais_cinetpay: Math.round(montantFrais),
      montant_net: Math.round(montantBrut - montantCommission - montantFrais),
      statut: versementExistant?.statut || 'en_attente'
    };
  }));

  res.json(soldes.filter(Boolean));
});

// POST /admin/versements/:supplierId/marquer-verse — enregistre le virement bancaire réel comme effectué
app.post('/admin/versements/:supplierId/marquer-verse', verifierAdmin, async (req, res) => {
  const { mois, montant_brut, montant_commission, montant_frais_cinetpay, montant_net } = req.body;

  const { data, error } = await supabase
    .from('versements_vendeurs')
    .upsert({
      supplier_id: req.params.supplierId, mois, montant_brut, montant_commission,
      montant_frais_cinetpay, montant_net, statut: 'verse', date_versement: new Date().toISOString()
    }, { onConflict: 'supplier_id,mois' })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.get('/suppliers/:id/commandes', async (req, res) => {
  const { data: mesProduits } = await supabase.from('products').select('id').eq('supplier_id', req.params.id);
  const idsProduits = (mesProduits || []).map(p => p.id);
  if (!idsProduits.length) return res.json([]);

  const { data: lignes, error } = await supabase
    .from('order_items')
    .select('*, orders(id, status, created_at, delivery_zone, app_users(nom, phone)), products(name, price)')
    .in('product_id', idsProduits)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(lignes);
});

// ============================================
// DEMANDES D'INSCRIPTION VENDEUR
// La création d'un compte vendeur ne se fait plus directement : chaque demande passe
// par une vérification (appel téléphonique) puis une validation admin.
// ============================================

// POST /demandes-vendeurs — soumission publique de la demande
app.post('/demandes-vendeurs', async (req, res) => {
  const { nom, prenom, region, quartier_village, phone, photo_carte_identite_url, types_produits, photo_document_agriculteur_url, photo_profil_url, formule_demandee, email } = req.body;

  if (!nom || !prenom || !region || !quartier_village || !phone || !photo_carte_identite_url || !Array.isArray(types_produits) || !types_produits.length || !photo_document_agriculteur_url || !photo_profil_url) {
    return res.status(400).json({ erreur: 'Tous les champs, documents (dont la photo de profil), et au moins un type de produit sont obligatoires' });
  }

  const formuleFinale = ['standard', 'professionnelle', 'premium'].includes(formule_demandee) ? formule_demandee : 'standard';
  if (formuleFinale === 'premium' && !email) {
    return res.status(400).json({ erreur: 'Email requis pour une demande en formule Premium' });
  }

  // Limite de types de produits selon la formule — imposée côté serveur
  const maxParFormule = { standard: 1, professionnelle: 3, premium: Infinity };
  if (types_produits.length > maxParFormule[formuleFinale]) {
    return res.status(400).json({ erreur: `La formule ${formuleFinale} autorise au maximum ${maxParFormule[formuleFinale]} type(s) de produit` });
  }

  const { data: dejaVendeur } = await supabase.from('suppliers').select('id').eq('phone', phone).maybeSingle();
  if (dejaVendeur) return res.status(409).json({ erreur: 'Un compte vendeur existe déjà avec ce numéro' });

  const { data, error } = await supabase
    .from('demandes_vendeurs')
    .insert({ nom, prenom, region, quartier_village, phone, photo_carte_identite_url, type_produit: types_produits[0], types_produits, photo_document_agriculteur_url, photo_profil_url, formule_demandee: formuleFinale, email })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ erreur: 'Une demande est déjà en cours pour ce numéro' });
    return res.status(500).json({ erreur: error.message });
  }
  res.status(201).json(data);
});

// GET /admin/demandes-vendeurs — liste pour validation
app.get('/admin/demandes-vendeurs', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('demandes_vendeurs').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /admin/demandes-vendeurs/:id — { statut } ; si 'validee', crée réellement le compte vendeur
app.patch('/admin/demandes-vendeurs/:id', verifierAdmin, async (req, res) => {
  const { statut } = req.body;
  if (!['appelee', 'validee', 'refusee'].includes(statut)) return res.status(400).json({ erreur: 'Statut invalide' });

  const { data: demande, error: erreurDemande } = await supabase.from('demandes_vendeurs').select('*').eq('id', req.params.id).single();
  if (erreurDemande || !demande) return res.status(404).json({ erreur: 'Demande introuvable' });

  if (statut === 'validee') {
    const { data: existeDeja } = await supabase.from('suppliers').select('id').eq('phone', demande.phone).maybeSingle();
    if (!existeDeja) {
      const { error: erreurCreation } = await supabase.from('suppliers').insert({
        nom: demande.nom, prenom: demande.prenom,
        name: `${demande.prenom} ${demande.nom}`,
        phone: demande.phone, ville: demande.region, quartier: demande.quartier_village,
        plan: demande.formule_demandee || 'standard',
        email: demande.email || null,
        types_produits: demande.types_produits && demande.types_produits.length ? demande.types_produits : [demande.type_produit],
        photo_profil_url: demande.photo_profil_url || null,
        plan_since: new Date().toISOString().split('T')[0]
      });
      if (erreurCreation) return res.status(500).json({ erreur: 'Échec de la création du compte : ' + erreurCreation.message });
    }
  }

  const { data, error } = await supabase.from('demandes_vendeurs').update({ statut }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ============================================

// POST /orders
// Body attendu : { phone, payment_method, delivery_tier, ville_origine, ville_destination, livraison_gratuite, items: [{ product_id, quantity }] }
app.post('/orders', async (req, res) => {
  const { phone, payment_method, type_transport, livraison_gratuite, items } = req.body;

  if (!phone || !items || items.length === 0) {
    return res.status(400).json({ erreur: 'Téléphone et au moins un article requis' });
  }

  // 1. Récupérer ou vérifier l'utilisateur
  const { data: user, error: userError } = await supabase
    .from('app_users')
    .select('*')
    .eq('phone', phone)
    .maybeSingle();

  if (userError || !user) {
    return res.status(404).json({ erreur: 'Utilisateur introuvable, crée un compte via /users d\'abord' });
  }

  // 2. Récupérer les prix ET la ville d'origine réels des produits commandés (jamais depuis le client)
  const productIds = items.map((item) => item.product_id);
  const { data: products, error: productsError } = await supabase
    .from('products')
    .select('id, price, ville')
    .in('id', productIds);

  if (productsError) return res.status(500).json({ erreur: productsError.message });

  const produitMap = Object.fromEntries(products.map((p) => [p.id, p]));
  let totalAmount = 0;

  const orderItemsToInsert = items.map((item) => {
    const produit = produitMap[item.product_id];
    const unitPrice = produit?.price || 0;
    totalAmount += unitPrice * item.quantity;
    return {
      product_id: item.product_id,
      quantity: item.quantity,
      unit_price: unitPrice
    };
  });

  // 3. Calculer la commission plateforme
  const commissionMontant = Math.round(totalAmount * (COMMISSION_PCT / 100));
  const montantFournisseur = totalAmount - commissionMontant;

  // 4. Calculer le coût de livraison — une région par article réellement présent dans le panier,
  // jamais une seule région déduite du premier article (bug corrigé en revue finale)
  const regionsPresentes = [...new Set(products.map(p => p.ville || 'Niamey'))];
  const transport = ['voiture_marche', 'car'].includes(type_transport) ? type_transport : 'voiture_marche';
  let coutLivraison = 0;

  if (!livraison_gratuite) {
    const resultatLivraison = await calculerCoutLivraisonV2(regionsPresentes, transport);
    coutLivraison = resultatLivraison.cout;
  }

  // 5. Créer la commande
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .insert({
      user_id: user.id,
      order_type: user.account_type === 'professionnel' ? 'contractuel' : 'simple',
      status: 'pending',
      total_amount: totalAmount,
      payment_method: payment_method || 'cash',
      delivery_zone: 'Niamey',
      commission_pct: COMMISSION_PCT,
      commission_montant: commissionMontant,
      montant_fournisseur: montantFournisseur
    })
    .select()
    .single();

  if (orderError) return res.status(500).json({ erreur: orderError.message });

  // 6. Créer les lignes de commande, liées à la commande créée
  const itemsWithOrderId = orderItemsToInsert.map((item) => ({
    ...item,
    order_id: order.id
  }));

  const { error: itemsError } = await supabase.from('order_items').insert(itemsWithOrderId);
  if (itemsError) return res.status(500).json({ erreur: itemsError.message });

  // 7. Créer l'enregistrement de livraison associé
  // ⚠️ Le paiement Mobile Money réel (obligatoire pour l'Express à la réservation) n'est pas
  // encore intégré — "paye" reste à false tant que la vraie intégration Wave/Orange Money n'existe pas.
  const { data: livraison, error: livraisonError } = await supabase
    .from('deliveries')
    .insert({
      order_id: order.id,
      tier: transport,
      ville_origine: regionsPresentes.join(', '),
      ville_destination: 'Niamey',
      distance_km: null,
      cout_livraison: coutLivraison,
      statut: 'commande_recue',
      paye: false
    })
    .select()
    .single();

  if (livraisonError) return res.status(500).json({ erreur: livraisonError.message });

  res.status(201).json({ ...order, items: itemsWithOrderId, livraison });
});

// GET /orders/:id — détail d'une commande avec ses articles
// GET /users/:id/commandes — historique complet d'un acheteur (traçabilité + reçus, utilisé par Diamond)
app.get('/users/:id/commandes', async (req, res) => {
  const { data: commandes, error } = await supabase
    .from('orders')
    .select('*')
    .eq('user_id', req.params.id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });

  const commandesCompletes = await Promise.all((commandes || []).map(async (commande) => {
    const { data: items } = await supabase
      .from('order_items')
      .select('*, products(name, image_url, category, ville, attributes, supplier_id, suppliers(name, ville))')
      .eq('order_id', commande.id);
    return { ...commande, items: items || [] };
  }));

  res.json(commandesCompletes);
});

app.get('/orders/:id', async (req, res) => {
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('*')
    .eq('id', req.params.id)
    .single();

  if (orderError) return res.status(404).json({ erreur: 'Commande introuvable' });

  const { data: items, error: itemsError } = await supabase
    .from('order_items')
    .select('*, products(name, image_url)')
    .eq('order_id', req.params.id);

  if (itemsError) return res.status(500).json({ erreur: itemsError.message });

  res.json({ ...order, items });
});

// ============================================
// TICKETS
// ============================================
// Les vraies probabilités de tirage vivent maintenant dans PROBABILITE_TIRAGE,
// utilisées au moment de "lancer" un ticket (POST /tickets/:id/lancer), pas à l'achat.

// POST /tickets/acheter — { user_id, ticket_type } → ajoute le ticket, non lancé pour l'instant
app.post('/tickets/acheter', async (req, res) => {
  const { user_id, ticket_type } = req.body;
  const typesValides = ['base', 'standard', 'pro', 'premium'];
  if (!typesValides.includes(ticket_type)) return res.status(400).json({ erreur: 'Type de ticket invalide' });

  // Achat = on possède le ticket, mais il reste "non lancé" (won = null) jusqu'à ce qu'il soit gratté
  const { data, error } = await supabase
    .from('tickets')
    .insert({ user_id, ticket_type, origine: 'achat', won: null, used: false })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// GET /users/:id/tickets — historique des tickets d'un acheteur
app.get('/users/:id/tickets', async (req, res) => {
  const { data, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('user_id', req.params.id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /tickets/:id/utiliser — marque un ticket gagnant comme utilisé
app.patch('/tickets/:id/utiliser', async (req, res) => {
  const { data, error } = await supabase
    .from('tickets')
    .update({ used: true })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ============================================
// PAIEMENTS — iPay Money (Niamey)
// Architecture réelle (doc officielle) : PAS d'API REST serveur.
//   1. Le serveur enregistre le paiement et génère une référence unique
//   2. Le navigateur affiche le bouton iPay (checkout.js) avec cette référence
//   3. iPay notifie NOTRE serveur par webhook (en-tête secret-hash + payload)
// ============================================
const IPAY_CLE_SECRETE = process.env.IPAY_SECRET_KEY;
const IPAY_CLE_PUBLIQUE = process.env.IPAY_PUBLIC_KEY;
const IPAY_ENVIRONNEMENT = process.env.IPAY_ENVIRONNEMENT || 'live'; // 'live' ou 'sandbox'
const URL_PUBLIQUE = process.env.URL_PUBLIQUE || 'http://localhost:5500';
const URL_API_PUBLIQUE = process.env.URL_API_PUBLIQUE || 'http://localhost:3000';

// Tarifs — provisoires, à trancher définitivement avec la partie finance
const TARIFS = {
  niveau_acheteur: { premium: 1000, diamond: 5000 },
  formule_vendeur: { professionnelle: 5000, premium: 15000 },
  ticket: { base: 500, standard: 750, pro: 1200, premium: 2000 }
};

// ---------- Applique l'effet d'un paiement confirmé ----------
// Isolé ici pour qu'un même paiement notifié plusieurs fois (iPay réessaie jusqu'à 5 fois)
// ne double jamais l'effet : on sort immédiatement si c'est déjà traité.
const TAUX_FRAIS_ACHETEUR_COMMANDE = 0.03; // même taux que partout ailleurs sur le site

async function appliquerPaiement(paiement) {
  if (paiement.statut === 'reussi') return { deja_traite: true };

  const details = paiement.details || {};

  if (paiement.type_paiement === 'commande') {
    await supabase.from('orders').update({ status: 'confirmed' }).eq('id', details.order_id);
    await supabase.from('deliveries').update({ paye: true }).eq('order_id', details.order_id);
  }

  if (paiement.type_paiement === 'niveau_acheteur') {
    await supabase.from('app_users').update({
      niveau_acheteur: details.niveau,
      is_premium: true,
      premium_since: new Date().toISOString().split('T')[0]
    }).eq('id', paiement.user_id);

    // Premier ticket Base offert à l'activation Premium/Diamond
    await supabase.from('tickets').insert({
      user_id: paiement.user_id, ticket_type: 'base',
      origine: 'gratuit_premium', won: null, used: false
    });
  }

  if (paiement.type_paiement === 'formule_vendeur') {
    await supabase.from('suppliers').update({
      plan: details.formule,
      plan_since: new Date().toISOString().split('T')[0]
    }).eq('id', paiement.supplier_id);
  }

  if (paiement.type_paiement === 'ticket') {
    const quantite = details.quantite || 1;
    const lignes = Array.from({ length: quantite }, () => ({
      user_id: paiement.user_id, ticket_type: details.ticket_type,
      origine: 'achat', won: null, used: false
    }));
    await supabase.from('tickets').insert(lignes);
  }

  await supabase.from('paiements')
    .update({ statut: 'reussi', confirme_le: new Date().toISOString() })
    .eq('id', paiement.id);

  return { ok: true };
}

// POST /paiements/initier — enregistre le paiement et renvoie de quoi afficher le bouton iPay
// Body : { type_paiement, user_id | supplier_id, details: {...} }
app.post('/paiements/initier', async (req, res) => {
  const { type_paiement, user_id, supplier_id, details } = req.body;

  if (!['niveau_acheteur', 'formule_vendeur', 'ticket', 'commande'].includes(type_paiement)) {
    return res.status(400).json({ erreur: 'Type de paiement invalide' });
  }

  // Le montant est TOUJOURS calculé ici — jamais accepté depuis le navigateur,
  // sinon n'importe qui pourrait s'offrir un abonnement à 1 franc en modifiant la requête
  let montant = 0;
  let description = '';

  if (type_paiement === 'niveau_acheteur') {
    if (!user_id) return res.status(400).json({ erreur: 'user_id requis' });
    montant = TARIFS.niveau_acheteur[details?.niveau];
    description = `Abonnement ${details?.niveau} — Sarkin Kasuwa`;
  } else if (type_paiement === 'formule_vendeur') {
    if (!supplier_id) return res.status(400).json({ erreur: 'supplier_id requis' });
    montant = TARIFS.formule_vendeur[details?.formule];
    description = `Formule vendeur ${details?.formule} — Sarkin Kasuwa`;
  } else if (type_paiement === 'commande') {
    if (!user_id || !details?.order_id) return res.status(400).json({ erreur: 'user_id et order_id requis' });
    const { data: commande } = await supabase.from('orders').select('*, deliveries(cout_livraison)').eq('id', details.order_id).eq('user_id', user_id).maybeSingle();
    if (!commande) return res.status(404).json({ erreur: 'Commande introuvable' });
    const brut = commande.total_amount + (commande.deliveries?.[0]?.cout_livraison || 0);
    montant = Math.round(brut * (1 + TAUX_FRAIS_ACHETEUR_COMMANDE));
    description = `Commande #${commande.id.slice(0, 8)} — Sarkin Kasuwa`;
  } else {
    if (!user_id) return res.status(400).json({ erreur: 'user_id requis' });
    const quantite = parseInt(details?.quantite) || 1;
    if (quantite < 1 || quantite > 20) return res.status(400).json({ erreur: 'Quantité entre 1 et 20' });
    montant = TARIFS.ticket[details?.ticket_type] * quantite;
    description = `${quantite} ticket(s) ${details?.ticket_type} — Sarkin Kasuwa`;
  }

  if (!montant || montant <= 0) return res.status(400).json({ erreur: 'Tarif introuvable pour cette option' });

  // iPay exige une référence unique par compte marchand
  const reference = `SK-${Date.now()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

  const { error } = await supabase
    .from('paiements')
    .insert({ reference, type_paiement, user_id: user_id || null, supplier_id: supplier_id || null, montant, details });
  if (error) return res.status(500).json({ erreur: error.message });

  // La clé PUBLIQUE peut être exposée au navigateur ; la secrète ne sort jamais d'ici
  res.json({
    reference,
    montant,
    description,
    cle_publique: IPAY_CLE_PUBLIQUE,
    environnement: IPAY_ENVIRONNEMENT,
    url_redirection: `${URL_PUBLIQUE}/paiement-retour.html?reference=${reference}`,
    url_callback: `${URL_API_PUBLIQUE}/paiements/callback`
  });
});

// POST /paiements/callback — webhook iPay Money
// Sécurité : l'en-tête "secret-hash" doit correspondre à NOTRE clé secrète, sinon on ignore.
// C'est le seul rempart contre un faux appel : iPay ne propose pas d'API de vérification.
app.post('/paiements/callback', async (req, res) => {
  const secretRecu = req.headers['secret-hash'] || req.headers['x-ipaymoney-secret'];

  if (!secretRecu || secretRecu !== IPAY_CLE_SECRETE) {
    console.warn('Callback paiement rejeté : secret-hash invalide');
    return res.sendStatus(401);
  }

  const donnees = req.body?.data || req.body || {};
  const reference = donnees.external_reference; // notre référence à nous
  const statut = (donnees.status || '').toLowerCase();

  if (!reference) return res.sendStatus(400);

  try {
    const { data: paiement } = await supabase.from('paiements').select('*').eq('reference', reference).maybeSingle();

    if (paiement) {
      if (statut === 'succeeded') {
        await supabase.from('paiements').update({ transaction_id_externe: donnees.reference || null }).eq('id', paiement.id);
        await appliquerPaiement(paiement);
      } else if (statut === 'failed') {
        await supabase.from('paiements').update({ statut: 'echoue' }).eq('id', paiement.id);
      }
    }
  } catch (err) {
    console.error('Callback paiement :', err.message);
  }

  // Toujours 2xx : sinon iPay renvoie le webhook jusqu'à 5 fois
  res.sendStatus(200);
});

// GET /paiements/verifier/:reference — consulté par la page de retour, lit NOTRE base
// (iPay ne fournit pas d'endpoint de vérification : le webhook est la seule source de vérité)
app.get('/paiements/verifier/:reference', async (req, res) => {
  const { data: paiement } = await supabase
    .from('paiements')
    .select('*')
    .eq('reference', req.params.reference)
    .maybeSingle();

  if (!paiement) return res.status(404).json({ erreur: 'Paiement introuvable' });
  res.json({ statut: paiement.statut, paiement });
});

// POST /premium/activer-gratuit — ⚠️ TEMPORAIRE, tant que le compte marchand CinetPay
// n'est pas validé (documents d'entreprise en attente). À retirer une fois le vrai paiement actif.
app.post('/premium/activer-gratuit', async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ erreur: 'user_id requis' });

  const { data, error } = await supabase
    .from('app_users')
    .update({ is_premium: true, premium_since: new Date().toISOString().split('T')[0] })
    .eq('id', user_id)
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });

  // Premier ticket Base gratuit, offert dès la création du compte Premium (non tiré : won = null)
  await supabase.from('tickets').insert({ user_id, ticket_type: 'base', origine: 'gratuit_premium', won: null, used: false });

  res.json(data);
});

// POST /tickets/verifier-hebdo — { user_id } → attribue un nouveau ticket Base gratuit
// si le dernier accordé remonte à 7 jours ou plus (appelé au chargement du tableau de bord Premium)
app.post('/tickets/verifier-hebdo', async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ erreur: 'user_id requis' });

  const { data: dernier } = await supabase
    .from('tickets')
    .select('created_at')
    .eq('user_id', user_id)
    .eq('origine', 'gratuit_premium')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  const septJoursMs = 7 * 24 * 60 * 60 * 1000;
  const doitAttribuer = !dernier || (Date.now() - new Date(dernier.created_at).getTime()) >= septJoursMs;

  if (doitAttribuer) {
    await supabase.from('tickets').insert({ user_id, ticket_type: 'base', origine: 'gratuit_premium', won: null, used: false });
  }
  res.json({ nouveau_ticket: doitAttribuer });
});
app.get('/premium/verifier/:transaction_id', async (req, res) => {
  try {
    const resultat = await confirmerPaiementPremium(req.params.transaction_id);
    res.json(resultat);
  } catch (err) {
    console.error(err);
    res.status(500).json({ erreur: 'Vérification impossible' });
  }
});
// POST /tickets/:id/lancer — "Gratter" : réalise le tirage pour UN ticket déjà possédé
// Le ticket Base reste un cas à part (pas de "lot", juste une livraison gratuite à 10%).
// Standard/Pro/Premium : chaque lot a SA PROPRE probabilité et SA PROPRE quantité mensuelle.
const PROBABILITE_BASE = 10;

function genererCodeLivraison() {
  return 'SK' + Math.random().toString(36).substring(2, 8).toUpperCase();
}

function moisActuel() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// Remet chaque lot à sa quantité pleine si on est entré dans un nouveau mois depuis sa dernière maj
async function reinitialiserLotsSiNouveauMois(ticket_type) {
  const moisEnCours = moisActuel();
  const { data: lots } = await supabase
    .from('lots_tickets')
    .select('id, mois_reference, quantite_totale')
    .eq('ticket_type', ticket_type);

  for (const lot of lots || []) {
    if (lot.mois_reference !== moisEnCours) {
      await supabase.from('lots_tickets').update({ quantite_restante: lot.quantite_totale, mois_reference: moisEnCours }).eq('id', lot.id);
    }
  }
}

// GET /tickets/lots/:ticket_type — liste des lots avec quantité honnête ("X/Y restants ce mois")
app.get('/tickets/lots/:ticket_type', async (req, res) => {
  await reinitialiserLotsSiNouveauMois(req.params.ticket_type);
  const { data, error } = await supabase
    .from('lots_tickets')
    .select('*')
    .eq('ticket_type', req.params.ticket_type)
    .order('created_at', { ascending: true });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.post('/tickets/:id/lancer', async (req, res) => {
  const { data: ticket, error: erreurLecture } = await supabase
    .from('tickets')
    .select('*')
    .eq('id', req.params.id)
    .single();

  if (erreurLecture || !ticket) return res.status(404).json({ erreur: 'Ticket introuvable' });
  if (ticket.won !== null) return res.status(400).json({ erreur: 'Ce ticket a déjà été lancé' });

  let gagne = false;
  let code = null;
  let lotGagneId = null;
  let probabiliteUtilisee = PROBABILITE_BASE;

  if (ticket.ticket_type === 'base') {
    gagne = Math.random() * 100 < PROBABILITE_BASE;
  } else {
    // Tirage pondéré : chaque lot encore en stock ce mois-ci a SA probabilité propre.
    // On tire un nombre entre 0 et 100, et on "consomme" les tranches de probabilité lot par lot.
    await reinitialiserLotsSiNouveauMois(ticket.ticket_type);
    const { data: lots } = await supabase
      .from('lots_tickets')
      .select('*')
      .eq('ticket_type', ticket.ticket_type)
      .gt('quantite_restante', 0)
      .order('created_at', { ascending: true });

    const tirage = Math.random() * 100;
    let cumul = 0;
    let lotTire = null;

    for (const lot of lots || []) {
      cumul += parseFloat(lot.probabilite);
      if (tirage < cumul) { lotTire = lot; break; }
    }

    if (lotTire) {
      gagne = true;
      lotGagneId = lotTire.id;
      probabiliteUtilisee = lotTire.probabilite;
      await supabase.from('lots_tickets').update({ quantite_restante: lotTire.quantite_restante - 1 }).eq('id', lotTire.id);
    }
  }

  if (gagne) code = genererCodeLivraison();

  const { data, error } = await supabase
    .from('tickets')
    .update({ won: gagne, probability: probabiliteUtilisee, code, lot_gagne_id: lotGagneId })
    .eq('id', req.params.id)
    .select('*, lots_tickets(nom, description, image_url)')
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// POST /tickets/valider-code — { code, user_id } → applique la livraison gratuite (utilisé dans commande.html)
app.post('/tickets/valider-code', async (req, res) => {
  const { code, user_id } = req.body;
  if (!code || !user_id) return res.status(400).json({ erreur: 'code et user_id requis' });

  const { data: ticket, error } = await supabase
    .from('tickets')
    .select('*')
    .eq('code', code.trim().toUpperCase())
    .eq('user_id', user_id)
    .maybeSingle();

  if (error) return res.status(500).json({ erreur: error.message });
  if (!ticket) return res.status(404).json({ erreur: 'Code invalide pour ce compte' });
  if (ticket.used) return res.status(410).json({ erreur: 'Ce code a déjà été utilisé' });

  const { data: ticketMisAJour, error: erreurMaj } = await supabase
    .from('tickets')
    .update({ used: true, utilise_le: new Date().toISOString() })
    .eq('id', ticket.id)
    .select()
    .single();

  if (erreurMaj) return res.status(500).json({ erreur: erreurMaj.message });
  res.json({ valide: true, ticket: ticketMisAJour });
});

// GET /tickets/utilises-recemment — pour toi : voir les codes utilisés récemment (à te rembourser/régler avec le livreur)
app.get('/tickets/utilises-recemment', async (req, res) => {
  const { data, error } = await supabase
    .from('tickets')
    .select('*, app_users(nom, phone)')
    .eq('used', true)
    .order('utilise_le', { ascending: false })
    .limit(50);
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// POST /lots-tickets — ajoute un nouveau lot à gagner (Standard/Pro/Premium)
app.post('/lots-tickets', async (req, res) => {
  const { ticket_type, nom, description, image_url, quantite_totale, probabilite } = req.body;
  if (!['standard', 'pro', 'premium'].includes(ticket_type)) return res.status(400).json({ erreur: 'Type invalide' });
  if (!nom || !image_url) return res.status(400).json({ erreur: 'Nom et image requis' });

  const { data, error } = await supabase
    .from('lots_tickets')
    .insert({
      ticket_type, nom, description, image_url,
      quantite_totale: quantite_totale || 1,
      quantite_restante: quantite_totale || 1,
      probabilite: probabilite || 3,
      mois_reference: moisActuel()
    })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// ============================================
// RÉCLAMATION DE LOTS (Standard/Pro/Premium)
// ============================================

// GET /tickets/verifier-code-lot?code=X&user_id=Y — aperçu SANS RIEN MODIFIER,
// et sans jamais confirmer/infirmer l'existence d'un code à quelqu'un d'autre que son propriétaire.
app.get('/tickets/verifier-code-lot', async (req, res) => {
  const { code, user_id } = req.query;
  if (!code || !user_id) return res.status(400).json({ valide: false });

  const { data: ticket } = await supabase
    .from('tickets')
    .select('*, lots_tickets(nom, description, image_url)')
    .eq('code', code.trim().toUpperCase())
    .eq('user_id', user_id) // le code doit appartenir au compte connecté — sinon, refusé sans autre détail
    .maybeSingle();

  // Message volontairement générique dans tous les cas d'échec (code inexistant, déjà utilisé,
  // appartenant à quelqu'un d'autre, ou lié à un ticket Base) — on ne donne aucun indice.
  if (!ticket || ticket.used || ticket.ticket_type === 'base' || !ticket.lot_gagne_id) {
    return res.json({ valide: false });
  }

  res.json({ valide: true, lot: ticket.lots_tickets });
});

// POST /reclamations-lots — soumission finale : re-vérifie TOUT côté serveur avant d'accepter
app.post('/reclamations-lots', async (req, res) => {
  const { code, user_id, nom, prenom, photo_url, adresse, ville, quartier, telephone_contact, informations_complementaires } = req.body;

  if (!code || !user_id || !nom || !prenom || !adresse || !ville || !telephone_contact) {
    return res.status(400).json({ erreur: 'Champs obligatoires manquants' });
  }

  // Revérification stricte — jamais de confiance dans ce que le frontend a affiché avant
  const { data: ticket, error: erreurTicket } = await supabase
    .from('tickets')
    .select('*')
    .eq('code', code.trim().toUpperCase())
    .eq('user_id', user_id)
    .maybeSingle();

  if (erreurTicket || !ticket || ticket.used || ticket.ticket_type === 'base' || !ticket.lot_gagne_id) {
    return res.status(400).json({ erreur: 'Code invalide ou déjà utilisé' });
  }

  // Transaction logique : on crée la réclamation ET on consomme le ticket ensemble.
  // La contrainte unique sur ticket_id empêche toute double soumission, même en cas de double-clic.
  const { data: reclamation, error: erreurReclamation } = await supabase
    .from('reclamations_lots')
    .insert({
      ticket_id: ticket.id, user_id, code: ticket.code,
      nom, prenom, photo_url, adresse, ville, quartier, telephone_contact, informations_complementaires
    })
    .select()
    .single();

  if (erreurReclamation) {
    // Code déjà réclamé (contrainte unique) ou autre erreur — jamais de double envoi possible
    return res.status(409).json({ erreur: 'Ce lot a déjà été réclamé' });
  }

  await supabase.from('tickets').update({ used: true, utilise_le: new Date().toISOString() }).eq('id', ticket.id);

  res.status(201).json(reclamation);
});

// GET /reclamations-lots — pour toi : liste des réclamations à traiter (page admin à venir)
app.get('/reclamations-lots', async (req, res) => {
  const { data, error } = await supabase
    .from('reclamations_lots')
    .select('*, tickets(ticket_type, lots_tickets(nom, image_url)), app_users(nom, phone)')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ============================================
// ADMINISTRATION — sécurité maximale, réservée DG/PDG/comptable
// ============================================
const JWT_SECRET = process.env.JWT_SECRET; // ⚠️ à définir dans .env, longue chaîne aléatoire

const transporteurEmail = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_APP_PASSWORD }
});

// ---------- CONNEXION ADMIN ----------
app.post('/admin/connexion', async (req, res) => {
  const { email, mot_de_passe } = req.body;
  if (!email || !mot_de_passe) return res.status(400).json({ erreur: 'Email et mot de passe requis' });

  const { data: compte } = await supabase
    .from('comptes_admin')
    .select('*')
    .eq('email', email.trim().toLowerCase())
    .eq('actif', true)
    .maybeSingle();

  // Message générique dans tous les cas — jamais d'indice sur "email inconnu" vs "mauvais mot de passe"
  if (!compte) return res.status(401).json({ erreur: 'Identifiants incorrects' });

  // Blocage temporaire après 5 tentatives échouées (protection anti brute-force)
  if (compte.bloque_jusqu_a && new Date(compte.bloque_jusqu_a) > new Date()) {
    return res.status(423).json({ erreur: 'Compte temporairement bloqué suite à plusieurs échecs. Réessaie plus tard.' });
  }

  const motDePasseValide = await bcrypt.compare(mot_de_passe, compte.mot_de_passe_hash);

  if (!motDePasseValide) {
    const tentatives = (compte.tentatives_echouees || 0) + 1;
    const misesAJour = { tentatives_echouees: tentatives };
    if (tentatives >= 5) {
      misesAJour.bloque_jusqu_a = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 min
      misesAJour.tentatives_echouees = 0;
    }
    await supabase.from('comptes_admin').update(misesAJour).eq('id', compte.id);
    return res.status(401).json({ erreur: 'Identifiants incorrects' });
  }

  await supabase.from('comptes_admin').update({ tentatives_echouees: 0, derniere_connexion: new Date().toISOString() }).eq('id', compte.id);

  const token = jwt.sign({ id: compte.id, role: compte.role }, JWT_SECRET, { expiresIn: '8h' });

  // Vérifie/renouvelle le code financier hebdomadaire à chaque connexion admin réussie
  await verifierEtRenouvelerCodeFinancier();

  res.json({ token, nom: compte.nom, role: compte.role });
});

// ---------- MIDDLEWARE DE PROTECTION ----------
function verifierAdmin(req, res, next) {
  const entete = req.headers.authorization;
  if (!entete || !entete.startsWith('Bearer ')) return res.status(401).json({ erreur: 'Non authentifié' });

  try {
    const payload = jwt.verify(entete.split(' ')[1], JWT_SECRET);
    req.admin = payload;
    next();
  } catch (e) {
    return res.status(401).json({ erreur: 'Session invalide ou expirée' });
  }
}

// ============================================
// COTATIONS DE MARCHÉ — comptes RECA (agricole) et association avicole
// Séparé de comptes_admin : ce sont des partenaires externes, jamais l'équipe interne.
// ============================================

// POST /admin/controle-prix/comptes — l'admin crée un compte RECA ou association avicole
app.post('/admin/controle-prix/comptes', verifierAdmin, async (req, res) => {
  const { nom, poste, numero, type_marche, code } = req.body;
  if (!nom || !numero || !type_marche || !code) {
    return res.status(400).json({ erreur: 'Nom, numéro, type de marché et code sont obligatoires' });
  }
  if (!['agricole', 'avicole'].includes(type_marche)) return res.status(400).json({ erreur: 'Type de marché invalide' });
  if (code.length < 4) return res.status(400).json({ erreur: 'Code trop court (4 caractères minimum)' });

  const codeHash = await bcrypt.hash(code, 12);
  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .insert({ nom, poste: poste || null, numero: numero.trim(), type_marche, code_hash: codeHash })
    .select('id, nom, poste, numero, type_marche, actif, premiere_connexion_validee, created_at')
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ erreur: 'Ce numéro est déjà rattaché à un compte actif' });
    return res.status(500).json({ erreur: error.message });
  }
  res.status(201).json(data);
});

// GET /admin/controle-prix/comptes — liste de tous les comptes RECA/avicole
app.get('/admin/controle-prix/comptes', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .select('id, nom, poste, numero, type_marche, actif, premiere_connexion_validee, demande_connexion_en_attente, created_at')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// GET /admin/controle-prix/demandes-connexion — les demandes en attente de validation (l'"alerte")
app.get('/admin/controle-prix/demandes-connexion', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .select('id, nom, poste, numero, type_marche')
    .eq('demande_connexion_en_attente', true);
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /admin/controle-prix/comptes/:id/valider — confirme "oui, c'est bien lui"
app.patch('/admin/controle-prix/comptes/:id/valider', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .update({ premiere_connexion_validee: true, demande_connexion_en_attente: false })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /admin/controle-prix/comptes/:id/refuser — "je ne reconnais pas cette tentative"
app.patch('/admin/controle-prix/comptes/:id/refuser', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('comptes_controle_prix')
    .update({ demande_connexion_en_attente: false })
    .eq('id', req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// PATCH /admin/controle-prix/comptes/:id/desactiver
app.patch('/admin/controle-prix/comptes/:id/desactiver', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('comptes_controle_prix').update({ actif: false }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// POST /controle-prix/connexion — numéro + code. À la première connexion réussie, le compte
// passe "en attente" jusqu'à validation par un admin ; les fois suivantes, connexion directe.
app.post('/controle-prix/connexion', async (req, res) => {
  const { numero, code } = req.body;
  if (!numero || !code) return res.status(400).json({ erreur: 'Numéro et code requis' });

  const { data: compte } = await supabase
    .from('comptes_controle_prix')
    .select('*')
    .eq('numero', numero.trim())
    .eq('actif', true)
    .maybeSingle();

  if (!compte) return res.status(401).json({ erreur: 'Identifiants incorrects' });

  const codeValide = await bcrypt.compare(code, compte.code_hash);
  if (!codeValide) return res.status(401).json({ erreur: 'Identifiants incorrects' });

  if (!compte.premiere_connexion_validee) {
    if (!compte.demande_connexion_en_attente) {
      await supabase.from('comptes_controle_prix').update({ demande_connexion_en_attente: true }).eq('id', compte.id);
    }
    return res.status(202).json({ en_attente: true, message: 'Identifiants corrects. Ta demande a été transmise à l\'administrateur — patiente, ça ne prend généralement pas longtemps.' });
  }

  const token = jwt.sign({ id: compte.id, type_marche: compte.type_marche }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, nom: compte.nom, type_marche: compte.type_marche });
});

// Vérifie le token ET que le compte ne peut agir que sur SON marché (agricole ou avicole)
function verifierControlePrix(req, res, next) {
  const entete = req.headers.authorization;
  if (!entete || !entete.startsWith('Bearer ')) return res.status(401).json({ erreur: 'Non authentifié' });
  try {
    req.controlePrix = jwt.verify(entete.split(' ')[1], JWT_SECRET);
    next();
  } catch (e) {
    return res.status(401).json({ erreur: 'Session invalide ou expirée' });
  }
}

// ============================================
// ADMINISTRATION RÉGIONALE
// Un représentant RECA par région, qui crée et gère des comptes fournisseurs simplifiés
// pour les producteurs sans téléphone performant / peu à l'aise avec l'outil numérique.
// Les admins principaux (BEDESI) ont accès à TOUTES les régions via leur propre connexion.
// ============================================

// ---------- Comptes représentants — gestion par l'admin principal ----------

app.post('/admin/comptes-regionaux', verifierAdmin, async (req, res) => {
  const { nom, telephone, region, code } = req.body;
  if (!nom || !telephone || !region || !code) {
    return res.status(400).json({ erreur: 'Nom, téléphone, région et code sont obligatoires' });
  }
  if (code.length < 4) return res.status(400).json({ erreur: 'Code trop court (4 caractères minimum)' });

  const codeHash = await bcrypt.hash(code, 12);
  const { data, error } = await supabase
    .from('admins_regionaux')
    .insert({ nom, telephone: telephone.trim(), region, code_hash: codeHash })
    .select('id, nom, telephone, region, actif, premiere_connexion_validee, created_at')
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ erreur: 'Ce numéro est déjà rattaché à un représentant actif' });
    return res.status(500).json({ erreur: error.message });
  }
  res.status(201).json(data);
});

app.get('/admin/comptes-regionaux', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('admins_regionaux')
    .select('id, nom, telephone, region, actif, premiere_connexion_validee, demande_connexion_en_attente, created_at')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.get('/admin/comptes-regionaux/demandes-connexion', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('admins_regionaux').select('id, nom, telephone, region').eq('demande_connexion_en_attente', true);
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/comptes-regionaux/:id/valider', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('admins_regionaux').update({ premiere_connexion_validee: true, demande_connexion_en_attente: false }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/comptes-regionaux/:id/refuser', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('admins_regionaux').update({ demande_connexion_en_attente: false }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/comptes-regionaux/:id/desactiver', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('admins_regionaux').update({ actif: false }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ---------- Connexion représentant régional — numéro + code, même mécanisme de confiance ----------

app.post('/regional/connexion', async (req, res) => {
  const { numero, code } = req.body;
  if (!numero || !code) return res.status(400).json({ erreur: 'Numéro et code requis' });

  const { data: compte } = await supabase.from('admins_regionaux').select('*').eq('telephone', numero.trim()).eq('actif', true).maybeSingle();
  if (!compte) return res.status(401).json({ erreur: 'Identifiants incorrects' });

  const codeValide = await bcrypt.compare(code, compte.code_hash);
  if (!codeValide) return res.status(401).json({ erreur: 'Identifiants incorrects' });

  if (!compte.premiere_connexion_validee) {
    if (!compte.demande_connexion_en_attente) {
      await supabase.from('admins_regionaux').update({ demande_connexion_en_attente: true }).eq('id', compte.id);
    }
    return res.status(202).json({ en_attente: true, message: 'Identifiants corrects. Ta demande a été transmise à l\'administrateur — patiente, ça ne prend généralement pas longtemps.' });
  }

  const token = jwt.sign({ id: compte.id, region: compte.region, role: 'admin_regional' }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, nom: compte.nom, region: compte.region });
});

// ---------- Middleware unifié : accepte soit un token admin principal (toutes régions),
// soit un token représentant régional (sa propre région uniquement) ----------
function verifierAccesRegional(req, res, next) {
  const entete = req.headers.authorization;
  if (!entete || !entete.startsWith('Bearer ')) return res.status(401).json({ erreur: 'Non authentifié' });

  try {
    const payload = jwt.verify(entete.split(' ')[1], JWT_SECRET);

    if (payload.role === 'admin_regional') {
      req.regionAutorisee = payload.region;
      req.adminRegionalId = payload.id;
      req.estAdminPrincipal = false;
    } else {
      const regionDemandee = req.query.region || req.body.region;
      if (!regionDemandee) return res.status(400).json({ erreur: 'region requise pour un accès admin principal' });
      req.regionAutorisee = regionDemandee;
      req.adminRegionalId = null;
      req.estAdminPrincipal = true;
    }
    next();
  } catch (e) {
    return res.status(401).json({ erreur: 'Session invalide ou expirée' });
  }
}

// ---------- Fournisseurs "petits comptes" gérés par le représentant ----------

app.post('/regional/fournisseurs', verifierAccesRegional, async (req, res) => {
  const { nom, prenom, telephone, types_produits } = req.body;
  if (!nom || !telephone) return res.status(400).json({ erreur: 'Nom et téléphone sont obligatoires' });

  const { data, error } = await supabase
    .from('suppliers')
    .insert({
      nom, prenom: prenom || null, name: `${prenom || ''} ${nom}`.trim(), phone: telephone.trim(),
      ville: req.regionAutorisee, plan: 'standard',
      types_produits: Array.isArray(types_produits) && types_produits.length ? types_produits : ['vegetal'],
      admin_regional_id: req.adminRegionalId, gere_par_regional: true
    })
    .select('id, nom, prenom, name, ville, plan, types_produits, created_at')
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ erreur: 'Ce numéro est déjà rattaché à un compte actif' });
    return res.status(500).json({ erreur: error.message });
  }
  res.status(201).json(data);
});

app.get('/regional/fournisseurs', verifierAccesRegional, async (req, res) => {
  let query = supabase.from('suppliers').select('id, nom, prenom, name, ville, plan, types_produits, created_at').eq('gere_par_regional', true).eq('ville', req.regionAutorisee);
  if (req.adminRegionalId) query = query.eq('admin_regional_id', req.adminRegionalId);

  const { data, error } = await query.order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ---------- Bibliothèque d'images stock (pour habiller les pré-postes automatiquement) ----------

app.get('/images-stock', async (req, res) => {
  const { data, error } = await supabase.from('images_stock_produits').select('*').order('nom_produit');
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.post('/admin/images-stock', verifierAdmin, async (req, res) => {
  const { nom_produit, url } = req.body;
  if (!nom_produit || !url) return res.status(400).json({ erreur: 'Nom du produit et URL de l\'image sont obligatoires' });
  const { data, error } = await supabase.from('images_stock_produits').insert({ nom_produit, url }).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// ---------- Pré-postes (brouillons créés par le représentant, publiés quand il est prêt) ----------

app.post('/regional/pre-postes', verifierAccesRegional, async (req, res) => {
  const { supplier_id, name, category, price, image_url, unit } = req.body;
  if (!supplier_id || !name || !category || !price) {
    return res.status(400).json({ erreur: 'Fournisseur, nom, catégorie et prix sont obligatoires' });
  }

  const { data: fournisseur } = await supabase.from('suppliers').select('ville, gere_par_regional').eq('id', supplier_id).maybeSingle();
  if (!fournisseur || !fournisseur.gere_par_regional || fournisseur.ville !== req.regionAutorisee) {
    return res.status(403).json({ erreur: 'Ce fournisseur ne fait pas partie de ta gestion' });
  }

  const { data, error } = await supabase
    .from('products')
    .insert({
      supplier_id, name, category, price, unit: unit || 'unite',
      ville: req.regionAutorisee, image_url: image_url || null,
      statut: 'brouillon', type_vendeur: 'producteur'
    })
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

app.get('/regional/pre-postes', verifierAccesRegional, async (req, res) => {
  const { data: fournisseurs } = await supabase.from('suppliers').select('id').eq('gere_par_regional', true).eq('ville', req.regionAutorisee);
  const idsFournisseurs = (fournisseurs || []).map(f => f.id);
  if (!idsFournisseurs.length) return res.json([]);

  const { data, error } = await supabase
    .from('products')
    .select('*, suppliers(id, nom, prenom, name)')
    .in('supplier_id', idsFournisseurs)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/regional/pre-postes/:id', verifierAccesRegional, async (req, res) => {
  const { description, duree_fraicheur_jours, statut, price } = req.body;

  const { data: produit } = await supabase.from('products').select('supplier_id, suppliers(ville, gere_par_regional)').eq('id', req.params.id).maybeSingle();
  if (!produit || !produit.suppliers?.gere_par_regional || produit.suppliers.ville !== req.regionAutorisee) {
    return res.status(403).json({ erreur: 'Ce produit ne fait pas partie de ta gestion' });
  }

  const misesAJour = {};
  if (description !== undefined) misesAJour.description = description;
  if (price !== undefined) misesAJour.price = price;
  if (statut && ['brouillon', 'publie', 'en_veille'].includes(statut)) misesAJour.statut = statut;
  if (duree_fraicheur_jours) {
    misesAJour.expire_le = new Date(Date.now() + parseInt(duree_fraicheur_jours) * 24 * 60 * 60 * 1000).toISOString();
  }

  const { data, error } = await supabase.from('products').update(misesAJour).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ---------- Commandes touchant les fournisseurs gérés ----------

app.get('/regional/commandes', verifierAccesRegional, async (req, res) => {
  const { data: fournisseurs } = await supabase.from('suppliers').select('id, nom, prenom, name').eq('gere_par_regional', true).eq('ville', req.regionAutorisee);
  const idsFournisseurs = (fournisseurs || []).map(f => f.id);
  if (!idsFournisseurs.length) return res.json([]);

  const { data: produitsGeres } = await supabase.from('products').select('id, name, supplier_id').in('supplier_id', idsFournisseurs);
  const idsProduits = (produitsGeres || []).map(p => p.id);
  if (!idsProduits.length) return res.json([]);

  const { data: lignes, error } = await supabase
    .from('order_items')
    .select('*, orders(id, status, created_at, app_users(nom, phone)), products(id, name, supplier_id)')
    .in('product_id', idsProduits)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });

  const fournisseurParId = Object.fromEntries((fournisseurs || []).map(f => [f.id, f]));
  const enrichi = (lignes || []).map(l => ({ ...l, fournisseur: fournisseurParId[l.products?.supplier_id] || null }));
  res.json(enrichi);
});

app.patch('/regional/commandes/:id/confirmer', verifierAccesRegional, async (req, res) => {
  const { data, error } = await supabase.from('orders').update({ status: 'confirmed' }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ---------- Gains de tous les fournisseurs gérés (agrégation du solde mensuel de chacun) ----------

app.get('/regional/gains', verifierAccesRegional, async (req, res) => {
  const { data: fournisseurs } = await supabase.from('suppliers').select('id, nom, prenom, name').eq('gere_par_regional', true).eq('ville', req.regionAutorisee);

  const gains = await Promise.all((fournisseurs || []).map(async (f) => {
    const { data: mesProduits } = await supabase.from('products').select('id').eq('supplier_id', f.id);
    const idsProduits = (mesProduits || []).map(p => p.id);
    if (!idsProduits.length) return { ...f, montant_brut: 0, montant_net: 0 };

    const debutMois = `${moisActuel()}-01`;
    const { data: lignes } = await supabase.from('order_items').select('unit_price, quantity').in('product_id', idsProduits).gte('created_at', debutMois);
    const montantBrut = (lignes || []).reduce((s, l) => s + l.unit_price * l.quantity, 0);
    const montantNet = Math.round(montantBrut * (1 - TAUX_COMMISSION_PLATEFORME - TAUX_FRAIS_AGREGATEUR_PART_VENDEUR));
    return { ...f, montant_brut: Math.round(montantBrut), montant_net: montantNet };
  }));

  res.json(gains);
});


// GET /cotations-marche?type_marche=agricole — PUBLIC, utilisé par index.html pour les graphiques
app.get('/cotations-marche', async (req, res) => {
  const { type_marche } = req.query;
  if (!['agricole', 'avicole'].includes(type_marche)) return res.status(400).json({ erreur: 'type_marche requis (agricole ou avicole)' });

  const { data, error } = await supabase
    .from('cotations_marche')
    .select('nom_produit, date_cotation, prix_standard, prix_national')
    .eq('type_marche', type_marche)
    .order('date_cotation', { ascending: true });
  if (error) return res.status(500).json({ erreur: error.message });

  // Regroupé par produit — un tableau de cotations par nom, prêt pour un graphique
  const parProduit = {};
  (data || []).forEach(c => {
    if (!parProduit[c.nom_produit]) parProduit[c.nom_produit] = [];
    parProduit[c.nom_produit].push(c);
  });
  res.json(parProduit);
});

// GET /controle-prix/mes-cotations — pour la page de contrôle, uniquement SES propres cotations
app.get('/controle-prix/mes-cotations', verifierControlePrix, async (req, res) => {
  const { data, error } = await supabase
    .from('cotations_marche')
    .select('*')
    .eq('type_marche', req.controlePrix.type_marche)
    .order('date_cotation', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// POST /controle-prix/cotations — publier/mettre à jour une cotation du jour
app.post('/controle-prix/cotations', verifierControlePrix, async (req, res) => {
  const { nom_produit, date_cotation, prix_standard, prix_national } = req.body;
  if (!nom_produit || !date_cotation || prix_standard == null || prix_national == null) {
    return res.status(400).json({ erreur: 'Produit, date, prix standard et prix national sont obligatoires' });
  }

  const { data, error } = await supabase
    .from('cotations_marche')
    .upsert({
      type_marche: req.controlePrix.type_marche, // toujours SON propre marché, jamais celui envoyé par le client
      nom_produit: nom_produit.trim(),
      date_cotation, prix_standard, prix_national,
      compte_id: req.controlePrix.id
    }, { onConflict: 'type_marche,nom_produit,date_cotation' })
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// ---------- CODE FINANCIER HEBDOMADAIRE ----------
function genererCodeFinancier() {
  return Math.floor(100000 + Math.random() * 900000).toString(); // 6 chiffres
}

async function verifierEtRenouvelerCodeFinancier() {
  const { data: dernier } = await supabase
    .from('code_financier_admin')
    .select('*')
    .order('genere_le', { ascending: false })
    .limit(1)
    .maybeSingle();

  const doitRenouveler = !dernier || new Date(dernier.expire_le) <= new Date();
  if (!doitRenouveler) return;

  const nouveauCode = genererCodeFinancier();
  const hash = await bcrypt.hash(nouveauCode, 10);
  const expire = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await supabase.from('code_financier_admin').insert({ code_hash: hash, expire_le: expire });

  if (process.env.EMAIL_USER && process.env.ADMIN_EMAIL_DESTINATAIRE) {
    try {
      await transporteurEmail.sendMail({
        from: process.env.EMAIL_USER,
        to: process.env.ADMIN_EMAIL_DESTINATAIRE,
        subject: 'Sarkin Kasuwa — Nouveau code financier de la semaine',
        text: `Ton nouveau code d'accès aux données financières (valable 7 jours) : ${nouveauCode}`
      });
    } catch (e) {
      console.error('Échec envoi email code financier :', e.message);
    }
  } else {
    console.log(`⚠️ EMAIL_USER non configuré — code financier généré (à consulter manuellement en base) : ${nouveauCode}`);
  }
}

// ---------- STATISTIQUES GÉNÉRALES ----------
app.get('/admin/statistiques', verifierAdmin, async (req, res) => {
  const [acheteurs, vendeurs, commandes, reclamationsEnAttente, visitesTotal] = await Promise.all([
    supabase.from('app_users').select('id', { count: 'exact', head: true }),
    supabase.from('suppliers').select('id', { count: 'exact', head: true }),
    supabase.from('orders').select('id', { count: 'exact', head: true }),
    supabase.from('reclamations_lots').select('id', { count: 'exact', head: true }).eq('statut', 'en_attente'),
    supabase.from('evenements_visite').select('id', { count: 'exact', head: true })
  ]);

  // Tickets achetés par type, pour le mois en cours (les mois précédents restent interrogeables
  // via ce même endpoint avec un paramètre ?mois=YYYY-MM — pas besoin de les déplacer physiquement)
  const moisParam = req.query.mois || moisActuel();
  const debutMois = `${moisParam}-01`;
  const { data: ticketsDuMois } = await supabase
    .from('tickets')
    .select('ticket_type, won')
    .gte('created_at', debutMois);

  const compteursTickets = { base: 0, standard: 0, pro: 0, premium: 0 };
  const compteursGagnes = { base: 0, standard: 0, pro: 0, premium: 0 };
  (ticketsDuMois || []).forEach(t => {
    if (compteursTickets[t.ticket_type] !== undefined) compteursTickets[t.ticket_type]++;
    if (t.won && compteursGagnes[t.ticket_type] !== undefined) compteursGagnes[t.ticket_type]++;
  });

  // Produits les plus ajoutés au panier
  const { data: evenementsPanier } = await supabase
    .from('evenements_panier')
    .select('product_id, products(name)')
    .gte('created_at', debutMois);

  const compteurProduits = {};
  (evenementsPanier || []).forEach(e => {
    const nom = e.products?.name || 'Produit supprimé';
    compteurProduits[nom] = (compteurProduits[nom] || 0) + 1;
  });
  const topProduitsPanier = Object.entries(compteurProduits)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([nom, total]) => ({ nom, total }));

  res.json({
    comptes: { acheteurs: acheteurs.count || 0, vendeurs: vendeurs.count || 0 },
    commandes: commandes.count || 0,
    reclamations_en_attente: reclamationsEnAttente.count || 0,
    visites_totales: visitesTotal.count || 0,
    tickets_achetes: compteursTickets,
    tickets_gagnes: compteursGagnes,
    top_produits_panier: topProduitsPanier,
    mois_affiche: moisParam
  });
});

// ---------- ÉVOLUTION (pour les graphiques) ----------
app.get('/admin/evolution', verifierAdmin, async (req, res) => {
  const jours = parseInt(req.query.jours) || 30;
  const depuis = new Date(Date.now() - jours * 24 * 60 * 60 * 1000).toISOString();

  const [{ data: visites }, { data: commandes }] = await Promise.all([
    supabase.from('evenements_visite').select('created_at').gte('created_at', depuis),
    supabase.from('orders').select('created_at').gte('created_at', depuis)
  ]);

  // Regroupement par jour (YYYY-MM-DD)
  const parJour = {};
  for (let i = 0; i < jours; i++) {
    const d = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    parJour[d] = { date: d, visites: 0, commandes: 0 };
  }
  (visites || []).forEach(v => { const j = v.created_at.split('T')[0]; if (parJour[j]) parJour[j].visites++; });
  (commandes || []).forEach(c => { const j = c.created_at.split('T')[0]; if (parJour[j]) parJour[j].commandes++; });

  res.json(Object.values(parJour).sort((a, b) => a.date.localeCompare(b.date)));
});

// ---------- RÉCLAMATIONS : liste + validation ----------
app.get('/admin/reclamations', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('reclamations_lots')
    .select('*, tickets(ticket_type, lots_tickets(nom, image_url)), app_users(nom, phone)')
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.patch('/admin/reclamations/:id', verifierAdmin, async (req, res) => {
  const { statut } = req.body;
  if (!['validee', 'refusee', 'livree'].includes(statut)) return res.status(400).json({ erreur: 'Statut invalide' });

  const { data, error } = await supabase
    .from('reclamations_lots')
    .update({ statut })
    .eq('id', req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

// ---------- LIVREURS/TRANSPORTEURS ----------
app.get('/admin/livreurs', verifierAdmin, async (req, res) => {
  const { data, error } = await supabase.from('transporteurs').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ erreur: error.message });
  res.json(data);
});

app.post('/admin/livreurs', verifierAdmin, async (req, res) => {
  const { nom_entreprise, nom_chauffeur, telephone, vehicule, type_transport } = req.body;
  const { data, error } = await supabase
    .from('transporteurs')
    .insert({ nom_entreprise, nom_chauffeur, telephone, vehicule, type_transport: type_transport || 'standard' })
    .select()
    .single();
  if (error) return res.status(500).json({ erreur: error.message });
  res.status(201).json(data);
});

// ---------- SECTION FINANCIÈRE — accès très restreint ----------
app.post('/admin/finances', verifierAdmin, async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ erreur: 'Code requis' });

  const { data: dernier } = await supabase
    .from('code_financier_admin')
    .select('*')
    .order('genere_le', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!dernier || new Date(dernier.expire_le) <= new Date()) {
    return res.status(403).json({ erreur: 'Aucun code valide actuellement' });
  }

  const codeValide = await bcrypt.compare(code, dernier.code_hash);
  if (!codeValide) return res.status(403).json({ erreur: 'Code incorrect' });

  // Calcul des montants réels
  const { data: commandes } = await supabase.from('orders').select('total_amount, commission_montant');
  const { data: livraisons } = await supabase.from('deliveries').select('cout_livraison');
  const { data: abonnements } = await supabase.from('paiements').select('montant').in('type_paiement', ['niveau_acheteur', 'formule_vendeur']).eq('statut', 'reussi');

  const totalLivraison = (livraisons || []).reduce((s, l) => s + parseFloat(l.cout_livraison || 0), 0);
  const totalCommission = (commandes || []).reduce((s, c) => s + parseFloat(c.commission_montant || 0), 0);
  const totalAbonnements = (abonnements || []).reduce((s, a) => s + parseFloat(a.montant || 0), 0); // vrais montants encaissés

  // Tickets loterie payants (achat = origine 'achat', hors gratuits premium)
  const { data: paiementsTickets } = await supabase.from('paiements').select('montant').eq('type_paiement', 'ticket').eq('statut', 'reussi');
  const totalTickets = (paiementsTickets || []).reduce((s, p) => s + parseFloat(p.montant || 0), 0);

  res.json({
    total_general: totalLivraison + totalCommission + totalAbonnements + totalTickets,
    provenance: {
      livraison: totalLivraison,
      commission_ventes: totalCommission,
      tickets_loterie: totalTickets,
      abonnements_premium: totalAbonnements
    }
  });
});

// ---------- SUIVI PANIER / VISITES (public, alimente les statistiques) ----------
app.post('/evenements/ajout-panier', async (req, res) => {
  const { product_id } = req.body;
  if (!product_id) return res.sendStatus(400);
  await supabase.from('evenements_panier').insert({ product_id });
  res.sendStatus(201);
});

app.post('/evenements/visite', async (req, res) => {
  const { page } = req.body;
  await supabase.from('evenements_visite').insert({ page: page || null });
  res.sendStatus(201);
});

// ============================================
app.listen(process.env.PORT, () => {
  console.log(`Serveur lancé sur le port ${process.env.PORT}`);
});
