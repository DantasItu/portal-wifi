require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const { liberar24Horas, removerAddressList, LISTA_24H } = require("./mikrotik");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "simulação/public", "index.html"));
});

function obterIpCliente(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return forwarded.split(",")[0].trim().replace("::ffff:", "");
  }
  return (req.socket.remoteAddress || "").replace("::ffff:", "");
}

// Hash de senha seguro com salt aleatório usando crypto nativo do Node
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derivado = crypto.scryptSync(senha, salt, 64).toString("hex");
  return `${salt}:${derivado}`;
}

function verificarSenha(senha, hashSalvo) {
  if (!senha || !hashSalvo || !hashSalvo.includes(":")) return false;
  const [salt, originalHex] = hashSalvo.split(":");
  const derivadoBuf = crypto.scryptSync(senha, salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivadoBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivadoBuf, originalBuf);
}

// 1. Criar pedido (cadastra/atualiza cliente com senha criptografada)
app.post("/api/criar-pedido", (req, res) => {
  const {
    nome,
    email,
    telefone,
    senha,
    origem_login,
    aceite_marketing,
    ip_teste,
  } = req.body;
  const ip = ip_teste || obterIpCliente(req);

  if (!nome || !email || !senha || String(senha).length < 4) {
    return res.status(400).json({
      erro: "Nome, e-mail e senha (mínimo 4 caracteres) são obrigatórios.",
    });
  }

  const nomeLimpo = String(nome).trim();
  const emailLimpo = String(email).trim().toLowerCase();
  const telefoneLimpo = telefone ? String(telefone).trim() : null;
  const senhaHash = hashSenha(String(senha));
  const referencia = `PED-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const valor = 15.0;

  try {
    const existente = db.raw
      .prepare("SELECT id FROM clientes WHERE email = ?")
      .get(emailLimpo);
    let clienteId;

    if (existente) {
      clienteId = existente.id;
      db.raw
        .prepare(
          `
        UPDATE clientes
        SET nome = ?, telefone = COALESCE(?, telefone), senha_hash = ?, aceite_marketing = ?
        WHERE id = ?
      `,
        )
        .run(
          nomeLimpo,
          telefoneLimpo,
          senhaHash,
          aceite_marketing ? 1 : 0,
          clienteId,
        );
    } else {
      const info = db.raw
        .prepare(
          `
        INSERT INTO clientes (nome, email, telefone, senha_hash, origem_login, aceite_marketing)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
        )
        .run(
          nomeLimpo,
          emailLimpo,
          telefoneLimpo,
          senhaHash,
          origem_login || "formulario",
          aceite_marketing ? 1 : 0,
        );
      clienteId = info.lastInsertRowid;
    }

    const infoPag = db.raw
      .prepare(
        `
      INSERT INTO pagamentos (cliente_id, ip_cliente, valor, status, referencia_externa)
      VALUES (?, ?, ?, 'pendente', ?)
    `,
      )
      .run(clienteId, ip, valor, referencia);

    return res.json({
      ok: true,
      pedido_id: infoPag.lastInsertRowid,
      referencia,
      ip,
      valor,
      status: "pendente",
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: "Erro ao criar pedido." });
  }
});

// 2. Webhook de pagamento aprovado -> marca 24h e libera no MikroTik (timeout 1d)
app.post("/api/webhook/pagamento", async (req, res) => {
  const { referencia, status } = req.body;

  if (!referencia) {
    return res.status(400).json({ erro: "Referência é obrigatória." });
  }

  if (status !== "aprovado" && status !== "approved" && status !== "paid") {
    return res.json({ ok: true, ignorado: true, status });
  }

  const pedido = db.raw
    .prepare("SELECT * FROM pagamentos WHERE referencia_externa = ?")
    .get(referencia);
  if (!pedido) {
    return res.status(404).json({ erro: "Pedido não encontrado." });
  }

  if (pedido.status === "pago") {
    return res.json({
      ok: true,
      mensagem: "Pedido já havia sido processado (idempotente).",
    });
  }

  try {
    await liberar24Horas(pedido.ip_cliente, "1d");

    db.raw
      .prepare(
        `
      UPDATE pagamentos
      SET status = 'pago',
          ip_ativo = ?,
          ativo_em = CURRENT_TIMESTAMP,
          pago_em = CURRENT_TIMESTAMP,
          expira_em = DATETIME('now', '+24 hours')
      WHERE id = ?
    `,
      )
      .run(pedido.ip_cliente, pedido.id);

    return res.json({
      ok: true,
      mensagem: `IP ${pedido.ip_cliente} liberado por 24h (timeout 1d no MikroTik)!`,
      referencia,
    });
  } catch (mikroErr) {
    console.error(mikroErr);
    return res.status(500).json({ erro: "Falha ao liberar no MikroTik." });
  }
});

// 3. "Já tenho cadastro": confere email + senha, checa pagamento 24h, migra IP removendo o antigo e aplica tempo restante
app.post("/api/login-cadastro", async (req, res) => {
  const { email, senha, ip_teste } = req.body;
  const ipNovo = ip_teste || obterIpCliente(req);

  if (!email || !senha) {
    return res.status(400).json({ erro: "Informe e-mail e senha." });
  }

  const emailLimpo = String(email).trim().toLowerCase();
  const cliente = db.raw
    .prepare("SELECT * FROM clientes WHERE email = ?")
    .get(emailLimpo);

  if (!cliente || !verificarSenha(String(senha), cliente.senha_hash)) {
    return res.status(401).json({ erro: "E-mail ou senha inválidos." });
  }

  // Busca último pagamento pago ainda dentro de 24h
  const pagamentoValido = db.raw
    .prepare(
      `
    SELECT * FROM pagamentos
    WHERE cliente_id = ?
      AND status = 'pago'
      AND expira_em IS NOT NULL
      AND DATETIME(expira_em) > DATETIME('now')
    ORDER BY id DESC
    LIMIT 1
  `,
    )
    .get(cliente.id);

  if (!pagamentoValido) {
    return res.status(403).json({
      ok: false,
      pagamento_valido: false,
      mensagem:
        "Você não possui um passe de 24h ativo no momento. Gere um novo pagamento para liberar.",
    });
  }

  const expiraMs = new Date(
    pagamentoValido.expira_em.replace(" ", "T") + "Z",
  ).getTime();
  const segundosRestantes = Math.floor((expiraMs - Date.now()) / 1000);

  if (Number.isNaN(expiraMs) || segundosRestantes <= 0) {
    return res.status(403).json({
      ok: false,
      pagamento_valido: false,
      mensagem:
        "Seu passe de 24h expirou. Gere um novo pagamento para liberar.",
    });
  }

  const timeoutRestante = `${segundosRestantes}s`;
  const horasRestantes = Number((segundosRestantes / 3600).toFixed(2));

  try {
    const ipAntigo = pagamentoValido.ip_ativo;
    let removeuIpAntigo = false;

    if (ipAntigo && ipAntigo !== ipNovo) {
      await removerAddressList(ipAntigo, LISTA_24H);
      removeuIpAntigo = true;
    }

    await liberar24Horas(ipNovo, timeoutRestante);

    db.raw
      .prepare(
        `
      UPDATE pagamentos
      SET ip_ativo = ?, ativo_em = CURRENT_TIMESTAMP
      WHERE id = ?
    `,
      )
      .run(ipNovo, pagamentoValido.id);

    return res.json({
      ok: true,
      pagamento_valido: true,
      ip_removido: removeuIpAntigo ? ipAntigo : null,
      ip_liberado: ipNovo,
      timeout_mikrotik: timeoutRestante,
      horas_restantes: horasRestantes,
      expira_em: pagamentoValido.expira_em,
      mensagem: removeuIpAntigo
        ? `Acesso migrado! IP antigo ${ipAntigo} removido e novo IP ${ipNovo} liberado com timeout de ${timeoutRestante} (~${horasRestantes}h restantes).`
        : `Login confirmado! IP ${ipNovo} liberado na lista de 24h com timeout de ${timeoutRestante} (~${horasRestantes}h restantes).`,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ erro: "Erro ao atualizar IP no MikroTik." });
  }
});

// 4. Rota rápida para conferir dados gravados nos testes
app.get("/api/debug/resumo", (req, res) => {
  const rows = db.raw
    .prepare(
      `
    SELECT p.id, p.referencia_externa, p.ip_cliente, p.ip_ativo, p.ativo_em,
           p.valor, p.status, p.criado_em, p.pago_em, p.expira_em,
           c.nome, c.email, c.telefone, c.aceite_marketing
    FROM pagamentos p
    JOIN clientes c ON c.id = p.cliente_id
    ORDER BY p.id DESC
  `,
    )
    .all();
  return res.json(rows);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(
    `Servidor rodando em http://localhost:${PORT} | MOCK=${process.env.MIKROTIK_MOCK}`,
  );
});
