const Database = require("better-sqlite3");
const path = require("path");

const dbPath = path.resolve(__dirname, "../campismo.db");
const db = new Database(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS clientes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    email TEXT NOT NULL,
    telefone TEXT,
    origem_login TEXT DEFAULT 'formulario',
    aceite_marketing INTEGER DEFAULT 0,
    criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS pagamentos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cliente_id INTEGER NOT NULL,
    ip_cliente TEXT NOT NULL,
    valor REAL NOT NULL,
    status TEXT DEFAULT 'pendente',
    referencia_externa TEXT UNIQUE,
    criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
    pago_em DATETIME,
    FOREIGN KEY (cliente_id) REFERENCES clientes(id)
  );
`);

// Pequeno adaptador para manter db.run / db.get / db.all funcionando igual no app.js
module.exports = {
  run(sql, params = [], cb) {
    try {
      const stmt = db.prepare(sql);
      const info = stmt.run(...params);
      if (cb)
        cb.call({ lastID: info.lastInsertRowid, changes: info.changes }, null);
    } catch (err) {
      if (cb) cb(err);
    }
  },
  get(sql, params = [], cb) {
    try {
      const row = db.prepare(sql).get(...params);
      cb(null, row);
    } catch (err) {
      cb(err);
    }
  },
  all(sql, params = [], cb) {
    try {
      const rows = db.prepare(sql).all(...params);
      cb(null, rows);
    } catch (err) {
      cb(err);
    }
  },
};
