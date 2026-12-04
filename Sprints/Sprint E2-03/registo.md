# Registo de Desenvolvimento e Evidência — Sprint E2-03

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

## 4. Evidência dos cenários (a) a (i) da etapa 4.7

### Cenário (a) — Instalação da PWA e abertura em modo avião
- **Observação:** A aplicação apresenta opção de instalação no Chrome (`manifest.webmanifest` + `sw.js` com `interface-v1`). Em modo avião (DevTools → Network → Offline), a interface carrega integralmente a partir da cache `interface-v1`, sem qualquer entrada `/v1/` em Cache Storage.
- **Captura:** `[Inserir captura DevTools: Application → Manifest / Cache Storage e página aberta offline]`

### Cenário (b) — Comunicação offline com fotografia e localização
- **Observação:** Em modo avião, submeteu-se uma ocorrência com fotografia (reduzida no canvas para < 300 KB) e coordenadas GPS. A comunicação surgiu imediatamente na lista como `Por enviar (0 tentativas)` e ficou guardada na loja `pendentes` com `fotografiaBlob` (`Blob`) e `chave` UUID.
- **Captura:** `[Inserir captura da vista «As minhas comunicações» e IndexedDB → reporta-bd → pendentes]`

### Cenário (c) — Sincronização em segundo plano no Chrome com separador fechado
- **Observação:** Com a ocorrência pendente criada offline, fechou-se o separador do Chrome e repôs-se a ligação. O evento `sync` (`sincronizar-reporta`) acordou o service worker, enviou a pendente ao servidor e gravou o resultado em `minhas` e `ocorrencias`.
- **Captura:** `[Inserir captura do terminal do servidor / MongoDB e da página ao reabrir]`

### Cenário (d) — Plano B e backoff exponencial no Firefox (`SIMULAR_503=3`)
- **Observação:** No Firefox (sem Background Sync API), arrancou-se o servidor com `SIMULAR_503=3`. As três primeiras tentativas falharam com HTTP 503 mantendo a pendente intacta; os intervalos entre tentativas seguiram aproximadamente 1 s, 2 s e 4 s (com variação aleatória) até a 4.ª tentativa ter sucesso e repor o contador de falhas.
- **Captura:** `[Inserir captura da consola/rede no Firefox mostrando os intervalos de backoff]`

### Cenário (e) — Deteção de semelhantes com rede («É esta» vs «É outra»)
- **Observação:** Como segundo cidadão e com rede ativa, comunicou-se um problema na mesma categoria e dentro do raio. O pedido `GET /v1/ocorrencias/semelhantes` devolveu a candidata; escolher «É esta» criou um reforço (`comunicacoes` subiu para 2) e escolher «É outra» criou uma nova ocorrência enviando a anterior em `recusadas`.
- **Captura:** `[Inserir captura do cartão de candidatas com os botões «É esta» e «É outra»]`

### Cenário (f) — Fusão automática de comunicação criada offline («Juntada à n.º …»)
- **Observação:** Sem rede, comunicou-se um problema já existente no servidor (dentro do raio da categoria). Ao ligar a rede, o servidor respondeu `200 OK` (`reforcada`), a pendente desapareceu de `pendentes`, `minhas` ficou a apontar para a ocorrência existente e `ocorrencias` atualizou o contador.
- **Captura:** `[Inserir captura de «Juntada à n.º …» e das lojas IndexedDB após confirmação]`

### Cenário (g) — Tolerância a perda de resposta (`SIMULAR_PERDA_RESPOSTA=1`)
- **Observação:** Com `SIMULAR_PERDA_RESPOSTA=1`, a primeira resposta `POST` foi destruída antes de chegar ao cliente. O service worker reenviou a mesma pendente com a mesma `Idempotency-Key`; o servidor respondeu com `Idempotent-Replayed: true` e o contador `comunicacoes` subiu apenas uma vez.
- **Captura:** `[Inserir captura do cabeçalho Idempotent-Replayed: true no Network]`

### Cenário (h) — Reforço offline de ocorrência resolvida (erro 410 e recuperação)
- **Observação:** Enquanto o cidadão tinha um reforço pendente offline, a ocorrência foi marcada como `resolvida` via `PATCH /v1/admin/ocorrencias/:id`. Ao sincronizar, o servidor devolveu `410 Gone`; o service worker marcou a pendente com `marcarErro`, continuou a fila e a interface apresentou o erro com o botão «Comunicar como nova ocorrência».
- **Captura:** `[Inserir captura do estado «Erro: 410…» com a ação de comunicar como nova]`

### Cenário (i) — Atualização de estado por administração sem recarregar a página (pull)
- **Observação:** Executou-se `PATCH /v1/admin/ocorrencias/:id` com `{"estado":"resolvida"}`. Na sincronização seguinte (pull via `GET /v1/ocorrencias/alteracoes?desde=...`), `aplicarAlteracoes` atualizou a ocorrência e o cursor numa única transação e notificou a página por `postMessage`, mudando o estado na vista sem recarregar.
- **Captura:** `[Inserir captura da vista «As minhas comunicações» atualizada para Resolvida]`
