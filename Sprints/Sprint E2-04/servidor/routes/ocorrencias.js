const express = require('express');
const estado = require('../estado');
const utilitarios = require('../utilitarios');

const router = express.Router();

function validarNovaOcorrencia(corpo) {
  if (!corpo || typeof corpo !== 'object') return false;
  if (!estado.categoriasIds.has(corpo.categoria)) return false;
  if (typeof corpo.descricao !== 'string') return false;
  if (corpo.descricao.length < 10 || corpo.descricao.length > 500) return false;
  if (!utilitarios.validarLocalizacao(corpo.localizacao)) return false;
  if (!utilitarios.validarFotografia(corpo.fotografia)) return false;
  if (
    corpo.recusadas !== undefined &&
    (!Array.isArray(corpo.recusadas) ||
    corpo.recusadas.some((id) => !utilitarios.uuidValido(id)))
  ) {
    return false;
  }
  return true;
}

function responderRepeticao(res, existente, corpoCanonico) {
  if (existente.corpo !== corpoCanonico) {
    return utilitarios.erro(res, 409, 'conflito-chave', 'A chave já foi usada com outro corpo');
  }
  res.set(existente.cabecalhos || {});
  res.set('Idempotent-Replayed', 'true');
  res.set('Cache-Control', 'no-store');
  return res.status(existente.estado).json(existente.resposta);
}

router.get('/semelhantes', async (req, res, next) => {
  try {
    const categoria = req.query.categoria;
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (
      !estado.categoriasIds.has(categoria) ||
      !req.query.lat ||
      !req.query.lng ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'categoria, lat ou lng inválidos');
    }

    const ativas = await estado.Ocorrencia.find({
      categoria,
      estado: { $ne: 'resolvida' }
    }).lean();

    const candidatas = estado
    .procurarSemelhantes(categoria, { lat, lng }, [], ativas)
    .slice(0, 5)
    .map((candidata) => ({
      ocorrencia: estado.ocorrenciaPublica(candidata.ocorrencia),
                         distancia: candidata.distancia
    }));

    res.set('Cache-Control', 'no-store');
    res.json({ candidatas });
  } catch (err) {
    next(err);
  }
});

router.get('/alteracoes', async (req, res, next) => {
  try {
    const cidadao = utilitarios.cidadaoValido(req, res);
    if (!cidadao) return;
    if (req.query.desde === undefined || !/^\d+$/.test(String(req.query.desde))) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'O parâmetro desde é inválido');
    }
    const desde = Number(req.query.desde);

    const [docs, cursor] = await Promise.all([
      estado.Ocorrencia.find({
        versao: { $gt: desde },
        comunicantes: cidadao
      })
      .sort({ versao: 1 })
      .lean(),
                                             estado.obterVersao()
    ]);

    res.set('Cache-Control', 'no-store');
    res.json({
      alteracoes: docs.map(estado.ocorrenciaPublica),
             cursor
    });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    if (!req.query.bbox) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'O parâmetro bbox é obrigatório');
    }
    const partes = String(req.query.bbox).split(',').map(Number);
    if (partes.length !== 4 || partes.some((valor) => !Number.isFinite(valor))) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'bbox inválido');
    }
    const [oeste, sul, este, norte] = partes;
    if (
      oeste < -180 ||
      este > 180 ||
      sul < -90 ||
      norte > 90 ||
      oeste > este ||
      sul > norte
    ) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'bbox fora dos limites geográficos');
    }

    const dentro = await estado.Ocorrencia.find({
      estado: { $ne: 'resolvida' },
      'localizacao.lng': { $gte: oeste, $lte: este },
      'localizacao.lat': { $gte: sul, $lte: norte }
    }).lean();

    res.set('Cache-Control', 'no-store');
    res.json(dentro.map(estado.ocorrenciaPublica));
  } catch (err) {
    next(err);
  }
});

router.post('/', async (req, res, next) => {
  try {
    const cidadao = utilitarios.cidadaoValido(req, res);
    if (!cidadao) return;
    const chave = utilitarios.chaveValida(req, res);
    if (chave === false) return;
    if (!validarNovaOcorrencia(req.body)) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Corpo da ocorrência inválido');
    }

    const corpoCanonico = utilitarios.canonico(req.body);
    if (chave) {
      const existente = await estado.procurarIdempotencia(cidadao, chave);
      if (existente) {
        return responderRepeticao(res, existente, corpoCanonico);
      }
    }

    const operacao = await estado.executarNaFilaDaCategoria(req.body.categoria, async () => {
      if (chave) {
        const existenteNaFila = await estado.procurarIdempotencia(cidadao, chave);
        if (existenteNaFila) {
          return { repetida: existenteNaFila };
        }
      }

      const ativas = await estado.Ocorrencia.find({
        categoria: req.body.categoria,
        estado: { $ne: 'resolvida' }
      }).lean();

      const semelhantes = estado.procurarSemelhantes(
        req.body.categoria,
        req.body.localizacao,
        req.body.recusadas,
        ativas
      );

      let ocorrencia;
      let resultado;
      let statusResposta;
      const cabecalhos = { 'Cache-Control': 'no-store' };

      if (semelhantes.length === 0) {
        const id = estado.gerarId();
        const agora = new Date().toISOString();
        const versao = await estado.proximaVersao();
        const temFotografia = Boolean(req.body.fotografia);

        if (temFotografia) {
          const base64 = req.body.fotografia.replace(/^data:image\/jpeg;base64,/, '');
          await estado.Fotografia.create({
            _id: id,
            dados: Buffer.from(base64, 'base64')
          });
        }

        const localizacao = {
          lat: req.body.localizacao.lat,
          lng: req.body.localizacao.lng
        };
        if (req.body.localizacao.precisao !== undefined) {
          localizacao.precisao = req.body.localizacao.precisao;
        }

        ocorrencia = await estado.Ocorrencia.create({
          _id: id,
          categoria: req.body.categoria,
          descricao: req.body.descricao,
          localizacao,
          temFotografia,
          estado: 'aberta',
          comunicacoes: 1,
          criadaEm: agora,
          atualizadaEm: agora,
          versao,
          comunicantes: [cidadao]
        });

        resultado = 'criada';
        statusResposta = 201;
        cabecalhos.Location = `/v1/ocorrencias/${id}`;
      } else {
        const candidataId = semelhantes[0].ocorrencia._id;
        const agora = new Date().toISOString();
        const atualizacao = await estado.Ocorrencia.updateOne(
          {
            _id: candidataId,
            estado: { $ne: 'resolvida' },
            comunicantes: { $ne: cidadao }
          },
          {
            $inc: { comunicacoes: 1 },
            $addToSet: { comunicantes: cidadao },
            $set: { atualizadaEm: agora }
          }
        );

        if (atualizacao.modifiedCount === 1) {
          const versao = await estado.proximaVersao();
          ocorrencia = await estado.Ocorrencia.findByIdAndUpdate(
            candidataId,
            { $set: { versao, atualizadaEm: agora } },
            { new: true }
          );
          resultado = 'reforcada';
          statusResposta = 200;
        } else {
          ocorrencia = await estado.Ocorrencia.findById(candidataId);
          resultado = 'ja-comunicada';
          statusResposta = 200;
        }
        cabecalhos.Location = `/v1/ocorrencias/${candidataId}`;
      }

      const corpoResposta = {
        resultado,
        ocorrencia: estado.ocorrenciaPublica(ocorrencia)
      };

      if (chave) {
        const duplicada = await estado.guardarIdempotencia(
          cidadao,
          chave,
          corpoCanonico,
          statusResposta,
          corpoResposta,
          cabecalhos
        );
        if (duplicada) {
          return { repetida: duplicada };
        }
      }

      return { statusResposta, corpoResposta, cabecalhos };
    });

    if (operacao.repetida) {
      return responderRepeticao(res, operacao.repetida, corpoCanonico);
    }

    estado.respostaPost(
      req,
      res,
      operacao.statusResposta,
      operacao.corpoResposta,
      operacao.cabecalhos
    );
  } catch (err) {
    next(err);
  }
});

router.post('/:id/reforcos', async (req, res, next) => {
  try {
    const cidadao = utilitarios.cidadaoValido(req, res);
    if (!cidadao) return;
    const chave = utilitarios.chaveValida(req, res);
    if (chave === false) return;
    const id = req.params.id;
    if (!utilitarios.uuidValido(id)) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Id da ocorrência inválido');
    }
    if (
      req.body !== undefined &&
      (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
    ) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Corpo do reforço inválido');
    }
    if (
      req.body &&
      req.body.comentario !== undefined &&
      (typeof req.body.comentario !== 'string' || req.body.comentario.length > 500)
    ) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Comentário inválido');
    }

    const corpoCanonico = utilitarios.canonico(req.body || {});
    if (chave) {
      const existente = await estado.procurarIdempotencia(cidadao, chave);
      if (existente) {
        return responderRepeticao(res, existente, corpoCanonico);
      }
    }

    const agora = new Date().toISOString();
    const atualizacao = await estado.Ocorrencia.updateOne(
      {
        _id: id,
        estado: { $ne: 'resolvida' },
        comunicantes: { $ne: cidadao }
      },
      {
        $inc: { comunicacoes: 1 },
        $addToSet: { comunicantes: cidadao },
        $set: { atualizadaEm: agora }
      }
    );

    let ocorrencia;
    let resultado;
    let statusResposta;

    if (atualizacao.modifiedCount === 1) {
      const versao = await estado.proximaVersao();
      ocorrencia = await estado.Ocorrencia.findByIdAndUpdate(
        id,
        { $set: { versao, atualizadaEm: agora } },
        { new: true }
      );
      resultado = 'reforcada';
      statusResposta = 201;
    } else {
      ocorrencia = await estado.Ocorrencia.findById(id);
      if (!ocorrencia) {
        return utilitarios.erro(res, 404, 'nao-encontrada', 'Ocorrência não encontrada');
      }
      if (ocorrencia.estado === 'resolvida') {
        return utilitarios.erro(
          res,
          410,
          'resolvida',
          'A ocorrência está resolvida e já não aceita reforços'
        );
      }
      resultado = 'ja-comunicada';
      statusResposta = 200;
    }

    const corpoResposta = {
      resultado,
      ocorrencia: estado.ocorrenciaPublica(ocorrencia)
    };
    const cabecalhos = { 'Cache-Control': 'no-store' };

    if (chave) {
      const duplicada = await estado.guardarIdempotencia(
        cidadao,
        chave,
        corpoCanonico,
        statusResposta,
        corpoResposta,
        cabecalhos
      );
      if (duplicada) {
        return responderRepeticao(res, duplicada, corpoCanonico);
      }
    }

    estado.respostaPost(req, res, statusResposta, corpoResposta, cabecalhos);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/fotografia', async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!utilitarios.uuidValido(id)) {
      return utilitarios.erro(res, 400, 'pedido-invalido', 'Id da ocorrência inválido');
    }
    const foto = await estado.Fotografia.findById(id).lean();
    if (!foto || !foto.dados) {
      return utilitarios.erro(res, 404, 'nao-encontrada', 'Fotografia não encontrada');
    }
    const buffer = Buffer.isBuffer(foto.dados) ? foto.dados : Buffer.from(foto.dados.buffer);
    res.set('Cache-Control', 'no-store');
    res.type('image/jpeg');
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
