# 04 — Contas a pagar

F14 cadastro, F15 ocorrências, F16 baixa e estorno. Fonte da verdade do pagamento: tabela `payments` (RN-16.6).

Rotas (código atual): `GET /payables/config`, `POST /payables/preview`, `GET/POST /payables` (`POST` com `Idempotency-Key`), `GET/PUT /payables/:id`, `POST /payables/:id/{deactivate,reactivate}`, `GET /payable-occurrences`, `GET /payable-occurrences/:id`, `POST /payable-occurrences/:id/cancel`, `POST /payable-occurrences/:id/payments` (`Idempotency-Key`), `GET /payments`, `GET /payments/:id`, `POST /payments/:id/reverse`, `POST /payable-attachments/uploads`, `GET /payable-attachments/:id/url`, `DELETE /payable-attachments/:id`.

---

## F14 — Cadastro de contas

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CAP-001 | P0 | RN-14.1 | Conta mensal com descrição, categoria, valor, `dueDay`, `startDate` | `201`; ocorrências geradas no horizonte na mesma transação; auditoria `PAYABLE_CREATED` | API | ✅ `payables` |
| CT-CAP-002 | P1 | RN-14.1 | Mensal sem `dueDay`, ou com `dueDate` | `400 VALIDATION_ERROR` "Conta mensal exige dia de vencimento…" | API | ✅ `payables` (contrato) |
| CT-CAP-003 | P1 | RN-14.1 | Avulsa sem `dueDate`, ou com `dueDay`/`endDate` | `400 VALIDATION_ERROR` "Conta avulsa exige data de vencimento…" | API | ✅ `payables` (contrato) |
| CT-CAP-004 | P1 | RN-14.1 | `endDate < startDate`; `dueDate < startDate`; data fora de 2000–2200 | `400 VALIDATION_ERROR` | API | ✅ `payables` (contrato) |
| CT-CAP-005 | P0 | RN-14.1 | Categoria inativa ou de outra igreja | `422 INVALID_REFERENCE` | API | — |
| CT-CAP-006 | P1 | RN-14.1 | Valor ausente (conta de valor variável) | Aceito; ocorrência sem previsto | API | — |
| CT-CAP-007 | P0 | RN-14.5 | Mensal com dia 31, competência fevereiro/2027 e fevereiro/2028 | Vencimentos 28/02/2027 e 29/02/2028 | UNIT/API | ◐ |
| CT-CAP-008 | P1 | F14 | `POST /payables/preview` com dia 31 | Próximas competências com o ajuste 31 → 28/29/30 | API | ◐ |
| CT-CAP-009 | P0 | RN-14.2 | Editar valor/vencimento/categoria | Só ocorrências `OPEN` futuras mudam; pagas e vencidas ficam como estão; `version` +1 | API | ◐ `payables` |
| CT-CAP-010 | P0 | RN-14.3 | Editar mudando `type` | `422 PAYABLE_TYPE_IMMUTABLE` (a especificação chama de `409 PAYABLE_TYPE_LOCKED`) | API | ◐ |
| CT-CAP-011 | P0 | §2.4 | Editar com `version` antiga | `409 STALE_VERSION` | API | ◐ |
| CT-CAP-012 | P1 | COD | Editar conta inativa | `409 PAYABLE_INACTIVE` | API | — |
| CT-CAP-013 | P0 | RN-14.4 | Inativar | Ocorrências `OPEN` com vencimento futuro viram `CANCELED`; pagas e histórico preservados; auditoria `PAYABLE_DEACTIVATED` | API | ◐ |
| CT-CAP-014 | P1 | COD | Inativar conta já inativa; reativar conta ativa | `409 PAYABLE_INACTIVE` / `409 PAYABLE_ALREADY_ACTIVE` | API | — |
| CT-CAP-015 | P1 | RN-14.4 | Reativar | Ocorrências do horizonte regeneradas, sem duplicar competência; auditoria `PAYABLE_REACTIVATED` | API | — |
| CT-CAP-016 | P1 | RN-14.4 | Excluir conta | Não existe exclusão: a conta é **inativada** (decisão de 04/12, especificação ajustada); `DELETE /payables/:id` → `404` de rota | API | — |

## F15 — Ocorrências e listagem

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CAP-020 | P0 | RN-15.1 | Geração repetida (job, cadastro, edição, listagem) | Idempotente: uma ocorrência por conta e competência | API/DB | ◐ |
| CT-CAP-021 | P0 | RN-15.1 | Conta com `startDate`/`endDate` | Nenhuma ocorrência fora do intervalo | API | — |
| CT-CAP-022 | P0 | RN-15.2 | Ocorrência com vencimento **hoje** (fuso da igreja) | Situação "Aberta", não "Atrasada" | API | — |
| CT-CAP-023 | P0 | RN-15.2 | Vencimento ontem, sem pagamento | "Atrasada" | API | — |
| CT-CAP-024 | P1 | COD | Pedir ocorrências com limite além de 2 anos | `422 OCCURRENCE_HORIZON_EXCEEDED` | API | — |
| CT-CAP-025 | P0 | RN-15.4 | 25 ocorrências no filtro, página de 10 | Cartões (previsto, pago, em atraso, em aberto, contagens) somam as 25 | API | — |
| CT-CAP-026 | P0 | RN-15.4 | Pago com valor diferente do previsto | "Pago" usa o valor efetivamente pago; diferença exibida | API | ◐ |
| CT-CAP-027 | P1 | COD | Filtros `status` (`OPEN`, `PAID`, `CANCELED`, `ALL`) e período `from > to` | Filtra; período invertido → `400` | API | ✅ `payables` (contrato) |
| CT-CAP-028 | P0 | §4.4 | Listagens e cartões | Só a igreja da requisição | API | ✅ `payables` |

## F16 — Baixa, estorno e cancelamento de ocorrência

Corpo da baixa: `{ paidAt, amount, categoryId, paymentMethodId, notes?, attachmentIds? }`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CAP-040 | P0 | RN-16.1 | Baixar ocorrência aberta com comprovante | Numa transação: despesa `origin PAYABLE` (descrição da conta + competência, valor pago, data = `paidAt`, categoria e meio informados), comprovante `CONFIRMED` na despesa, `payments ACTIVE`, ocorrência `PAID`; auditoria `PAYMENT_CREATED` com IDs da despesa e do pagamento | API | ✅ `payables` |
| CT-CAP-041 | P0 | RN-16.1 | Falha ao confirmar o comprovante (assinatura inválida, Storage fora) | **Nada** é criado: sem despesa, sem pagamento, ocorrência continua `OPEN` | API | ◐ |
| CT-CAP-042 | P0 | RN-16.1 | `requirePaymentReceipt = true` e baixa sem anexo | `422 PAYMENT_RECEIPT_REQUIRED` | API | ✅ `payables` |
| CT-CAP-043 | P1 | COD | `requirePaymentReceipt = false` e baixa sem anexo | `201` | API | — |
| CT-CAP-044 | P0 | RN-16.1 | `paidAt` futuro (sem `allowFutureDates`) | `422 FUTURE_DATE_NOT_ALLOWED` | API | — |
| CT-CAP-045 | P0 | RN-16.1 | `paidAt` em mês fechado | `409 MONTH_CLOSED` | API | ✅ `payables` |
| CT-CAP-046 | P0 | D-04 | `amount` zero | `400 VALIDATION_ERROR` | API | ✅ `payables` (contrato) |
| CT-CAP-047 | P1 | RN-16.3 | Valor pago diferente do previsto | Aceito; resposta e listagem mostram a diferença | API | ◐ |
| CT-CAP-048 | P0 | RN-16.2 | Baixar ocorrência já paga (chave nova) | `409 OCCURRENCE_NOT_OPEN` ou `409 ALREADY_PAID` (índice `payments_one_active`) | API | ✅ `payables` |
| CT-CAP-049 | P0 | RN-16.2 | Repetir a baixa com a mesma `Idempotency-Key` | Devolve a resposta original; um único pagamento | API | ✅ `payables` |
| CT-CAP-050 | P0 | RN-16.2 | Duas baixas simultâneas da mesma ocorrência com chaves diferentes | Exatamente uma; a outra `409` | API | — |
| CT-CAP-051 | P1 | COD | Baixar ocorrência cancelada | `409 OCCURRENCE_NOT_OPEN` | API | — |
| CT-CAP-052 | P0 | RN-16.4 | Estornar pagamento com o mês do **pagamento** aberto (mesmo com competência de mês anterior fechado) | `200`; pagamento `REVERSED` com motivo; despesa `VOIDED`; ocorrência `OPEN`; histórico e anexos preservados; auditoria `PAYMENT_REVERSED` | API | ✅ `payables` |
| CT-CAP-053 | P0 | RN-16.4 | Estornar com o mês do pagamento fechado | `409 MONTH_CLOSED`; nada muda | API | ✅ `payables` |
| CT-CAP-054 | P0 | RN-16.4 | Estornar pagamento já estornado | `409 PAYMENT_REVERSED` | API | ◐ |
| CT-CAP-055 | P0 | RN-16.4 | Estornar quando a despesa vinculada já não está ativa (dado inconsistente) | `409 PAYMENT_EXPENSE_INVALID`; nada muda | API | — |
| CT-CAP-056 | P1 | RN-16.4 | Estornar sem motivo ou motivo < 5 | `400 VALIDATION_ERROR` | API | ✅ `payables` (contrato) |
| CT-CAP-057 | P0 | RN-16.5 | Cancelar ocorrência aberta com motivo | `CANCELED`; auditoria `PAYABLE_OCCURRENCE_CANCELED` | API | ◐ |
| CT-CAP-058 | P0 | RN-16.5 | Cancelar ocorrência paga ou já cancelada | `409 OCCURRENCE_NOT_OPEN` | API | — |
| CT-CAP-059 | P0 | RN-10.3 | Editar ou cancelar pela tela de despesas a despesa gerada pela baixa | `409 EXPENSE_FROM_PAYABLE` | API | ✅ `expenses` |
| CT-CAP-060 | P0 | RN-16.6 | Para toda ocorrência | `PAID` ⇔ existe exatamente um `payments ACTIVE`; `OPEN`/`CANCELED` ⇔ nenhum | DB | ✅ `etl/tests` (reconciliação) |
| CT-CAP-061 | P0 | modelo vigente | Baixa com meio de pagamento `CASH` | Entra como saída em dinheiro no saldo em mãos do mês do pagamento | API | — |
| CT-CAP-062 | P0 | §4.4 | Baixar/estornar/cancelar ocorrência ou pagamento da igreja B | `404 OCCURRENCE_NOT_FOUND` / `PAYMENT_NOT_FOUND` | API | ◐ `payables` |

## Anexos de contas e pagamentos

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-CAP-070 | P0 | RN-11.2 | Upload `purpose: PAYABLE` ou `PAYMENT` | Mesmas validações de tipo, tamanho e assinatura das despesas | API | ◐ |
| CT-CAP-071 | P0 | RN-11.5 | Remover comprovante de baixa (despesa `PAYABLE`) | Recusado | API | ✅ `expenses` |
| CT-CAP-072 | P1 | COD | URL de anexo de conta com `payables:read` | `200`; sem a permissão `403`; de outra igreja `404` | API | — |
