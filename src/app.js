require("dotenv").config();
const express = require("express");
const path = require("path");
const db = require("./db");
const { liberarTemporario1Min, liberar24Horas } = require("./mikrotik");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Captura IP real (considerando proxy/túnel se houver)
function obterIpCliente(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return forwarded.split(",")[0].trim().replace("::ffff:", "");
  }
  return (req.socket.remoteAddress || "").replace("::ffff:", "");
}

// Rota pra chamar o html
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "simulação/public", "index.html"));
});

// 1. Rota para liberar 1 minuto ao iniciar login (ex.: Google / Facebook)
app.post("/api/iniciar-login", async (req, res) => {
  try {
    const ip = req.body.ip || obterIpCliente(req);
    if (!ip) {
      return res.status(400).json({ erro: "IP não identificado." });
    }

    await liberarTemporario1Min(ip);
    return res.json({
      ok: true,
      ip,
      mensagem: "Acesso temporário de 1 minuto liberado para concluir o login.",
    });
  } catch (err) {
    console.error(err);
    return res
      .status(500)
      .json({ erro: "Falha ao liberar acesso temporário." });
  }
});

// 2. Rota para salvar dados do cliente e gerar pedido de 24h
app.post("/api/criar-pedido", (req, res) => {
  const { nome, email, telefone, origem_login, aceite_marketing, ip_teste } =
    req.body;
  const ip = ip_teste || obterIpCliente(req);

  if (!nome || !email) {
    return res.status(400).json({ erro: "Nome e e-mail são obrigatórios." });
  }

  const emailLimpo = String(email).trim().toLowerCase();
  const telefoneLimpo = telefone ? String(telefone).trim() : null;
  const referencia = `PED-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const valor = 15.0; // Exemplo de valor para 24h

  db.run(
    `INSERT INTO clientes (nome, email, telefone, origem_login, aceite_marketing) VALUES (?, ?, ?, ?, ?)`,
    [
      nome.trim(),
      emailLimpo,
      telefoneLimpo,
      origem_login || "formulario",
      aceite_marketing ? 1 : 0,
    ],
    function (err) {
      if (err) {
        console.error(err);
        return res.status(500).json({ erro: "Erro ao salvar cliente." });
      }

      const clienteId = this.lastID;

      db.run(
        `INSERT INTO pagamentos (cliente_id, ip_cliente, valor, status, referencia_externa) VALUES (?, ?, ?, 'pendente', ?)`,
        [clienteId, ip, valor, referencia],
        function (errPag) {
          if (errPag) {
            console.error(errPag);
            return res.status(500).json({ erro: "Erro ao criar pedido." });
          }

          return res.json({
            ok: true,
            pedido_id: this.lastID,
            referencia,
            ip,
            valor,
            status: "pendente",
          });
        },
      );
    },
  );
});

// 3. Webhook de confirmação de pagamento (no teste virtual você pode chamar essa rota via curl/Postman/Thunder Client)
app.post("/api/webhook/pagamento", (req, res) => {
  const { referencia, status } = req.body;

  if (!referencia) {
    return res.status(400).json({ erro: "Referência é obrigatória." });
  }

  if (status !== "aprovado" && status !== "approved" && status !== "paid") {
    return res.json({ ok: true, ignorado: true, status });
  }

  db.get(
    `SELECT * FROM pagamentos WHERE referencia_externa = ?`,
    [referencia],
    async (err, pedido) => {
      if (err) {
        console.error(err);
        return res.status(500).json({ erro: "Erro ao consultar pedido." });
      }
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
        await liberar24Horas(pedido.ip_cliente);

        db.run(
          `UPDATE pagamentos SET status = 'pago', pago_em = CURRENT_TIMESTAMP WHERE id = ?`,
          [pedido.id],
          (errUpd) => {
            if (errUpd) {
              console.error(errUpd);
              return res
                .status(500)
                .json({ erro: "Erro ao atualizar status do pedido." });
            }

            return res.json({
              ok: true,
              mensagem: `IP ${pedido.ip_cliente} liberado por 24h!`,
              referencia,
            });
          },
        );
      } catch (mikroErr) {
        console.error(mikroErr);
        return res.status(500).json({ erro: "Falha ao liberar no MikroTik." });
      }
    },
  );
});

// 4. Rota rápida para listar cadastros e pagamentos durante os testes
app.get("/api/debug/resumo", (req, res) => {
  db.all(
    `SELECT p.id, p.referencia_externa, p.ip_cliente, p.valor, p.status, p.criado_em, p.pago_em,
            c.nome, c.email, c.telefone, c.origem_login, c.aceite_marketing
     FROM pagamentos p
     JOIN clientes c ON c.id = p.cliente_id
     ORDER BY p.id DESC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ erro: err.message });
      return res.json(rows);
    },
  );
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(
    `Servidor rodando em http://localhost:${PORT} | MOCK=${process.env.MIKROTIK_MOCK}`,
  );
});
