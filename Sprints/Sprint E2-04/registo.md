# Registo de Desenvolvimento e Evidência — Sprint E2-04

## 0. Diagnóstico inicial (o que sabia antes de começar)

Respostas minhas, escritas no início da sprint:

- **IndexedDB:** é uma base de dados no browser, não SQL, que guarda grande volume de dados e ficheiros e funciona offline.
- **Service worker:** é um JavaScript que corre em segundo plano no browser, separado da página. Serve para fazer o site funcionar offline, acelerar as coisas e sincronizar.
- **OAuth:** é um protocolo de autorização que permite a uma aplicação aceder à conta (ou sincronizar com ela) sem receber a nossa palavra-passe.

Pontos que ficaram mais precisos durante o trabalho: o IndexedDB é assíncrono e guarda objetos por chave (não há tabelas SQL); o service worker também **intercepta os pedidos de rede** da página e recebe eventos em segundo plano (Background Sync); no OAuth a aplicação recebe um **código/token com permissões limitadas** em vez da palavra-passe.

## 0b. Estratégia de pedidos (4.1)

| Pedido | `Cache-Control` | Quem o faz (página / SW) | Funciona sem rede? | Pode ser repetido sem efeitos adicionais? |
|---|---|---|---|---|
| `GET /v1/categorias` | `public, max-age=3600` | página | não (a página usa a cópia em `meta`) | sim |
| `GET /v1/ocorrencias/semelhantes` | `no-store` | página | não | sim |
| `GET /v1/ocorrencias?bbox=` | `no-store` | página | não | sim |
| `POST /v1/ocorrencias` sem `Idempotency-Key` | `no-store` | SW | não (fica na fila) | não |
| `POST /v1/ocorrencias` com `Idempotency-Key` | `no-store` | SW | não (fica na fila) | sim |
| `POST /v1/ocorrencias/{id}/reforcos` com `Idempotency-Key` | `no-store` | SW | não (fica na fila) | sim |
| `GET /v1/ocorrencias/alteracoes` | `no-store` | SW | não | sim |

Os valores de `Cache-Control` foram confirmados com `curl` contra o servidor final.

### Antes de avançar (4.1)

- **Que identifica o cidadão em cada pedido protegido?** Sem sessão, o cabeçalho `X-Cidadao` (UUID do dispositivo, guardado em `meta`). Com sessão OAuth, o cookie de sessão `HttpOnly` (JWT), que dá a identidade `github:<id>`; sessão inválida ou expirada dá 401.
- **Pode uma resposta de `semelhantes` ser servida da Cache API?** Não. A resposta fica desatualizada: a ocorrência pode já ter sido resolvida entretanto, ou ter aparecido outra candidata (por exemplo, uma lista guardada vazia faria o cidadão criar uma ocorrência duplicada de um buraco já comunicado). Só é válida no momento em que o servidor a dá, por isso vem com `Cache-Control: no-store`.

## 0c. Justificação dos raios por categoria

O raio diz até que distância duas comunicações ainda se consideram o **mesmo problema** (buraco 15 m, sinalização 20 m, semáforo e «outro» 25 m, iluminação 30 m).

- O **buraco** é pequeno e localizado: não se vê de muito longe e pode haver outro mesmo à frente, por isso o raio é curto.
- A **iluminação** afeta uma área maior, por isso reclamações a mais distância podem ser da mesma avaria e o raio é maior.
- **Erro do GPS:** se a precisão for pior do que o raio (a página avisa, por exemplo «±35 m, pior do que o raio de 15 m»), duas pessoas que comunicam o mesmo buraco podem aparecer a mais de 15 m uma da outra. O sistema vê-as como problemas diferentes e cria **duas ocorrências** (duplicado). Com raios demasiado grandes acontece o contrário: dois problemas diferentes são juntados numa só.

## 1. Resposta ao «Antes de avançar» (4.2) — Concorrência com MongoDB e Mongoose

No sprint anterior, toda a persistência residia em mapas em memória no processo único do Node.js, e a leitura, decisão e escrita eram síncronas dentro da mesma volta do *event loop*. Com a migração para MongoDB através do Mongoose, a consulta às ocorrências semelhantes (`Ocorrencia.find(...)`) e a criação/atualização (`Ocorrencia.create(...)` / `updateOne(...)`) passam a ser operações assíncronas separadas por `await`.

Sem controlo de concorrência, dois pedidos `POST /v1/ocorrencias` simultâneos para o mesmo problema na mesma categoria executariam o `find` antes de qualquer um concluir o `create`, resultando em duas ocorrências duplicadas em vez de uma ocorrência com `comunicacoes = 2`.

**Solução adotada no servidor:**
1. **Serialização por categoria em `POST /v1/ocorrencias`:** Mantém-se um mapa de filas de promessas (`filasPorCategoria`). Cada pedido encadeia a sua secção crítica (`procurar -> decidir -> escrever`) no final da promessa anterior da mesma categoria. Categorias distintas continuam a executar em paralelo, enquanto pedidos da mesma categoria são serializados, garantindo que o segundo pedido já vê a ocorrência criada pelo primeiro.
2. **Reforço atómico (`POST /v1/ocorrencias/:id/reforcos` e reforço automático):** Em vez de ler, verificar no JavaScript e gravar, executa-se um único `Ocorrencia.updateOne({ _id, estado: { $ne: 'resolvida' }, comunicantes: { $ne: cidadao } }, { $inc: { comunicacoes: 1 }, $addToSet: { comunicantes: cidadao } })`. O MongoDB garante atomicidade ao nível do documento: dois reforços paralelos do mesmo cidadão só incrementam o contador uma vez.
3. **Contador de versão atómico:** A `versao` é atribuída via `Contador.findOneAndUpdate({ _id: 'versao' }, { $inc: { valor: 1 } }, { upsert: true, new: true })`, impedindo versões repetidas.
4. **Chaves de idempotência:** Índice único `{ cidadao: 1, chave: 1 }` com índice TTL de 24 h (`expireAfterSeconds: 86400`). Se duas repetições chegarem em simultâneo após a operação, o código de erro `11000` (duplicado) é apanhado e tratado como repetição (`Idempotent-Replayed: true`).

---

## 2. Sequência de escritas na fusão de uma pendente («Juntada à n.º …»)

Quando uma comunicação criada sem rede corresponde a uma ocorrência que já existia no servidor, o `POST /v1/ocorrencias` devolve `200 OK` com `resultado: "reforcada"` e o objeto `ocorrencia` atualizado (com o novo total de `comunicacoes` e nova `versao`).

No cliente, `confirmarPendente(idLocal, resultado, ocorrencia)` executa **três operações numa única transação `readwrite` sobre as lojas `['pendentes', 'minhas', 'ocorrencias']`**:
1. **`pendentes.delete(idLocal)`** — remove a comunicação da fila de saída para que nunca volte a ser enviada.
2. **`minhas.put({ idLocal, cidadao, ocorrenciaId: ocorrencia.id, resultado: 'reforcada', ... })`** — regista na vista do cidadão que a sua comunicação local foi fundida na ocorrência existente (`Juntada à n.º …`).
3. **`ocorrencias.put(ocorrencia)`** — atualiza a cópia local da ocorrência (que já existia ou passa a existir na loja `ocorrencias`) com o contador `comunicacoes`, `versao` e `estado` mais recentes.

**Porque tem de ser uma única transação:**
Se estas escritas fossem feitas em transações separadas e o separador ou o service worker fosse interrompido a meio (por exemplo, após apagar de `pendentes`, mas antes de gravar em `minhas` ou atualizar `ocorrencias`), a comunicação desapareceria da fila sem aparecer em «As minhas comunicações», ou a interface mostraria um número de comunicações desatualizado/inconsistente. Como a transação IndexedDB é atómica (tudo é confirmado no evento `complete` ou tudo é revertido em caso de falha), o estado local nunca fica inconsistente.

---

## 3. Tabela de gatilhos de sincronização (4.7)

| Cenário / Gatilho | Chrome (Chromium) | Firefox | Quem dispara a sincronização | Resultado no servidor |
| :--- | :--- | :--- | :--- | :--- |
| Submissão com rede ativa | Evento `sync` (`sincronizar-reporta`) | `postMessage({ tipo: 'sincronizar' })` (Plano B) | Service Worker (`executarSincronizacao`) | `POST /v1/ocorrencias` (ou `/reforcos`) executado; ocorrência criada/reforçada em MongoDB |
| Submissão em modo avião e fecho do separador antes de ligar a rede | Evento `sync` dispara em segundo plano assim que a rede regressa | Não sincroniza enquanto fechado; sincroniza ao reabrir a página (`DOMContentLoaded`) | Service Worker (em background no Chrome; via `app.js` ao abrir no Firefox) | Ocorrência chega ao servidor uma única vez com a `Idempotency-Key` original |
| Regresso da rede com a aplicação aberta (`online`) | Evento `sync` (`sincronizar-reporta`) | Listener `window.online` envia `postMessage` | Service Worker | Fila enviada por ordem de `idLocal` seguida de `GET /v1/ocorrencias/alteracoes` |
| Regresso ao separador (`visibilitychange` -> `visible`) | Gerido pelo `sync` se houver pendentes | Listener `visibilitychange` envia `postMessage` | Service Worker | Pendentes enviadas e alterações puxadas para IndexedDB |
| Falha transitória (`SIMULAR_503=3`) | Retentativa automática gerida pelo browser (`sync`) | Plano B agenda `setTimeout` com `tempoDeEspera(falhas)` (~1s, 2s, 4s + jitter) | Service Worker após pedido do browser / temporizador | Pendente mantida intacta durante os `503`; enviada com sucesso na 4.ª tentativa |

---

## 3b. Testes T1 a T7 (4.7) com `curl`

Executados contra o servidor final (MongoDB Atlas, versão a entregar). Cidadãos de teste: Ana, Bruno e Carla (valores de `X-Cidadao` distintos). Todos deram o resultado esperado.

| # | Pedido | Resposta obtida |
| --- | --- | --- |
| T1 | `POST /v1/ocorrencias` como Ana, buraco em (40.2810, -7.5040) | `201 Created`, `resultado: criada`, `comunicacoes: 1` |
| T2 | o mesmo como Bruno, 8 m ao lado | `200 OK`, `resultado: reforcada`, mesmo `Location`, `comunicacoes: 2` |
| T3 | o mesmo como Bruno, outra chave | `200 OK`, `resultado: ja-comunicada`, `comunicacoes: 2` |
| T4 | como Carla, 8 m ao lado, categoria `semaforo` | `201 Created`, nova ocorrência (`comunicacoes: 1`) |
| T5 | T2 repetido com a mesma `Idempotency-Key`; depois com a mesma chave e outra descrição | `200` com `Idempotent-Replayed: true`; `409` (`conflito-chave`) |
| T6 | `PATCH` da ocorrência de T1 para `resolvida`; depois `POST …/reforcos` como Carla | `200` (`estado: resolvida`); `410 Gone` (`A ocorrência está resolvida e já não aceita reforços`) |
| T7 | `GET /v1/ocorrencias/alteracoes?desde=0` como Bruno, e depois com o cursor devolvido | `200` com a ocorrência de T1 (cursor 14); `200` com `alteracoes: []` e o mesmo cursor |

## 4. Evidência dos cenários (a) a (j) da etapa 4.7

As letras seguem a ficha da etapa 4.7 desta sprint.

### Cenário (a) — Instalação da PWA, modo avião e comunicação offline com fotografia
- **Observação:** A aplicação apresenta opção de instalação no Chrome (`manifest.webmanifest` + `sw.js` com `interface-v5`). Em modo avião (DevTools → Network → Offline), a interface carrega integralmente a partir da cache `interface-v5`, sem qualquer entrada `/v1/` em Cache Storage.
![Cache Storage sem entradas /v1/](evidencia/cenario-a-cache.png)

![Aplicação aberta em modo offline](evidencia/cenario-a-offline.png)

- **Observação:** Em modo avião, submeteu-se uma ocorrência com fotografia (reduzida no canvas para < 300 KB) e coordenadas GPS. A comunicação surgiu imediatamente na lista como `Por enviar (0 tentativas)` e ficou guardada na loja `pendentes` com `fotografiaBlob` (`Blob`) e `chave` UUID.
![Comunicação por enviar](evidencia/cenario-b-pendente.png)

![Pendente em IndexedDB com fotografiaBlob](evidencia/cenario-b-indexeddb.png)

### Cenário (b) — Fecho da aplicação e envio em segundo plano no Chrome
- **Observação:** Com a ocorrência pendente criada offline, fechou-se o separador do Chrome e repôs-se a ligação. O evento `sync` (`sincronizar-reporta`) acordou o service worker, enviou a pendente ao servidor e gravou o resultado em `minhas` e `ocorrencias`.
- **Registo do servidor:** com o Wi-Fi desligado criou-se a comunicação «buraco enorme junto ao mercado» (ficou «Por enviar») e fechou-se o separador. Ao voltar a rede, o service worker tentou enviar às 17:27:49, mas o servidor ainda não alcançava a base de dados (500) e a pendente ficou guardada. O Chrome repetiu sozinho o evento de sync cerca de 5 minutos depois, **com o separador ainda fechado**, e o envio teve sucesso:

```text
17:27:49.570 POST /ocorrencias 500
17:32:54.483 POST /ocorrencias 200   (separador fechado)
17:32:54.554 GET  /ocorrencias/alteracoes 200
```

- **Captura (página ao reabrir):** a comunicação aparece sem estar pendente, «Já tinha comunicado (n.º 7ebabf2f)», porque o servidor a juntou a uma ocorrência próxima (que passou a ter 2 comunicações).

  ![Enviada em segundo plano](evidencia/cenario-c-enviada.png)

### Cenário (c) — Candidata com rede e «É esta» (cidadão diferente, Firefox)
- **Observação:** Como segundo cidadão e com rede ativa, comunicou-se um problema na mesma categoria e dentro do raio. O pedido `GET /v1/ocorrencias/semelhantes` devolveu a candidata; escolher «É esta» criou um reforço (`comunicacoes` subiu para 2) e escolher «É outra» criou uma nova ocorrência enviando a anterior em `recusadas`.
![Candidatas com «É esta» e «É outra»](evidencia/cenario-e-candidatas.png)
- **Observação (Firefox, outro cidadão):** uma ocorrência de Semáforo («semaforo apagado no cruzamento», 1 comunicação) foi criada com `curl` por um cidadão diferente (outro `X-Cidadao`), no mesmo local. No Firefox, com rede, ao comunicar um semáforo no mesmo sítio, a página mostrou a candidata e, ao escolher «É esta», o reforço foi enviado e a comunicação ficou «Juntada à n.º f029cf7b (2 comunicações)»: o contador subiu de 1 para 2.

  ![Candidata «semaforo apagado no cruzamento»](evidencia/cenario-c-candidata.png)

  ![Contador a 2 depois de «É esta»](evidencia/cenario-c-juntada.png)

### Cenário (d) — Mesma comunicação sem rede: «Juntada à n.º …»
- **Observação:** Sem rede, comunicou-se um problema já existente no servidor (dentro do raio da categoria). Ao ligar a rede, o servidor respondeu `200 OK` (`reforcada`), a pendente desapareceu de `pendentes`, `minhas` ficou a apontar para a ocorrência existente e `ocorrencias` atualizou o contador.
- **Capturas:** sem ligação (anónima), comunicação guardada no dispositivo, e depois de ligar a rede «Juntada à n.º bd8a57b4 (2 comunicações)».

  ![Offline](evidencia/cenario-f-offline.png)
  ![Guardada no dispositivo](evidencia/cenario-f-pendente.png)
  ![Juntada](evidencia/cenario-f-juntada.png)

### Cenário (e) — «É outra» perante uma candidata
- **Observação:** no Firefox, com rede, a página mostrou a candidata «buraco fundo na estrada» a 6 m (1 comunicação). Ao escolher «É outra», a comunicação seguiu com a candidata em `recusadas` e o servidor criou uma ocorrência nova, em vez de reforçar a existente.

  ![Candidata com «É esta» e «É outra»](evidencia/cenario-e-candidata-firefox.png)

  ![Ocorrência nova criada](evidencia/cenario-e-nova.png)

### Cenário (f) — Tolerância a perda de resposta (`SIMULAR_PERDA_RESPOSTA=1`)
- **Observação:** Com `SIMULAR_PERDA_RESPOSTA=1`, a primeira resposta `POST` foi destruída antes de chegar ao cliente. O service worker reenviou a mesma pendente com a mesma `Idempotency-Key`; o servidor respondeu com `Idempotent-Replayed: true` e o contador `comunicacoes` subiu apenas uma vez.
- **Captura:** o pedido `reforcos` foi repetido com a mesma `Idempotency-Key` e a resposta traz `Idempotent-Replayed: true`, ou seja, o servidor devolveu o resultado guardado em vez de contar outra vez.

  ![Idempotent-Replayed](evidencia/cenario-g-replayed.png)

### Cenário (g) — Plano B e backoff exponencial no Firefox (`SIMULAR_503`)
- **Observação:** No Firefox (sem Background Sync API), arrancou-se o servidor com `SIMULAR_503=3`. As três primeiras tentativas falharam com HTTP 503 mantendo a pendente intacta; os intervalos entre tentativas seguiram aproximadamente 1 s, 2 s e 4 s (com variação aleatória) até a 4.ª tentativa ter sucesso e repor o contador de falhas.
- **Registo do servidor:** os pedidos do service worker não aparecem no painel Rede do Firefox, por isso a prova está no registo de pedidos do servidor (executado com `SIMULAR_503=4`: o primeiro 503 é consumido pelo `GET /semelhantes` da página e os outros três pelo `POST`). Cada falha deixa a pendente intacta e a espera duplica (aprox. 1 s, 2 s, 5 s), até à quarta tentativa ter sucesso:

```text
17:24:50.671 GET  /ocorrencias/semelhantes 503
17:24:50.712 POST /ocorrencias 503
17:24:51.739 POST /ocorrencias 503   (+1,0 s)
17:24:53.774 POST /ocorrencias 503   (+2,0 s)
17:24:58.914 POST /ocorrencias 200   (+5,1 s)
17:24:58.967 GET  /ocorrencias/alteracoes 200
```

### Cenário (h) — Mudança de estado por `PATCH` sem recarregar a página
- **Observação:** Executou-se `PATCH /v1/admin/ocorrencias/:id` com `{"estado":"resolvida"}`. Na sincronização seguinte (pull via `GET /v1/ocorrencias/alteracoes?desde=...`), `aplicarAlteracoes` atualizou a ocorrência e o cursor numa única transação e notificou a página por `postMessage`, mudando o estado na vista sem recarregar.
- **Captura:** depois do `PATCH` de administração, a ocorrência «buraco grande na estrada» (8a8f6ae1) passou a **Resolvida** na vista «As minhas comunicações» sem recarregar a página.

  ![Resolvida sem recarregar](evidencia/cenario-i-resolvida.png)

### Cenário (i) — Reforço de ocorrência resolvida entretanto (erro 410 e recuperação)
- **Observação:** Enquanto o cidadão tinha um reforço pendente (escolhido com «É esta»), a ocorrência foi marcada como `resolvida` via `PATCH /v1/admin/ocorrencias/:id`. Ao sincronizar, o servidor devolveu `410 Gone`; o service worker marcou a pendente com `marcarErro`, continuou a fila e a interface apresentou o erro com o botão «Comunicar como nova ocorrência».
- **Captura:** reforço pendente de uma ocorrência que entretanto foi resolvida: o servidor respondeu 410 e a interface mostra o erro e o botão «Comunicar como nova ocorrência».

  ![Erro 410](evidencia/cenario-h-410.png)

  Recuperação: o botão apaga a pendente e preenche o formulário; ao comunicar de novo foi criada uma ocorrência nova (n.º 7ebabf2f).

  ![Nova ocorrência criada](evidencia/cenario-h-nova.png)

---

## 5. Autenticação OAuth 2.0 com PKCE (4.6) — Sprint E2-04

### Fornecedor e configuração
Fornecedor: **GitHub**.

1. Em GitHub → Settings → Developer settings → OAuth Apps, registar uma aplicação com o Redirect URI `http://localhost:3000/v1/auth/github/retorno`.
2. Copiar `.env.exemplo` para `.env` (na pasta `servidor`) e preencher:
   - `OAUTH_CLIENT_ID`: Client ID da aplicação
   - `OAUTH_CLIENT_SECRET`: client secret gerado no GitHub
   - `OAUTH_URL_RETORNO`: `http://localhost:3000/v1/auth/github/retorno`
   - `SESSAO_SEGREDO`: valor aleatório, por exemplo `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
3. Arrancar com `node --env-file=.env servidor.js`.

### Redirecionamento para o fornecedor
`GET /v1/auth/github/inicio` responde `302` com `Location` para o GitHub, incluindo `state`, `code_challenge` e `code_challenge_method=S256`.

![Redirecionamento para o GitHub](evidencia/oauth-redirecionamento.png)

### Cookie de sessão
O cookie `sessao` tem `HttpOnly`, `Secure` e `SameSite=Lax`.

![Cookie de sessão](evidencia/oauth-cookie.png)

### Cenário (j) — mesma conta em dois browsers
1. Sem sessão (Chrome), foi criada a ocorrência n.º 8a8f6ae1, com 1 comunicação.
2. Com sessão (Chrome), a conta reforçou-a: «Juntada à n.º 8a8f6ae1», 2 comunicações.
3. Com a mesma conta (Firefox), novo reforço: «Já tinha comunicado». O servidor continua a indicar 2 comunicações.

![Cenário (j) no Chrome](evidencia/cenario-j-chrome.png)

![Cenário (j) no Firefox](evidencia/cenario-j-firefox.png)

### Sessão expirada com pendentes na fila
Ensaio com o servidor arrancado com `SESSAO_DURACAO=60`.

1. Com sessão iniciada, e sem Wi-Fi, foi criada a comunicação «candeeiro apagado na rua» (na categoria Buraco).
2. Com a rede de volta e a sessão expirada, a página mostrou «sessão expirada» e «Entrar de novo»; a comunicação manteve-se «Por enviar».
3. Depois de entrar de novo, a pendente foi enviada. Como estava junto da ocorrência n.º 8a8f6ae1, que a conta já tinha comunicado, o resultado foi «Já tinha comunicado».

![Aviso de sessão expirada](evidencia/sessao-expirada.png)

![Pendente mantida](evidencia/sessao-expirada-pendente.png)

![Pendente enviada depois de entrar](evidencia/sessao-expirada-enviada.png)

### Fluxo Authorization Code com PKCE e ataques que `state` e `code_verifier` evitam
Quando carrego em «Entrar com GitHub», o servidor inventa o `state` e o `code_verifier` e guarda-os num cookie no browser durante 10 minutos. Depois manda para o GitHub o `state` e uma impressão digital do `code_verifier`, a partir da qual não se consegue descobrir o segredo. Eu autorizo no GitHub, e o Reporta nunca vê a minha palavra-passe. O GitHub devolve ao servidor um `code` e o mesmo `state`. O servidor confirma se o `state` é igual ao do cookie e, se não for, recusa. Depois troca o `code` por um token, mostrando o `code_verifier`, e o GitHub verifica se corresponde à impressão digital. O servidor usa o token para saber quem sou e deita-o fora. Por fim, cria a sua própria sessão num cookie que o JavaScript da página não consegue ler, e aparece o meu nome.

- Sem o `state`, eu podia entrar na conta de outra pessoa sem saber.
- Sem o `code_verifier`, alguém que apanhasse o meu `code` no endereço podia trocá-lo por um token.

### Mesma conta em dois browsers: alteração sem recarregar

Com a mesma conta (Carlitxa) no Chrome e no Firefox, a ocorrência 40a0fd90 («placa torta na curva», Sinalização) foi criada no Chrome já com sessão e reforçada no Firefox («Já tinha comunicado», porque a conta é a mesma). Os dois mostravam «Aberta». Depois de um `PATCH` de administração a `resolvida`, **os dois passaram a «Resolvida» sem recarregar a página**: no Chrome pelo sync do service worker, no Firefox ao voltar ao separador (`visibilitychange`, Plano B).

Duas observações que o ensaio mostrou sobre o desenho:
- O servidor devolve as alterações por identidade (`comunicantes` contém o `X-Cidadao` ou `github:<id>`). Uma ocorrência comunicada como anónimo **não** aparece na conta, por isso a prova só funciona com comunicações feitas já com a conta.
- A lista «As minhas comunicações» vem da loja `minhas`, local a cada dispositivo. Um dispositivo só mostra o cartão de ocorrências que ele próprio comunicou ou reforçou; o pull atualiza-lhes o estado.
- No Firefox o pull não corre por relógio: só ao abrir, ao voltar a rede e ao voltar ao separador.

![Firefox: Resolvida](evidencia/oauth-mesma-conta-firefox.png)

![Chrome: Resolvida](evidencia/oauth-mesma-conta-chrome.png)

### Pendente anónima criada antes de entrar

Com o servidor desligado e o Chrome anónimo, comunicou-se «lixo acumulado junto ao passeio» (categoria Outro): ficou «Por enviar» na loja `pendentes`. Ligou-se o servidor e entrou-se com o GitHub **antes** do envio. Depois de se forçar a sincronização, a pendente foi enviada e criou a ocorrência n.º 4940ac8f.

No servidor, o campo `comunicantes` dessa ocorrência contém o UUID anónimo do dispositivo (`55432c8b…`, o mesmo que a página mostra em «Dispositivo»), e **não** `github:<id>`. Ou seja, a pendente foi enviada com `X-Cidadao` e `credentials: omit`, apesar de já haver sessão, como a regra pede. O segundo `GET /alteracoes` do registo abaixo é o pull da conta, com cursor próprio.

```text
18:51:17.513 GET  /github/retorno 302      (entrada com GitHub)
18:52:42.724 POST /ocorrencias 201         (pendente anónima enviada)
18:52:42.784 GET  /ocorrencias/alteracoes 200   (pull da identidade anónima)
18:52:42.908 GET  /ocorrencias/alteracoes 200   (pull da conta)
```

![Pendente anónima enviada](evidencia/oauth-pendente-anonima.png)

### Porque cada pendente mantém a identidade com que foi criada
Seria mau enviar com a minha conta uma comunicação que fiz como anónima, porque não quero a minha conta associada a ela: ficaria ligada à minha identidade e podia saber-se que fui eu. Por isso, as pendentes anónimas são enviadas com `X-Cidadao` e sem cookies, e as da conta com o cookie de sessão.

## 6. Validação do contrato OpenAPI (versão 1.0.0)

O ficheiro `reporta.openapi.yaml` foi colado no Swagger Editor (editor.swagger.io): o editor reconheceu-o como **Reporta API 1.0.0 (OAS 3.0)**, listou todas as operações (categorias, ocorrências, sincronização, administração, autenticação e sessão) e **não apresentou erros**. As operações de autenticação e de sessão foram acrescentadas nesta sprint, tal como o esquema de segurança por cookie de sessão.

![Swagger Editor](evidencia/openapi-validado.png)

## 7. Como arrancar o servidor do zero

**Requisitos:** Node.js 20.6 ou superior (usa `node --env-file`) e uma base MongoDB.

1. **Obter o código** e entrar na pasta do servidor:

   ```bash
   git clone <URL-do-repositório>
   cd <repositório>/Sprints/Sprint\ E2-04/servidor
   ```

2. **Obter uma base MongoDB** (uma das duas):
   - *Local:* instalar o MongoDB Community e deixá-lo a correr; o endereço é `mongodb://127.0.0.1:27017/reporta`.
   - *Alojada (MongoDB Atlas):* criar um cluster gratuito, um utilizador de base de dados, permitir o endereço IP da máquina em *Network Access*, e copiar o *connection string* (`mongodb+srv://...`), acrescentando o nome da base (por exemplo `/reporta`).

3. **Criar o `.env`** a partir do exemplo e preencher `MONGODB_URI` com o endereço da base:

   ```bash
   cp .env.exemplo .env
   ```

   | Variável | Para que serve |
   | --- | --- |
   | `PORT` | porto do servidor (3000 por omissão) |
   | `MONGODB_URI` | endereço da base MongoDB |
   | `ADMIN_TOKEN` | valor do cabeçalho `X-Admin-Token` exigido pelo `PATCH /v1/admin/ocorrencias/:id` |
   | `SIMULAR_PERDA_RESPOSTA` | `1` destrói a primeira resposta de um `POST` (cenário f); `0` desliga |
   | `SIMULAR_503` | número de pedidos a `/v1` que falham com 503 (cenário g); `0` desliga |
   | `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_URL_RETORNO` | aplicação OAuth do GitHub (ver secção 5); só são precisas para a entrada com GitHub |
   | `SESSAO_SEGREDO` | segredo que assina o JWT do cookie de sessão |
   | `SESSAO_DURACAO` | duração da sessão em segundos (opcional, só para ensaios; por omissão 8 horas) |

4. **Instalar e arrancar:**

   ```bash
   npm install
   node --env-file=.env servidor.js
   ```

   O servidor responde «Reporta a ouvir em http://localhost:3000». A aplicação abre em `http://localhost:3000`.

5. **Verificar (T1):**

   ```bash
   curl -i -X POST http://localhost:3000/v1/ocorrencias \
     -H "Content-Type: application/json" \
     -H "X-Cidadao: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" \
     -H "Idempotency-Key: $(uuidgen)" \
     -d "{\"categoria\":\"buraco\",\"descricao\":\"buraco no passeio de teste\",\"localizacao\":{\"lat\":40.2810,\"lng\":-7.5040,\"precisao\":10}}"
   ```

   Esperado: `201 Created`, `resultado: criada` e `comunicacoes: 1`.

O `.env` e o `node_modules/` não fazem parte do repositório (estão no `.gitignore`).

## 8. Armazenamento persistente — `navigator.storage.persist()`

No arranque, a página pede `navigator.storage.persist()` (em `app.js`) e escreve o resultado na consola e na loja `meta` (chave `persistencia`). Resultado observado em `http://localhost:3000`:

| Browser | Resultado |
| --- | --- |
| Chrome | `false` (o browser não concedeu armazenamento persistente) |
| Firefox | `true` (concedido) |

![persist() no Chrome](evidencia/persist-chrome.png)

![persist() no Firefox](evidencia/persist-firefox.png)

O pedido é apenas um pedido: cada browser decide. Quando é `false`, o IndexedDB e a Cache Storage ficam em armazenamento «de melhor esforço» e o browser pode apagá-los se faltar espaço, incluindo as pendentes ainda não enviadas.

## 9. Acessibilidade (Lighthouse, telemóvel)

Auditoria com o Lighthouse do Chrome (modo Mobile, categoria Accessibility) à página servida em `http://localhost:3000`.

- **Primeira medição: 96.** Falhava um critério: contraste insuficiente entre texto e fundo (WCAG AA, 4,5:1 para texto pequeno). Os elementos apontados estavam todos no cabeçalho azul: o selo «Com ligação» (`span#estado-rede`), o nome da sessão (`span#nome-sessao`), a linha «Dispositivo: …» (`p.subtitulo`, `code#id-cidadao`) e o link «Swagger API».
- **Causa:** o azul do cabeçalho (`#1e66f5`) com texto branco já dá 4,91:1, mas dois estilos por cima baixavam o contraste: `opacity: 0.92` em `.subtitulo` e o fundo mais claro do selo (`rgba(255,255,255,0.2)`).
- **Correção em `estilos.css`:** removi a `opacity` do `.subtitulo` e passei o fundo do `.badge-rede` para `rgba(0,0,0,0.25)`. Subi a cache do service worker para `interface-v4` para os clientes receberem o CSS novo (e depois para `interface-v5`, ao acrescentar o foco visível).
- **Segunda medição: 100.**

![Falhas de contraste (96)](evidencia/lighthouse-contraste-falhas.png)

![Acessibilidade 100](evidencia/lighthouse-acessibilidade-100.png)

## 10. Reflexão (4.8)

### Pergunta 1 — semáforos e o raio de 40 m

A informação extra que distingue os casos é a **descrição**: por exemplo, dois semáforos no mesmo cruzamento, um apagado e outro a piscar. O servidor vê pela descrição que são duas situações diferentes e não as junta. O cidadão não tem de fazer nada, porque essa informação já a escreveu ao comunicar.

**Limitação:** hoje o servidor só compara posição e categoria, não lê o texto. Se passasse a comparar palavras, duas pessoas a descrever o mesmo semáforo com palavras diferentes («não acende» / «está apagado») não seriam juntas e ficariam duplicadas.

### Pergunta 2 — o contador `comunicacoes` mede urgência?

O contador mede **quantas pessoas comunicaram**, não a urgência. Uma distorção: numa avenida movimentada o contador sobe mais, porque passa lá mais gente, e isso não quer dizer que o problema seja mais urgente. Outra: com identificadores anónimos, se a pessoa apagar o que tinha no browser, o servidor deixa de saber que ela já comunicou e, se comunicar de novo, o contador sobe. Com a conta OAuth isso não acontece: o contador não sobe, porque o servidor reconhece a pessoa pela conta (`github:<id>`) e responde «Já tinha comunicado».

**Limite:** quem tiver várias contas GitHub ainda consegue inflacionar o contador, mas custa mais do que apagar dados.

**Mitigação:** confiar mais na conta do que no identificador anónimo, porque a conta não se apaga com os dados do browser. Ao contar, ver se já existe uma comunicação com conta e dar-lhe prioridade, tratando as anónimas à parte (por exemplo, contador separado ou com menos peso), para quem apaga dados não inflacionar o número de pessoas. *(Proposta; a app atual conta anónimas e contas por igual.)*

### Pergunta 3 — chaves de idempotência e reinício do servidor

Com as chaves guardadas em memória, quando o servidor reiniciava perdia-as. Se chegasse um reenvio da mesma comunicação, já não a reconhecia como repetida, tratava-a como nova e criava **duas comunicações**. O que mudou com a `ChaveIdempotencia` foi que as chaves ficaram na base de dados: o servidor vai lá buscar a chave guardada e devolve a resposta guardada, sem criar nada de novo. Se o reenvio chegar depois de a chave expirar (TTL), o servidor já não a conhece e trata-o como novo, por isso ainda pode haver duplicação, mas só em casos raros.

### Pergunta 4 — dados pessoais e RGPD

A app recolhe o utilizador (o nome da conta OAuth), a localização e a fotografia. A localização recolhida ao longo do tempo, ligada ao mesmo identificador, pode revelar a casa da pessoa e a sua rotina. O risco das fotografias é interferirem com outras pessoas: pode aparecer alguém ou uma matrícula sem autorização. As medidas que podemos usar: avisar o cidadão antes de pôr a foto, o sistema tapar caras e matrículas, ou avisar que não dá para enviar por essa causa. Também apagar os dados: a pedido da pessoa (se quiser sair) ou automaticamente passado algum tempo.

**Nota:** estas medidas são propostas; a app atual não as implementa (não há aviso, desfoque nem apagamento automático das comunicações).

### Foco visível e navegação por teclado

O CSS não definia estilo de foco; o Chrome usava o anel azul por defeito, pouco visível sobre o cabeçalho azul. Acrescentei `:focus-visible` (anel amarelo de 3 px com contorno escuro) a ligações, botões e campos. Como o service worker serve o CSS da cache, mudei o nome da cache para `interface-v5` para o Chrome ir buscar o ficheiro novo. A ordem do Tab segue a ordem visual (cabeçalho, categoria, descrição, fotografia, GPS, comunicar).

Os estados das comunicações não dependem só da cor: levam ícone e texto (⏳ Por enviar, ✕ Erro, ✔ Resolvida, ⚙ Em resolução).

![Foco visível na Categoria](evidencia/foco-visivel.png)

### 503 declarado no contrato

O servidor pode responder 503 com `Retry-After` em qualquer rota `/v1` (cenário (g), `SIMULAR_503`). Declarei-o em `reporta.openapi.yaml` como resposta reutilizável `Indisponivel` (com o cabeçalho `Retry-After`) e referenciei-a nas 12 operações. Quem chama o servidor (a app) fica a saber que pode receber 503 e que deve esperar o tempo indicado antes de repetir. O ficheiro continua com YAML válido.

## 11. Vídeo dos cenários (b), (d) e (f)

Duração 2:51. Está no SharePoint da ESTGV: [ver o vídeo](https://estgv-my.sharepoint.com/:v:/g/personal/pv27653_alunos_estgv_ipv_pt/IQAgmu-dmE2ZR6MPfuFN_5qLAVogGFnE2XY7w1sQ9NjLZJo?e=14WagF)

- **(b)** comunicação criada em modo offline, separador fechado, enviada («Criada»). No vídeo o envio observa-se depois de reabrir a app; o envio com a app fechada está no registo do servidor da secção 4.
- **(d)** anónima, offline, «Juntada à n.º 88e13d88 (2 comunicações)».
- **(f)** resposta perdida, reenvio com a mesma `Idempotency-Key`, `Idempotent-Replayed: true`, contador em 3.
