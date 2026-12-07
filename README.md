# API IBG v2

Fundacao do servico HTTP em NestJS para o Sistema de Gestao IBG v2. O projeto usa Node.js 22 ou superior, pnpm, TypeScript, Zod, Kysely e PostgreSQL.

## Desenvolvimento local

1. Instale Node.js 22+ e habilite o Corepack.
2. Instale as dependencias: `corepack pnpm install`.
3. Crie o arquivo local de ambiente: `Copy-Item .env.example .env` (PowerShell).
4. Preencha as URLs e credenciais de PostgreSQL e Supabase no `.env`.
5. Inicie em modo de desenvolvimento: `corepack pnpm start:dev`.

O processo carrega `.env` automaticamente e valida as variaveis antes de iniciar. A verificacao `/health` testa liveness; `/health/ready` tambem consulta o PostgreSQL. O Swagger fica em `/docs` fora de producao. As rotas da API ficam na raiz do dominio (sem prefixo global).

## Autenticacao

O guard global valida `Authorization: Bearer <access-token>` com a JWKS do Supabase, conferindo assinatura, emissor e audiencia `authenticated`. A API oferece `GET /me`, `GET /public/invitations/:token` e `POST /public/invitations/:token/accept`; o aceite aceita JWT opcional para quem ja tem conta e cria conta por convite para novos usuarios. Rotas publicas precisam ser marcadas explicitamente com `@Public()`; `@OptionalAuth()` permite JWT valido ou ausencia de token. `@CurrentUser()` fornece claims validadas; papeis/permissoes sao calculados no servidor. Sem `x-tenant-id`, `/me` retorna o estado MFA de cada associacao; com o header, tambem retorna as permissoes efetivas e os dados do tenant selecionado. Login, refresh, recuperacao de senha e cadastro MFA continuam sendo fluxos do `supabase-js` no front-end. TenantGuard, MfaGuard e PermissionsGuard protegem as rotas de negocio.

## Verificacoes

- `corepack pnpm build`
- `corepack pnpm typecheck`
- `corepack pnpm lint`
- `node --test test/payables.test.cjs` (apos o build; usa PostgreSQL incorporado em memoria)

## Contribuicoes

`GET /contributions` lista lancamentos com filtros `q`, `memberId`, `typeId`, `methodId`, `from`, `to`, `status`, paginacao e ordenacao. Sem `from` e `to`, retorna contribuicoes de todos os periodos; ao informar uma ou ambas as datas, usa somente os limites enviados (inclusivos). `meta.totals` considera todas as contribuicoes ativas do filtro, nao apenas a pagina. `POST /contributions` registra uma contribuicao e exige `Idempotency-Key`; o tipo pode exigir membro, e data futura depende da configuracao do tenant. Para preencher o formulario, use `GET /catalogs/contribution-types`, `GET /catalogs/payment-methods` (ambos paginados e somente ativos) e `GET /members/lookup?q=` (ate 20 membros ativos). Essas rotas exigem JWT, `X-Tenant-Id` e as permissoes correspondentes. Anexos ainda nao sao suportados; `attachmentIds`, se enviado, deve ser vazio. Consulte `/docs` para detalhes.

`GET /members/lookup` aceita `page` (padrao 1) e retorna ate 20 membros ativos por pagina, em ordem de nome e ID. Uma pagina com menos de 20 itens indica o fim dos resultados; `q` continua opcional.

`GET /members/all` retorna todos os membros ativos e nao excluidos do tenant, sem paginacao, no mesmo formato e ordenacao do lookup. Exige JWT, `X-Tenant-Id` e a permissao `members:read-list`.

`GET /contributions/report?from=2026-11-01&to=2026-11-30` retorna diretamente um PDF das contribuicoes ativas, agrupadas por meio de pagamento, com totais por classificacao historica. Os nomes de tipos e meios sao os atuais; as classificacoes sao as registradas no lancamento. As duas datas sao obrigatorias e inclusivas; o intervalo maximo e de 366 dias. Exige JWT, `X-Tenant-Id` e a permissao `contributions-report:generate` (sujeita ao MFA configurado para o perfil).

Os relatorios usam no cabecalho a logo clara cadastrada pela igreja; se nao houver logo clara, o cabecalho e gerado sem imagem. Logos WebP sao convertidas para PNG ao gerar o PDF. Ao final do relatorio de contribuicoes, o resumo apresenta entradas por classificacao do meio de pagamento, contribuicoes por categoria e destinacoes para construcao e missoes, seguido de espacos para assinatura dos tesoureiros e membros do conselho fiscal. Cabecalho, layout, resumo, assinaturas e geracao do PDF sao compartilhados em `src/common/pdf/report-layout.ts` para outros relatorios.

## Despesas

Todas as rotas abaixo exigem `Authorization: Bearer <token>` e `X-Tenant-Id`. Aplique as migrations de despesas e anexos antes de usar os endpoints. `npm run start` aplica migrations; `start:dev` nao as aplica. Confira o banco de destino antes de executar migrations.

- `GET /expenses` (`expenses:read`): filtros opcionais `q`, `categoryId`, `origin=MANUAL|PAYABLE`, `from`, `to`, `status=ACTIVE|VOIDED|ALL`, `page`, `pageSize`, `sort=date|amount|description|category` e `order=asc|desc`. Sem datas, lista todos os periodos. Datas sao inclusivas, status padrao e `ACTIVE`, e `meta.totals` soma e conta despesas ativas de todo o filtro, nao apenas da pagina.
- `GET /expenses/:id` (`expenses:read`): detalhe, comprovantes e, para despesa de conta a pagar, dados da baixa e da ocorrencia. Categorias ativas podem ser obtidas em `GET /settings/catalogs/expense-categories` (`catalogs:read`), filtrando `active`.
- A listagem e o detalhe retornam `isMonthClosed` em cada despesa, indicando se o mes de `occurredOn` esta fechado. Quando for `true`, o front deve bloquear a alteracao de valor, data e categoria e o cancelamento, mas permitir edicao de descricao, observacao e comprovantes. Ainda deve tratar `409 MONTH_CLOSED`, pois o estado pode mudar e uma nova data pode pertencer a outro mes fechado.
- `POST /expenses` (`expenses:write`): exige `Idempotency-Key` e retorna `201`. Exemplo de corpo: `{"description":"Agua","amount":"315.50","occurredOn":"2026-11-12","categoryId":"<uuid>","notes":null,"attachmentIds":[]}`. Use a mesma chave e corpo em uma repeticao segura.
- `PUT /expenses/:id` (`expenses:write`): envia `version` e ao menos um dos campos do cadastro. `attachmentIds` contem apenas novos uploads pendentes; anexos existentes permanecem vinculados.
- `POST /expenses/:id/void` (`expenses:write`): `{"reason":"Lancamento duplicado","version":1}`. O cancelamento e logico e preserva os comprovantes.
- `GET /expenses/monthly-report?year=2026&month=11` (`expenses-report:generate`): PDF direto, com despesas por categoria, resumos de totais e saldos e espacos para assinaturas da tesouraria e do conselho fiscal. Em meses fechados, os indicadores e a distribuicao de entradas usam o snapshot; saldo nao informado nao e substituido por zero.

Descricao, categoria ativa, valor positivo e data sao obrigatorios na criacao. Data futura depende da configuracao da igreja; mes fechado bloqueia criacao, cancelamento e alteracoes de valor, data ou categoria, mas permite corrigir descricao, observacao e comprovantes. A migration `20261126120000_expense_closed_month_edits.sql` atualiza a protecao no banco. Valores sao strings decimais. Operacoes de escrita sao auditadas. Despesas `PAYABLE` nao podem ser editadas ou canceladas por estas rotas (`409 EXPENSE_FROM_PAYABLE`); a correcao deve ocorrer pelo estorno da baixa em `POST /payments/:id/reverse`.

### Comprovantes de despesas

1. Com `expenses:write`, chame `POST /attachments/uploads` com `{"purpose":"EXPENSE","fileName":"comprovante.pdf","mimeType":"application/pdf","sizeBytes":1234}`. A resposta contem `attachmentId`, `uploadUrl`, `uploadToken`, `path` e `expiresIn` (7200 segundos). A URL e o token sao credenciais temporarias e nao devem ser registrados em logs.
2. Envie o arquivo ao bucket privado indicado por `SUPABASE_BUCKET`: usando o cliente Supabase, chame `storage.from(bucket).uploadToSignedUrl(path, uploadToken, file, { contentType: mimeType })`; alternativamente, faca `PUT` do arquivo na `uploadUrl` com `Content-Type` igual ao informado. Confira o sucesso antes de salvar a despesa.
3. Envie os `attachmentId`s em `attachmentIds` no `POST` ou `PUT` de despesa. A confirmacao verifica dono, igreja, limite configurado, tamanho real e assinatura do arquivo; se falhar, a transacao inteira e revertida.
4. `GET /attachments/:id/url` (`expenses:read`) fornece URL privada de download valida por 900 segundos; `DELETE /attachments/:id` (`expenses:write`) remove logicamente um anexo ou cancela um upload pendente. Anexos de despesas canceladas ou de origem `PAYABLE` nao podem ser removidos. Remocoes sao auditadas e anexos ja vinculados permanecem registrados.

Tipos aceitos: PDF, PNG, JPEG, HEIC e WebP; os limites de tamanho e quantidade sao configurados por igreja. A migration cria o bucket privado padrao `attachments` e limita novos uploads a no maximo 25 MB; para outro `SUPABASE_BUCKET`, crie-o previamente como privado e configure o mesmo limite maximo. Com `WORKER=true`, a API executa a cada hora a limpeza dos uploads pendentes ou cancelados de despesas, contas e pagamentos criados ha mais de 24 horas, usando `SUPABASE_DB_OWNER_URL`; sem worker, esses objetos nao sao limpos automaticamente. URLs ja emitidas permanecem validas ate sua expiracao.

## Contas a pagar e pagamentos

Antes de usar, revise e aplique, na ordem, as migrations de anexos de despesas e `20261127100000_payables_payments.sql` ao banco de destino. A nova migration tambem e necessaria para o dashboard, detalhes de despesas e configuracoes atualizados. `npm run start` aplica migrations automaticamente; `start:dev` nao aplica. Todas as rotas exigem JWT e `X-Tenant-Id`; leituras usam `payables:read` e escritas usam `payables:write`. Valores sao strings decimais positivas, datas sao `YYYY-MM-DD` e referencias sao UUIDs da mesma igreja.

### Contas

- `GET /payables/config` retorna `requirePaymentReceipt`, `attachmentMaxMb` e `attachmentMaxFiles`, para montar o formulario de baixa.
- `POST /payables/preview` (`payables:write`) recebe `{"dueDay":31,"startDate":"2026-11-01","endDate":null}` e retorna ate tres objetos `{"year":2026,"month":11,"dueDate":"2026-11-30"}`. Sao calculados a partir da data atual no fuso da igreja e dos limites informados; nao grava contas nem considera cancelamentos de contas existentes.
- `GET /payables?q=&active=true|false|all&page=1&pageSize=20` lista contas; `active` padrao e `true`. `GET /payables/:id` retorna conta, `version` e `attachments`.
- `POST /payables` exige `Idempotency-Key` e retorna 201. Exemplo mensal: `{"description":"Internet","categoryId":"<uuid>","type":"MONTHLY","amount":"150.00","dueDay":31,"startDate":"2026-11-01","endDate":null,"notes":null,"attachmentIds":[]}`. `amount`, `endDate`, `notes` e `attachmentIds` sao opcionais; valor previsto pode ser `null`. Para uma avulsa use `type:"ONCE"`, `dueDate:"2026-12-10"` e `startDate`; nao informe `dueDay` nem `endDate`.
- `PUT /payables/:id` envia o cadastro completo mais `version`. O tipo nao pode ser alterado. `attachmentIds` contem apenas novos uploads; anexos existentes permanecem.
- `POST /payables/:id/deactivate` e `POST /payables/:id/reactivate` recebem `{"version":1}`. Versao desatualizada retorna `409 VERSION_MISMATCH`.

Edicao e inativacao alteram ou cancelam apenas ocorrencias abertas cujo vencimento era posterior ao dia atual no fuso da igreja; ocorrencias passadas, de hoje, pagas e canceladas sao preservadas. Ao reativar, ocorrencias canceladas permanecem canceladas e somente competencias futuras ainda inexistentes podem ser criadas. Em meses sem o dia configurado, o vencimento e o ultimo dia do mes. Contas mensais geram competencias desde o inicio; a geracao e idempotente e ocorre ao criar/alterar contas, ao listar contas ou ocorrencias e ao consultar o resumo do dashboard, inclusive com `WORKER=false`. Sao antecipados pelo menos 93 dias; a consulta de ocorrencias pode pedir ate dois anos futuros por `from` ou `to` (`422 OCCURRENCE_HORIZON_EXCEEDED` acima desse limite). O dashboard mantem seu cache existente de ate 60 segundos.

Contas mensais legadas sem data de inicio nao geram ocorrencias e sao informadas no log da API; corrija a data pelo cadastro da conta.

### Ocorrencias e baixas

- `GET /payable-occurrences` aceita `from`, `to`, `payableId`, `status=OPEN|PAID|CANCELED|ALL`, `page` e `pageSize`; o padrao de status e `OPEN`. Sem datas, `meta.totals` considera as ocorrencias abertas do mes atual da igreja mais todas as vencidas, sem contar duas vezes as vencidas do mes atual; ocorrencias futuras de outros meses nao entram. Com `from` e/ou `to`, considera apenas as ocorrencias dentro dos limites informados, inclusive para as vencidas. Em ambos os casos respeita os demais filtros, independe da pagina e nao altera os registros da listagem. Os campos sao `openCount`, `openAmount` e `overdueCount`; valor previsto ausente nao contribui para a soma. `GET /payable-occurrences/:id` retorna detalhe e historico de pagamentos.
- `POST /payable-occurrences/:id/cancel` recebe `{"reason":"Cobranca indevida"}` e cancela apenas ocorrencia aberta.
- `POST /payable-occurrences/:id/payments` exige `Idempotency-Key` e recebe `{"paidAt":"2026-11-20","amount":"145.50","categoryId":"<uuid>","notes":null,"attachmentIds":["<uuid>"]}`. Uma baixa quita integralmente a ocorrencia, mesmo quando o valor difere do previsto. A categoria escolhida deve estar ativa e sera usada na despesa gerada. A baixa, a despesa e os comprovantes sao confirmados na mesma transacao. Use a mesma chave e corpo para repeticao segura.
- `GET /payments` aceita `from`, `to`, `payableId`, `occurrenceId`, `status=ACTIVE|REVERSED|ALL`, `page` e `pageSize`; o padrao e `ALL`. `meta.totals.activeAmount` soma apenas pagamentos ativos do filtro. `GET /payments/:id` inclui comprovantes e `isMonthClosed`.
- `POST /payments/:id/reverse` recebe `{"reason":"Pagamento duplicado"}`. Estorna a baixa, cancela logicamente a despesa e reabre a ocorrencia; se a conta estiver inativa e o vencimento ainda for futuro, a ocorrencia passa a cancelada. Historico e comprovantes sao mantidos.

Uma ocorrencia nao pode ter duas baixas ativas (`409 ALREADY_PAID`). Data futura respeita `allowFutureDates`; baixa ou estorno em mes fechado retornam `409 MONTH_CLOSED`. Mesmo quando `isMonthClosed` for `false`, trate esse erro, pois o estado pode mudar. Reutilizar uma chave de idempotencia com outro corpo retorna `422 IDEMPOTENCY_KEY_REUSED`.

### Anexos e comprovante obrigatorio

`GET/PUT /tenant/settings` inclui `requirePaymentReceipt`, inicialmente `true`; a verificacao ocorre no servidor. Para contratos e boletos, reserve o upload com `POST /payable-attachments/uploads` e `purpose:"PAYABLE"`; para comprovantes de baixa use `purpose:"PAYMENT"`. O corpo tambem exige `fileName`, `mimeType` e `sizeBytes`, e a resposta e o envio ao Storage seguem o mesmo processo descrito em comprovantes de despesas. Envie os IDs em `attachmentIds` ao criar/editar a conta ou criar a baixa, respectivamente. Se obrigatorio, omitir comprovante retorna `422 PAYMENT_RECEIPT_REQUIRED`. Arquivos pendentes pertencem ao usuario que iniciou o upload e expiram apos 24 horas. `GET /payable-attachments/:id/url` gera URL temporaria; `DELETE /payable-attachments/:id` cancela upload pendente ou remove contrato/boleto confirmado. Comprovantes confirmados de pagamentos nao podem ser removidos; estornos preservam os arquivos.

## Fechamento mensal

- `GET /monthly-closings/current` e `GET /monthly-closings/:year/:month` (`month:read`): situacao do mes (`OPEN|CLOSED`), abertura (`amount` nulo quando nao definida; nunca presumida como zero), totais, composicao das entradas, conferencias (`previousMonth`, `openingDefined`, `overduePayables`), `closeBlockers`, meses posteriores fechados e historico auditado. Meses fechados usam o snapshot.
- `PUT /monthly-closings/:year/:month/opening-balance` (`month:set-opening-balance`): `{"amount":"42350.00","reason":null}`. A primeira definicao (sem mes anterior fechado) e `MANUAL`; alterar uma abertura existente exige `reason` (`422 REASON_REQUIRED`) e grava `ADJUSTED` quando a abertura era herdada. Mes fechado retorna `409 MONTH_CLOSED`.
- `POST /monthly-closings/:year/:month/close` (`month:close`): exige abertura definida (`422 OPENING_UNDEFINED`), mes ja iniciado (`422 MONTH_IN_FUTURE`) e, havendo historico anterior, o mes anterior fechado (`409 PREVIOUS_MONTH_OPEN`). Contas vencidas apenas geram aviso registrado no snapshot. O saldo acumulado vira a abertura `CARRIED_OVER` do mes seguinte, salvo se ele ja tiver ajuste manual.
- `PUT|DELETE /monthly-closings/:year/:month/cash-on-hand/:weekStart` (`month:set-cash-on-hand`): saldo em maos por semana, `{"amount":"350.00","notes":null}`. As semanas seguem `weekStartsOn` e sao recortadas ao mes (a primeira comeca no dia 1); `weekStart` fora dessa lista retorna `422 INVALID_WEEK`, semana futura `422 WEEK_IN_FUTURE` e mes fechado `409 MONTH_CLOSED`. A tabela `cash_on_hand_entries` (migration `20261130100000_weekly_cash_on_hand.sql`) mantem `monthly_balances.cash_on_hand` igual a soma das semanas por trigger, entao snapshot, painel e relatorio mensal somam o total ao saldo acumulado. Semanas sem valor contam como zero no fechamento. A migration converte o valor mensal ja informado em meses abertos em lancamento da primeira semana.
- `POST /monthly-closings/:year/:month/reopen` (`month:reopen`): `{"reason":"Revisar lancamento","cascade":false}`. Com meses posteriores fechados retorna `409 LATER_MONTH_CLOSED`; `cascade:true` reabre do mais recente para o selecionado e exige `cascadeReopen` habilitado e perfil `TENANT_ADMIN` (`403 CASCADE_REOPEN_NOT_ALLOWED`).

## Usuarios e convites

Todas as rotas exigem `users:manage` (somente `TENANT_ADMIN`). A migration `20261201100000_team_access.sql` cria as funcoes `security definer` que expoem e-mail e situacao do MFA apenas para a igreja da transacao, alem das colunas de motivo da situacao em `tenant_memberships`.

- `GET /team`: usuarios nao removidos (perfis, e-mail, MFA verificado, membro vinculado, `isSelf`), convites ainda nao aceitos nem revogados (`PENDING|EXPIRED`, `createdByPlatform`), `requireMfaRoles` (perfis que exigem MFA nesta igreja: os que tem alguma permissao de escrita, ja com os ajustes de acesso) e validade padrao dos convites.
- `POST /team/invitations` `{"email","roles":["TREASURER"],"name"?,"memberId"?}`: devolve o convite e o `token` uma unica vez (o banco guarda so o hash; validade de 7 dias). E-mail com acesso retorna `409 ALREADY_HAS_ACCESS`; convite em aberto para o mesmo e-mail, `409 INVITATION_PENDING`.
- `POST /team/invitations/:id/resend`: novo token e nova validade; o link anterior deixa de funcionar. `POST /team/invitations/:id/revoke` revoga. Convites emitidos pela plataforma retornam `403 PLATFORM_INVITATION_READONLY`.
- `PUT /team/users/:id/roles` `{"roles","reason"}` e `PUT /team/users/:id/status` `{"status":"ACTIVE|SUSPENDED|REMOVED","reason"}` (`:id` = associacao): nunca sobre si mesmo (`403 SELF_CHANGE_FORBIDDEN`); o banco impede ficar sem administrador ativo (`409 LAST_TENANT_ADMIN`). Remover apaga os perfis; para voltar, a pessoa precisa de novo convite.
- `PUT /team/users/:id/member` `{"memberId": uuid|null}`: vincula o cadastro de membro; um membro so pode estar em uma associacao nao removida (`409 MEMBER_ALREADY_LINKED`).

## Taxas associativas

- `GET /settings/fees/calculate?year&month` (`fees:calculate`: `TENANT_ADMIN`, `TREASURER`): consulta, nao gera despesa. Base = contribuicoes `ACTIVE` do mes cujo tipo tem `counts_for_fees`, discriminada por tipo (`base.byType`); tipos com lancamentos fora da base vem em `excluded`. Para cada regra ativa (ordem `sortOrder`), `gross` (base x percentual, meio para cima em 2 casas) e `final` apos o arredondamento: `HALF_UP_2` mantem o valor (base zero = 0,00); `LEGACY_CENTS_09` descarta os centavos e fixa ,09 (base zero = 0,09). `total` soma os valores finais. Toda a aritmetica e feita em centavos inteiros.
- `GET|PUT /settings/fees` (`tenant-settings:write`): regras por igreja.

## Auditoria

Rotas com `audit:read` (`TENANT_ADMIN`, `FISCAL`, `PRESIDENT`), somente leitura sobre `audit_log` (append-only no banco).

- `GET /audit`: mais recente primeiro, com filtros `from`/`to` (datas no fuso da igreja, `to` inclusivo), `actor` (id do usuario, `SYSTEM` ou `V1`), `entity`, `action` e `q` (id do registro, id da solicitacao, motivo ou conteudo gravado). Paginacao por cursor: `limit` (1-100, padrao 25) e `nextCursor`. Cada item traz `record`, uma referencia legivel do registro (membro, descricao e mes da despesa, mes do fechamento, nome do usuario).
- `GET /audit/:id`: registro completo com `before`, `after`, `reason` e `requestId`, mais `snapshot` (retrato do registro antes e depois da operacao) e `history` (outras operacoes sobre o mesmo registro). Quando a operacao grava so parte dos dados (ex.: cancelamento grava apenas a situacao), o retrato e montado aplicando em ordem as operacoes anteriores do mesmo registro (`snapshot.reconstructed = true`). Entidades com formatos diferentes por acao (fechamento mensal, dados da igreja) mostram so o que foi gravado.
- Dados pessoais de membros (telefone, e-mail, endereco, datas, consentimento) chegam como `[restrito]` e ficam fora da busca para perfis sem `members:read-detail` (ex.: fiscal). Criacao, alteracao e exclusao de membros e criacao de cadastros auxiliares passaram a gravar o registro completo.
- `GET /audit/filters`: responsaveis, entidades e acoes presentes na auditoria da igreja.
- `GET /audit/export`: CSV (separador `;`, UTF-8 com BOM) com os mesmos filtros, ate 10.000 linhas; celulas iniciadas por `= + - @` recebem `'` para nao virarem formula na planilha.

## Membros

`GET /members` lista membros com paginacao e filtros `q`, `memberTypeId` e `status` (padrao `ACTIVE`, ou `ALL`); `sort` aceita `name`, `type` e `createdAt`. `GET /members/:id` retorna os detalhes para quem tem `members:read-detail`. `GET /catalogs/member-types` lista os tipos ativos.

`POST /members` exige `name` e `memberTypeId`. `PUT /members/:id` atualiza apenas os campos informados; `DELETE /members/:id` faz exclusao logica e retorna `409 MEMBER_HAS_ACCESS` se houver acesso ativo vinculado. Secretaria e administrador podem gerenciar todos os campos; tesoureiro pode criar somente com nome e tipo, e alterar nome/tipo ou excluir apenas membros que ele criou. Os registros antigos sem criador nao podem ser alterados nem excluidos por tesoureiro. Usuarios com varios perfis recebem a uniao das permissoes.

Para criacao com dados completos, possiveis duplicatas geram `409 POSSIBLE_DUPLICATE` com candidatos em `errors`; apos confirmacao, `POST /members?force=true` permite prosseguir. Os endpoints exigem JWT, `X-Tenant-Id` e as permissoes correspondentes. A migration `20261124120000_members_created_by.sql` deve ser aplicada antes de usar o CRUD.

`GET /members/contributors/year?year=2026` lista contribuintes do ano, com `months` contendo 12 booleanos de janeiro a dezembro; aceita `q`, `page`, `pageSize`, `sort=name|type` e `order=asc|desc`. Conta apenas membros nao excluidos com contribuicoes ativas de tipos atualmente marcados `countsAsContributor`, independentemente da categoria; membros inativos tambem aparecem e lancamentos sem membro sao ignorados. `GET /members/contributors/year/report?year=2026` gera o PDF em retrato com os mesmos dados e aceita `q`, `sort` e `order`. Ambos exigem JWT, `X-Tenant-Id` e `contributors-report:read`; nesta etapa nao ha listagem mensal nem geracao assincrona.

## Configuracoes da igreja

O cadastro pela interface usa `America/Sao_Paulo` como fuso horario padrao, sem solicitar essa informacao. Os fusos ja registrados em igrejas existentes nao sao alterados ao editar seus dados. `GET/PUT /tenant` gerencia nome, CNPJ, fuso horario e o cabecalho dos documentos (endereco em partes `zipCode`, `street`, `number`, `complement`, `neighborhood`, `city`, `state`, mais `pastorName`, `phone` e `email`; CEP, telefone e CNPJ gravados so com numeros e impressos com mascara abaixo do logo nos PDFs; migrations `20261207120000_tenant_letterhead.sql` e `20261207130000_tenant_letterhead_parts.sql`); `GET/PUT /tenant/settings` gerencia as preferencias. As quatro colecoes de `GET/POST /settings/catalogs/:catalog`, `PUT/DELETE /settings/catalogs/:catalog/:id` usam `member-types`, `contribution-types`, `payment-methods` ou `expense-categories`. Itens usados nao podem ser excluidos; alterar sua classificacao exige `confirm=true`. `GET/PUT /settings/fees` consulta ou substitui a lista de regras de taxas. As escritas sao auditadas e os acessos exigem as permissoes correspondentes.

`PUT /tenant/logo` recebe multipart `file` (PNG, JPEG ou WebP, ate 2 MB); `GET /tenant/logo` retorna a imagem privada ao usuario autenticado da igreja. Ambas aceitam `theme=LIGHT` ou `theme=DARK` (padrao `LIGHT`). Se nao houver logo escura, GET retorna a clara; `fallback=false` desativa esse comportamento para consultar apenas a imagem do tema solicitado. Revise e aplique as migrations `20261124160000_tenant_logos.sql` e `20261124180000_tenant_logo_themes.sql` no banco de destino; a primeira cria o bucket privado `tenant-logos`. `npm run start` executa migrations automaticamente: confira o banco configurado antes de usa-lo.

## Banco de dados

O esquema final esta em `supabase/migrations/`. As dez migrations da especificacao 2.1 foram preservadas porque ja podem estar aplicadas; os deltas 2.2 e de consulta de convites foram adicionados como `20261112150000_monthly_cash_on_hand.sql` e `20261112160000_invitation_account_exists.sql`. Assim, este repositorio tem 12 arquivos de migration e tanto um banco novo quanto o banco remoto atualizado chegam ao mesmo esquema. O projeto Supabase local usa a versao PostgreSQL definida em `supabase/config.toml` e cadastro publico desabilitado. A CLI 3.1.0 rejeita `major_version = 16`; o valor atual e 15, padrao aceito pela CLI e compativel com o requisito PostgreSQL >= 15. Ajuste-o para corresponder ao servidor remoto se a versao do projeto for diferente (`SHOW server_version;`).

`supabase db push` mira o banco local por padrao. Para aplicar ao projeto hospedado, use `corepack pnpm exec supabase login`, `corepack pnpm exec supabase link --project-ref <ref>`, confira com `corepack pnpm exec supabase db push --remote --dry-run` e aplique com `corepack pnpm exec supabase db push --remote`. Credenciais dos roles `ibg_api` e `ibg_platform` devem ser configuradas fora do repositorio.

A API usa `SUPABASE_DB_URL` para conectar como `ibg_api` pelo transaction pooler, `SUPABASE_PLATFORM_DB_URL` para o console da plataforma como `ibg_platform` e `SUPABASE_DB_OWNER_URL` para operacoes administrativas na mesma instancia Supabase. Nao use o usuario `postgres` em `SUPABASE_DB_URL`: ele e dono das tabelas e ignora a RLS. Obtenha as duas URLs em **Connect** no painel e substitua os valores de exemplo; nao aponte a API para `localhost` quando for usar o projeto hospedado. As variaveis `SUPABASE_SERVICE_KEY` e `SUPABASE_BUCKET` seguem a nomenclatura do restante dos servicos. O bucket de anexos deve permanecer privado; por isso a API nao usa `SUPABASE_PUBLIC_URL`.

`supabase/bootstrap/platform_admin.sql` cria o primeiro ADMIN global e deve ser executado manualmente pelo dono do banco, depois de criar a identidade correspondente no Supabase Auth. A pasta `etl/` contem a carga da v1 e seus testes; ela nao faz parte do inicio normal da API e mantem seu contrato de variaveis proprio (`DATABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`). Para testar o ETL, use `etl/tests/run.sh` em Bash com PostgreSQL 16 e `psql` disponiveis.

## Escopo atual

O esquema final do banco e o pacote ETL estao presentes. F02 cobre verificacao JWT, consulta de associacoes por `/me` e aceite de convite. O painel oferece `GET /dashboard/summary` e `GET /dashboard/series?year=AAAA`, protegidos por tenant e pela permissao `dashboard:read`; valores monetarios sao retornados como strings decimais. Meses fechados usam o snapshot, e os indicadores de datas respeitam o fuso e o inicio da semana configurados para o tenant. `npm run start` executa migrations; `start:dev` nao as aplica. A migration `20261112160000_invitation_account_exists.sql` precisa estar aplicada para a previsualizacao distinguir contas existentes. Os demais modulos de negocio, auditoria e idempotencia ainda precisam ser implementados e testados antes do uso com dados reais.

O ultimo card do painel usa o saldo acumulado por padrao. Administradores podem personaliza-lo para toda a igreja pelo endpoint `PUT /dashboard/card` (permissao `tenant-settings:write`), enviando `{"contributionTypeId":"<uuid>"}` para um tipo ativo ou `{"contributionTypeId":null}` para restaurar o padrao. O indicador por tipo soma contribuicoes ativas ate a data atual no fuso da igreja, sem descontar despesas; nao e um saldo liquido. A migration `20261125120000_dashboard_custom_card.sql` deve ser aplicada antes de usar a funcionalidade.
