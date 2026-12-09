const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { distanciaEmMetros } = require('./geo');
const { Ocorrencia, Fotografia, ChaveIdempotencia, Contador } = require('./modelos');

const categorias = [
  { id: 'buraco', nome: 'Buraco', raio: 15 },
{ id: 'semaforo', nome: 'Semáforo', raio: 25 },
{ id: 'iluminacao', nome: 'Iluminação', raio: 30 },
{ id: 'sinalizacao', nome: 'Sinalização', raio: 20 },
{ id: 'outro', nome: 'Outro', raio: 25 }
];
const estados = new Set(['aberta', 'em-resolucao', 'resolvida']);
const categoriasIds = new Set(categorias.map((categoria) => categoria.id));
const ocorrencias = new Map();

let perdaJaSimulada = false;
const filasPorCategoria = new Map();

async function ligarBaseDados() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('A variável de ambiente MONGODB_URI não está definida.');
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  await Promise.all([
    Ocorrencia.createIndexes(),
                    Fotografia.createIndexes(),
                    ChaveIdempotencia.createIndexes(),
                    Contador.createIndexes()
  ]);
}

function ocorrenciaPublica(ocorrencia) {
  if (!ocorrencia) return null;
  if (typeof ocorrencia.toJSON === 'function') {
    return ocorrencia.toJSON();
  }
  const id = ocorrencia.id || ocorrencia._id;
  const localizacao = {
    lat: ocorrencia.localizacao.lat,
    lng: ocorrencia.localizacao.lng
  };
  if (ocorrencia.localizacao.precisao !== undefined) {
    localizacao.precisao = ocorrencia.localizacao.precisao;
  }
  return {
    id,
    categoria: ocorrencia.categoria,
    descricao: ocorrencia.descricao,
    localizacao,
    temFotografia: Boolean(ocorrencia.temFotografia),
    estado: ocorrencia.estado,
    comunicacoes: ocorrencia.comunicacoes,
    criadaEm: ocorrencia.criadaEm,
    atualizadaEm: ocorrencia.atualizadaEm,
    versao: ocorrencia.versao
  };
}

async function proximaVersao() {
  const doc = await Contador.findOneAndUpdate(
    { _id: 'versao' },
    { $inc: { valor: 1 } },
    { upsert: true, new: true }
  );
  return doc.valor;
}

async function obterVersao() {
  const doc = await Contador.findById('versao').lean();
  return doc ? doc.valor : 0;
}

/**
 * Função pura: recebe a lista de candidatas (ou usa o mapa em memória em testes unitários),
 * filtra por categoria, estado !== 'resolvida', exclusões e raio, e ordena por distância crescente.
 */
function procurarSemelhantes(categoria, localizacao, excluir = [], candidatas = null) {
  const categoriaDefinida = categorias.find((item) => item.id === categoria);
  if (!categoriaDefinida) return [];
  const fonte = Array.isArray(candidatas) ? candidatas : [...ocorrencias.values()];
  const excluidos = new Set(Array.isArray(excluir) ? excluir : []);

  return fonte
  .filter((ocorrencia) => {
    const id = ocorrencia.id || ocorrencia._id;
    return (
      ocorrencia.categoria === categoria &&
      ocorrencia.estado !== 'resolvida' &&
      !excluidos.has(id)
    );
  })
  .map((ocorrencia) => ({
    ocorrencia,
    distancia: distanciaEmMetros(localizacao, ocorrencia.localizacao)
  }))
  .filter((candidata) => candidata.distancia <= categoriaDefinida.raio)
  .sort((a, b) => a.distancia - b.distancia);
}

function executarNaFilaDaCategoria(categoria, tarefa) {
  const anterior = filasPorCategoria.get(categoria) || Promise.resolve();
  const atual = anterior.then(tarefa, tarefa);
  const limpeza = atual.finally(() => {
    if (filasPorCategoria.get(categoria) === limpeza) {
      filasPorCategoria.delete(categoria);
    }
  });
  filasPorCategoria.set(categoria, limpeza);
  return atual;
}

async function procurarIdempotencia(cidadao, chave) {
  return ChaveIdempotencia.findOne({ cidadao, chave }).lean();
}

async function guardarIdempotencia(cidadao, chave, corpo, status, resposta, cabecalhos = {}) {
  if (!chave) return null;
  try {
    await ChaveIdempotencia.create({
      cidadao,
      chave,
      corpo,
      estado: status,
      resposta,
      cabecalhos,
      criadaEm: new Date()
    });
    return null;
  } catch (err) {
    if (err && err.code === 11000) {
      return procurarIdempotencia(cidadao, chave);
    }
    throw err;
  }
}

function respostaPost(req, res, status, corpo, cabecalhos = {}) {
  res.set(cabecalhos);
  if (process.env.SIMULAR_PERDA_RESPOSTA === '1' && !perdaJaSimulada) {
    perdaJaSimulada = true;
    if (res.socket) res.socket.destroy();
    return;
  }
  res.status(status).json(corpo);
}

function gerarId() {
  return randomUUID();
}

module.exports = {
  categorias,
  estados,
  categoriasIds,
  ocorrencias,
  Ocorrencia,
  Fotografia,
  ligarBaseDados,
  ocorrenciaPublica,
  proximaVersao,
  obterVersao,
  procurarSemelhantes,
  executarNaFilaDaCategoria,
  procurarIdempotencia,
  guardarIdempotencia,
  respostaPost,
  gerarId
};
