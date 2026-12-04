const LIMITE_FOTOGRAFIA_BYTES = 300 * 1024;
const TIMEOUT_SEMELHANTES_MS = 3000;

function carregarImagem(ficheiro) {
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(ficheiro);
		const img = new Image();
		img.onload = () => {
			URL.revokeObjectURL(url);
			resolve(img);
		};
		img.onerror = () => {
			URL.revokeObjectURL(url);
			reject(new Error('Não foi possível ler a imagem selecionada'));
		};
		img.src = url;
	});
}

function canvasParaBlobJPEG(canvas, qualidade) {
	return new Promise((resolve, reject) => {
		canvas.toBlob(
			(blob) => {
				if (!blob) reject(new Error('Falha ao comprimir fotografia'));
				else resolve(blob);
			},
			'image/jpeg',
			qualidade
		);
	});
}

async function reduzirFotografiaParaBlob(ficheiro) {
	const img = await carregarImagem(ficheiro);
	let largura = img.naturalWidth || img.width;
	let altura = img.naturalHeight || img.height;

	const maxInicial = 1280;
	if (largura > maxInicial || altura > maxInicial) {
		const escala = maxInicial / Math.max(largura, altura);
		largura = Math.round(largura * escala);
		altura = Math.round(altura * escala);
	}

	const canvas = document.createElement('canvas');
	const ctx = canvas.getContext('2d');

	for (let tentativa = 0; tentativa < 8; tentativa += 1) {
		canvas.width = Math.max(1, largura);
		canvas.height = Math.max(1, altura);
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

		for (const qualidade of [0.82, 0.68, 0.54, 0.42]) {
			const blob = await canvasParaBlobJPEG(canvas, qualidade);
			if (blob.size <= LIMITE_FOTOGRAFIA_BYTES) {
				return blob;
			}
		}

		largura = Math.round(largura * 0.75);
		altura = Math.round(altura * 0.75);
	}

	throw new Error('Não foi possível reduzir a fotografia para 300 KB');
}

async function consultarSemelhantesComTimeout(categoria, localizacao, cidadao) {
	if (!navigator.onLine) return null;

	const controlador = new AbortController();
	const temporizador = setTimeout(() => controlador.abort(), TIMEOUT_SEMELHANTES_MS);

	try {
		const params = new URLSearchParams({
			categoria,
			lat: String(localizacao.lat),
										   lng: String(localizacao.lng)
		});
		const resposta = await fetch(`/v1/ocorrencias/semelhantes?${params.toString()}`, {
			headers: { 'X-Cidadao': cidadao },
			signal: controlador.signal
		});
		if (!resposta.ok) return null;
		const dados = await resposta.json();
		return Array.isArray(dados.candidatas) ? dados.candidatas : [];
	} catch {
		return null;
	} finally {
		clearTimeout(temporizador);
	}
}

window.ReportaFormulario = {
	reduzirFotografiaParaBlob,
	consultarSemelhantesComTimeout
};
