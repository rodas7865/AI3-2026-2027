const express = require('express');
const estado = require('../estado');
const utilitarios = require('../utilitarios');

const router = express.Router();
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

router.patch('/:id', async (req, res, next) => {
  try {
    if (!ADMIN_TOKEN || req.get('X-Admin-Token') !== ADMIN_TOKEN) {
      return utilitarios.erro(res, 403, 'token-invalido', 'X-Admin-Token em falta ou inválido');
    }
    const id = req.params.id;
    if (!utilitarios.uuidValido(id)) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Id da ocorrência inválido');
    }
    if (!req.body || !estado.estados.has(req.body.estado)) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Estado inválido');
    }

    const existente = await estado.Ocorrencia.findById(id);
    if (!existente) {
      return utilitarios.erro(res, 404, 'nao-encontrada', 'Ocorrência não encontrada');
    }

    let ocorrencia = existente;
    if (existente.estado !== req.body.estado) {
      const versao = await estado.proximaVersao();
      ocorrencia = await estado.Ocorrencia.findByIdAndUpdate(
        id,
        {
          $set: {
            estado: req.body.estado,
            versao,
            atualizadaEm: new Date().toISOString()
          }
        },
        { new: true }
      );
    }

    res.set('Cache-Control', 'no-store');
    res.json(estado.ocorrenciaPublica(ocorrencia));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
