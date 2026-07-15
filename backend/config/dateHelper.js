// Helper date — N'Djamena UTC+1
function todayLocal() {
  const d      = new Date();
  const offset = 60; // UTC+1 en minutes
  const local  = new Date(d.getTime() + offset * 60 * 1000);
  return local.toISOString().split('T')[0]; // YYYY-MM-DD
}

module.exports = { todayLocal };
