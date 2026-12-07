# 02 — Cadastros: catálogos, membros e contribuintes

---

## F05 — Catálogos

Rotas: `GET/POST /settings/catalogs/:catalog`, `PUT/DELETE /settings/catalogs/:catalog/:id` (`:catalog` ∈ `member-types`, `receipt-methods`, `contribution-types`, `payment-methods`, `expense-categories`, `ministries` — ministérios responsáveis pelas programações da escala, F25). Leitura `catalogs:read`, escrita `catalogs:write`. Listas para formulários: `GET /catalogs/contribution-types`, `/catalogs/payment-methods`, `/catalogs/member-types`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CAT-001 | P1 | RN-5.1c | Criar tipo de contribuição com `description`, `category`, `requiresMember`, `countsForFees`, `countsAsContributor` | `201`; auditoria `CATALOG_CREATED` | API | — |
| CT-CAT-002 | P1 | RN-5.1c | Criar tipo de contribuição sem `category`, ou meio de pagamento sem `kind` | `400 VALIDATION_ERROR` "Campos inválidos para este catálogo" | API | — |
| CT-CAT-003 | P1 | RN-5.5c | Enviar `category`/`kind`/flags para tipo de membro ou categoria de despesa | `400 VALIDATION_ERROR` | API | — |
| CT-CAT-004 | P1 | COD | `:catalog` inexistente (`/settings/catalogs/foo`) | `400`/`404`, nunca `500` | API | — |
| CT-CAT-005 | P0 | RN-5.2c | Criar "dizimo " (sem acento, espaço no fim, caixa diferente) quando "Dízimo" existe | `409 DUPLICATE_DESCRIPTION` | API | ✅ `settings` |
| CT-CAT-006 | P1 | RN-5.2c | Mesma descrição em catálogos diferentes ou em igrejas diferentes | Permitido | API | — |
| CT-CAT-007 | P0 | RN-5.3c | Excluir item usado por lançamento/membro/conta | `409 IN_USE` ("Inative-o em vez de excluir"); item continua | API | ✅ `settings` |
| CT-CAT-008 | P1 | RN-5.3c | Excluir item nunca usado | `200`/`204`; auditoria `CATALOG_DELETED` | API | — |
| CT-CAT-009 | P0 | RN-5.4c | Alterar `category`/flags/`kind` de item já usado sem `?confirm=true` | `409 CONFIRMATION_REQUIRED`; nada muda | API | ✅ `settings` |
| CT-CAT-010 | P0 | RN-5.4c, RN-8.8 | Mesma alteração com `?confirm=true` | `200`; auditada; lançamentos antigos **mantêm** `category_snapshot`/`kind_snapshot` | API/DB | ◐ `settings` |
| CT-CAT-011 | P1 | RN-5.4c | Renomear item usado (só `description`) | `200` sem pedir confirmação | API | — |
| CT-CAT-012 | P0 | F05 aceite | Renomear "Dízimo" para "Dízimos e Primícias" | Taxas, contribuintes e obrigatoriedade de membro não mudam (regras dependem das flags, não do texto) | API | — |
| CT-CAT-013 | P1 | RN-5.3c | Inativar item | Some das listas dos formulários; continua no histórico e nos filtros de relatório | API | — |
| CT-CAT-014 | P1 | §5.2 nota ¹ | `SEC_A` lê `GET /catalogs/member-types` | `200` | API | — |
| CT-CAT-015 | P0 | RN-5.6c | Migração dos meios existentes: usado só em contribuições, só em despesas, nos dois e sem uso | Recebimento; pagamento; recebimento + cópia de pagamento com as despesas apontando para a cópia (mesmo `kind_snapshot` e `version`); nos dois cadastros | DB | ✅ `payment-method-flow.test.cjs` |
| CT-CAT-016 | P0 | RN-5.6c | Mesma descrição como meio de recebimento e de pagamento; repetir no mesmo cadastro | Permitido nos dois; `409` no mesmo cadastro | API | ✅ `payment-method-flow.test.cjs` |
| CT-CAT-017 | P0 | RN-5.6c | Editar ou excluir um meio de recebimento pela rota de meios de pagamento (e vice-versa) | `404`; nada muda | API | ✅ `payment-method-flow.test.cjs` |
| CT-CAT-018 | P0 | RN-5.6c | Contribuição com meio de pagamento; despesa ou baixa com meio de recebimento | `422 INVALID_REFERENCE`; o banco também recusa | API/DB | ✅ `payment-method-flow.test.cjs` |
| CT-CAT-019 | P1 | RN-5.6c, RN-1.2 | Igreja nova | Dinheiro, Pix, Cartão e Transferência nos dois cadastros | DB | ✅ `payment-method-flow.test.cjs` |

## F06 — Membros

Rotas: `GET /members` (`members:read-list`), `GET /members/lookup`, `GET /members/all`, `GET /members/:id` (`members:read-detail`), `POST/PUT/DELETE /members…` (`members:manage` + regra de campos).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-MEM-001 | P1 | RN-6.1 | Criar com `name` e `memberTypeId` ativo da igreja | `201`; `created_by` = autor; auditoria `MEMBER_CREATED` | API | ✅ `members` |
| CT-MEM-002 | P1 | RN-6.1 | Sem `name`, nome com mais de 120, e-mail inválido | `400 VALIDATION_ERROR` | API | — |
| CT-MEM-003 | P0 | RN-6.1 | `memberTypeId` inativo, inexistente ou de outra igreja | `422 INVALID_REFERENCE` | API | — |
| CT-MEM-004 | P0 | RN-6.2 | Já existe ativo com mesmo nome normalizado **e** mesma data de nascimento (ou mesmo e-mail sem caixa, ou mesmo telefone só dígitos) | `409 POSSIBLE_DUPLICATE` com até 5 candidatos em `errors[]`; nada criado | API | ✅ `members` |
| CT-MEM-005 | P1 | RN-6.2 | Mesmo caso com `?force=true` | `201` | API | ✅ `members` |
| CT-MEM-006 | P1 | RN-6.2 | Mesmo nome mas nascimento, e-mail e telefone diferentes ou ausentes; ou o existente está inativo/excluído | Cria sem perguntar | API | ◐ |
| CT-MEM-007 | P0 | RN-6.7 | `TES_A` cria com só `name` e `memberTypeId` | `201` | API | ✅ `members` |
| CT-MEM-008 | P0 | RN-6.7 | `TES_A` cria enviando telefone, e-mail, endereço ou datas | `403 FORBIDDEN`; nada criado | API | ✅ `members` |
| CT-MEM-009 | P0 | RN-6.7 | `TES_A` edita/exclui membro criado **por ele** (só nome/tipo) | `200` | API | ✅ `members` |
| CT-MEM-010 | P0 | RN-6.7 | `TES_A` edita/exclui membro criado por outra pessoa, ou membro antigo sem `created_by` | `403 FORBIDDEN` | API | ✅ `members` |
| CT-MEM-011 | P0 | RN-6.7 | `SEC_A`/`ADMIN_A` editam qualquer membro e qualquer campo | `200` | API | ✅ `members` |
| CT-MEM-012 | P1 | RN-6.7 | `MULTI_A` (perfis combinados) | Recebe a união: pode tudo que `members:write` permite | API | — |
| CT-MEM-013 | P1 | COD | `PUT` com corpo vazio | `400 VALIDATION_ERROR` "Informe ao menos um campo" | API | — |
| CT-MEM-014 | P0 | RN-6.3 | Excluir membro vinculado a acesso `ACTIVE` | `409 MEMBER_HAS_ACCESS` | API | ✅ `members` |
| CT-MEM-015 | P0 | RN-6.3 | Excluir membro com contribuições | Exclusão lógica (`deleted_at`); some das listas; contribuições antigas continuam mostrando o nome; auditoria `MEMBER_DELETED` | API | ◐ |
| CT-MEM-016 | P0 | RN-6.5 | `FIS_A` chama `GET /members` | `200` só com `{id, name, memberType, status}` (sem telefone, nascimento, endereço) | API | ✅ `members` |
| CT-MEM-017 | P0 | RN-6.5 | `FIS_A` chama `GET /members/:id` | `403 FORBIDDEN` | API | — |
| CT-MEM-018 | P1 | RN-6.5 | `SEC_A` e `PRE_A` chamam `GET /members/:id` | `200` com todos os campos | API | — |
| CT-MEM-019 | P1 | RN-6.4 | Membro `INACTIVE`, `TRANSFERRED` ou `DECEASED` | Fora do `lookup` de lançamentos novos; aparece na lista com filtro de situação | API | ✅ `contributions` (lookup) |
| CT-MEM-020 | P1 | F06 | Busca `q` parcial e sem acento ("joao" acha "João") | Encontra; paginação no servidor | API | ✅ `members` |
| CT-MEM-021 | P1 | COD | Rotas `/members/lookup` e `/members/all` não são capturadas por `/members/:id` | Respondem a lista, não `404`/`400` | API | ✅ `members` |
| CT-MEM-022 | P1 | COD | Edição pela EBD (`PUT /ebd/students/:id/member`) | Mesma auditoria `MEMBER_UPDATED`, com `source: "ebd"` (ver [`06-ebd.md`](06-ebd.md)) | API | — |
| CT-MEM-023 | P2 | F06 | Front: CEP preenche endereço via ViaCEP; ViaCEP fora do ar | Campos continuam editáveis; sem erro bloqueante | FE | — |
| CT-MEM-024 | P2 | COD | Front: máscaras de telefone, CEP e UF (lista de estados) | Exibição e digitação mascaradas; o valor salvo segue o padrão aceito pela API | FE | ◐ (`phone-mask`, `zip-mask`) |

## F07 — Contribuintes

Rotas (`contributors-report:read`: ADMIN e PRESIDENT): `GET /members/contributors/year`, `GET /members/contributors/year/report` (PDF).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CTB-001 | P0 | RN-7.1 | Dois dízimos do mesmo membro no mesmo mês | Mês marcado uma única vez | API | ✅ `contributors` |
| CT-CTB-002 | P0 | RN-7.1 | Oferta sem membro | Não gera contribuinte | API | ✅ `contributors` |
| CT-CTB-003 | P0 | RN-7.1 | Membro excluído com contribuições | Não aparece | API | ✅ `contributors` |
| CT-CTB-004 | P0 | RN-7.1 | Contribuição cancelada (`VOIDED`) | Não conta | API | ◐ |
| CT-CTB-005 | P0 | D-18 | Tipo com `countsAsContributor = false` (ex.: construção) | Não conta, independentemente da categoria | API | ✅ `contributors` |
| CT-CTB-006 | P1 | D-18 | Reclassificar um tipo (`countsAsContributor` muda) | Histórico do relatório muda junto (limitação conhecida; o teste documenta) | API | — |
| CT-CTB-007 | P0 | RN-7.2 | PDF anual | Mesmos membros e meses da tela, sem paginação; "sem contribuintes" quando vazio | API | ✅ `contributors` |
| CT-CTB-008 | P1 | COD | Ano inválido (`26`, `20266`, texto), `page` 0 | `400 VALIDATION_ERROR` | API | ✅ `contributors` |
| CT-CTB-009 | P0 | §4.4 | Contribuições na igreja B com o mesmo membro-nome | Não aparecem na igreja A | API | ✅ `contributors` |
| CT-CTB-010 | P1 | F07 | Membro `INACTIVE` com contribuições no ano | Aparece (só "excluído" sai) | API | — |
