// routes/stock.js
// Le stock_actuel est la source de vérité.
// Il est mis à jour transactionnellement à chaque livraison et vente.
// PAS de recalcul automatique depuis les mouvements historiques.
const router = require('express').Router();
const db     = require('../config/db');
const { auth, adminOnly } = require('../middleware/auth');
const { logAction } = require('../middleware/journal');

const PLATEAUX_PAR_CARTON = 12;
const OEUFS_PAR_CARTON    = 360;

function calcStock(cc, ct, plat, oeufs) {
  const totalCartons  = Number(cc || 0) + Number(ct || 0);
  const totalPlateaux = totalCartons * PLATEAUX_PAR_CARTON + Number(plat || 0);
  const totalOeufs    = totalCartons * OEUFS_PAR_CARTON   + Number(oeufs || 0);
  return { totalCartons, totalPlateaux, totalOeufs };
}

// Exporter pour usage dans ventes.js et livraisons.js
async function getStock(dbConn) {
  const conn = dbConn || db;
  const [rows] = await conn.query('SELECT * FROM stock_actuel WHERE id = 1');
  return rows[0] || { cartons: 0, cartons_cc: 0, cartons_ct: 0, plateaux: 0, oeufs: 0 };
}

// GET /api/stock
router.get('/', auth, async (req, res) => {
  try {
    const s = await getStock();
    const { totalPlateaux, totalOeufs } = calcStock(s.cartons_cc, s.cartons_ct, s.plateaux, s.oeufs);
    res.json({ ...s, totalPlateaux, totalOeufs });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET /api/stock/mouvements
router.get('/mouvements', auth, async (req, res) => {
  try {
    const [rows] = await db.query(
      'SELECT * FROM stock_mouvements ORDER BY date_mouvement DESC, id DESC'
    );
    res.json(rows);
  } catch (e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

// POST /api/stock/ajustement — correction manuelle du stock
router.post('/ajustement', auth, adminOnly, async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const { date_mouvement, cartons_cc, cartons_ct, motif } = req.body;
    const cc = parseFloat(cartons_cc || 0);
    const ct = parseFloat(cartons_ct || 0);

    if (!motif) return res.status(400).json({ error: 'Motif requis' });

    // Lire stock actuel
    const [rows] = await conn.query('SELECT * FROM stock_actuel WHERE id = 1');
    const s = rows[0];
    const newCC    = Math.max(0, Math.round((Number(s.cartons_cc) + cc) * 2) / 2);
    const newCT    = Math.max(0, Math.round((Number(s.cartons_ct) + ct) * 2) / 2);
    const newTotal = Math.round((newCC + newCT) * 2) / 2;

    // Mettre à jour stock
    await conn.query(
      'UPDATE stock_actuel SET cartons = ?, cartons_cc = ?, cartons_ct = ? WHERE id = 1',
      [newTotal, newCC, newCT]
    );

    // Mouvement
    const dateM = date_mouvement || require('../config/dateHelper').todayLocal();
    const delta  = cc + ct;
    await conn.query(
      `INSERT INTO stock_mouvements
       (date_mouvement, type_mouvement, cartons, cartons_cc, cartons_ct, plateaux, oeufs, motif)
       VALUES (?, 'ajustement', ?, ?, ?, 0, 0, ?)`,
      [dateM, delta, cc, ct, motif]
    );

    await conn.commit();
    await logAction(req.user, 'UPDATE', 'stock',
      `Ajustement stock : CC ${cc >= 0 ? '+' : ''}${cc}, CT ${ct >= 0 ? '+' : ''}${ct} — ${motif}`);

    const { totalPlateaux, totalOeufs } = calcStock(newCC, newCT, 0, 0);
    res.json({ cartons: newTotal, cartons_cc: newCC, cartons_ct: newCT, totalPlateaux, totalOeufs });
  } catch (e) {
    await conn.rollback();
    console.error(e);
    res.status(500).json({ error: 'Erreur serveur' });
  } finally { conn.release(); }
});

// DELETE /api/stock/mouvements/:id — supprimer un mouvement manuel
router.delete('/mouvements/:id', auth, adminOnly, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM stock_mouvements WHERE id = ?', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Non trouvé' });
    const m = rows[0];
    if (m.reference_type && m.reference_type !== 'ajustement') {
      return res.status(400).json({ error: 'Supprimer la vente ou livraison liée plutôt' });
    }
    // Restaurer le stock
    const cc = Number(m.cartons_cc || 0);
    const ct = Number(m.cartons_ct || 0);
    const typeSign = m.type_mouvement === 'entree' ? -1 : 1;
    await db.query(
      `UPDATE stock_actuel SET
         cartons    = GREATEST(0, cartons    + ?),
         cartons_cc = GREATEST(0, cartons_cc + ?),
         cartons_ct = GREATEST(0, cartons_ct + ?)
       WHERE id = 1`,
      [typeSign * (cc + ct), typeSign * cc, typeSign * ct]
    );
    await db.query('DELETE FROM stock_mouvements WHERE id = ?', [req.params.id]);
    await logAction(req.user, 'DELETE', 'stock', `Mouvement #${req.params.id} supprimé`);
    res.json({ message: 'Mouvement supprimé' });
  } catch (e) { res.status(500).json({ error: 'Erreur serveur' }); }
});

module.exports = router;
module.exports.getStock  = getStock;
module.exports.calcStock = calcStock;
// syncStock désactivé — stock géré transactionnellement
module.exports.syncStock = async (conn) => {
  // Ne rien faire — le stock est maintenu transactionnellement
  // dans livraisons.js et ventes.js
  const s = await getStock(conn);
  return { cartons: Number(s.cartons), cartons_cc: Number(s.cartons_cc), cartons_ct: Number(s.cartons_ct) };
};
