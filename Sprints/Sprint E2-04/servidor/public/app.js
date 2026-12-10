const CATEGORIAS_OMISSAO = [
  { id: 'buraco', nome: 'Buraco', raio: 15 },
{ id: 'semaforo', nome: 'Semáforo', raio: 25 },
{ id: 'iluminacao', nome: 'Iluminação', raio: 30 },
{ id: 'sinalizacao', nome: 'Sinalização', raio: 20 },
{ id: 'outro', nome: 'Outro', raio: 25 }
];

const NOMES_ESTADO = {
  aberta: 'Aberta',
  'em-resolucao': 'Em resolução',
  resolvida: 'Resolvida'
};

let cidadaoAtual = null;
let categoriasAtuais = [...CATEGORIAS_OMISSAO];
let fotografiaBlobAtual = null;
let localizacaoAtual = null;
let candidatasAtuais = [];
let mapaLeaflet = null;
let marcadorMapa = null;

let falhasConsecutivas = 0;
let temporizadorBackoff = null;

function tempoDeEspera(falhas) {
  const n = Math.max(1, falhas);
  const base = Math.min(60000, 1000 * Math.pow(2, n - 1));
  const fatorAleatorio = 0.8 + Math.random() * 0.4;
  return Math.round(base * fatorAleatorio);
}

function suportaBackgroundSync() {
  return 'serviceWorker' in navigator && 'SyncManager' in window;
}

async function enviarMensagemSW(mensagem) {
  if (!('serviceWorker' in navigator)) return;
  const registo = await navigator.serviceWorker.ready;
  if (registo.active) {
    registo.active.postMessage(mensagem);
  }
}

function agendarBackoffPlanoB() {
  if (temporizadorBackoff) clearTimeout(temporizadorBackoff);
  const espera = tempoDeEspera(falhasConsecutivas);
  temporizadorBackoff = setTimeout(() => {
    temporizadorBackoff = null;
    pedirSync(true);
  }, espera);
}

async function pedirSync(forcarMensagem = false) {
  if (!('serviceWorker' in navigator)) return;

  try {
    const registo = await navigator.serviceWorker.ready;
    if (!forcarMensagem && suportaBackgroundSync()) {
      await registo.sync.register('sincronizar-reporta');
      return;
    }
    await enviarMensagemSW({ tipo: 'sincronizar' });
  } catch {
    await enviarMensagemSW({ tipo: 'sincronizar' });
  }
}

function atualizarIndicadorRede() {
  const badge = document.getElementById('estado-rede');
  if (!badge) return;
  if (navigator.onLine) {
    badge.textContent = '● Com ligação';
    badge.className = 'badge-rede online';
  } else {
    badge.textContent = '○ Sem ligação (modo offline)';
    badge.className = 'badge-rede offline';
  }
}

function obterCategoriaPorId(id) {
  return categoriasAtuais.find((c) => c.id === id) || categoriasAtuais[0];
}

function nomeCategoria(id) {
  const cat = categoriasAtuais.find((c) => c.id === id);
  return cat ? cat.nome : id;
}

async function carregarCategorias() {
  const guardadas = await window.ReportaBD.lerCategorias();
  if (guardadas.length > 0) {
    categoriasAtuais = guardadas;
  }
  preencherSelectCategorias();

  if (navigator.onLine) {
    try {
      const resp = await fetch('/v1/categorias');
      if (resp.ok) {
        const lista = await resp.json();
        if (Array.isArray(lista) && lista.length > 0) {
          categoriasAtuais = lista;
          await window.ReportaBD.guardarCategorias(lista);
          preencherSelectCategorias();
        }
      }
    } catch {
      // mantém categorias em cache local
    }
  }
}

function preencherSelectCategorias() {
  const select = document.getElementById('campo-categoria');
  const valorAnterior = select.value;
  select.innerHTML = '';
  for (const cat of categoriasAtuais) {
    const opt = document.createElement('option');
    opt.value = cat.id;
    opt.textContent = `${cat.nome} (raio ${cat.raio} m)`;
    select.appendChild(opt);
  }
  if (valorAnterior && categoriasAtuais.some((c) => c.id === valorAnterior)) {
    select.value = valorAnterior;
  }
  atualizarAvisoPrecisao();
}

function atualizarAvisoPrecisao() {
  const caixa = document.getElementById('info-localizacao');
  if (!localizacaoAtual) {
    caixa.textContent = 'Localização ainda não obtida.';
    caixa.className = 'info-gps';
    return;
  }
  const cat = obterCategoriaPorId(document.getElementById('campo-categoria').value);
  const { lat, lng, precisao } = localizacaoAtual;
  let texto = `Coordenadas: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  if (typeof precisao === 'number') {
    texto += ` · Precisão: ±${Math.round(precisao)} m`;
    if (cat && precisao > cat.raio) {
      texto += ` — Atenção: precisão pior do que o raio da categoria (${cat.raio} m).`;
      caixa.className = 'info-gps aviso';
    } else {
      caixa.className = 'info-gps ok';
    }
  } else {
    caixa.className = 'info-gps ok';
  }
  caixa.textContent = texto;
}

function iniciarOuAtualizarMapa() {
  const contentor = document.getElementById('mapa-localizacao');
  const avisoMapa = document.getElementById('aviso-mapa');

  if (!navigator.onLine || typeof window.L === 'undefined') {
    contentor.hidden = true;
    avisoMapa.hidden = false;
    avisoMapa.textContent =
    'Mapa indisponível sem ligação (ou Leaflet não carregado). Pode continuar a submeter com as coordenadas GPS.';
  return;
  }

  if (!localizacaoAtual) return;

  contentor.hidden = false;
  avisoMapa.hidden = true;

  const coords = [localizacaoAtual.lat, localizacaoAtual.lng];
  if (!mapaLeaflet) {
    mapaLeaflet = window.L.map('mapa-localizacao').setView(coords, 17);
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(mapaLeaflet);

    marcadorMapa = window.L.marker(coords, { draggable: true }).addTo(mapaLeaflet);
    marcadorMapa.on('dragend', () => {
      const pos = marcadorMapa.getLatLng();
      localizacaoAtual = {
        lat: Number(pos.lat.toFixed(6)),
                    lng: Number(pos.lng.toFixed(6)),
                    precisao: localizacaoAtual.precisao
      };
      atualizarAvisoPrecisao();
    });

    mapaLeaflet.on('click', (e) => {
      marcadorMapa.setLatLng(e.latlng);
      localizacaoAtual = {
        lat: Number(e.latlng.lat.toFixed(6)),
                   lng: Number(e.latlng.lng.toFixed(6)),
                   precisao: localizacaoAtual.precisao
      };
      atualizarAvisoPrecisao();
    });
  } else {
    mapaLeaflet.setView(coords, 17);
    marcadorMapa.setLatLng(coords);
  }
}

function obterLocalizacaoGPS() {
  const caixa = document.getElementById('info-localizacao');
  if (!('geolocation' in navigator)) {
    caixa.textContent = 'Geolocalização não suportada neste navegador.';
    caixa.className = 'info-gps aviso';
    return;
  }

  caixa.textContent = 'A obter localização GPS de alta precisão…';
  caixa.className = 'info-gps';

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      localizacaoAtual = {
        lat: Number(pos.coords.latitude.toFixed(6)),
                                           lng: Number(pos.coords.longitude.toFixed(6)),
                                           precisao: Math.round(pos.coords.accuracy)
      };
      atualizarAvisoPrecisao();
      iniciarOuAtualizarMapa();
    },
    (erro) => {
      caixa.textContent = `Não foi possível obter GPS (${erro.message}).`;
      caixa.className = 'info-gps aviso';
    },
    {
      enableHighAccuracy: true,
      timeout: 10000,
      maximumAge: 0
    }
  );
}

function limparFormulario() {
  document.getElementById('campo-descricao').value = '';
  document.getElementById('campo-fotografia').value = '';
  fotografiaBlobAtual = null;
  candidatasAtuais = [];
  const preview = document.getElementById('previsualizacao-foto');
  preview.hidden = true;
  preview.removeAttribute('src');
  document.getElementById('info-foto').textContent = '';
  esconderCandidatas();
}

function esconderCandidatas() {
  const secao = document.getElementById('secao-candidatas');
  secao.hidden = true;
  document.getElementById('lista-candidatas').innerHTML = '';
}

async function gravarPendenteNova(recusadas = []) {
  const categoria = document.getElementById('campo-categoria').value;
  const descricao = document.getElementById('campo-descricao').value.trim();

  const dados = {
    categoria,
    descricao,
    localizacao: { ...localizacaoAtual }
  };
  if (recusadas.length > 0) {
    dados.recusadas = recusadas;
  }

  await window.ReportaBD.acrescentarPendente(
    {
      tipo: 'ocorrencia',
      dados,
      fotografiaBlob: fotografiaBlobAtual
    },
    await identidadeAtual()
  );

  limparFormulario();
  mostrarMensagemFormulario('Comunicação guardada no dispositivo. Será sincronizada automaticamente.');
  await atualizarVistaMinhasComunicacoes();
  await pedirSync();
}

async function gravarPendenteReforco(ocorrenciaCandidata) {
  await window.ReportaBD.acrescentarPendente(
    {
      tipo: 'reforco',
      ocorrenciaId: ocorrenciaCandidata.id,
      dados: {
        categoria: ocorrenciaCandidata.categoria,
        descricao: ocorrenciaCandidata.descricao
      }
    },
    await identidadeAtual()
  );

  limparFormulario();
  mostrarMensagemFormulario('Reforço guardado no dispositivo. Será sincronizado automaticamente.');
  await atualizarVistaMinhasComunicacoes();
  await pedirSync();
}

function mostrarCandidatas(candidatas) {
  candidatasAtuais = candidatas;
  const secao = document.getElementById('secao-candidatas');
  const lista = document.getElementById('lista-candidatas');
  lista.innerHTML = '';

  for (const item of candidatas) {
    const oc = item.ocorrencia;
    const cartao = document.createElement('article');
    cartao.className = 'cartao-candidata';

    const titulo = document.createElement('h4');
    titulo.textContent = `${nomeCategoria(oc.categoria)} · a ${item.distancia} m (${oc.comunicacoes} ${
      oc.comunicacoes === 1 ? 'comunicação' : 'comunicações'
    })`;
    cartao.appendChild(titulo);

    const desc = document.createElement('p');
    desc.textContent = oc.descricao;
    cartao.appendChild(desc);

    if (oc.temFotografia) {
      const img = document.createElement('img');
      img.src = `/v1/ocorrencias/${encodeURIComponent(oc.id)}/fotografia`;
      img.alt = 'Fotografia da ocorrência existente';
      img.className = 'foto-candidata';
      cartao.appendChild(img);
    }

    const botoes = document.createElement('div');
    botoes.className = 'acoes-candidata';

    const btnEsta = document.createElement('button');
    btnEsta.type = 'button';
    btnEsta.className = 'btn-secundario';
    btnEsta.textContent = 'É esta';
    btnEsta.addEventListener('click', () => gravarPendenteReforco(oc));

    botoes.appendChild(btnEsta);
    cartao.appendChild(botoes);
    lista.appendChild(cartao);
  }

  const btnOutra = document.createElement('button');
  btnOutra.type = 'button';
  btnOutra.className = 'btn-primario';
  btnOutra.textContent = 'É outra (criar nova ocorrência)';
  btnOutra.addEventListener('click', () => {
    const idsRecusados = candidatasAtuais.map((c) => c.ocorrencia.id);
    gravarPendenteNova(idsRecusados);
  });
  lista.appendChild(btnOutra);

  secao.hidden = false;
}

function mostrarMensagemFormulario(texto, isErro = false) {
  const el = document.getElementById('mensagem-formulario');
  el.textContent = texto;
  el.className = isErro ? 'msg-form erro' : 'msg-form sucesso';
  el.hidden = false;
}

async function submeterFormulario(evento) {
  evento.preventDefault();
  const categoria = document.getElementById('campo-categoria').value;
  const descricao = document.getElementById('campo-descricao').value.trim();

  if (!categoria) {
    mostrarMensagemFormulario('Selecione uma categoria.', true);
    return;
  }
  if (descricao.length < 10 || descricao.length > 500) {
    mostrarMensagemFormulario('A descrição deve ter entre 10 e 500 caracteres.', true);
    return;
  }
  if (!localizacaoAtual) {
    mostrarMensagemFormulario('Obtenha primeiro a localização GPS.', true);
    return;
  }

  mostrarMensagemFormulario('A verificar ocorrências semelhantes…');

  const candidatas = await window.ReportaFormulario.consultarSemelhantesComTimeout(
    categoria,
    localizacaoAtual,
    cidadaoAtual
  );

  if (candidatas && candidatas.length > 0) {
    mostrarMensagemFormulario('Encontrámos ocorrências próximas. Confirme se alguma corresponde:');
    mostrarCandidatas(candidatas);
    return;
  }

  await gravarPendenteNova([]);
}

function idCurto(uuid) {
  return String(uuid || '').slice(0, 8);
}

async function atualizarVistaMinhasComunicacoes() {
  const contentor = document.getElementById('lista-minhas');
  if (!contentor || !cidadaoAtual) return;

  const [pendentes, minhas, ocorrencias] = await Promise.all([
    window.ReportaBD.lerTodasPendentes(),
                                                             window.ReportaBD.lerTodasMinhas(),
                                                             window.ReportaBD.lerTodasOcorrencias()
  ]);

  const mapaOcorrencias = new Map(ocorrencias.map((oc) => [oc.id, oc]));
  contentor.innerHTML = '';

  if (pendentes.length === 0 && minhas.length === 0) {
    const vazio = document.createElement('p');
    vazio.className = 'vazio';
    vazio.textContent = 'Ainda não registou comunicações neste dispositivo.';
    contentor.appendChild(vazio);
    return;
  }

  // 1. Pendentes (por enviar ou com erro)
  for (const pend of [...pendentes].sort((a, b) => b.idLocal - a.idLocal)) {
    const item = document.createElement('article');
    item.className = pend.erro ? 'item-comunicacao estado-erro' : 'item-comunicacao estado-pendente';

    const cab = document.createElement('div');
    cab.className = 'item-cabecalho';

    const catSpan = document.createElement('strong');
    catSpan.textContent = nomeCategoria(pend.dados.categoria);
    cab.appendChild(catSpan);

    const estadoSpan = document.createElement('span');
    estadoSpan.className = 'etiqueta-estado';
    if (pend.erro) {
      estadoSpan.textContent = `✕ Erro: ${pend.erro}`;
    } else {
      const n = pend.tentativas || 0;
      estadoSpan.textContent = `⏳ Por enviar (${n} ${n === 1 ? 'tentativa' : 'tentativas'})`;
    }
    cab.appendChild(estadoSpan);
    item.appendChild(cab);

    if (pend.dados && pend.dados.descricao) {
      const pDesc = document.createElement('p');
      pDesc.textContent = pend.dados.descricao;
      item.appendChild(pDesc);
    }

    // Se falhou com 410 (ocorrência resolvida entretanto), dar ação ao cidadão
    if (pend.erro && pend.erro.startsWith('410') && pend.tipo === 'reforco') {
      const btnNova = document.createElement('button');
      btnNova.type = 'button';
      btnNova.className = 'btn-secundario';
      btnNova.textContent = 'Comunicar como nova ocorrência';
      btnNova.addEventListener('click', async () => {
        await window.ReportaBD.apagarPendente(pend.idLocal);
        if (pend.dados && pend.dados.categoria) {
          document.getElementById('campo-categoria').value = pend.dados.categoria;
        }
        if (pend.dados && pend.dados.descricao) {
          document.getElementById('campo-descricao').value = pend.dados.descricao;
        }
        await atualizarVistaMinhasComunicacoes();
        document.getElementById('campo-descricao').focus();
      });
      item.appendChild(btnNova);
    }

    contentor.appendChild(item);
  }

  // 2. Confirmadas (minhas + estado atual em ocorrencias)
  for (const reg of minhas) {
    const oc = mapaOcorrencias.get(reg.ocorrenciaId);
    const estadoAtual = oc ? oc.estado : 'aberta';
    const numComunicacoes = oc ? oc.comunicacoes : 1;

    const item = document.createElement('article');
    item.className = `item-comunicacao estado-${estadoAtual}`;

    const cab = document.createElement('div');
    cab.className = 'item-cabecalho';

    const catSpan = document.createElement('strong');
    catSpan.textContent = nomeCategoria((oc && oc.categoria) || (reg.dados && reg.dados.categoria));
    cab.appendChild(catSpan);

    const estadoServidor = document.createElement('span');
    estadoServidor.className = 'etiqueta-servidor';
    const iconeServidor = estadoAtual === 'resolvida' ? '✔' : estadoAtual === 'em-resolucao' ? '⚙' : '●';
    estadoServidor.textContent = `${iconeServidor} ${NOMES_ESTADO[estadoAtual] || estadoAtual}`;
    cab.appendChild(estadoServidor);
    item.appendChild(cab);

    const sub = document.createElement('p');
    sub.className = 'resultado-sinc';
    if (reg.resultado === 'criada') {
      sub.textContent = `✓ Criada — n.º ${idCurto(reg.ocorrenciaId)} (${numComunicacoes} ${
        numComunicacoes === 1 ? 'comunicação' : 'comunicações'
      })`;
    } else if (reg.resultado === 'reforcada') {
      sub.textContent = `✓ Juntada à n.º ${idCurto(reg.ocorrenciaId)} (${numComunicacoes} comunicações)`;
    } else {
      sub.textContent = `✓ Já tinha comunicado (n.º ${idCurto(reg.ocorrenciaId)})`;
    }
    item.appendChild(sub);

    const descTexto = (oc && oc.descricao) || (reg.dados && reg.dados.descricao);
    if (descTexto) {
      const pDesc = document.createElement('p');
      pDesc.textContent = descTexto;
      item.appendChild(pDesc);
    }

    contentor.appendChild(item);
  }
}

async function identidadeAtual() {
  const ultima = await window.ReportaBD.obterMeta('sessao');
  return (ultima && ultima.conta) || cidadaoAtual;
}

function mostrarSessao(ultima, expirada) {
  const comConta = Boolean(ultima && ultima.conta);
  document.getElementById('nome-sessao').textContent = comConta
    ? `${ultima.nome}${expirada ? ' (sessão expirada)' : ''}`
    : 'Anónimo';
  const entrar = document.getElementById('ligacao-entrar');
  entrar.hidden = comConta && !expirada;
  entrar.textContent = expirada ? 'Entrar de novo' : 'Entrar com GitHub';
  document.getElementById('btn-sair').hidden = !comConta;
}

async function atualizarSessao() {
  const ultima = await window.ReportaBD.obterMeta('sessao');
  try {
    const resposta = await fetch('/v1/sessao');
    if (!resposta.ok) throw new Error('indisponível');
    const atual = await resposta.json();
    if (atual.autenticado) {
      await window.ReportaBD.guardarMeta('sessao', atual);
      return mostrarSessao(atual, false);
    }
    // Havia conta e não houve «Sair»: a sessão expirou
    mostrarSessao(ultima, Boolean(ultima && ultima.conta));
  } catch {
    mostrarSessao(ultima, false); // sem rede: usa a última sessão conhecida
  }
}

async function sair() {
  try {
    const resposta = await fetch('/v1/sessao', { method: 'DELETE' });
    if (!resposta.ok) throw new Error('indisponível');
  } catch {
    mostrarMensagemFormulario('Não foi possível sair. Verifique a ligação.', true);
    return;
  }
  await window.ReportaBD.guardarMeta('sessao', { autenticado: false });
  mostrarSessao(null, false);
}

window.addEventListener('DOMContentLoaded', async () => {
  atualizarIndicadorRede();
  cidadaoAtual = await window.ReportaBD.obterOuCriarCidadao();
  document.getElementById('id-cidadao').textContent = idCurto(cidadaoAtual);
  document.getElementById('btn-sair').addEventListener('click', sair);

  // Pede armazenamento persistente (o browser pode recusar) e regista o resultado
  if (navigator.storage && navigator.storage.persist) {
    try {
      const jaPersistente = await navigator.storage.persisted();
      const concedido = jaPersistente || (await navigator.storage.persist());
      console.log('navigator.storage.persist():', concedido);
      await window.ReportaBD.guardarMeta('persistencia', { concedido, em: new Date().toISOString() });
    } catch (erro) {
      console.warn('Não foi possível pedir armazenamento persistente:', erro);
    }
  }
  await atualizarSessao();
  const resultadoAuth = new URLSearchParams(location.search).get('auth');
  if (resultadoAuth) {
    mostrarMensagemFormulario(
      resultadoAuth === 'recusada' ? 'A entrada foi recusada no GitHub.' : 'Não foi possível entrar. Tente de novo.',
      true
    );
    history.replaceState(null, '', '/');
  }

  await carregarCategorias();
  await atualizarVistaMinhasComunicacoes();
  obterLocalizacaoGPS();

  document.getElementById('campo-categoria').addEventListener('change', atualizarAvisoPrecisao);
  document.getElementById('btn-gps').addEventListener('click', obterLocalizacaoGPS);
  document.getElementById('form-ocorrencia').addEventListener('submit', submeterFormulario);

  document.getElementById('campo-fotografia').addEventListener('change', async (evento) => {
    const ficheiro = evento.target.files && evento.target.files[0];
    const infoFoto = document.getElementById('info-foto');
    const preview = document.getElementById('previsualizacao-foto');

    if (!ficheiro) {
      fotografiaBlobAtual = null;
      preview.hidden = true;
      infoFoto.textContent = '';
      return;
    }

    try {
      infoFoto.textContent = 'A comprimir fotografia…';
      const blob = await window.ReportaFormulario.reduzirFotografiaParaBlob(ficheiro);
      fotografiaBlobAtual = blob;
      preview.src = URL.createObjectURL(blob);
      preview.hidden = false;
      infoFoto.textContent = `Fotografia pronta (${Math.round(blob.size / 1024)} KB JPEG)`;
    } catch (err) {
      fotografiaBlobAtual = null;
      preview.hidden = true;
      infoFoto.textContent = err.message;
    }
  });

  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('/sw.js');
    } catch (erro) {
      console.error('Falha ao registar o service worker:', erro);
    }

    navigator.serviceWorker.addEventListener('message', async (evento) => {
      const dados = evento.data || {};
      if (dados.tipo === 'sessao-expirada') {
        mostrarSessao(await window.ReportaBD.obterMeta('sessao'), true);
      } else if (dados.tipo === 'sincronizado') {
        falhasConsecutivas = 0;
        if (temporizadorBackoff) {
          clearTimeout(temporizadorBackoff);
          temporizadorBackoff = null;
        }
        await atualizarVistaMinhasComunicacoes();
      } else if (dados.tipo === 'erro-sincronizacao') {
        await atualizarVistaMinhasComunicacoes();
        if (!suportaBackgroundSync() && dados.porEnviar > 0 && navigator.onLine) {
          falhasConsecutivas += 1;
          agendarBackoffPlanoB();
        }
      }
    });
  }

  // Plano B (e arranque): sincronizar ao abrir
  if (!suportaBackgroundSync()) {
    pedirSync(true);
  } else {
    pedirSync();
  }

  window.addEventListener('online', () => {
    atualizarIndicadorRede();
    if (!suportaBackgroundSync()) {
      pedirSync(true);
    } else {
      pedirSync();
    }
    iniciarOuAtualizarMapa();
  });

  window.addEventListener('offline', () => {
    atualizarIndicadorRede();
    iniciarOuAtualizarMapa();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !suportaBackgroundSync()) {
      pedirSync(true);
    }
  });
});
