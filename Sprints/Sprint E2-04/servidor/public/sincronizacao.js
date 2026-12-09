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

// Anónimo: X-Cidadao sem cookies. Conta: só o cookie de sessão (sem ele, 401).
function opcoesIdentidade(identidade, anonimo) {
  return identidade === anonimo
    ? { credentials: 'omit', headers: { 'X-Cidadao': identidade } }
    : { credentials: 'same-origin', headers: {} };
}

async function executarSincronizacaoInterna() {
  const bd = self.ReportaBD;
  const cidadao = await bd.obterOuCriarCidadao();
  // Última conta conhecida neste dispositivo (apagada só com «Sair»)
  const ultima = await bd.obterMeta('sessao');
  const identidades = [cidadao];
  if (ultima && ultima.conta) {
    let sessaoServidor;
    try {
      const resposta = await fetch('/v1/sessao');
      if (!resposta.ok) throw new Error(`Servidor indisponível (${resposta.status})`);
      sessaoServidor = await resposta.json();
    } catch (erro) {
      const porEnviar = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
      await notificarPaginas({ tipo: 'erro-sincronizacao', mensagem: erro.message, porEnviar });
      throw erro;
    }
    // Nunca enviar pendentes de uma conta com o cookie de outra
    if (!sessaoServidor.autenticado || sessaoServidor.conta === ultima.conta) {
      identidades.push(ultima.conta);
    }
  }
  const filaAtiva = (await bd.lerTodasPendentes())
    .filter((item) => !item.erro && identidades.includes(item.cidadao));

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
      const opcoes = opcoesIdentidade(pendente.cidadao, cidadao);
      resposta = await fetch(url, {
        method: 'POST',
        credentials: opcoes.credentials,
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': pendente.chave,
          ...opcoes.headers
        },
        body: JSON.stringify(corpoEnvio)
      });
    } catch (erroRede) {
      const restantes = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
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
      const restantes = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
      const erroServidor = new Error(`Servidor indisponível (${resposta.status})`);
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroServidor.message,
        porEnviar: restantes
      });
      throw erroServidor;
    }
  }

  for (const identidade of identidades) {
    if (interrompidaSemErro) break;
    const cursor = await bd.obterCursor(identidade);
    let respPull;
    try {
      respPull = await fetch(`/v1/ocorrencias/alteracoes?desde=${cursor}`, opcoesIdentidade(identidade, cidadao));
    } catch (erroRede) {
      const restantes = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroRede.message || 'Falha ao obter alterações',
        porEnviar: restantes
      });
      throw erroRede;
    }

    if (respPull.status === 200) {
      const dadosPull = await respPull.json();
      await bd.aplicarAlteracoes(identidade, dadosPull.alteracoes, dadosPull.cursor);
      recebidas += (dadosPull.alteracoes || []).length;
    } else if (respPull.status === 401) {
      interrompidaSemErro = true;
    } else {
      const restantes = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
      const erroPull = new Error(`Falha no pull (${respPull.status})`);
      await notificarPaginas({
        tipo: 'erro-sincronizacao',
        mensagem: erroPull.message,
        porEnviar: restantes
      });
      throw erroPull;
    }
  }

  if (interrompidaSemErro) {
    await notificarPaginas({ tipo: 'sessao-expirada' });
  }

  const porEnviar = (await bd.lerTodasPendentes()).filter((p) => !p.erro).length;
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
