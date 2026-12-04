# 03 — Financeiro

F08 contribuições, F09 relatório de contribuições, F10 despesas, F11 anexos, F12 fechamento e saldo em mãos, F13 relatório mensal, F17 painel, F18 taxas, F19 auditoria.

**Modelo de saldo vigente (decisão de 30/11/2026, substitui RN-12.7 e RN-12.9):** o saldo em mãos **não é mais digitado**. Ele é calculado: `em mãos = abertura em mãos + contribuições CASH − despesas CASH − depósitos + saques`. O acumulado é `abertura + entradas − saídas` (o dinheiro em espécie já está nas entradas, por isso não é somado de novo). As semanas viraram **conferência** (valor contado × calculado). Depósitos e saques movem dinheiro entre mãos e banco, sem ser entrada nem saída.

---

## F08 — Contribuições

Rotas: `GET /contributions`, `POST /contributions` (`Idempotency-Key`), `PUT /contributions/:id`, `DELETE /contributions/:id` (cancelamento lógico, corpo `{ voidReason, version }`, motivo obrigatório). `POST /contributions?force=true` registra mesmo havendo contribuição igual.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CON-001 | P0 | RN-8.1 | Criar com tipo, meio, valor, data de hoje, membro | `201`; `status ACTIVE`, `version 1`; snapshots de categoria e `kind` preenchidos; auditoria `CONTRIBUTION_CREATED` | API | ✅ `contributions` |
| CT-CON-002 | P0 | RN-8.1 | Valor `0`, `0.00`, negativo, 3 casas, mais de 12 dígitos | `400 VALIDATION_ERROR`; nada gravado | API | ✅ `contributions` |
| CT-CON-003 | P0 | RN-8.2 | Tipo com `requiresMember = true`, sem membro | `422 MEMBER_REQUIRED` | API | ✅ `contributions` |
| CT-CON-004 | P0 | RN-8.2 | Edição: lançamento sem membro passa para tipo que exige membro | `422 MEMBER_REQUIRED`; nada muda | API | — |
| CT-CON-005 | P0 | RN-8.2 | SQL direto burlando a API (insert sem membro em tipo que exige) | `MEMBER_REQUIRED` do gatilho | DB | ✅ `etl/tests` |
| CT-CON-006 | P0 | RN-8.2 | Membro inativo, excluído ou de outra igreja | `422 INVALID_REFERENCE` "Membro inválido ou inativo" | API | ◐ |
| CT-CON-007 | P0 | RN-8.6 | Tipo ou meio inativo/inexistente | `422 INVALID_REFERENCE` com mensagem específica | API | — |
| CT-CON-008 | P0 | RN-8.4 | Data futura com `allowFutureDates = false` | `422 FUTURE_DATE_NOT_ALLOWED` | API | ✅ `contributions` |
| CT-CON-009 | P1 | RN-8.4 | Data futura com `allowFutureDates = true` | `201` | API | — |
| CT-CON-010 | P0 | RN-8.5 | Criar com data em mês fechado | `409 MONTH_CLOSED` | API | ✅ `contributions` |
| CT-CON-011 | P0 | RN-8.5 | Editar lançamento de mês aberto **movendo a data para** mês fechado | `409 MONTH_CLOSED` | API | — |
| CT-CON-012 | P0 | RN-8.5 | Editar ou cancelar lançamento **de** mês fechado | `409 MONTH_CLOSED` | API | — |
| CT-CON-013 | P0 | RN-8.3 | Editar trocando o membro | `200`; auditoria com membro antes/depois | API | — |
| CT-CON-014 | P0 | RN-8.8 | Editar mudando o tipo/meio | Snapshots acompanham o tipo/meio novo; editar só a observação não mexe nos snapshots | API/DB | — |
| CT-CON-015 | P0 | RN-8.9 | Editar com `version` antiga | `409 STALE_VERSION` | API | — |
| CT-CON-016 | P1 | COD | `PUT` só com `version` (nenhum campo) | `400 VALIDATION_ERROR` | API | — |
| CT-CON-017 | P0 | RN-8.10 | Editar lançamento cancelado | `409 CONTRIBUTION_VOIDED` | API | — |
| CT-CON-018 | P0 | RN-8.7 | Cancelar | `status VOIDED`, `voided_at/by`; sai de totais, relatórios, painel, contribuintes e taxas; auditoria | API | ✅ `contributions-void.test.cjs` (banco completo: `voided_at/by`, motivo, auditoria); E2E `finance.e2e.ts` — o caso revelou o defeito D29 |
| CT-CON-019 | P0 | RN-8.7 | Cancelar duas vezes | `409 ALREADY_VOIDED` | API | ✅ `contributions-void.test.cjs` |
| CT-CON-020 | P0 | RN-8.7 | Cancelar sem motivo, ou com menos de 5 caracteres (após `trim`) | `400 VALIDATION_ERROR`; nada muda. Na tela, o botão avisa e o campo mostra o erro | API/FE | ✅ `contributions` (contrato e tela) |
| CT-CON-021 | P0 | RN-8.7 | `DELETE` físico via SQL como `ibg_api` | `DELETE_FORBIDDEN` | DB | ✅ `etl/tests` |
| CT-CON-022 | P0 | DoD 5 | 45 lançamentos no filtro, `pageSize=20` | `meta.total = 45`; `meta.totals` soma os 45, só `ACTIVE` | API | ✅ `contributions` |
| CT-CON-023 | P1 | F08 | Lista sem `from`/`to` | Mês vigente no fuso da igreja | API | ◐ |
| CT-CON-024 | P1 | F08 | Lista com só `from` ou só `to` | Usa apenas o limite informado (inclusivo) | API | — |
| CT-CON-025 | P1 | COD | `from > to` | `400 VALIDATION_ERROR` | API | ✅ `contributions` |
| CT-CON-026 | P1 | F08 | `status=ALL` | Traz canceladas, mas os totais continuam só com `ACTIVE` | API | ◐ |
| CT-CON-027 | P1 | COD | Enviar `attachmentIds` com algum ID | `400 VALIDATION_ERROR` (anexos de contribuição ainda não suportados) | API | ✅ `contributions` |
| CT-CON-028 | P0 | F08 aceite | Duplo clique em Salvar (mesma `Idempotency-Key`) | Um único lançamento | API/FE | ✅ `contributions` (API) |
| CT-CON-029 | P0 | COD | `SEC_A` cria, edita, cancela ou lista contribuições (padrão) | `403 FORBIDDEN`. Com ajuste da igreja (contribuições `WRITE` para o Secretário) passa | API | ✅ matriz (`role-access`) |
| CT-CON-030 | P0 | COD | Criar com mesmo valor, tipo, membro e data de uma contribuição **ativa** | `409 POSSIBLE_DUPLICATE` com as existentes em `errors`; nada gravado e a `Idempotency-Key` fica livre | API | ✅ `contributions` |
| CT-CON-031 | P0 | COD | Repetir o mesmo envio com `?force=true` (mesma chave) | `201`; não consulta duplicidade | API | ✅ `contributions` |
| CT-CON-032 | P1 | COD | Igual a uma contribuição **cancelada**, ou com valor, tipo, membro ou data diferente | `201` sem aviso | API | ◐ |
| CT-CON-033 | P1 | COD | Contribuição **sem membro** igual a outra sem membro | `201` sem aviso (não há como comparar a pessoa) | API | ✅ `contributions` |
| CT-CON-034 | P0 | COD | Tela: `POSSIBLE_DUPLICATE` | Mostra aviso com as observações das existentes; "Registrar mesmo assim" reenvia com `force` e a mesma chave; "Revisar dados" fecha o aviso sem gravar | FE | ✅ `contributions.component.spec`; E2E `finance.e2e.ts` |
| CT-CON-035 | P1 | COD | `GET /members/lookup` de contribuições | Só membros ativos da igreja, paginado, aceita fragmento | API | ✅ `contributions` |

## F09 — Relatório de contribuições (PDF)

Rota: `GET /contributions/report?from&to` (`contributions-report:generate`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-REL-001 | P0 | RN-9.1 | Lançamentos exatamente em `from` e em `to` | Entram (limites inclusivos) | API | ✅ `contributions` |
| CT-REL-002 | P1 | RN-9.1 | Período de 367 dias; `from > to` | `400 VALIDATION_ERROR` | API | ✅ `contributions` |
| CT-REL-003 | P0 | RN-9.2 | Total geral | Igual à soma dos lançamentos `ACTIVE`; canceladas fora | API | ✅ `contributions` |
| CT-REL-004 | P0 | RN-9.2 | Soma por `kind` e soma por `category` | Cada uma bate com o total geral; usam os snapshots | API | ◐ `contributions` |
| CT-REL-005 | P1 | RN-9.3 | Período sem lançamentos | PDF com "Sem contribuições no período" | API | — |
| CT-REL-006 | P1 | RN-9.4 | Mais de 2 000 lançamentos | PDF completo, sem truncar, gerado na hora | API | ✅ `contributions` |
| CT-REL-007 | P2 | COD | Logo da igreja | Aparece no topo só quando existe; falha da logo não é escondida | API | ✅ `contributions`, `settings` |
| CT-REL-008 | P0 | §4.4 | Dados de outra igreja no mesmo período | Não entram | API | ✅ `contributions` |

## F10 — Despesas

Rotas: `GET /expenses`, `GET /expenses/:id`, `POST /expenses` (`Idempotency-Key`), `PUT /expenses/:id`, `POST /expenses/:id/void` (`{ reason ≥ 5, version }`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-DES-001 | P0 | RN-10.1 | Criar com descrição, categoria ativa, valor, data, meio de pagamento | `201`; `origin MANUAL`; auditoria `EXPENSE_CREATED` | API | ✅ `expenses` |
| CT-DES-002 | P0 | RN-10.1 | Valor zero | `422 INVALID_AMOUNT` (ou `400`) | API | ✅ `expenses` |
| CT-DES-003 | P0 | RN-10.1 | Categoria inativa ou de outra igreja; meio de pagamento inválido | `422 INVALID_REFERENCE` | API | ◐ |
| CT-DES-004 | P0 | RN-10.2 | Data futura (sem `allowFutureDates`) | `422 FUTURE_DATE_NOT_ALLOWED` | API | ✅ `expenses` |
| CT-DES-005 | P0 | RN-10.2 | Criar em mês fechado; editar movendo para mês fechado | `409 MONTH_CLOSED` | API | ✅ `expenses` |
| CT-DES-006 | P0 | COD | Despesa de mês fechado: editar só descrição/observação ou incluir comprovante | Permitido | API | ✅ `expenses` |
| CT-DES-007 | P0 | COD | Despesa de mês fechado: alterar valor, data, categoria ou meio de pagamento | `409 MONTH_CLOSED` | API | ✅ `expenses` |
| CT-DES-008 | P0 | RN-10.3 | Editar ou cancelar despesa `origin = PAYABLE` | `409 EXPENSE_FROM_PAYABLE` (estorna-se a baixa) | API | ✅ `expenses` |
| CT-DES-009 | P0 | RN-10.2 | Editar/cancelar despesa cancelada | `409 EXPENSE_VOIDED` | API | ✅ `expenses` |
| CT-DES-010 | P0 | RN-10.2 | Edição/cancelamento com `version` antiga | `409 STALE_VERSION` | API | ✅ `expenses` |
| CT-DES-011 | P0 | RN-10.2 | Cancelar sem motivo ou motivo < 5 | `400 VALIDATION_ERROR` | API | ◐ |
| CT-DES-012 | P1 | COD | Cancelar despesa com anexos | Anexos preservados | API | ✅ `expenses` |
| CT-DES-013 | P1 | COD | Despesas antigas sem meio de pagamento | Aparecem como "Não informado"; edição só valida o meio quando ele muda | API | ✅ `expenses` |
| CT-DES-014 | P0 | RN-10.4 | Totais do filtro (categoria, origem, período) | Somam todo o filtro, sem canceladas | API | ✅ `expenses` |
| CT-DES-015 | P1 | COD | `GET /expenses/:id` de despesa de mês fechado | Informa que o mês está fechado (mesma checagem da edição) | API | ✅ `expenses` |

## F11 — Anexos de despesa

Rotas: `POST /attachments/uploads` (`purpose: EXPENSE`), `GET /attachments/:id/url`, `DELETE /attachments/:id`. Contas a pagar usam `/payable-attachments` (ver [`04-contas-a-pagar.md`](04-contas-a-pagar.md)).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-ANX-001 | P0 | RN-11.1 | Pedir upload | `201 { attachmentId, uploadUrl, expiresIn }`; linha `PENDING`; caminho `tenants/{tenantId}/…` | API | ✅ `expenses` |
| CT-ANX-002 | P0 | RN-11.2 | Tipo fora da lista (`pdf, png, jpg, jpeg, heic, webp`), extensão diferente do tipo, tamanho acima de `attachmentMaxMb` | `400`/`422 ATTACHMENT_INVALID` ou `ATTACHMENT_TOO_LARGE` | API | ✅ `expenses` |
| CT-ANX-003 | P0 | RN-11.2 | Confirmar arquivo cujo conteúdo não bate com o tipo (executável renomeado para `.pdf`) | `422 ATTACHMENT_INVALID`; **nenhuma despesa criada** | API | ✅ `expenses` |
| CT-ANX-004 | P0 | RN-11.1 | Confirmar anexo pendente de outro usuário, expirado ou de outra igreja | `422 ATTACHMENT_INVALID` "Anexo pendente inválido, expirado ou de outro usuário" | API | ✅ `expenses` |
| CT-ANX-005 | P0 | RN-11.2 | Ultrapassar `attachmentMaxFiles` na despesa | `422 ATTACHMENT_LIMIT_EXCEEDED` | API | — |
| CT-ANX-006 | P0 | RN-11.1 | Despesa salva com 2 anexos | Os 2 `CONFIRMED` com o dono preenchido, na mesma transação | API | ◐ |
| CT-ANX-007 | P0 | RN-11.1 | Falha do Storage ao confirmar | `500 ATTACHMENT_STORAGE_ERROR`; nada gravado | API | ◐ |
| CT-ANX-008 | P0 | RN-11.4 | URL de leitura | Assinada, curta; só com `expenses:read`; de outra igreja → `404 ATTACHMENT_NOT_FOUND` | API | ◐ |
| CT-ANX-009 | P0 | RN-11.5 | Remover comprovante de despesa ativa em mês aberto | `204`; `REMOVED`; auditoria `ATTACHMENT_REMOVED` | API | ✅ `expenses` |
| CT-ANX-010 | P0 | RN-11.5 | Remover comprovante de despesa gerada por baixa, ou de despesa cancelada | `409 EXPENSE_FROM_PAYABLE` / `EXPENSE_VOIDED` | API | ✅ `expenses` |
| CT-ANX-011 | P1 | RN-11.6 | Limpeza: pendente sem dono há mais de 24 h | Objeto e linha removidos; se o Storage falhar, a linha **não** é removida | API | ✅ `expenses` |

## F12 — Fechamento mensal, abertura e saldo em mãos

Rotas: `GET /monthly-closings/current`, `GET /monthly-closings/:y/:m`, `PUT …/opening-balance`, `PUT/DELETE …/cash-on-hand/:weekStart` (conferência semanal), `POST/PUT/DELETE …/cash-transfers[/:id]`, `POST …/close`, `POST …/reopen`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-FEC-001 | P0 | RN-12.1 | Primeiro mês de uso (nenhum anterior) | Abertura indefinida (`openingDefined: false`) até ser informada como `MANUAL`; nunca assume zero | API | ✅ `closings` |
| CT-FEC-002 | P0 | RN-12.1 | Fechar janeiro com fevereiro existente e `CARRIED_OVER` | Abertura de fevereiro = acumulado de janeiro (e a parte em mãos acompanha) | API | ✅ `closings` |
| CT-FEC-003 | P0 | RN-12.2 | Ajustar abertura encadeada sem motivo | `422 REASON_REQUIRED` | API | ✅ `closings` |
| CT-FEC-004 | P0 | RN-12.2 | Ajustar abertura encadeada com motivo | Origem `ADJUSTED`; relatório marca "ajustado manualmente"; auditoria | API | ✅ `closings` |
| CT-FEC-005 | P1 | COD | Ajustar abertura de mês que ainda não começou | `422 MONTH_IN_FUTURE` | API | — |
| CT-FEC-006 | P0 | RN-12.4 | Ajustar abertura de mês fechado | `409 MONTH_CLOSED` | API | ✅ `closings` |
| CT-FEC-007 | P0 | RN-12.3 | Fechar com o mês anterior aberto | `409 PREVIOUS_MONTH_OPEN` | API | ✅ `closings` |
| CT-FEC-008 | P0 | RN-12.3 | Fechar sem abertura definida | `422 OPENING_UNDEFINED` (a especificação chama de `OPENING_NOT_DEFINED`) | API | ✅ `closings` |
| CT-FEC-009 | P0 | COD | Fechar mês que ainda não começou | `422 MONTH_IN_FUTURE` | API | ✅ `closings` |
| CT-FEC-010 | P0 | COD | Fechar mês já fechado (inclusive em corrida de dois fechamentos) | `409 MONTH_ALREADY_CLOSED`; um único snapshot | API | ◐ |
| CT-FEC-011 | P0 | RN-12.3 | Fechar | `closed_at`, `closed_by_membership_id`, `closing_snapshot` gravados juntos; `cash_on_hand` calculado gravado; auditoria `MONTH_CLOSED` com os valores | API | ✅ `closings` |
| CT-FEC-012 | P0 | modelo vigente | Abertura 100,00 (50,00 em mãos); entradas 500,00 (120,00 CASH); saídas 400,00 (30,00 CASH); depósito 60,00; saque 10,00 | Saldo do mês 100,00; acumulado 200,00; em mãos 50+120−30−60+10 = 90,00; banco 110,00; abertura do mês seguinte 200,00 (90,00 em mãos) | API/UNIT | ✅ `closings` (variações) |
| CT-FEC-013 | P1 | COD | Fechamento antigo (antes do cálculo) | Exibido como "legacy": só o total em mãos e o acumulado antigo preservado | API | ✅ `closings` |
| CT-FEC-014 | P0 | RN-12.5 | Reabrir com motivo | `closed_at`, `closing_snapshot` e `closed_by` zerados juntos; `reopened_*` gravados; auditoria `MONTH_REOPENED` com o snapshot anterior | API | ✅ `closings` |
| CT-FEC-015 | P0 | RN-12.5 | Reabrir sem motivo ou motivo < 5 | `400 VALIDATION_ERROR` | API | ✅ `closings` |
| CT-FEC-016 | P0 | RN-12.5 | Reabrir mês aberto | `409 MONTH_NOT_CLOSED` | API | — |
| CT-FEC-017 | P0 | RN-12.5 | Reabrir janeiro com fevereiro fechado, sem `cascade` | `409 LATER_MONTH_CLOSED` | API | ✅ `closings` |
| CT-FEC-018 | P0 | D-01 | Mesmo caso com `cascade: true`, `cascadeReopen` desligado **ou** quem pede não é TENANT_ADMIN (ex.: `TES_A`, `PRE_A`) | `403 CASCADE_REOPEN_NOT_ALLOWED` | API | ✅ `closings` |
| CT-FEC-019 | P0 | D-01 | `cascade: true`, `cascadeReopen` ligado, `ADMIN_A` | Reabre do mais recente ao escolhido, uma auditoria por mês | API | ✅ `closings` |
| CT-FEC-020 | P0 | RN-12.4 | Mês fechado: criar/editar/cancelar contribuição ou despesa, baixar/estornar conta com data no mês | `409 MONTH_CLOSED` (API e SQL direto) | API/DB | ✅ `closings`, `etl/tests` |
| CT-FEC-021 | P0 | RN-12.6 | Abertura indefinida | Tela, painel e PDF mostram `openingDefined: false`/aviso; nunca zero | API | ✅ `closings` |
| CT-FEC-022 | P1 | COD | Conferência semanal: informar valor contado numa semana do mês | Grava; mostra diferença contado − calculado; auditoria `CASH_ON_HAND_SET`/`UPDATED` | API | ✅ `closings` |
| CT-FEC-023 | P1 | COD | Conferência em semana de outro mês ou semana futura | `422 INVALID_WEEK` / `422 WEEK_IN_FUTURE` | API | ◐ |
| CT-FEC-024 | P0 | COD | Conferência ou transferência em mês fechado | `409 MONTH_CLOSED` | API | ◐ |
| CT-FEC-025 | P1 | COD | Apagar conferência inexistente | `404 CASH_ENTRY_NOT_FOUND` | API | — |
| CT-FEC-026 | P0 | COD | Depósito/saque: valor zero, data fora do mês, data futura | `400` / `422 DATE_OUTSIDE_PERIOD` / `422 FUTURE_DATE_NOT_ALLOWED` | API | ◐ |
| CT-FEC-027 | P0 | COD | Depósito de 60,00 | Em mãos −60,00 e banco +60,00; entradas, saídas e acumulado inalterados | API | ✅ `closings` |
| CT-FEC-028 | P1 | COD | Editar/apagar transferência de outro mês ou inexistente | `404 CASH_TRANSFER_NOT_FOUND` | API | — |
| CT-FEC-029 | P0 | COD | Dois fechamentos/reaberturas concorrentes na mesma igreja | Serializados (trava por igreja); estado final consistente | API | — |
| CT-FEC-030 | P1 | RN-12.3 | Fechar com contas vencidas sem baixa | Fecha; snapshot registra `overdue_payables` (aviso, não bloqueia) | API | ◐ |
| CT-FEC-031 | P0 | §5.2 | `PRE_A` reabre mês; `PRE_A` tenta fechar ou ajustar abertura | Reabrir `200`; fechar/ajustar `403 FORBIDDEN` | API | ✅ `closings` (contrato) |

## F13 — Relatório mensal (PDF)

Rota: `GET /expenses/monthly-report?year&month` (`expenses-report:generate`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-REL-020 | P0 | F13 | Mês com entradas e despesas | Entradas, saídas, saldo do mês, em mãos, acumulado e abertura **iguais** aos da tela de fechamento | API | ◐ `expenses` |
| CT-REL-021 | P0 | F13 | Mês sem despesas | Seção vazia, totais zerados, abertura **visível** | API | — |
| CT-REL-022 | P0 | RN-12.6 | Abertura indefinida | PDF imprime o aviso, não zero | API | ✅ `expenses` |
| CT-REL-023 | P1 | F13 | Despesas agrupadas por categoria | Subtotal por categoria exato; soma dos subtotais = total de saídas | API | ✅ `expenses` |
| CT-REL-024 | P1 | COD | Valor desconhecido ou saldo negativo | Exibido corretamente (sinal, "—") | API | ✅ `expenses` |
| CT-REL-025 | P1 | F13 | Mês fechado | Lê do snapshot (editar lançamento depois não muda o PDF, pois o mês trava) | API | — |
| CT-REL-026 | P1 | COD | `year`/`month` inválidos | `400 VALIDATION_ERROR` | API | — |

## F17 — Painel

Rotas: `GET /dashboard/summary`, `GET /dashboard/series?year`, `PUT /dashboard/card` (`tenant-settings:write`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-PAI-001 | P0 | RN-17.1 | Saldo do mês do painel | Igual ao do fechamento e do PDF | API | — |
| CT-PAI-002 | P0 | RN-17.2 | Mês fechado | Lido do snapshot | API | — |
| CT-PAI-003 | P0 | RN-17.3 | Semana atual/anterior com `weekStartsOn` e virada de ano | Semana anterior inclui dias do ano anterior | API | ✅ `dashboard-income` |
| CT-PAI-004 | P0 | COD | Entradas do mês | Incluem o 1º dia; excluem canceladas e outras igrejas | API | ✅ `dashboard-income` |
| CT-PAI-005 | P1 | RN-17.4 | Série do ano anterior com despesas | Saídas do ano anterior ≠ zero | API | — |
| CT-PAI-006 | P0 | RN-17.7 | Contas: em atraso e a vencer em 7 dias (hoje incluído) | Só ocorrências abertas da igreja, nas janelas certas | API | ✅ `dashboard-payables` |
| CT-PAI-007 | P0 | COD | Usuário sem `payables:read` (ex.: `SEC_A`) | `payables.overdue` e `next7Days` = `null`, inclusive com cache aquecido por outro perfil | API | ✅ `dashboard-payables` |
| CT-PAI-008 | P1 | COD | Cartão personalizado: tipo de contribuição da igreja | Total acumulado só de contribuições ativas daquele tipo até hoje; auditoria `DASHBOARD_CARD_UPDATED`; `null` restaura o padrão | API | ✅ `dashboard-custom-card` |
| CT-PAI-009 | P1 | COD | Cartão com tipo de outra igreja | `400 INVALID_CONTRIBUTION_TYPE` | API | ✅ `dashboard-custom-card` |
| CT-PAI-010 | P1 | COD | Falha de consulta | `500 DASHBOARD_SUMMARY_UNAVAILABLE`/`SERIES_UNAVAILABLE`; o front mostra erro **no cartão**, sem derrubar a página e **sem exibir zero** | API/FE | — |
| CT-PAI-011 | P1 | RN-17.6 | Oferta de construção | Somada por `category_snapshot = CONSTRUCTION_OFFERING` | API | — |

## F18 — Taxas associativas

Rotas: `GET /settings/fees/calculate?year&month` (`fees:calculate`), `GET/PUT /settings/fees` (`tenant-settings:write`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TAX-001 | P0 | RN-18.3 | `HALF_UP_2`, base 1 043,25, 2% | 20,87 (meio para cima, decimal exato) | UNIT | ✅ `fees` |
| CT-TAX-002 | P0 | RN-18.3 | `LEGACY_CENTS_09`, resultado 20,86 | 20,09 | UNIT | ✅ `fees` |
| CT-TAX-003 | P0 | RN-18.3 | Base zero | `HALF_UP_2` → 0,00; `LEGACY_CENTS_09` → 0,09 | UNIT | ✅ `fees` |
| CT-TAX-004 | P0 | RN-18.1 | Base | Só lançamentos `ACTIVE` do mês com tipo `countsForFees`; construção e missões fora; discriminada por tipo | API | ✅ `fees` |
| CT-TAX-005 | P0 | RN-18.4 | Total combinado | Soma dos valores finais das regras **ativas**, em ordem | API | ✅ `fees` |
| CT-TAX-006 | P1 | COD | Substituir regras trocando nomes entre si | Sem conflito transitório de nome | API | ✅ `settings` |
| CT-TAX-007 | P1 | COD | Duas regras com o mesmo nome no `PUT` | `409 DUPLICATE_NAME` ou `400` | API | ◐ |
| CT-TAX-008 | P1 | COD | `percent` com 3 casas ou acima de 999,99 | `400 VALIDATION_ERROR` | API | — |
| CT-TAX-009 | P1 | RN-18.5 | Calcular | Não cria despesa nem conta | API | — |
| CT-TAX-010 | P1 | COD | `PUT /settings/fees` | Auditoria `FEE_RULES_UPDATED` com antes/depois | API | — |

## F19 — Auditoria (consulta)

Rotas: `GET /audit`, `GET /audit/filters`, `GET /audit/export` (CSV), `GET /audit/:id` (`audit:read`: ADMIN, FISCAL, PRESIDENT).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-AUD-001 | P0 | RN-19.1 | Reabrir mês | Registro com o motivo | API | ✅ `closings` |
| CT-AUD-002 | P1 | F19 | Filtros `from`/`to` no fuso da igreja | Registros das 23h do último dia entram | API | ✅ `audit` |
| CT-AUD-003 | P1 | F19 | Paginação por cursor | Sem repetir nem pular registro com timestamps iguais; cursor inválido → `400` "Cursor inválido" | API | ✅ `audit` |
| CT-AUD-004 | P1 | F19 | Detalhe de registro de outra igreja | `404 AUDIT_ENTRY_NOT_FOUND` | API | ◐ |
| CT-AUD-005 | P1 | F19 | Exportar CSV com os mesmos filtros | Mesmas linhas da tela | API | ✅ `audit` |
| CT-AUD-006 | P0 | RN-19.4 | Varrer todas as linhas de auditoria geradas pela suíte | Nenhuma contém token, senha, texto de anotação da EBD ou texto de ata | API | ◐ |
| CT-AUD-007 | P1 | COD | Rótulos de ações em português, inclusive as novas (EBD, atas, `membership.*`) | Toda ação gravada tem rótulo no front | UNIT/FE | ◐ `audit` |
