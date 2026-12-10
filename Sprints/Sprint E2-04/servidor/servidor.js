const path = require('node:path');
const express = require('express');
const categoriasRouter = require('./routes/categorias');
const ocorrenciasRouter = require('./routes/ocorrencias');
const administracaoRouter = require('./routes/administracao');
const autenticacaoRouter = require('./routes/autenticacao');
const sessaoRouter = require('./routes/sessao');
const estado = require('./estado');
const utilitarios = require('./utilitarios');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '1mb' }));

let falhas503Restantes = Number(process.env.SIMULAR_503 || 0);
if (!Number.isInteger(falhas503Restantes) || falhas503Restantes < 0) falhas503Restantes = 0;
app.use('/v1', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (falhas503Restantes > 0) {
    falhas503Restantes -= 1;
    res.set('Retry-After', '2');
    return utilitarios.erro(res, 503, 'indisponivel', 'Serviço temporariamente indisponível');
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/swagger', (req, res) => {
  res.redirect('/swagger.html');
});

app.get('/openapi/reporta.openapi.yaml', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('application/yaml');
  res.sendFile(path.join(__dirname, '..', 'reporta.openapi.yaml'));
});

app.use('/v1/categorias', categoriasRouter);
app.use('/v1/ocorrencias', ocorrenciasRouter);
app.use('/v1/admin/ocorrencias', administracaoRouter);
app.use('/v1/auth', autenticacaoRouter);
app.use('/v1/sessao', sessaoRouter);

app.use((req, res) => {
  utilitarios.erro(res, 404, 'nao-encontrado', 'Rota inexistente');
});

app.use((err, req, res, next) => {
  const status = err.status || 500;
  utilitarios.erro(
    res,
    status,
    status === 400 ? 'pedido-invalido' : 'erro-interno',
    err.message
  );
});

async function arrancar() {
  try {
    await estado.ligarBaseDados();
    app.listen(PORT, () => {
      console.log(`Reporta a ouvir em http://localhost:${PORT}`);
    });
  } catch (err) {
    console.error(`Erro fatal ao ligar ao MongoDB: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  arrancar();
}

module.exports = {
  app,
  ligarBaseDados: estado.ligarBaseDados,
  procurarSemelhantes: estado.procurarSemelhantes,
  ocorrencias: estado.ocorrencias,
  categorias: estado.categorias
};


