const NOME_BD = 'reporta-bd';
const VERSAO_BD = 1;

let promessaBD = null;

function abrirBD() {
	if (promessaBD) return promessaBD;
	promessaBD = new Promise((resolve, reject) => {
		const pedido = indexedDB.open(NOME_BD, VERSAO_BD);

		pedido.onupgradeneeded = (evento) => {
			const bd = evento.target.result;

			if (!bd.objectStoreNames.contains('ocorrencias')) {
				const lojaOcorrencias = bd.createObjectStore('ocorrencias', { keyPath: 'id' });
				lojaOcorrencias.createIndex('porEstado', 'estado', { unique: false });
			}

			if (!bd.objectStoreNames.contains('pendentes')) {
				const lojaPendentes = bd.createObjectStore('pendentes', {
					keyPath: 'idLocal',
					autoIncrement: true
				});
				lojaPendentes.createIndex('porCidadao', 'cidadao', { unique: false });
			}

			if (!bd.objectStoreNames.contains('minhas')) {
				const lojaMinhas = bd.createObjectStore('minhas', { keyPath: 'idLocal' });
				lojaMinhas.createIndex('porOcorrencia', 'ocorrenciaId', { unique: false });
			}

			if (!bd.objectStoreNames.contains('meta')) {
				bd.createObjectStore('meta', { keyPath: 'chave' });
			}
		};

		pedido.onsuccess = () => resolve(pedido.result);
		pedido.onerror = () => {
			promessaBD = null;
			reject(pedido.error || new Error('Não foi possível abrir a IndexedDB reporta-bd'));
		};
	});
	return promessaBD;
}

function executarTransacao(lojas, modo, fn) {
	return abrirBD().then(
		(bd) =>
		new Promise((resolve, reject) => {
			const tx = bd.transaction(lojas, modo);
			let resultado;

			tx.oncomplete = () => resolve(resultado);
			tx.onerror = () => reject(tx.error || new Error('Erro na transação IndexedDB'));
			tx.onabort = () => reject(tx.error || new Error('Transação IndexedDB abortada'));

			fn(tx, (valor) => {
				resultado = valor;
			});
		})
	);
}

function obterMeta(chave) {
	return executarTransacao(['meta'], 'readonly', (tx, definirResultado) => {
		const req = tx.objectStore('meta').get(chave);
		req.onsuccess = () => {
			definirResultado(req.result ? req.result.valor : undefined);
		};
	});
}

function guardarMeta(chave, valor) {
	return executarTransacao(['meta'], 'readwrite', (tx, definirResultado) => {
		tx.objectStore('meta').put({ chave, valor });
		definirResultado(valor);
	});
}

async function obterOuCriarCidadao() {
	const existente = await obterMeta('cidadao');
	if (existente) return existente;
	const novo = crypto.randomUUID();
	await guardarMeta('cidadao', novo);
	return novo;
}

function guardarCategorias(categorias) {
	return guardarMeta('categorias', categorias);
}

async function lerCategorias() {
	const guardadas = await obterMeta('categorias');
	return Array.isArray(guardadas) ? guardadas : [];
}

async function obterCursor(cidadao) {
	const valor = await obterMeta(`cursor:${cidadao}`);
	return Number.isInteger(valor) && valor >= 0 ? valor : 0;
}

function acrescentarPendente(dados, cidadao) {
	const chave = crypto.randomUUID();
	const registo = {
		cidadao,
		chave,
		tipo: dados.tipo || 'ocorrencia',
		ocorrenciaId: dados.ocorrenciaId || null,
		dados: dados.dados || {},
		fotografiaBlob: dados.fotografiaBlob || null,
		tentativas: 0,
		erro: null,
		criadaEm: new Date().toISOString()
	};

	return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
		const req = tx.objectStore('pendentes').add(registo);
		req.onsuccess = () => {
			definirResultado({ ...registo, idLocal: req.result });
		};
	});
}

function lerPendentesDe(cidadao) {
	return executarTransacao(['pendentes'], 'readonly', (tx, definirResultado) => {
		const indice = tx.objectStore('pendentes').index('porCidadao');
		const req = indice.getAll(IDBKeyRange.only(cidadao));
		req.onsuccess = () => {
			const lista = (req.result || []).sort((a, b) => a.idLocal - b.idLocal);
			definirResultado(lista);
		};
	});
}

function lerTodasPendentes() {
	return executarTransacao(['pendentes'], 'readonly', (tx, definirResultado) => {
		const req = tx.objectStore('pendentes').getAll();
		req.onsuccess = () => definirResultado(req.result || []);
	});
}

function lerTodasMinhas() {
	return executarTransacao(['minhas'], 'readonly', (tx, definirResultado) => {
		const req = tx.objectStore('minhas').getAll();
		req.onsuccess = () => definirResultado((req.result || []).sort((a, b) => b.idLocal - a.idLocal));
	});
}

function registarTentativa(idLocal) {
	return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
		const loja = tx.objectStore('pendentes');
		const req = loja.get(idLocal);
		req.onsuccess = () => {
			const item = req.result;
			if (!item) {
				definirResultado(null);
				return;
			}
			item.tentativas = (item.tentativas || 0) + 1;
			item.ultimaTentativaEm = new Date().toISOString();
			loja.put(item);
			definirResultado(item);
		};
	});
}

function marcarErro(idLocal, mensagem) {
	return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
		const loja = tx.objectStore('pendentes');
		const req = loja.get(idLocal);
		req.onsuccess = () => {
			const item = req.result;
			if (!item) {
				definirResultado(null);
				return;
			}
			item.erro = mensagem || 'Erro ao enviar comunicação';
			loja.put(item);
			definirResultado(item);
		};
	});
}

function apagarPendente(idLocal) {
	return executarTransacao(['pendentes'], 'readwrite', (tx, definirResultado) => {
		tx.objectStore('pendentes').delete(idLocal);
		definirResultado(true);
	});
}

function confirmarPendente(idLocal, resultado, ocorrencia) {
	return executarTransacao(['pendentes', 'minhas', 'ocorrencias'], 'readwrite', (tx, definirResultado) => {
		const lojaPendentes = tx.objectStore('pendentes');
		const lojaMinhas = tx.objectStore('minhas');
		const lojaOcorrencias = tx.objectStore('ocorrencias');

		const reqLer = lojaPendentes.get(idLocal);
		reqLer.onsuccess = () => {
			const pendente = reqLer.result;
			lojaPendentes.delete(idLocal);

			if (pendente) {
				lojaMinhas.put({
					idLocal,
					cidadao: pendente.cidadao,
					ocorrenciaId: ocorrencia.id,
					resultado,
					dados: pendente.dados,
					confirmadaEm: new Date().toISOString()
				});
			}

			lojaOcorrencias.put(ocorrencia);
			definirResultado({ idLocal, resultado, ocorrencia });
		};
	});
}

function aplicarAlteracoes(cidadao, alteracoes, cursor) {
	return executarTransacao(['ocorrencias', 'meta'], 'readwrite', (tx, definirResultado) => {
		const lojaOcorrencias = tx.objectStore('ocorrencias');
		const lojaMeta = tx.objectStore('meta');

		for (const ocorrencia of alteracoes || []) {
			lojaOcorrencias.put(ocorrencia);
		}
		lojaMeta.put({ chave: `cursor:${cidadao}`, valor: cursor });
		definirResultado({ aplicadas: (alteracoes || []).length, cursor });
	});
}

function lerMinhasDe(cidadao) {
	return executarTransacao(['minhas'], 'readonly', (tx, definirResultado) => {
		const req = tx.objectStore('minhas').getAll();
		req.onsuccess = () => {
			const lista = (req.result || [])
			.filter((item) => item.cidadao === cidadao)
			.sort((a, b) => b.idLocal - a.idLocal);
			definirResultado(lista);
		};
	});
}

function lerTodasOcorrencias() {
	return executarTransacao(['ocorrencias'], 'readonly', (tx, definirResultado) => {
		const req = tx.objectStore('ocorrencias').getAll();
		req.onsuccess = () => {
			definirResultado(req.result || []);
		};
	});
}

const ReportaBD = {
	abrirBD,
	obterMeta,
	guardarMeta,
	obterOuCriarCidadao,
	guardarCategorias,
	lerCategorias,
	obterCursor,
	acrescentarPendente,
	lerPendentesDe,
	lerTodasPendentes,
	lerTodasMinhas,
	registarTentativa,
	marcarErro,
	apagarPendente,
	confirmarPendente,
	aplicarAlteracoes,
	lerMinhasDe,
	lerTodasOcorrencias
};

self.ReportaBD = ReportaBD;
