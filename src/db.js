const sqlite3 = require("sqlite3").verbose();
const path = require("path");

const dbPath = path.resolve(__dirname, "../campismo.db");
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  db.run(`CREATE TABLE IF NOTE EXISTS clientes(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nome TEXT NOT NULL,
        email TEXT NOT NULL,
        telefone TEXT,
        origem_login TEXT DEFAULT 'formulario',
        aceite_marketing INTEGER DEFAULT 0,
        criado_em DATETIME DEFAULT CURRENT_TIMESTAMP)`);

  db.run(`
            CREATE TABLE IF NOT EXISTS pagamentos(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cliente_id INTEGER NOT NULL,
            ip_cliente TEXT NOT NULL,
            valor REAL NOT NULL,
            status TEXT DEFAULT 'pendente',
            referencia_externa TEXT UNIQUE,
            criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
            pago_em DATETIME,
            FOREING KEY (cliente_id) REFERENCES clientes(id)
            )`);
});

module.exports = db;
