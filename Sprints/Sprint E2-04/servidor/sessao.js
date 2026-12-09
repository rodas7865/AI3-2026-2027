const jwt = require('jsonwebtoken');

const COOKIE_SESSAO = 'sessao';
const OPCOES_SESSAO = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };

function lerCookie(req, nome) {
  for (const par of (req.get('Cookie') || '').split(';')) {
    const [chave, ...resto] = par.trim().split('=');
    if (chave === nome) return resto.join('=');
  }
  return undefined;
}

function duracaoSegundos() {
  return Number(process.env.SESSAO_DURACAO) || 8 * 60 * 60;
}

function criarSessao(res, identidade, nome) {
  const duracao = duracaoSegundos();
  const token = jwt.sign({ sub: identidade, nome }, process.env.SESSAO_SEGREDO, {
    algorithm: 'HS256',
    expiresIn: duracao
  });
  // O cookie dura mais do que o JWT: assim uma sessão expirada ainda chega ao
  // servidor e dá 401, em vez de passar silenciosamente a anónima.
  res.cookie(COOKIE_SESSAO, token, { ...OPCOES_SESSAO, maxAge: (duracao + 30 * 24 * 60 * 60) * 1000 });
}

// undefined: não há cookie; null: cookie inválido ou expirado
function lerSessao(req) {
  const token = lerCookie(req, COOKIE_SESSAO);
  if (token === undefined) return undefined;
  try {
    return jwt.verify(token, process.env.SESSAO_SEGREDO, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
}

function terminarSessao(res) {
  res.clearCookie(COOKIE_SESSAO, OPCOES_SESSAO);
}

module.exports = { lerCookie, criarSessao, lerSessao, terminarSessao };
