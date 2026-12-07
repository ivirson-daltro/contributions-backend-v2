# 90 — Divergências entre especificação e código, riscos e decisões pendentes

Levantamento feito em 03/12/2026 e revisto em 04/12/2026, comparando [`../ESPECIFICACAO-CONSTRUCAO-V2.md`](../ESPECIFICACAO-CONSTRUCAO-V2.md) com o código. Cada item diz o que difere, o risco em produção e o que decidir. Os cenários dos outros arquivos seguem o **código**. Onde houver **risco**, decida antes de fixar o teste: um teste que confirma um defeito o torna permanente.

Legenda: **Risco**: pode causar erro ou exposição em produção. **Decisão**: o código mudou de propósito e a especificação precisa acompanhar. **Lacuna**: está na especificação e não existe no código.

---

## Riscos (decidir e corrigir primeiro)

| # | Tema | Especificação | Código hoje | Risco | Sugestão |
|---|---|---|---|---|---|
| D4 | Trava do último administrador sob concorrência | RN-5.3 | Migration `20261203190000_last_tenant_admin_lock.sql` (trava consultiva no gatilho) e a mesma trava na API | Migration **ainda não aplicada** num banco de desenvolvimento. O mesmo vale para `20261203200000_tenant_cancel_request.sql`, `20261203210000_tenant_role_access.sql` e `20261204120000_platform_user_lookup.sql` (testadas só em PGlite, com todas as migrations) | Aplicar as quatro num banco descartável e rodar CT-EQP-016, CT-IGR-013 e CT-TRV-142 antes do deploy |
| D6 | Chave de idempotência por igreja | §2.4: chave + hash do corpo | Chave única por **igreja** (não por usuário) | Dois usuários da mesma igreja com a mesma chave e o mesmo corpo: o segundo recebe a resposta do primeiro. Com UUID gerado pelo front, a chance é desprezível | Aceitar o risco ou incluir `user_id` na chave. CT-TRV-076 documenta o escopo |

## Riscos resolvidos em 03/12/2026

| # | Tema | Resolução |
|---|---|---|
| D1 | Secretário lançava contribuições | `SECRETARY` perdeu `contributions:*` e a escrita da EBD (`ebd:manage`, `ebd:attendance`, `ebd:lookup-members`, `ebd:edit-member`). Fica com membresia, atas e documentos, e consulta do painel e da EBD. O acesso de cada perfil passou a ser **configurável por igreja** (tela "Acesso dos perfis", tabela `tenant_role_access`; ver 00-transversal §4.1.1). Cenários CT-CON-029, CT-TRV-047 a 049 e CT-TRV-140 a 144, CT-FE-019 a 021 |
| D2 | Motivo ao cancelar contribuição | `voidReason` obrigatório (5 a 2000 caracteres) na API e na tela. Novo: aviso de **possível duplicidade** ao registrar contribuição igual (valor, tipo, membro e data) a uma ativa; o usuário confirma (`?force=true`). CT-CON-020, CT-CON-030 a 034 |
| D3 | Pedido de cancelamento da igreja | `POST/DELETE /tenant/cancel-request` no `SettingsController`; o pedido fica no cadastro da igreja (`tenants.cancel_requested_at/reason/by`) e aparece na grade e no detalhe da plataforma. A mensagem de WhatsApp foi retirada. O `TenantController`/`TenantModule`/`TenantService` mortos de `modules/tenant` foram apagados (ficam `tenant.dto.ts` e `tenant-export.service.ts`). A **rotina de cancelamento** (mudar status e tratar os dados) fica para depois. CT-IGR-013, 015 a 020, CT-PLT-022 |
| D5 | Código de conflito de versão | Todos os módulos usam `409 STALE_VERSION` (contribuições, despesas e contas deixaram `VERSION_MISMATCH`) |

Mudança de comportamento nas telas que acompanha o D1: menu, guarda de rota e entrada na igreja passaram a seguir as `permissions` do `/me` (antes, por perfil). Com a matriz padrão, tesoureiro, fiscal e presidente agora veem a **Visão geral** e as **Contribuições** (só consulta quando não têm escrita), e o fiscal abre **Membros** só para consulta. Antes, essas telas eram só do administrador, embora a API já liberasse a consulta.

## Riscos novos (achados pela bateria de 04/12/2026)

| # | Tema | Situação | Risco | Sugestão |
|---|---|---|---|---|
| D28 | Conexão da API como `postgres` | O `.env` de desenvolvimento aponta `SUPABASE_DB_URL` para o usuário `postgres` (o `.env.example` prevê `ibg_api`) | `postgres` é dono das tabelas e **ignora a RLS**: o isolamento entre igrejas passa a depender só dos filtros do código. As suítes de isolamento rodam como `ibg_api` e não detectam isso | Em todo ambiente com dados reais, conectar como `ibg_api` e preencher `SUPABASE_PLATFORM_DB_URL` com `ibg_platform` (espec. §4.3; pendência §14 item 4) |
| D25 | Exportação da auditoria | CSV síncrono, limitado às 10 000 operações mais recentes do filtro (a especificação foi ajustada) | Acima de 10 000 linhas o arquivo sai cortado **sem aviso** na tela | Mostrar aviso quando o total do filtro passar de 10 000, ou exigir período menor |

## Resolvidos em 04/12/2026

| # | Tema | Resolução |
|---|---|---|
| D7 | Notificações (F20) | Decisão: sem envio de e-mail por enquanto; a especificação (F20, D-24) descreve o estado atual e mantém o e-mail como **TO DO**. Testes de F20 ficam fora até existir envio |
| D10–D19 | Decisões de produto | Especificação 2.3 atualizada: RN-5.4 (admin altera os próprios perfis com outro admin ativo), F12 (saldo em mãos calculado), perfis e módulos novos (§5, F23, F24), D-13 (404 para quem não tem associação), rotas (§8), erros (§9), auditoria (§10) |
| D14 | Chamada da EBD | Comentário do DTO corrigido: quem não foi marcado entra como falta |
| D15 | Edição de membro pela EBD | Confirmado: **apenas membros alunos** (RN-24.5). Coberto por `test/ebd-member-edit.test.cjs` e E2E |
| D16 | Comprovante na baixa | Especificação: obrigatório enquanto `require_payment_receipt` estiver ligado, **padrão ligado** |
| D20 | Importação de membros por CSV | Retirada da especificação |
| D21 | Contribuintes mensais | Especificação: só a visão anual |
| D23 | Excluir conta a pagar | Especificação: só inativar (RN-14.4) |
| D24 | Exportação dos dados da igreja | Especificação: planilha XLSX gerada na hora (RN-1.5) |
| D26 | Cobrança e planos (F22) | Mantida como fase posterior |
| D27 | Isolamento e E2E | `test/isolation.test.cjs` (tabelas do catálogo, todas as rotas de igreja, ids da outra igreja, referência cruzada, `ibg_platform`) e 45 fluxos Playwright em `frontend/e2e/` (ver 07-frontend-e2e) |
| D29 | Anular contribuição falhava no banco | A API não gravava `voided_at`/`voided_by` e a restrição `contributions_void_ck` recusava (erro 500). Corrigido; `test/contributions-void.test.cjs` |
| D30 | Console da plataforma com a conexão errada | O módulo `platform` usava a conexão `ibg_api`, que não executa `v2_platform_*` (só funcionava conectando como `postgres`). Criado o `PlatformDb` (`SUPABASE_PLATFORM_DB_URL`, role `ibg_platform`) e a função `v2_platform_user_id_by_email` (migration `20261204120000`). `test/platform-db.test.cjs` |
| D32 | MFA exigido de quem | Decisão: MFA para **os perfis que fazem escrita**, calculado pelas permissões em vigor na igreja (RN-2.3, D-07). API (`MfaGuard`, `/me`), login e guardas do front seguem a mesma regra; o fiscal (só consulta) entra sem MFA; `require_mfa_roles` saiu das configurações. Coberto por `test/mfa.test.cjs`, `mfa-rule.spec.ts` e `mfa.e2e.ts` |
| D31 | Envio de arquivo no ambiente local | O front recusava URL de Storage em `http`; agora aceita só quando o Supabase configurado é local (127.0.0.1/localhost). Produção segue exigindo `https` (`core/storage/storage-url.ts`) |

## Em aberto

| # | Tema | Situação |
|---|---|---|
| D4 | Migrations não aplicadas | `20261203190000`, `…200000`, `…210000`, `20261204120000`, `20261204130000`, `20261204140000`, `20261204150000`, `20261207100000`, `20261207120000`, `20261207130000`, `20261207140000`, `20261207150000`, `20261207160000`, `20261207170000` e `20261207180000` rodam em PGlite com todas as migrations; falta aplicar num banco de desenvolvimento descartável antes do deploy |
| D6 | Idempotência por igreja | Sem mudança (ver tabela de riscos) |
| D22 | Anexos em contribuições (RN-8.1) | A API ainda recusa (`attachmentIds` com máximo 0); pendência §14 item 17 |

## Como usar esta lista

1. Para cada **risco**, abrir uma tarefa, decidir com quem responde pelo tema e corrigir.
2. Para cada **decisão**, atualizar a especificação, para que ela volte a ser a fonte única.
3. Para cada **lacuna**, decidir se entra no plano ou sai da especificação. Até lá, não escrever teste para ela.
