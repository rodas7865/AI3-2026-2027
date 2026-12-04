const mongoose = require('mongoose');

const localizacaoSchema = new mongoose.Schema(
	{
		lat: { type: Number, required: true, min: -90, max: 90 },
		lng: { type: Number, required: true, min: -180, max: 180 },
		precisao: { type: Number, min: 0 }
	},
	{ _id: false }
);

const ocorrenciaSchema = new mongoose.Schema(
	{
		_id: { type: String, required: true },
		categoria: {
			type: String,
			required: true,
			enum: ['buraco', 'semaforo', 'iluminacao', 'sinalizacao', 'outro']
		},
		descricao: { type: String, required: true, minlength: 10, maxlength: 500 },
		localizacao: { type: localizacaoSchema, required: true },
		temFotografia: { type: Boolean, required: true, default: false },
		estado: {
			type: String,
			required: true,
			enum: ['aberta', 'em-resolucao', 'resolvida'],
			default: 'aberta'
		},
		comunicacoes: { type: Number, required: true, min: 1, default: 1 },
		criadaEm: { type: String, required: true },
		atualizadaEm: { type: String, required: true },
		versao: { type: Number, required: true, min: 1 },
		comunicantes: { type: [String], required: true, default: [] }
	},
	{
		versionKey: false,
		toJSON: {
			transform(_doc, ret) {
				const localizacao = {
					lat: ret.localizacao.lat,
					lng: ret.localizacao.lng
				};
				if (ret.localizacao.precisao !== undefined) {
					localizacao.precisao = ret.localizacao.precisao;
				}
				return {
					id: ret._id,
					categoria: ret.categoria,
					descricao: ret.descricao,
					localizacao,
					temFotografia: Boolean(ret.temFotografia),
											 estado: ret.estado,
											 comunicacoes: ret.comunicacoes,
											 criadaEm: ret.criadaEm,
											 atualizadaEm: ret.atualizadaEm,
											 versao: ret.versao
				};
			}
		}
	}
);

ocorrenciaSchema.index({ categoria: 1, estado: 1 });

const fotografiaSchema = new mongoose.Schema(
	{
		_id: { type: String, required: true },
		dados: { type: Buffer, required: true }
	},
	{ versionKey: false }
);

const chaveIdempotenciaSchema = new mongoose.Schema(
	{
		cidadao: { type: String, required: true },
		chave: { type: String, required: true },
		corpo: { type: String, required: true },
		estado: { type: Number, required: true },
		resposta: { type: mongoose.Schema.Types.Mixed, required: true },
		cabecalhos: { type: mongoose.Schema.Types.Mixed, default: {} },
		criadaEm: { type: Date, default: Date.now }
	},
	{ versionKey: false }
);

chaveIdempotenciaSchema.index({ cidadao: 1, chave: 1 }, { unique: true });
chaveIdempotenciaSchema.index({ criadaEm: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

const contadorSchema = new mongoose.Schema(
	{
		_id: { type: String, required: true },
		valor: { type: Number, required: true, default: 0 }
	},
	{ versionKey: false }
);

const Ocorrencia = mongoose.model('Ocorrencia', ocorrenciaSchema);
const Fotografia = mongoose.model('Fotografia', fotografiaSchema);
const ChaveIdempotencia = mongoose.model('ChaveIdempotencia', chaveIdempotenciaSchema);
const Contador = mongoose.model('Contador', contadorSchema);

module.exports = {
	Ocorrencia,
	Fotografia,
	ChaveIdempotencia,
	Contador
};
