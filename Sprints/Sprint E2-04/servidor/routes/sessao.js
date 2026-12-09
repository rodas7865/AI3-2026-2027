const express = require('express');
const sessao = require('../sessao');

const router = express.Router();

router.get('/', (req, res) => {
  const dados = sessao.lerSessao(req);
  if (!dados) return res.json({ autenticado: false });
  res.json({ autenticado: true, conta: dados.sub, fornecedor: dados.sub.split(':')[0], nome: dados.nome });
});

router.delete('/', (req, res) => {
  sessao.terminarSessao(res);
  res.status(204).end();
});

module.exports = router;
