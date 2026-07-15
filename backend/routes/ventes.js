// routes/ventes.js — avec déduction automatique avance client
const router    = require('express').Router();
const db        = require('../config/db');
const { auth, adminOnly } = require('../middleware/auth');
const { logAction } = require('../middleware/journal');

router.get('/', auth, async (req, res) => {
  try {
    const { date, client_id, statut, date_debut, date_fin } = req.query;
    let sql = `SELECT v.*, c.nom as client_nom, c.zone as client_zone,
                      c.categorie as client_cat, c.solde_avance,
                      cat.nom as categorie_nom, cat.prix_unitaire as prix_categorie
               FROM ventes v
               LEFT JOIN clients c ON v.client_id = c.id
               LEFT JOIN categories_clients cat ON c.categorie_id = cat.id
               WHERE 1=1`;
    const params = [];
    if (date)       { sql += ' AND DATE(v.date_vente) = ?';  params.push(date); }
    if (date_debut) { sql += ' AND DATE(v.date_vente) >= ?'; params.push(date_debut); }
    if (date_fin)   { sql += ' AND DATE(v.date_vente) <= ?'; params.push(date_fin); }
    if (client_id)  { sql += ' AND v.client_id = ?';   params.push(client_id); }
    if (statut === 'solde')   sql += ' AND v.solde <= 0';
    if (statut === 'impaye')  sql += ' AND v.solde > 0';
    sql += ' ORDER BY v.date_vente DESC, v.id DESC';
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const {
      date_vente, client_id, observations,
      // CC
      quantite_cc, prix_cc,
      // CT
      quantite_ct, prix_ct,
      // Compatibilité ancienne API (une seule ligne)
      quantite, prix_unitaire, type_carton,
    } = req.body;

    const qteCC = Math.round(parseFloat(quantite_cc || 0) * 2) / 2;
    const qteCT = Math.round(parseFloat(quantite_ct || 0) * 2) / 2;
    const puCC  = parseInt(prix_cc  || prix_unitaire || 0);
    const puCT  = parseInt(prix_ct  || prix_unitaire || 0);

    // Mode ancienne API : une seule ligne
    const ancienMode = !quantite_cc && !quantite_ct && quantite;
    const qteAncien  = ancienMode ? Math.round(parseFloat(quantite) * 2) / 2 : 0;
    const typeAncien = type_carton || 'CT';

    if (!client_id) {
      conn.release();
      return res.status(400).json({ error: 'Client requis' });
    }
    if (!ancienMode && qteCC <= 0 && qteCT <= 0) {
      conn.release();
      return res.status(400).json({ error: 'Quantité CC ou CT requise (minimum 0.5)' });
    }

    // Vérifier le stock
    const [stockRows] = await conn.query('SELECT cartons, cartons_cc, cartons_ct FROM stock_actuel WHERE id = 1');
    const stockCC = Number(stockRows[0]?.cartons_cc || 0);
    const stockCT = Number(stockRows[0]?.cartons_ct || 0);

    if (!ancienMode) {
      if (qteCC > 0 && qteCC > stockCC) {
        conn.release();
        return res.status(400).json({ error: `Stock CC insuffisant. Disponible : ${stockCC} crt CC. Demandé : ${qteCC}.` });
      }
      if (qteCT > 0 && qteCT > stockCT) {
        conn.release();
        return res.status(400).json({ error: `Stock CT insuffisant. Disponible : ${stockCT} crt CT. Demandé : ${qteCT}.` });
      }
    } else {
      const dispo = typeAncien === 'CC' ? stockCC : stockCT;
      if (qteAncien > dispo) {
        conn.release();
        return res.status(400).json({ error: `Stock ${typeAncien} insuffisant. Disponible : ${dispo} crt.` });
      }
    }

    // Récupérer info client (avance, solde)
    const [cliRows] = await conn.query('SELECT * FROM clients WHERE id = ?', [client_id]);
    const client = cliRows[0];
    if (!client) { conn.release(); return res.status(404).json({ error: 'Client introuvable' }); }

    // Calculer le total global
    const totalCC = ancienMode ? 0 : Math.round(qteCC * puCC);
    const totalCT = ancienMode ? 0 : Math.round(qteCT * puCT);
    const totalGlobal = ancienMode
      ? Math.round(qteAncien * parseInt(prix_unitaire))
      : totalCC + totalCT;

    // Gérer l'avance client
    let avanceUtilisee = 0;
    let soldeAvanceRestant = Number(client.solde_avance || 0);
    if (soldeAvanceRestant > 0) {
      avanceUtilisee = Math.min(soldeAvanceRestant, totalGlobal);
      soldeAvanceRestant = soldeAvanceRestant - avanceUtilisee;
      await conn.query('UPDATE clients SET solde_avance = ? WHERE id = ?', [soldeAvanceRestant, client_id]);
    }
    const soldeVente = totalGlobal - avanceUtilisee;

    // Générer numéro de vente
    const [lastV] = await conn.query('SELECT MAX(id) as max_id FROM ventes');
    const nextId  = (lastV[0].max_id || 0) + 1;
    const { todayLocal } = require('../config/dateHelper');
    const dateStr = (date_vente || todayLocal()).replace(/-/g, '');
    const numero  = `VTE-${dateStr}-${String(nextId).padStart(3, '0')}`;

    const insertedIds = [];

    if (ancienMode) {
      const [res1] = await conn.query(
        `INSERT INTO ventes (date_vente, numero, client_id, quantite, prix_unitaire, total, paiement, solde, type_carton, observations)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [date_vente, numero, client_id, qteAncien, parseInt(prix_unitaire), totalGlobal,
         avanceUtilisee, soldeVente, typeAncien, observations || null]
      );
      insertedIds.push({ id: res1.insertId, type: typeAncien, qte: qteAncien });
      const isCC = typeAncien === 'CC';
      // Mettre à jour stock transactionnellement
      await conn.query(
        `UPDATE stock_actuel SET
           cartons    = GREATEST(0, cartons    - ?),
           cartons_cc = GREATEST(0, cartons_cc - ?),
           cartons_ct = GREATEST(0, cartons_ct - ?)
         WHERE id = 1`,
        [qteAncien, isCC ? qteAncien : 0, isCC ? 0 : qteAncien]
      );
      await conn.query(
        `INSERT INTO stock_mouvements (date_mouvement, type_mouvement, cartons, cartons_cc, cartons_ct, plateaux, oeufs, motif, reference_id, reference_type)
         VALUES (?, 'sortie', ?, ?, ?, 0, 0, ?, ?, 'vente')`,
        [date_vente, qteAncien, isCC ? qteAncien : 0, isCC ? 0 : qteAncien,
         `Vente ${typeAncien} a ${client.nom} - ${qteAncien} cartons`, res1.insertId]
      );
    } else {
      if (qteCC > 0) {
        const [r1] = await conn.query(
          `INSERT INTO ventes (date_vente, numero, client_id, quantite, prix_unitaire, total, paiement, solde, type_carton, observations)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CC', ?)`,
          [date_vente, `${numero}CC`, client_id, qteCC, puCC, totalCC, 0, totalCC, observations || null]
        );
        insertedIds.push({ id: r1.insertId, type: 'CC', qte: qteCC, total: totalCC });
        await conn.query(
          'UPDATE stock_actuel SET cartons=GREATEST(0,cartons-?), cartons_cc=GREATEST(0,cartons_cc-?) WHERE id=1',
          [qteCC, qteCC]
        );
        await conn.query(
          `INSERT INTO stock_mouvements (date_mouvement, type_mouvement, cartons, cartons_cc, cartons_ct, plateaux, oeufs, motif, reference_id, reference_type)
           VALUES (?, 'sortie', ?, ?, 0, 0, 0, ?, ?, 'vente')`,
          [date_vente, qteCC, qteCC, `Vente CC a ${client.nom} - ${qteCC} cartons`, r1.insertId]
        );
      }
      if (qteCT > 0) {
        const [r2] = await conn.query(
          `INSERT INTO ventes (date_vente, numero, client_id, quantite, prix_unitaire, total, paiement, solde, type_carton, observations)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CT', ?)`,
          [date_vente, `${numero}CT`, client_id, qteCT, puCT, totalCT, 0, totalCT, observations || null]
        );
        insertedIds.push({ id: r2.insertId, type: 'CT', qte: qteCT, total: totalCT });
        await conn.query(
          'UPDATE stock_actuel SET cartons=GREATEST(0,cartons-?), cartons_ct=GREATEST(0,cartons_ct-?) WHERE id=1',
          [qteCT, qteCT]
        );
        await conn.query(
          `INSERT INTO stock_mouvements (date_mouvement, type_mouvement, cartons, cartons_cc, cartons_ct, plateaux, oeufs, motif, reference_id, reference_type)
           VALUES (?, 'sortie', ?, 0, ?, 0, 0, ?, ?, 'vente')`,
          [date_vente, qteCT, qteCT, `Vente CT a ${client.nom} - ${qteCT} cartons`, r2.insertId]
        );
      }
    }

    // Mettre à jour solde client
    await conn.query(
      'UPDATE clients SET solde_global = solde_global + ? WHERE id = ?',
      [soldeVente, client_id]
    );

    // Synchroniser stock_actuel depuis les mouvements
    await conn.commit();

    const msg = avanceUtilisee > 0
      ? `Distribution enregistrée — Avance déduite : ${avanceUtilisee} FCFA`
      : 'Distribution enregistrée';
    await logAction(req.user, 'CREATE', 'ventes',
      `Vente ${numero} — ${client.nom} — Total: ${totalGlobal} FCFA`);

    res.status(201).json({ message: msg, ids: insertedIds, total: totalGlobal, avance_deduite: avanceUtilisee });
  } catch (e) {
    await conn.rollback();
    console.error(e);
    res.status(500).json({ error: e.message || 'Erreur serveur' });
  } finally { conn.release(); }
});


router.put('/:id', auth, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { date_vente, client_id, quantite, prix_unitaire, observations } = req.body;
    const qte = parseInt(quantite), pu = parseInt(prix_unitaire);
    const total = qte * pu;

    const [oldRows] = await conn.query('SELECT * FROM ventes WHERE id = ?', [req.params.id]);
    if (!oldRows.length) return res.status(404).json({ error: 'Vente non trouvée' });
    const old = oldRows[0];
    const diff = qte - old.quantite;

    const [stockRows] = await conn.query('SELECT cartons FROM stock_actuel WHERE id = 1');
    if (diff > (stockRows[0]?.cartons || 0))
      return res.status(400).json({ error: 'Stock insuffisant' });

    await conn.query(
      `UPDATE ventes SET date_vente=?, client_id=?, quantite=?, prix_unitaire=?, total=?, solde=?, observations=? WHERE id=?`,
      [date_vente, client_id, qte, pu, total, total, observations||null, req.params.id]
    );

    if (diff !== 0)
      await conn.query('UPDATE stock_actuel SET cartons = cartons - ? WHERE id = 1', [diff]);

    await conn.query(
      'UPDATE clients SET solde_global = solde_global - ? + ? WHERE id = ?',
      [Number(old.total), total, old.client_id]
    );

    await conn.commit();
    await logAction(req.user, 'UPDATE', 'ventes', `Vente #${req.params.id} modifiée`);
    const [updated] = await db.query('SELECT * FROM ventes WHERE id = ?', [req.params.id]);
    res.json(updated[0]);
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: 'Erreur serveur' });
  } finally { conn.release(); }
});

router.delete('/:id', auth, adminOnly, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT * FROM ventes WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Vente non trouvée' });
    const v = rows[0];
    const qte      = Number(v.quantite || 0);
    const typeCart = v.type_carton || 'CT';
    const isCC     = typeCart === 'CC';

    // Restaurer le solde client
    await conn.query(
      'UPDATE clients SET solde_global = GREATEST(0, solde_global - ?) WHERE id = ?',
      [Number(v.solde), v.client_id]
    );

    // Restaurer le stock directement (sans syncStock)
    await conn.query(
      `UPDATE stock_actuel SET
         cartons    = cartons    + ?,
         cartons_cc = cartons_cc + ?,
         cartons_ct = cartons_ct + ?
       WHERE id = 1`,
      [qte, isCC ? qte : 0, isCC ? 0 : qte]
    );

    // Supprimer les mouvements stock liés
    await conn.query('DELETE FROM stock_mouvements WHERE reference_id=? AND reference_type="vente"', [req.params.id]);
    await conn.query('DELETE FROM ventes WHERE id = ?', [req.params.id]);

    await conn.commit();
    await logAction(req.user, 'DELETE', 'ventes',
      `Vente #${req.params.id} supprimée — stock restauré (+${qte} ${typeCart})`);
    res.json({ message: 'Vente supprimée, stock restauré' });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: 'Erreur serveur' });
  } finally { conn.release(); }
});

module.exports = router;
