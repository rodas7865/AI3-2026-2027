const crypto = require('node:crypto');
const express = require('express');
const utilitarios = require('../utilitarios');
const sessao = require('../sessao');

const router = express.Router();

const COOKIE_OAUTH = 'oauth';
const OPCOES_OAUTH = { httpOnly: true, secure: true, sameSite: 'lax', path: '/v1/auth' };

router.get('/github/inicio', (req, res) => {
  const state = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

  res.cookie(COOKIE_OAUTH, `${state}.${codeVerifier}`, { ...OPCOES_OAUTH, maxAge: 10 * 60 * 1000 });

  const url = new URL('https://github.com/login/oauth/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.OAUTH_CLIENT_ID,
    redirect_uri: process.env.OAUTH_URL_RETORNO,
    scope: 'read:user',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });
  res.redirect(url.href);
});

async function obterConta(code, codeVerifier) {
  const respostaToken = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: process.env.OAUTH_CLIENT_ID,
      client_secret: process.env.OAUTH_CLIENT_SECRET,
      redirect_uri: process.env.OAUTH_URL_RETORNO,
      code,
      code_verifier: codeVerifier
    })
  });
  const { access_token: token } = await respostaToken.json();
  if (!token) throw new Error('O fornecedor não devolveu um token');

  const respostaConta = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Reporta' }
  });
  if (!respostaConta.ok) throw new Error('Não foi possível ler a conta');
  return respostaConta.json();
}

router.get('/github/retorno', async (req, res) => {
  const [state, codeVerifier] = (sessao.lerCookie(req, COOKIE_OAUTH) || '').split('.');
  res.clearCookie(COOKIE_OAUTH, OPCOES_OAUTH);

  if (!state || !codeVerifier || req.query.state !== state) {
    return utilitarios.erro(res, 400, 'pedido-invalido', 'state em falta ou inválido');
  }
  if (req.query.error) return res.redirect('/?auth=recusada');
  if (typeof req.query.code !== 'string') return res.redirect('/?auth=erro');

  try {
    const conta = await obterConta(req.query.code, codeVerifier);
    sessao.criarSessao(res, `github:${conta.id}`, conta.name || conta.login);
    res.redirect('/');
  } catch (err) {
    console.error(`Falha na autenticação: ${err.message}`);
    res.redirect('/?auth=erro');
  }
});

module.exports = router;
