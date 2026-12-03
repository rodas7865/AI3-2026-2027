let promessaSincronizacaoAtiva = null;

function blobParaDataURL(blob) {
  return new Promise((resolve, reject) => {
    const leitor = new FileReader();
    leitor.onload = () => resolve(leitor.result);
    leitor.onerror = () => reject(leitor.error || new Error('Falha ao ler fotografia Blob'));
    leitor.readAsDataURL(blob);
  });
}

async function lerMensagemErro(resposta) {
  try {
    const dados = await resposta.json();
    if (dados && typeof dados.mensagem === 'string') return dados.mensagem;
  } catch {
    // ignorar corpo não JSON
  }
  return `Erro HTTP ${resposta.status}`;
}

async function notificarPaginas(mensagem) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return;
  const clientes = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const cliente of clientes) {
    cliente.postMessage(mensagem);
  }
}

async function executarSincronizacaoInterna() {
  const bd = self.ReportaBD;
  const cidadao = await bd.obterOuCriarCidadao();
  const todasPendentes = await bd.lerPendentesDe(cidadao);
  const filaAtiva = todasPendentes.filter((item) => !item.erro);

  let criadas = 0;
  let reforcadas = 0;
  let recusadas = 0;
  let recebidas = 0;
  let interrompidaSemErro = false;

  for (const pendente of filaAtiva) {
    await bd.registarTentativa(pendente.idLocal);

    let url = '/v1/ocorrencias';
    let corpoEnvio;

    if (pendente.tipo === 'reforco') {
      url = `/v1/ocorrencias/${encodeURIComponent(pendente.ocorrenciaId)}/reforcos`;
      corpoEnvio = {};
      if (pendente.dados && pendente.dados.comentario) {
        corpoEnvio.comentario = pendente.dados.comentario;
      }
    } else {
      corpoEnvio = {
        categoria: pendente.dados.categoria,
        descricao: pendente.dados.descricao,
        localizacao: pendente.dados.localizacao
      };
      if (Array.isArray(pendente.dados.recusadas) && pendente.dados.recusadas.length > 0) {
        corpoEnvio.recusadas = pendente.dados.recusadas;
      }
      if (pendente.fotografiaBlob) {
        corpoEnvio.fotografia = await blobParaDataURL(pendente.fotografiaBlob);
      }
    }

    let resposta;
    try {
      resposta = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cidadao': cidadao,
          'Idempotency-Key': pendente.chave
        },
        body: JSON.stringify(corpoEnvio)
      });
    } catch (erroRede) {
      const restantes = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro).length;
      const avisoErro = {
        tipo: 'erro-sincronizacao',
        mensagem: erroRede.message || 'Sem ligação ao servidor',
        porEnviar: restantes
      };
      await notificarPaginas(avisoErro);
      throw erroRede;
    }

    if (resposta.status === 200 || resposta.status === 201) {
      const dados = await resposta.json();
      await bd.confirmarPendente(pendente.idLocal, dados.resultado, dados.ocorrencia);
      if (dados.resultado === 'criada') {
        criadas += 1;
      } else {
        reforcadas += 1;
      }
      continue;
    }

    if ([400, 404, 409, 410].includes(resposta.status)) {
      const msg = await lerMensagemErro(resposta);
      await bd.marcarErro(pendente.idLocal, `${resposta.status}: ${msg}`);
      recusadas += 1;
      continue;
    }

    if (resposta.status === 401) {
      interrompidaSemErro = true;
      break;
    }

    if (resposta.status >= 500) {
      const restantes = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro).length;
      const erroServidor = new Error(`Servidor indisponível (${resposta.status})`);
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroServidor.message,
        porEnviar: restantes
      });
      throw erroServidor;
    }
  }

  if (!interrompidaSemErro) {
    const cursor = await bd.obterCursor(cidadao);
    let respPull;
    try {
      respPull = await fetch(`/v1/ocorrencias/alteracoes?desde=${cursor}`, {
        headers: {
          'X-Cidadao': cidadao
        }
      });
    } catch (erroRede) {
      const restantes = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro).length;
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroRede.message || 'Falha ao obter alterações',
        porEnviar: restantes
      });
      throw erroRede;
    }

    if (respPull.status === 200) {
      const dadosPull = await respPull.json();
      await bd.aplicarAlteracoes(cidadao, dadosPull.alteracoes, dadosPull.cursor);
      recebidas = (dadosPull.alteracoes || []).length;
    } else if (respPull.status !== 401) {
      const restantes = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro).length;
      const erroPull = new Error(`Falha no pull (${respPull.status})`);
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroPull.message,
        porEnviar: restantes
      });
      throw erroPull;
    }
  }

  const porEnviar = (await bd.lerPendentesDe(cidadao)).filter((p) => !p.erro).length;
  const resumo = {
    tipo: 'sincronizado',
    criadas,
    reforcadas,
    recusadas,
    recebidas,
    porEnviar
  };

  await notificarPaginas(resumo);
  return resumo;
}

function executarSincronizacao() {
  if (promessaSincronizacaoAtiva) {
    return promessaSincronizacaoAtiva;
  }
  promessaSincronizacaoAtiva = executarSincronizacaoInterna().finally(() => {
    promessaSincronizacaoAtiva = null;
  });
  return promessaSincronizacaoAtiva;
}

self.executarSincronizacao = executarSincronizacao;
