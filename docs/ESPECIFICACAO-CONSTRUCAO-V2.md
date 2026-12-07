# Sistema de Gestão IBG v2 — Especificação de construção

**Versão:** 2.3 — **documento definitivo e autossuficiente** · **Data:** 12 de novembro de 2026, revisado em 4 de dezembro de 2026 (estratégia de migração: **banco novo + carga**)

**Revisão 2.3 (04/12/2026):** alinha o documento ao que foi construído. Entram os módulos F23 (Atas e documentos) e F24 (Escola Bíblica Dominical), os perfis EBD_SUPERINTENDENT e EBD_TEACHER e o acesso dos perfis configurável por igreja (§5.3). Mudam regras que o código já segue: saldo em mãos calculado (F12), pedido de cancelamento registrado na igreja (RN-1.6), exportação em planilha gerada na hora (RN-1.5), contribuintes só anuais (F07), contas a pagar só inativadas (RN-14.4), aviso de contribuição em duplicidade (RN-8.11), alteração dos próprios perfis pelo administrador (RN-5.4) e nomes de rotas e erros (§8, §9). Saem a importação de membros por CSV e o envio de e-mails, que fica como pendência (F20). A lista de divergências que originou esta revisão está em `docs/testes/90-divergencias.md`.
**Stack:** NestJS + Supabase (Postgres, Auth, Storage) + Angular · **Modelo:** multi-tenant (uma igreja = um tenant)
**Escopo deste documento:** visão e princípios, arquitetura, planejamento de escala, o que construir feature por feature no back-end e no front-end, banco e migração dos dados da v1. **Não depende de nenhum documento anterior**: o que era útil neles foi incorporado (Apêndices C a H).

---

## 0. Como ler e o que vale em caso de conflito

| Fonte                                                                                 | Papel                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supabase/migrations/*.sql` (10 arquivos de fundação + migrations incrementais, §3.1) | **Fonte da verdade do esquema final do banco novo.** Nomes de tabelas, colunas, funções e erros abaixo foram conferidos contra elas.                                                                                        |
| `etl/` (`run.sh`, `sql/`, `tools/`, `tests/`)                                         | **Fonte da verdade da carga v1 → v2** (preflight, carga, usuários, anexos, reconciliação).                                                                                                                                  |
| `archive/inplace-expand/`                                                             | Fluxo anterior (migrar _in-place_ o banco da v1: expand/coexistência/corte/contract). **Arquivado e não usado**: serve só de referência histórica e de comparação de esquema. Não aplicar.                                  |
| Este documento                                                                        | Fonte da verdade do **comportamento** (regras, endpoints, telas, aceite).                                                                                                                                                   |
| Documentos anteriores (funcional da v1, arquitetura v2, modelo de dados e migração)   | **Substituídos por este documento.** Não são necessários para construir nem para migrar. O conteúdo aproveitado está nos Apêndices C a H (ver mapa abaixo); o DDL e o SQL de migração antigos estão **descartados** (§0.1). |

**Mapa do que foi absorvido:** visão, princípios e decisões de arquitetura → Apêndice C · ciclo de vida do tenant, LGPD, auditoria, segurança e continuidade → Apêndice D · planejamento de escala e riscos → Apêndice E · divergências da v1 e cenários de homologação → Apêndice F · achados do esquema da v1 e queries de diagnóstico → Apêndice G · decisões de negócio pendentes → Apêndice H.

Convenções: **RN-x** = regra de negócio · **[DB]** = garantida também pelo banco · **[D-xx]** = decisão assumida (§1) · `MONTH_CLOSED` etc. = código de erro (§9).

### 0.1 Correções em relação ao documento de modelo de dados anterior

As migrations do repositório já refletem as correções; o documento antigo não deve ser usado como DDL.

| Documento anterior                                                 | Problema                                                                                                             | Vale agora                                                                                                                                                            |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Índice `lower(unaccent(description))`                              | `unaccent()` é STABLE; o Postgres recusa (`functions in index expression must be marked IMMUTABLE`) — **verificado** | Função `app_norm(text)` IMMUTABLE com dicionário qualificado                                                                                                          |
| `round(value::numeric, 2)` em coluna `real`                        | `real::numeric` mantém 6 dígitos: `12345.67 → 12345.7` — **verificado**                                              | `v2_money(double precision)`: passa por `double precision` antes de arredondar                                                                                        |
| Coluna `date` nova em contribuições/despesas                       | Tipo e semântica diferentes da v1 (`timestamp`/`timestamptz`)                                                        | **`occurred_on`** (`date`, dia de negócio no fuso do tenant); a conversão é feita na carga (`etl.contrib_day`, `etl.expense_day`)                                     |
| `monthly_balances.closed_by` com semântica nova                    | Na v1 guarda `app_users.id`                                                                                          | Nova coluna **`closed_by_membership_id`**                                                                                                                             |
| `attachments.path_scheme`                                          | —                                                                                                                    | Não existe: todo anexo nasce em `tenants/{tenant_id}/…` (`CHECK` [DB]); a cópia dos arquivos antigos é planejada em `etl.attachment_copy`                             |
| Funções em schema `app_private`, role `ibg_worker`                 | —                                                                                                                    | Funções em `public` (`app_tenant_id()`, `app_user_id()`, `app_norm()`, `v2_*`); um role de aplicação, **`ibg_api`**; jobs entre tenants usam a conexão do dono (§4.3) |
| `gender` renomeado direto                                          | —                                                                                                                    | `members.gender` (a v1 chama `genre`; copiado na carga)                                                                                                               |
| Migrar _in-place_ o banco da v1 (expand → coexistência → contract) | Exigia triggers bidirecionais, colunas duplicadas e um corte sem volta sobre o banco de produção                     | **Banco novo** com o esquema final + carga a partir de um dump da v1 (§3); o banco de produção da v1 nunca é alterado                                                 |

---

## 1. Decisões assumidas (revisar com o negócio)

O negócio ainda não respondeu às decisões pendentes (consolidadas no Apêndice H). Para não bloquear a construção, cada ponto abaixo tem um **padrão assumido**; os que viram configuração estão marcados.

| ID   | Tema                                       | Padrão assumido                                                                                                                                                                                                                                                                                                | Configurável?                                            |
| ---- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| D-01 | Reabrir mês                                | Só em ordem decrescente; reabertura em cascata apenas por TENANT_ADMIN e se `tenant_settings.cascade_reopen = true`                                                                                                                                                                                            | Sim                                                      |
| D-02 | Data futura em lançamentos                 | Proibida                                                                                                                                                                                                                                                                                                       | Sim (`allow_future_dates`)                               |
| D-03 | Arredondamento das taxas                   | Tenant #1 mantém `LEGACY_CENTS_09` na ASBARE até confirmação; tenants novos usam `HALF_UP_2`. **Base zero → 0,00 em `HALF_UP_2`** (em `LEGACY` continua 0,09)                                                                                                                                                  | Sim (`fee_rules.rounding`)                               |
| D-04 | Pagamento de conta                         | Valor pago ≠ previsto é permitido e sinalizado; valor zero não (`paid_amount > 0` [DB])                                                                                                                                                                                                                        | Não                                                      |
| D-05 | Retenção                                   | Anexos e auditoria: 5 anos; tenant cancelado: dados retidos 90 dias                                                                                                                                                                                                                                            | Parâmetro de job                                         |
| D-06 | Relatório por meio de pagamento            | Detalhado por `kind`, mais a linha “Pix × demais” para paridade com a v1                                                                                                                                                                                                                                       | Não                                                      |
| D-07 | MFA                                        | Obrigatório para **os perfis que fazem escrita**: quem tem alguma permissão de alterar dados na igreja (com os ajustes de acesso da igreja, RN-2.3); dispensado para quem só consulta; **sempre** para o ADMIN global (`aal2` no console)                                                                      | Implementado                                             |
| D-08 | Como a v1 gravou `contributions.date`      | `LOCAL` (data de negócio). **Confirmar com a query G.2 (Apêndice G) antes da carga**                                                                                                                                                                                                                           | Sim (`etl.config`: `contribution_date_mode`, `timezone`) |
| D-09 | Senhas no corte                            | Usuários criados no Auth sem senha + convite no dia do corte; importar hash bcrypt só se testado em staging                                                                                                                                                                                                    | Flag do script                                           |
| D-10 | Menus                                      | Derivados das **permissões efetivas** da associação (`permissions` do `/me`, já com os ajustes da igreja). Com a matriz padrão: Secretário não vê Contribuições; Fiscal vê Membros só para consulta; quem só tem perfis da EBD entra direto na EBD                                                             | Sim (§5.3)                                               |
| D-11 | Janela de migração                         | Banco novo: **a v1 é a única que escreve até o congelamento**; a v2 só recebe escritas reais depois da carga final. Ensaios (cargas repetidas com dump novo) podem acontecer quantas vezes forem necessárias (§3.3)                                                                                            | —                                                        |
| D-12 | Taxas                                      | ASBARE = associação (2%); Plano Cooperativo = convenção (5%)                                                                                                                                                                                                                                                   | Sim (`fee_rules`)                                        |
| D-13 | Acesso a banco                             | Kysely (SQL tipado) sobre `pg`, via pooler em _transaction mode_                                                                                                                                                                                                                                               | —                                                        |
| D-14 | Validação/contrato                         | Zod (`nestjs-zod`) → OpenAPI → cliente Angular gerado                                                                                                                                                                                                                                                          | —                                                        |
| D-15 | Relatórios PDF                             | `pdfmake` (sem Chromium)                                                                                                                                                                                                                                                                                       | —                                                        |
| D-16 | UI                                         | Angular Material + CDK                                                                                                                                                                                                                                                                                         | —                                                        |
| D-17 | Autenticação no front                      | `supabase-js` só para fluxos de auth; API valida o JWT                                                                                                                                                                                                                                                         | —                                                        |
| D-18 | Quem é “contribuinte”                      | Contribuição ativa cujo **tipo atual** tem `counts_as_contributor = true` (reclassificar o tipo muda o histórico do relatório)                                                                                                                                                                                 | Limitação conhecida                                      |
| D-19 | Entrada no sistema                         | **Não existe autocadastro.** Todo acesso nasce de **convite por link** (token de uso único; só o hash é guardado). Igreja nova = link de `TENANT_ADMIN` gerado no console do ADMIN global; demais usuários = link gerado pelo `TENANT_ADMIN` da igreja. O Supabase Auth fica com `enable_signup = false`       | Não                                                      |
| D-20 | Dois níveis de administração               | **ADMIN (global)** gerencia a plataforma: igrejas, convites de `TENANT_ADMIN`, status, outros ADMINs globais; **não lê dados internos** de nenhuma igreja (garantido por privilégios do banco, não só pela API). **TENANT_ADMIN** gerencia **somente a própria igreja** e não vê nem altera nada da plataforma | Não                                                      |
| D-21 | O que o ADMIN global enxerga de uma igreja | Metadados e **contadores de uso** (usuários ativos, membros ativos, bytes de anexos, status, existência de TENANT_ADMIN). Nenhum nome de membro, valor financeiro ou anexo. **Sem “visualizar como”** (impersonação removida)                                                                                  | Não (assumido; confirmar)                                |
| D-22 | Igreja sem TENANT_ADMIN                    | O ADMIN global pode emitir novo convite de `TENANT_ADMIN` **somente** na criação da igreja ou quando ela não tem TENANT_ADMIN ativo; toda emissão é auditada na plataforma e no `audit_log` da igreja                                                                                                          | Não                                                      |
| D-23 | Acesso dos perfis                          | Cada igreja ajusta, por perfil e módulo, o nível de acesso (sem acesso / só ver / ver e alterar). Sem ajuste vale a matriz padrão (§5.2). TENANT_ADMIN tem sempre acesso total                                                                                                                                 | Sim (§5.3)                                               |
| D-24 | E-mails do sistema                         | **Ainda não há envio de e-mail pela API** (convites são entregues por link copiado). Envio por e-mail fica como TO DO (F20)                                                                                                                                                                                    | —                                                        |

---

## 2. Arquitetura e convenções

### 2.1 Stack e estrutura do repositório

Node 22 LTS · NestJS (última major estável) · Angular (LTS vigente, mínimo 19), _standalone components_, _signals_, `OnPush` · PostgreSQL ≥ 15 (Supabase) · pnpm workspaces.

```
ibg-v2/
  apps/
    api/                    # NestJS
      src/
        main.ts, app.module.ts, worker.ts
        config/             # env validada (zod)
        common/
          database/         # pools, withTenantTx, PlatformDb (ibg_platform), MaintenanceDb (worker), Kysely types (codegen)
          auth/             # JwtAuthGuard (JWKS), MfaGuard
          tenant/           # TenantGuard, TenantContext (AsyncLocalStorage)
          authorization/    # permissions.ts, PermissionsGuard, @RequirePermissions
          http/             # ExceptionFilter (RFC 7807), pagination, idempotency, db-error mapper
          audit/            # AuditService (dentro da transação)
          files/            # StorageService (URL assinada, magic bytes)
          jobs/             # pg-boss
          notifications/    # outbox + e-mail
          pdf/              # pdfmake
          money/            # decimal (decimal.js), datas por fuso
        modules/
          tenants/ platform/ billing/
          auth/ memberships/ users/
          catalogs/ members/ contributors/
          contributions/ contributions-report/
          expenses/ expenses-report/ attachments/
          monthly-balances/
          payables/ payments/
          dashboard/ fees/ audit-query/
      test/                 # integração (DB real) + isolamento entre tenants
    web/                    # Angular
  packages/
    api-client/             # cliente TypeScript gerado de openapi.json
  supabase/migrations/      # esquema final da v2 (10 arquivos) — banco NOVO
  etl/                      # carga v1 → v2 (run.sh, sql/, tools/, tests/)
  archive/inplace-expand/   # fluxo in-place anterior (arquivado; não aplicar)
```

Módulo Nest = **controller → application service (caso de uso, 1 transação) → domínio (funções puras) → repositório (Kysely, sempre dentro de `withTenantTx`)**. Módulos só conversam por serviços exportados; nenhum módulo lê tabela de outro.

### 2.2 Pipeline de requisição

```
RequestId → Helmet/CORS → Throttler (IP + usuário + tenant)
 → JwtAuthGuard (JWKS Supabase; extrai sub, aal)
 → TenantGuard (X-Tenant-Id: associação ACTIVE + status do tenant)
 → MfaGuard (aal2 exigido se as permissões em vigor na igreja incluem alguma de escrita, RN-2.3)
 → PermissionsGuard (@RequirePermissions)
 → ZodValidationPipe → IdempotencyInterceptor (POST financeiros)
 → Controller → UseCase (withTenantTx) → AuditService (mesma tx)
 → ExceptionFilter (RFC 7807 + mapeamento de erros do banco)
```

### 2.3 Contexto de tenant e transação (obrigatório em toda consulta)

A API conecta como **`ibg_api`** (não dono, sem `BYPASSRLS`). Toda operação roda dentro de `withTenantTx`:

```ts
async withTenantTx<T>(ctx: {tenantId: string; userId: string}, fn: (trx: Kysely<DB>) => Promise<T>) {
  return this.db.transaction().execute(async (trx) => {
    await sql`select set_config('app.tenant_id', ${ctx.tenantId}, true),
                     set_config('app.user_id',   ${ctx.userId},   true)`.execute(trx);
    return fn(trx);
  });
}
```

- `set_config(..., true)` vale só na transação (compatível com _transaction mode_ do pooler).
- Antes de saber o tenant (ex.: `GET /v1/me`), usar `withUserTx` (só `app.user_id`): a policy `memberships_visible` deixa o usuário ler as próprias associações.
- Proibido: consulta fora de `withTenantTx`; `service_role` na API; SQL sem `tenant_id` em repositórios (a RLS é a segunda camada, não a primeira).

### 2.4 Convenções de API

| Tema           | Regra                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Prefixo/versão | `/v1/...`; OpenAPI em `/docs` (só fora de produção ou autenticado)                                                                                                                     |
| Headers        | `Authorization: Bearer`, `X-Tenant-Id`, `X-Request-Id` (gerado se ausente e devolvido), `Idempotency-Key` (**obrigatório** em `POST` de contribuição, despesa e baixa)                 |
| Paginação      | `?page=1&pageSize=20&sort=…&order=asc                                                                                                                                                  | desc` (`pageSize`≤ 100) →`{ data, meta: { page, pageSize, total, totals? } }` |
| Totais         | Sempre sobre **todo o filtro**, nunca só a página (corrige v1). Vêm em `meta.totals`                                                                                                   |
| Dinheiro       | JSON como **string decimal** (`"1234.50"`), nunca `number`; banco `numeric(14,2)`; cálculo com `decimal.js`                                                                            |
| Datas          | Datas de negócio = `YYYY-MM-DD` (coluna `date`); instantes = ISO 8601 UTC. “Hoje” e limites de semana/mês usam o **fuso do tenant** (`tenants.timezone`)                               |
| Erros          | RFC 7807: `{ type, title, status, code, detail, errors?: [{field, code, message}], requestId }`                                                                                        |
| Exclusão       | Financeiro: **cancelamento lógico** (`status = VOIDED/REVERSED`, motivo obrigatório). Cadastros: `deleted_at` (membros) ou `active = false` (catálogos)                                |
| Concorrência   | Edições enviam `version`; `update … where id = $1 and version = $2`; 0 linhas → `409 STALE_VERSION`. O banco incrementa `version` [DB]                                                 |
| Idempotência   | `Idempotency-Key` + hash do corpo em `idempotency_keys`; mesma chave e corpo → devolve a resposta gravada; mesma chave e corpo diferente → `422 IDEMPOTENCY_KEY_REUSED`; retenção 48 h |

### 2.5 Configuração (variáveis de ambiente)

`DATABASE_URL` (pooler, role `ibg_api`) · `DATABASE_OWNER_URL` (conexão direta, só módulos `platform`/jobs de manutenção) · `SUPABASE_URL` · `SUPABASE_JWKS_URL` · `SUPABASE_SERVICE_ROLE_KEY` (somente criação de usuário/Storage admin) · `STORAGE_BUCKET=attachments` · `EMAIL_PROVIDER_*` · `APP_BASE_DOMAIN` · `SENTRY_DSN` · `WORKER=true|false`. Validadas por Zod na subida; processo não inicia se faltar.

### 2.6 Observabilidade

Logs JSON com `requestId`, `tenantId`, `userId`, rota, status, latência (nunca corpo com dados pessoais/financeiros); métricas p50/p95/p99 por rota, fila (tamanho e idade), pool de conexões; Sentry no back e no front; `GET /health` (liveness) e `GET /health/ready` (consulta simples ao banco).

---

## 3. Banco de dados e migrations

**Estratégia (decidida em 11/11/2026): banco novo + carga.** O banco de produção da v1 não é alterado. Cria-se um projeto Supabase novo, aplica-se o **esquema final** da v2 e carrega-se o dump da v1 por scripts reexecutáveis. A mesma carga é ensaiada quantas vezes for preciso com dumps reais antes do dia do corte.

### 3.1 O que o repositório contém

**Esquema final (`supabase/migrations/`)** — sem colunas legadas, sem triggers de coexistência:

| Arquivo                     | Conteúdo                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261112120001_foundation` | Extensões (`unaccent`, `citext`, `pg_trgm`); `app_norm()` (IMMUTABLE), `app_tenant_id()`, `app_user_id()`, `v2_touch_updated_at()`                                                                                                                                                                                                                      |
| `…0002_tenancy_access`      | `tenants`, `tenant_settings`, `user_profiles`, `platform_admins`, `tenant_memberships`, `membership_roles` (**vários perfis por associação**), `invitations` (**só por link**, `token_hash`, `created_by_platform`); triggers `v2_guard_last_tenant_admin` e `v2_guard_last_platform_admin`                                                             |
| `…0003_catalogs_members`    | `member_types`, `expense_categories`, `contribution_types` (`category`, `requires_member`, `counts_for_fees`, `counts_as_contributor`), `payment_methods` (`kind`), `members`; descrição única por tenant via `app_norm()`                                                                                                                              |
| `…0004_financial`           | `contributions`, `expenses` (`occurred_on`, `amount numeric(14,2)`, `status`, `voided_*`, `category_snapshot`/`kind_snapshot`, `origin`, `version`), `monthly_balances` (`cash_on_hand` **saldo em mãos**, `cash_on_hand_notes/_by/_at`, `closing_snapshot`, `opening_source`, `closed_by_membership_id`, `reopened_*`), `v2_month_snapshot()`          |
| `…0005_payables_payments`   | `payables`, `payable_occurrences` (previsto congelado), `payments` (um ativo por ocorrência; `RESTRICT`)                                                                                                                                                                                                                                                |
| `…0006_attachments`         | `attachments` unificada (`PENDING/CONFIRMED/REMOVED`; caminho obrigatoriamente `tenants/{tenant_id}/…`)                                                                                                                                                                                                                                                 |
| `…0007_audit_infra`         | `audit_log` (particionada por mês, append-only), `v2_ensure_audit_partition()`, `fee_rules`, `idempotency_keys`, `outbox_events`, `v2_seed_tenant_defaults()`                                                                                                                                                                                           |
| `…0008_guards`              | Travas permanentes: `MONTH_CLOSED`, `DELETE_FORBIDDEN`, `MEMBER_REQUIRED`, `version` otimista; bypass controlado (`app.bypass_guards`)                                                                                                                                                                                                                  |
| `…0009_rls_roles`           | Role `ibg_api`, RLS e policies, privilégios, `REVOKE` para `anon/authenticated`                                                                                                                                                                                                                                                                         |
| `…0010_platform`            | Role `ibg_platform` (**sem acesso às tabelas de negócio**; só executa funções `v2_platform_*`), `platform_audit_log` (append-only), criação de igreja + convite de TENANT_ADMIN, status da igreja, gestão de ADMINs globais, `v2_invitation_preview` e `v2_accept_invitation`; limita o `ibg_api` (só atualiza `name, document, timezone` em `tenants`) |

**Migrations incrementais** (aplicadas em ordem depois das 10 de fundação; principais):

| Arquivo                                                                    | Conteúdo                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `20261124120000_members_created_by`                                        | Autor do membro (RN-6.7)                                                                                                                                                                                                                                                                                                                                                      |
| `20261124160000_tenant_logos`, `…180000_tenant_logo_themes`                | Logo da igreja por tema (claro/escuro)                                                                                                                                                                                                                                                                                                                                        |
| `20261125120000_dashboard_custom_card`                                     | Cartão personalizado do painel                                                                                                                                                                                                                                                                                                                                                |
| `20261126100000_expense_attachments`, `…120000_expense_closed_month_edits` | Anexos de despesa; travas de mês fechado em despesas                                                                                                                                                                                                                                                                                                                          |
| `20261127100000_payables_payments`                                         | Ajustes de contas a pagar e baixas (`require_payment_receipt`)                                                                                                                                                                                                                                                                                                                |
| `20261130100000_weekly_cash_on_hand`                                       | Conferência semanal do dinheiro em mãos                                                                                                                                                                                                                                                                                                                                       |
| `20261130120000_expense_payment_method`                                    | Meio de pagamento em despesas e baixas (`kind_snapshot`)                                                                                                                                                                                                                                                                                                                      |
| `20261130140000_cash_transfers`                                            | Depósitos e saques (`cash_transfers`)                                                                                                                                                                                                                                                                                                                                         |
| `20261130160000_calculated_cash_on_hand`                                   | Saldo em mãos **calculado** (`v2_month_cash`, `v2_month_opening_cash`, `monthly_balances.opening_cash`); remove a exigência `CASH_ON_HAND_REQUIRED`                                                                                                                                                                                                                           |
| `20261201100000_team_access`                                               | Equipe: convites, perfis e situação                                                                                                                                                                                                                                                                                                                                           |
| `20261202100000_platform_console`                                          | Console da plataforma (lista, detalhe, auditoria)                                                                                                                                                                                                                                                                                                                             |
| `20261202120000_user_avatars`                                              | Foto do perfil                                                                                                                                                                                                                                                                                                                                                                |
| `20261202120011_documents_minutes`, `20261203100000_documents_bucket`      | F23: `document_files`, `minutes`, busca (`v2_search_minutes`) e bucket próprio                                                                                                                                                                                                                                                                                                |
| `20261202120012_ebd`, `20261203130000_ebd_rules`                           | F24: tabelas `ebd_*`, gatilhos, limiar de alerta (`tenant_settings.ebd_absence_alert_min`)                                                                                                                                                                                                                                                                                    |
| `20261203190000_last_tenant_admin_lock`                                    | Trava consultiva por igreja no gatilho do último TENANT_ADMIN (concorrência)                                                                                                                                                                                                                                                                                                  |
| `20261203200000_tenant_cancel_request`                                     | Pedido de cancelamento no cadastro da igreja (`tenants.cancel_requested_at/reason/by`) e na lista da plataforma                                                                                                                                                                                                                                                               |
| `20261203210000_tenant_role_access`                                        | Ajustes de acesso por perfil e módulo (`tenant_role_access`, §5.3)                                                                                                                                                                                                                                                                                                            |
| `20261204120000_platform_user_lookup`                                      | `v2_platform_user_id_by_email`: o console da plataforma (role `ibg_platform`) acha a conta pelo e-mail sem ler `auth.users`                                                                                                                                                                                                                                                   |
| `20261204130000_ebd_withdraw_note`                                         | `ebd_enrollments.left_note`: comentário opcional da saída do aluno (só em `WITHDRAWN`, até 500 caracteres)                                                                                                                                                                                                                                                                    |
| `20261204140000_ebd_note_pedagogical`                                      | Tipo de anotação `PEDAGOGICAL` (“Pedagógico”) em `ebd_student_notes`                                                                                                                                                                                                                                                                                                          |
| `20261204150000_ebd_members_teachers`                                      | `ebd_students.kind` (`MEMBER`/`VISITOR`/`CHILD`), registro de aluno para todo membro (carga inicial e gatilho em `members`); `ebd_class_teachers.member_id` e `ebd_lessons.taught_by_member_id` no lugar do acesso. Professor sem cadastro de membro vinculado ao acesso é descartado na migração                                                                             |
| `20261207100000_payment_method_flow`                                       | `payment_methods.flow` (`INCOME`/`EXPENSE`), índice único por `flow`, separação dos meios existentes (cópia de pagamento para os usados nos dois lados), triggers recusam meio do lado errado, seed com os dois cadastros (RN-5.6c)                                                                                                                                           |
| `20261207120000_tenant_letterhead`                                         | Primeira versão do cabeçalho: `tenants.address` (texto livre), `pastor_name`, `phone`, `email` e `GRANT UPDATE` dessas colunas para `ibg_api` (RN-1.8)                                                                                                                                                                                                                        |
| `20261207140000_church_schedule`                                           | F25: `ministries`, `regular_services`, `schedule_months`, `schedule_entries` (FKs compostas por igreja, data dentro do mês, `SERVICE` sem ministério e `EVENT` com ministério, um culto por data), RLS e grants; módulo `schedule` aceito em `tenant_role_access`                                                                                                             |
| `20261207150000_regular_service_message`                                   | F25: `regular_services.has_message` (padrão `true`; os cultos já cadastrados continuam com mensagem)                                                                                                                                                                                                                                                                          |
| `20261207160000_schedule_reminders` | F25: lembretes (`kind` `REMINDER`, sem data); `entry_date` opcional só para lembrete; ministério responsável opcional nas atividades |
| `20261207170000_religious_education_role` | F25: perfil `RELIGIOUS_EDUCATION` aceito em `membership_roles`, `invitations.roles` e `tenant_role_access` (recria os checks) |
| `20261207180000_regular_service_in_schedule` | F25: `regular_services.in_schedule` (padrão `true`): culto fora da escala não gera datas nem tabela no PDF |
| `20261207130000_tenant_letterhead_parts`                                   | Endereço em partes (`address_zip_code` só dígitos, `address_street`, `address_number`, `address_complement`, `address_neighborhood`, `address_city`, `address_state` com UF válida); o texto livre já preenchido vai para o logradouro e `address` é removida; `phone` passa a só dígitos (10 ou 11; o que não couber vira `null`); `GRANT UPDATE` das novas colunas (RN-1.8) |

**Carga (`etl/`)**:

| Arquivo                          | Conteúdo                                                                                                                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `etl/load-legacy.sh`             | Restaura o dump da v1 no schema **`legacy`** do banco novo (via banco de passagem local; `public` do banco novo não é tocado)                                                                                                                              |
| `etl/sql/00_schema`              | Schema `etl`: `config` (tenant #1, modo de data, fuso, `frozen`), `rejects`, `run_log`, `user_map`, `attachment_copy`, `catalog_review`; conversões `etl.contrib_day`, `etl.expense_day`, `etl.money` (via `double precision`), classificação de catálogos |
| `etl/sql/10_preflight`           | `etl.preflight()` / `etl.preflight_assert()`: **BLOCKER** recusa a carga; **WARNING** carrega e registra                                                                                                                                                   |
| `etl/sql/20_load`                | `etl.load()`: uma transação; preserva os UUIDs da v1; guards desligados só dentro dela                                                                                                                                                                     |
| `etl/sql/30_users`               | `etl.user_report` e `etl.link_users()` (associações, perfis, autoria legada)                                                                                                                                                                               |
| `etl/sql/40_reconcile`           | `etl.reconcile()`: contagens, somas, diferenças por mês/tipo/membro/categoria, integridade                                                                                                                                                                 |
| `etl/sql/90_reset`               | `etl.reset()` (ensaios), `etl.teardown_sql()` (descarte final, **não** executado automaticamente)                                                                                                                                                          |
| `etl/tools/migrate-users.mjs`    | Cria os usuários no Supabase Auth do projeto novo e chama `etl.link_users()`                                                                                                                                                                               |
| `etl/tools/copy-attachments.mjs` | Copia os arquivos do Storage antigo para `tenants/{tenant}/…` conforme `etl.attachment_copy`                                                                                                                                                               |
| `etl/run.sh`                     | Orquestra: `install`, `config`, `preflight`, `load`, `users`, `link-users`, `reconcile`, `review`, `reset`, `freeze`                                                                                                                                       |

### 3.2 Fases

| Fase               | O que acontece                                                                                                                                                                                        | Quem escreve no banco novo |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| ENSAIO (repetível) | `supabase db push` → `load-legacy.sh <dump>` → `run.sh preflight` → `load` → `users` → `reconcile`. Se algo falhar: corrigir **na v1**, novo dump, `run.sh reset`, repetir                            | ninguém (só testes/QA)     |
| CORTE              | v1 congelada (somente leitura) → dump final → carga → `migrate-users.mjs` → `link-users` → `copy-attachments.mjs` → `reconcile` sem divergência → `run.sh freeze` → apontar o front/API v2 → convites | v2                         |
| OBSERVAÇÃO         | v1 em leitura por ≥ 14 dias; schema `legacy` mantido para consulta                                                                                                                                    | v2                         |
| DESCARTE           | `etl.teardown_sql()` (apaga `legacy` e `etl`) após backup/PITR confirmado                                                                                                                             | v2                         |

### 3.3 Janela de migração (decisão D-11)

Não há coexistência: **a v1 escreve até o congelamento e a v2 só passa a gravar dados reais depois da carga final**. O custo é uma janela de indisponibilidade de escrita (estimada em minutos para a carga + o tempo da cópia de anexos, que pode ser **pré-executada**: `copy-attachments.mjs` é reexecutável e copia o delta no dia). Em troca, o banco de produção da v1 permanece intacto como plano de volta até o fim da observação: voltar atrás é reapontar a v1.

### 3.4 Runbook de migração

1. **Diagnóstico** na v1 (queries do Apêndice G; principalmente G.2 para `contribution_date_mode`) e comparação do esquema real com `etl/tests/fixtures/00_v1_fixture.sql` (risco R-01).
2. Criar o projeto Supabase novo; `supabase db push` (10 migrations). Definir **fora do repositório** as senhas dos roles `ibg_api` e `ibg_platform`; desligar o cadastro público no Auth (`enable_signup = false`, D-19); criar o **primeiro ADMIN global** (pessoa criada no Auth + `supabase/bootstrap/platform_admin.sql` como dono do banco; os demais ADMINs são adicionados pelo console).
3. Dump da v1 (`pg_dump` do schema `public`) → `etl/load-legacy.sh dump.sql`.
4. `etl/run.sh config contribution_date_mode LOCAL|UTC` (e `timezone`, `tenant_slug`, `tenant_name`, se diferentes do padrão).
5. `etl/run.sh preflight`. **BLOCKERs** (valor ≤ 0, lançamento sem tipo/meio/data, catálogo duplicado, mês duplicado, referência órfã, conta/ocorrência inválida, `PAID` sem baixa válida, anexo sem caminho) são corrigidos **na v1**; novo dump; repetir. **WARNINGs** são lidos e aceitos conscientemente.
6. `etl/run.sh load` (uma transação: ou entra tudo, ou nada). Conferir `etl/run.sh review` (`etl.catalog_review`: classificação derivada do **texto** das descrições; revisar e corrigir os catálogos pela própria v2 — risco R-02; `etl.rejects`).
7. `node etl/tools/migrate-users.mjs --mode=create` (`--dry-run` antes) → `etl/run.sh link-users` → `etl/run.sh users` (esperado: só `NO_EMAIL`/`INVALID_ROLE` pendentes, que viram decisão do TENANT_ADMIN da igreja).
8. `node etl/tools/copy-attachments.mjs` até zerar `PLANNED/FAILED/MISSING`.
9. `etl/run.sh reconcile` → **zero divergência** (inclui cópia de arquivos e existência de um TENANT_ADMIN ativo). Os usuários v1 com perfil `ADMIN` viram **TENANT_ADMIN** da igreja; ninguém da v1 vira ADMIN global.
10. Dia do corte: congelar a v1 → repetir 3–9 com o dump final → `etl/run.sh freeze` → e-mails de definição de senha (`--mode=invite`, via API admin do Auth, que continua funcionando com `enable_signup = false`). Os usuários migrados já têm associação e perfis (`link-users`); os convites por link do F04 valem para quem entrar **depois** do corte.
11. Observação ≥ 14 dias → `etl.teardown_sql()`.

**O que a carga garante:** UUIDs preservados; valores `real` convertidos por `double precision` (`etl.money`); `deleted_at` → `status = VOIDED` com `voided_at` e motivo; despesa que quitou conta → `origin = PAYABLE`; baixa da ocorrência → registro em `payments`; mês fechado ganha `closing_snapshot` (`source = V1_MIGRATION`); anexos (3 tabelas + `expenses.attachment_url`) ganham o caminho novo; auditoria da v1 → `audit_log` (`source = V1`, partições mensais criadas na carga); autoria resolvida para a associação em `link-users`; nada é descartado em silêncio (`etl.rejects`).

**Teste automatizado do fluxo completo:** `PGHOST=… PGUSER=… ./etl/tests/run.sh` (esquema final → v1 em `legacy` → preflight **bloqueia** o lançamento de valor zero → correção na origem → carga → asserts → usuários → reconciliação → regras de negócio/RLS/última-admin/auditoria → reset + recarga idempotentes → `freeze` → ausência de resquícios de coexistência). Rodou com sucesso em PostgreSQL 16.

### 3.5 Erros do banco que a API deve traduzir

| Origem                                                                                    | Código HTTP/API                                                       |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `P0001` + prefixo `MONTH_CLOSED:`                                                         | 409 `MONTH_CLOSED`                                                    |
| `P0001` + prefixo `MEMBER_REQUIRED:`                                                      | 422 `MEMBER_REQUIRED`                                                 |
| `P0001` + prefixo `LAST_TENANT_ADMIN:`                                                    | 409 `LAST_TENANT_ADMIN`                                               |
| `P0001` + prefixo `LAST_PLATFORM_ADMIN:`                                                  | 409 `LAST_PLATFORM_ADMIN`                                             |
| `P0001` + prefixo `PLATFORM_FORBIDDEN:`                                                   | 403 `FORBIDDEN` (a API já barra antes; aparecer aqui indica bug)      |
| `P0001` + prefixo `TENANT_HAS_ADMIN:`                                                     | 409 `TENANT_HAS_ADMIN`                                                |
| `P0001` + prefixo `REASON_REQUIRED:`                                                      | 422 `REASON_REQUIRED`                                                 |
| `P0001` + prefixo `TENANT_CANCELLED:`                                                     | 409 `TENANT_CANCELLED_IRREVERSIBLE`                                   |
| `P0001` + prefixo `INVITATION_NOT_FOUND`                                                  | 404 `NOT_FOUND`                                                       |
| `P0001` + prefixo `INVITATION_ALREADY_USED` / `INVITATION_REVOKED` / `INVITATION_EXPIRED` | 410 `INVITATION_EXPIRED` (mensagem distinta pelo `status` do preview) |
| `P0001` + prefixo `INVITATION_EMAIL_MISMATCH`                                             | 403 `INVITATION_EMAIL_MISMATCH`                                       |
| `P0001` + prefixo `TENANT_UNAVAILABLE:`                                                   | 423 `TENANT_SUSPENDED` / `TENANT_CANCELLED`                           |
| `P0001` + prefixo `DELETE_FORBIDDEN:` / `AUDIT_IMMUTABLE:`                                | 500 (indica bug: a API nunca apaga financeiro nem altera auditoria)   |
| `23505` em `*_desc_uk`                                                                    | 409 `DUPLICATE_DESCRIPTION`                                           |
| `23505` em `monthly_balances_period_uk` / `payments_one_active`                           | 409 `DUPLICATE_PERIOD` / `ALREADY_PAID`                               |
| `23503` (FK)                                                                              | 422 `INVALID_REFERENCE` (ou 409 `IN_USE` em exclusão)                 |
| `UPDATE … version` sem linha afetada                                                      | 409 `STALE_VERSION`                                                   |

### 3.6 Riscos conhecidos do banco e da carga

| ID   | Risco                                                                                                                                                           | Tratamento                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-01 | O esquema da v1 usado nos testes foi **reconstruído** a partir da listagem de colunas; constraints, defaults e triggers reais da v1 são desconhecidos           | Rodar o diagnóstico (Apêndice G, G.1) na v1 e comparar com `etl/tests/fixtures/00_v1_fixture.sql`; qualquer coluna extra da v1 precisa de decisão (carregar ou descartar) antes do ensaio |
| R-02 | `category`, `requires_member`, flags de taxa/contribuinte e `kind` dos catálogos são **derivados do texto** das descrições da v1 (mesmas regras textuais da v1) | Revisar `etl.catalog_review` logo após a carga; a v2 não depende mais do texto depois disso                                                                                               |
| R-03 | `etl.preflight()` só enxerga o que os dados mostram; regras implícitas da v1 não documentadas podem existir                                                     | O ensaio com dumps reais e a reconciliação por mês/tipo/membro/categoria são o instrumento de descoberta                                                                                  |
| R-04 | Criação do role `ibg_api` e uso do pooler em hospedagem Supabase não foram testados aqui (testes em PostgreSQL 16 local, com _stubs_ do `auth`)                 | Ensaiar em um projeto Supabase de staging                                                                                                                                                 |
| R-05 | `etl/tools/migrate-users.mjs`, `copy-attachments.mjs` e `etl/load-legacy.sh` dependem de Supabase/Storage/`pg_dump` reais e **não foram executados**            | Ensaiar em staging (`--dry-run` primeiro)                                                                                                                                                 |
| R-06 | Senhas: a v1 tem hash próprio (`app_users.password_hash`); o padrão é criar usuários sem senha e convidar (D-09)                                                | Importar hash só se testado em staging                                                                                                                                                    |
| R-07 | O diagnóstico de fuso (D-08) errado desloca lançamentos de dia (e de mês)                                                                                       | A reconciliação por mês compara contra a mesma regra; conferir amostras de fim de mês com a tesouraria                                                                                    |

---

## 4. Multi-tenancy e segurança

### 4.1 Isolamento em camadas

1. **Aplicação:** `TenantGuard` valida `X-Tenant-Id` contra `tenant_memberships` (status `ACTIVE`); repositórios filtram por `tenant_id`.
2. **Banco:** RLS com `tenant_id = app_tenant_id()` em toda tabela de negócio [DB]; FKs compostas `(tenant_id, id)` impedem referência entre tenants [DB].
3. **Storage:** caminho `tenants/{tenantId}/…` e `CHECK` de prefixo em `attachments.path` [DB]; bucket privado; URLs assinadas curtas.
4. **Privilégios:** `ibg_api` não tem `UPDATE/DELETE/TRUNCATE` em `audit_log`; sem acesso aos schemas `etl` e `legacy` (existem só durante a migração); `anon/authenticated` sem acesso às tabelas v2.
5. **Plataforma:** o ADMIN global usa o role `ibg_platform`, que **não tem GRANT em nenhuma tabela de negócio** (nem RLS que o admita): só executa funções `SECURITY DEFINER` `v2_platform_*` que devolvem metadados e contadores. O `ibg_api` (TENANT_ADMIN e demais) não executa essas funções e só altera `name, document, timezone` da própria igreja (`status`, `slug`, `trial_ends_at` ficam fora do alcance dele).

### 4.2 Status do tenant

| `tenants.status`  | Leitura                 | Escrita | Resposta                                                 |
| ----------------- | ----------------------- | ------- | -------------------------------------------------------- |
| `TRIAL`, `ACTIVE` | sim                     | sim     | —                                                        |
| `PAST_DUE`        | sim                     | sim     | Cabeçalho `X-Tenant-Warning: PAST_DUE` (banner no front) |
| `SUSPENDED`       | sim                     | não     | `423 TENANT_SUSPENDED` em escrita; exportação liberada   |
| `CANCELLED`       | só exportação (90 dias) | não     | `423 TENANT_CANCELLED`                                   |

### 4.3 Três acessos ao banco

- **`TenantDb`** (role `ibg_api`, RLS): todo o código de negócio, inclusive aceite de convite (`v2_accept_invitation`/`v2_invitation_preview`, únicas funções de plataforma liberadas a ele).
- **`PlatformDb`** (role `ibg_platform`, variável `SUPABASE_PLATFORM_DB_URL`; provedor `PLATFORM_DATABASE`): **somente** o módulo `platform` (F21). A API faz `set_config('app.user_id', …, true)` e chama as funções `v2_platform_*` (inclusive `v2_is_platform_admin` e `v2_platform_user_id_by_email`); **não há SQL livre** nesse acesso e ele não consegue ler tabela de negócio nem `auth.users`. Sem `SUPABASE_PLATFORM_DB_URL`, a API usa `SUPABASE_DB_URL` — o que só funciona se essa conexão também puder executar as funções de plataforma; com `SUPABASE_DB_URL` como `ibg_api` (configuração prevista), a variável é **obrigatória**, senão o console responde erro de permissão.
- **Atenção:** `SUPABASE_DB_URL` deve conectar como `ibg_api`. Conectar como `postgres` (dono das tabelas) desliga a RLS na prática: o isolamento entre igrejas passa a depender só dos filtros do código.
- **`MaintenanceDb`** (conexão de manutenção, não exposta a rotas HTTP): **somente o worker**, para jobs entre tenants (partições de auditoria, listar tenants para jobs por tenant, varredura de retenção). Jobs que processam dados de um tenant entram nele com `withTenantTx`. Classe separada, injetável apenas nos módulos de job.

O console do ADMIN global nunca recebe `X-Tenant-Id`: `/platform/*` ignora o cabeçalho de tenant e **`TenantGuard` rejeita** com `404 NOT_FOUND` o ADMIN global (ou qualquer usuário) que tente usar rotas de uma igreja em que não tem associação: a resposta não revela que a igreja existe.

### 4.4 Suíte de isolamento (obrigatória na CI)

- **SQL:** para **cada** tabela com `tenant_id` (a lista é lida do catálogo do banco, para que tabela nova entre sozinha na suíte), como `ibg_api` com `app.tenant_id = A`: `select` de linhas do tenant B retorna 0; `insert`/`update`/`delete` com `tenant_id = B` falha ou não afeta linha.
- **HTTP:** para **cada** rota de igreja (a lista é lida dos controllers, para que rota nova entre sozinha na suíte): sem associação na igreja do cabeçalho → `404`; rota com `:id`, usuário do tenant A pedindo ID do tenant B → `404` (nunca `403`, para não vazar existência) e nada é alterado.
- **Referência cruzada:** criar contribuição do tenant A apontando para membro do tenant B → `422 INVALID_REFERENCE`; o mesmo para despesa × categoria, conta × categoria, matrícula da EBD × classe e aluno.
- **Plataforma:** como `ibg_platform`, `select` em qualquer tabela de negócio (inclusive F23 e F24) → `permission denied`.

---

## 5. Perfis múltiplos e permissões

### 5.1 Regras

- **RN-5.1** Uma associação tem **um ou mais** perfis (`membership_roles`). Permissão efetiva = **união** dos perfis, depois dos ajustes da igreja (§5.3); não existe “negar”.
- **RN-5.2** Associação `ACTIVE` exige ≥ 1 perfil.
- **RN-5.3** Cada tenant mantém ≥ 1 TENANT_ADMIN ativo **[DB]** (`LAST_TENANT_ADMIN`; o gatilho usa trava consultiva por igreja para resistir a alterações simultâneas). A plataforma mantém ≥ 1 ADMIN global ativo **[DB]** (`LAST_PLATFORM_ADMIN`).
- **RN-5.7** **ADMIN (global) e TENANT_ADMIN são níveis distintos e não se herdam.** O ADMIN global **não é perfil de igreja**: não consta em `membership_roles` e não tem nenhuma permissão da matriz abaixo. Se a mesma pessoa precisa operar uma igreja, entra nela por convite como qualquer outra e passa a ter ali os perfis convidados (a plataforma não concede esse acesso).
- **RN-5.4** Ninguém altera a **própria situação** (`403 SELF_CHANGE_FORBIDDEN`). O TENANT_ADMIN **pode** alterar os próprios perfis, inclusive deixar de ser administrador, desde que haja outro TENANT_ADMIN ativo; senão `409 LAST_TENANT_ADMIN`.
- **RN-5.5** O JWT não carrega perfis. A API resolve perfis e ajustes da igreja **a cada requisição** (sem cache), então uma mudança vale já na próxima chamada.
- **RN-5.6** Toda mudança de perfil e de acesso dos perfis é auditada (antes/depois, autor, motivo quando exigido).

### 5.2 Matriz padrão da igreja

Perfis: A = TENANT_ADMIN, T = TREASURER, S = SECRETARY, F = FISCAL, P = PRESIDENT, SU = EBD_SUPERINTENDENT, PR = EBD_TEACHER, ER = RELIGIOUS_EDUCATION (Educação religiosa).

O código autoriza por **permissão** (`@RequirePermissions('expenses:write')`), nunca por perfil. A tabela é a única fonte e fica em `common/authorization/permissions.ts`; o front recebe as permissões efetivas de cada associação em `GET /v1/me` e só usa a cópia local da matriz (`core/tenant/tenant-access.ts`) quando a API não as envia. A matriz abaixo é o **padrão**: cada igreja pode ajustá-la (§5.3).

| Permissão                                                         |  A  |  T  |  S  |  F  |  P  | SU  | PR  | ER  |
| ----------------------------------------------------------------- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| `dashboard:read`                                                  |  ✔  |  ✔  |  ✔  |  ✔  |  ✔  |     |     |     |
| `fees:calculate`                                                  |  ✔  |  ✔  |     |     |     |     |     |     |
| `members:read-list`                                               |  ✔  |  ✔  |  ✔  |  ✔  |  ✔  |     |     |     |
| `members:read-detail`                                             |  ✔  |  ✔  |  ✔  |     |  ✔  |     |     |     |
| `members:manage`                                                  |  ✔  |  ✔  |  ✔  |     |     |     |     |     |
| `members:write`                                                   |  ✔  |     |  ✔  |     |     |     |     |     |
| `contributors-report:read`                                        |  ✔  |     |     |     |  ✔  |     |     |     |
| `users:manage`                                                    |  ✔  |     |     |     |     |     |     |     |
| `catalogs:read`                                                   |  ✔  |  ✔  | ✔¹  |  ✔  |  ✔  |     |     |     |
| `catalogs:write`                                                  |  ✔  |  ✔  |     |     |     |     |     |     |
| `contributions:read`                                              |  ✔  |  ✔  |     |  ✔  |  ✔  |     |     |     |
| `contributions:write`                                             |  ✔  |  ✔  |     |     |     |     |     |     |
| `contributions-report:generate`                                   |  ✔  |  ✔  |     |     |     |     |     |     |
| `expenses:read`                                                   |  ✔  |  ✔  |     |  ✔  |  ✔  |     |     |     |
| `expenses:write`                                                  |  ✔  |  ✔  |     |     |     |     |     |     |
| `expenses-report:generate`                                        |  ✔  |  ✔  |     |     |     |     |     |     |
| `month:read` (fechamento: consulta)                               |  ✔  |  ✔  |     |  ✔  |  ✔  |     |     |     |
| `month:set-opening-balance`                                       |  ✔  |  ✔  |     |     |     |     |     |     |
| `month:set-cash-on-hand` (conferência, depósitos e saques)        |  ✔  |  ✔  |     |     |     |     |     |     |
| `month:close`                                                     |  ✔  |  ✔  |     |     |     |     |     |     |
| `month:reopen`                                                    |  ✔  |  ✔  |     |     |  ✔  |     |     |     |
| `payables:read`                                                   |  ✔  |  ✔  |     |  ✔  |  ✔  |     |     |     |
| `payables:write` (cadastro, baixa, estorno, cancelar)             |  ✔  |  ✔  |     |     |     |     |     |     |
| `documents:read`                                                  |  ✔  |  ✔  |  ✔  |  ✔  |  ✔  |     |     |     |
| `documents:write`                                                 |  ✔  |     |  ✔  |     |     |     |     |     |
| `schedule:read` (escala do mês, F25)                              |  ✔  |  ✔  |  ✔  |  ✔  |  ✔  |     |     |  ✔  |
| `schedule:write`                                                  |  ✔  |     |     |     |  ✔  |     |     |  ✔  |
| `audit:read`                                                      |  ✔  |     |     |  ✔  |  ✔  |     |     |     |
| `tenant-settings:write` (inclui taxas e acesso dos perfis)        |  ✔  |     |     |     |     |     |     |     |
| `data:export`                                                     |  ✔  |     |     |     |     |     |     |     |
| `ebd:read`                                                        |  ✔  |     |  ✔  |     |  ✔  |  ✔  | ✔²  |     |
| `ebd:manage` (períodos, classes, alunos, matrículas, professores) |  ✔  |     |     |     |     |  ✔  |     |     |
| `ebd:attendance` (aulas e chamada)                                |  ✔  |     |     |     |     |  ✔  | ✔²  |     |
| `ebd:notes` (escrever anotações)                                  |  ✔  |     |     |     |     |  ✔  | ✔²  |     |
| `ebd:notes-read-all`                                              |  ✔  |     |     |     |  ✔  |  ✔  |     |     |
| `ebd:report`                                                      |  ✔  |     |  ✔  |     |  ✔  |  ✔  | ✔²  |     |
| `ebd:lookup-members`                                              |  ✔  |     |     |     |     |  ✔  |     |     |
| `ebd:settings` (limiar de faltas)                                 |  ✔  |     |     |     |     |  ✔  |     |     |
| `ebd:edit-member` (dados do membro que é aluno)                   |  ✔  |     |     |     |     |  ✔  |     |     |

¹ Secretário lê apenas tipos de membro (necessário ao cadastro de membros). `members:read-list` devolve `{id, name, memberType, status}`; o detalhe completo exige `members:read-detail`.
² O professor da EBD só enxerga as classes em que está atribuído; fora delas a API responde `404` (F24).

**Resumo dos perfis (padrão):**

- **Secretário:** membresia (cadastro completo), atas e documentos; consulta do painel, da EBD e da escala do mês. **Não lança nem consulta contribuições.**
- **Tesoureiro:** financeiro completo (contribuições, despesas, fechamento, contas a pagar, taxas, cadastros auxiliares); membros só nome e tipo (RN-6.7); consulta de atas.
- **Fiscal:** consulta de painel, lista de membros, financeiro, fechamento, contas, atas e auditoria.
- **Presidente:** consulta de painel, membros, contribuintes, financeiro, contas, atas, auditoria e EBD (com anotações); reabre mês; monta a escala do mês.
- **Educação religiosa** (07/12/2026): só a escala do mês (montar, gravar e baixar o PDF); a igreja pode liberar outros módulos em “Acesso dos perfis”.
- **Superintendente da EBD:** toda a EBD. **Professor da EBD:** aulas, chamada, anotações e relatórios das próprias classes.

Permissões de plataforma (`/v1/platform/*`) **não fazem parte da matriz** e nenhuma coluna dela as concede: usam `PlatformAdminGuard` (§F21). Por sua vez, o TENANT_ADMIN não tem nenhuma permissão em `/v1/platform/*`.

### 5.3 Acesso dos perfis por igreja

**Objetivo:** cada igreja decide o que cada perfil vê e altera, sem depender de nova versão do sistema.

- **RN-5.8** O TENANT_ADMIN ajusta, por **perfil** e **módulo**, um de três níveis: `NONE` (sem acesso), `READ` (só ver) e `WRITE` (ver e alterar). O TENANT_ADMIN **não é configurável** (acesso total sempre). Usuários e convites, configurações da igreja, acesso dos perfis e exportação de dados continuam exclusivos dele.
- **RN-5.9** Módulos e permissões (`common/authorization/role-access.ts`):

| Módulo                     | Só ver (`READ`)                                                                   | Ver e alterar (`WRITE`, acrescenta)                                                                  |
| -------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `dashboard` (Visão geral)  | `dashboard:read`                                                                  | — (só consulta)                                                                                      |
| `members`                  | `members:read-list`, `members:read-detail`                                        | `members:manage`, `members:write`                                                                    |
| `contributions`            | `contributions:read`, `contributions-report:generate`, `contributors-report:read` | `contributions:write`                                                                                |
| `expenses`                 | `expenses:read`, `expenses-report:generate`                                       | `expenses:write`                                                                                     |
| `closings`                 | `month:read`                                                                      | `month:set-opening-balance`, `month:set-cash-on-hand`, `month:close`, `month:reopen`                 |
| `payables`                 | `payables:read`                                                                   | `payables:write`                                                                                     |
| `fees`                     | `fees:calculate`                                                                  | — (só consulta)                                                                                      |
| `documents`                | `documents:read`                                                                  | `documents:write`                                                                                    |
| `schedule` (Escala do mês) | `schedule:read`                                                                   | `schedule:write`                                                                                     |
| `ebd`                      | `ebd:read`, `ebd:report` (+ `ebd:notes-read-all` se o padrão do perfil tiver)     | `ebd:manage`, `ebd:attendance`, `ebd:notes`, `ebd:lookup-members`, `ebd:edit-member`, `ebd:settings` |
| `audit`                    | `audit:read`                                                                      | — (só consulta)                                                                                      |

- **RN-5.10** **Sem ajuste vale exatamente o padrão** (§5.2), com as nuances dele (ex.: tesoureiro com `members:manage` sem `members:write`). `READ` mantém o recorte de consulta do padrão (o fiscal continua sem a ficha do membro); se o padrão não tinha consulta no módulo, libera o conjunto de consulta inteiro. `WRITE` libera o módulo inteiro. Quem ganha acesso a membros, financeiro ou fechamento recebe `catalogs:read`. Na EBD, o professor continua restrito às próprias classes mesmo com acesso ampliado; os demais perfis com `ebd:read` veem todas.
- **RN-5.11** Só os ajustes diferentes do padrão são gravados (`tenant_role_access (tenant_id, role, module, level, updated_by, updated_at)`, chave `(tenant_id, role, module)`) [DB: `WRITE` proibido em `dashboard`, `fees` e `audit`; RLS: leitura na igreja corrente ou nas igrejas em que o usuário tem associação, escrita só na corrente]. Salvar substitui o conjunto inteiro da igreja numa transação, com trava na linha de `tenant_settings`, e audita `TENANT_ROLE_ACCESS_UPDATED` com antes/depois.

**Back-end** (`tenant-settings:write`)
| Método | Rota | Descrição |
|---|---|---|
| GET | `/tenant/role-access` | `{ roles[], modules:[{key, hasWrite}], access:{role:{module:level}}, defaults:{role:{module:level}} }` |
| PUT | `/tenant/role-access` | `{ access:{ role?:{ module?: level } } }` (estrito; `WRITE` em módulo só de consulta → `400`) |

O `TenantGuard` lê os ajustes na mesma transação das configurações e calcula as permissões efetivas; `GET /me` devolve `permissions[]` de **cada** associação.

**Front-end** — `/tenant/:slug/access` (“Acesso dos perfis”, menu do administrador): matriz módulo × perfil com um seletor por célula; célula alterada em destaque com o padrão ao lado; “Restaurar padrão”, “Salvar alterações” e “Descartar alterações”; aviso de que quem estiver com a tela aberta pode precisar recarregar para ver o menu novo. Menu, guarda de rota, página inicial ao entrar na igreja e botões de cada tela seguem as permissões efetivas (não os perfis).

**Aceite**

- Dado Secretário com `contributions` em `READ`, então ele passa a consultar contribuições e continua sem `contributions:write`.
- Dado Tesoureiro com `members` em `NONE`, então `GET /members` → `403` e o menu esconde Membros.
- Dado `WRITE` em `dashboard`, então `400` (API) e recusa do banco (SQL).
- Dado professor com `ebd` em `WRITE`, então continua vendo só as próprias classes.
- Dado TENANT_ADMIN da igreja A, então não lê nem grava ajustes da igreja B (RLS).
- Dado “Restaurar padrão” e salvar, então a tabela fica sem linhas da igreja e vale a matriz §5.2.

---

## 6. Features — fundação, acesso e cadastros

Formato de cada feature: **Objetivo · Regras · Back-end (endpoints, dados, transação/auditoria) · Front-end (rotas, telas, estados) · Aceite**. Endpoints omitem o prefixo `/v1`. Todos exigem JWT e `X-Tenant-Id`, exceto os marcados _(público)_.

### F00 — Fundação técnica

**Objetivo:** esqueleto que as demais features reutilizam, com o isolamento entre tenants provado desde o primeiro dia.

**Back-end**

- Bootstrap Nest (`main.ts`, `worker.ts`), configuração validada (§2.5), `DatabaseModule` (`TenantDb`, `PlatformDb`, `MaintenanceDb`, `withTenantTx`, `withUserTx`), tipos Kysely gerados do banco (`kysely-codegen` a partir do banco **pós-corte**).
- Guards: `JwtAuthGuard` (JWKS), `TenantGuard`, `MfaGuard`, `PermissionsGuard`, `PlatformAdminGuard` (F21); `permissions.ts` com a matriz (§5.2).
- `ExceptionFilter` RFC 7807 + mapeador de erros do banco (§3.5); `IdempotencyInterceptor`; utilitário de paginação com `meta.totals`; `AuditService` (§F19).
- Script `pnpm openapi` gera `packages/api-client` (falha a CI se o cliente gerado divergir do commitado).
- `GET /health`, `GET /health/ready`.

**Front-end**

- Workspace Angular com `core/` (`SessionStore`, `TenantStore`, `PermissionsStore`, interceptors `auth`, `tenant`, `idempotency`, `error`), `shared/ui` (tabela paginada, diálogo, confirmação, `money-input`, `date-input`, `file-uploader`, estado vazio, skeleton), `layout/` (shell, menu lateral gerado por `{label, route, permission}`, cabeçalho com seletor de igreja), tema claro/escuro, locale `pt-BR`. **No celular (até 680 px)** a barra lateral vira um menu que abre por cima pelo botão de menu no topo (fecha com Esc, clique fora, botão fechar ou ao escolher um item), com todos os itens e a conta (Meu perfil, Segurança, tema, Sair); a barra superior mostra só o menu, o nome da igreja e as notificações. Não há barra inferior.
- `permissionGuard` único (avalia a rota **completa**, não o primeiro segmento) e diretiva `*hasPermission`.
- Tradução central de `code` de erro → mensagem (§9).

**Aceite**

- Dado dois tenants com um usuário cada, quando o usuário A chama qualquer rota com ID do tenant B, então recebe `404`.
- Dado um `POST` financeiro sem `Idempotency-Key`, então `400 IDEMPOTENCY_KEY_REQUIRED`.
- A CI executa `etl/tests/run.sh` (esquema + carga + regras no banco), a suíte de isolamento e gera o cliente OpenAPI.

---

### F01 — Abertura da igreja (pelo ADMIN global) e configurações da igreja

**Objetivo:** não existe autocadastro. Uma igreja nasce quando o **ADMIN global** a cria no console (F21) e entrega um **link de convite** ao futuro TENANT_ADMIN; depois disso a igreja se configura e pode exportar seus dados sozinha. Substitui o autocadastro quebrado da v1.

**Regras**

- **RN-1.1** `slug`: `^[a-z0-9][a-z0-9-]{1,40}$` [DB], único (sem diferenciar caixa), fora da lista reservada (`www, api, app, admin, platform, auth, static`).
- **RN-1.2** Tenant novo nasce `TRIAL` (30 dias, `trial_ends_at`) e é semeado por `v2_seed_tenant_defaults()`: tipos de membro, de contribuição (com flags), meios de recebimento e meios de pagamento, categorias de despesa, `tenant_settings` e `fee_rules` (ASBARE 2% e Plano Cooperativo 5%, `HALF_UP_2`). A criação ocorre **só** por `v2_platform_create_tenant` (F21); não há rota pública nem caminho no banco para outro papel criar igreja.
- **RN-1.3** A igreja nasce **sem usuários**; o único meio de ter o primeiro TENANT_ADMIN é o convite emitido na criação (link com validade padrão de 7 dias, uso único). Os demais usuários entram por convite do TENANT_ADMIN (F04).
- **RN-1.4** `timezone` deve ser um identificador IANA válido.
- **RN-1.5** Exportação gera **na hora** uma planilha XLSX com uma aba por entidade de negócio da igreja (dados e configurações, membros opcionais com `includeMembers`), baixada na própria chamada; sem job, sem link por e-mail. Só a igreja da requisição entra na planilha. Auditada (`TENANT_EXPORT_REQUESTED`). Continua disponível com a igreja `SUSPENDED` ou `CANCELLED` (§4.2).
- **RN-1.6** Cancelamento **pela igreja** foi retirado do escopo do TENANT_ADMIN: o `status` da igreja só muda pelo ADMIN global (F21), que pode cancelá-la a pedido (motivo obrigatório, irreversível, dados retidos 90 dias — D-05 — e depois anonimizados por job). O TENANT_ADMIN **solicita** o cancelamento por `POST /tenant/cancel-request` (motivo de 5 a 500 caracteres), que **apenas registra o pedido no cadastro da igreja** (`tenants.cancel_requested_at`, `cancel_request_reason`, `cancel_requested_by`) e não envia mensagem a ninguém. Só existe um pedido por vez (`409 CANCEL_ALREADY_REQUESTED`); o TENANT_ADMIN pode retirá-lo enquanto a plataforma não o processar (`DELETE /tenant/cancel-request`; sem pedido → `409 CANCEL_NOT_REQUESTED`). O pedido aparece na grade e no detalhe de igrejas do console (F21). **A rotina de cancelamento** (mudar o status a partir do pedido e tratar os dados) **será implementada depois**; por ora o pedido é só exibido à plataforma.
- **RN-1.7** O TENANT_ADMIN edita **apenas** `name`, `document`, `timezone` e o cabeçalho dos documentos (RN-1.8) da igreja e as configurações em `tenant_settings`; `slug`, `status` e `trial_ends_at` são da plataforma [DB: `GRANT UPDATE (name, document, timezone)` e `GRANT UPDATE` das colunas do cabeçalho].
- **RN-1.8** **Cabeçalho dos documentos.** Dados opcionais da igreja em `tenants`, editados em Configurações › Igreja › Dados da igreja (`PUT /tenant`; campo omitido fica como está, texto vazio limpa):
  - **Endereço em partes**, como no cadastro de membros: `zipCode` (CEP, 8 dígitos), `street` (até 200), `number` (até 30), `complement` (até 120), `neighborhood` (até 120), `city` (até 120) e `state` (sigla de UF válida), em `address_zip_code` … `address_state`. Na tela, o CEP completo consulta o ViaCEP e preenche logradouro, bairro, cidade e UF (CEP não encontrado ou falha na consulta: aviso, e os campos seguem editáveis).
  - **Pastor** (`pastorName`, até 120), **telefone** (`phone`, DDD + 8 ou 9 dígitos) e **e-mail** (`email`, válido, até 254).
  - **CEP, telefone e CNPJ são gravados só com números** (a API retira a máscara; formato inválido → `400`) e **exibidos com máscara**: CEP `00000-000`, telefone `(00) 0000-0000` ou `(00) 0 0000-0000`, CNPJ `00.000.000/0000-00`.
  - **Nos três relatórios em PDF** (contribuições, despesas do mês e contribuintes), centralizados abaixo do logo: nome da igreja; com um respiro, `CNPJ: 00.000.000/0000-00` (antes era “Documento:”); uma linha de endereço “Logradouro, número (S/N quando vazio), complemento, bairro, Cidade–UF, CEP: 00000-000”; e outra com **PASTOR:** nome **TEL:** telefone **EMAIL:** e-mail (link `mailto:`). O que estiver vazio não é impresso. O título do documento (ex.: “Relatório mensal de despesas”) vem logo abaixo, com 12 pt de margem acima e abaixo.
  - A aba “Resumo” da exportação (RN-1.5) traz CNPJ, Endereço (mesma linha do PDF), Pastor, Telefone e E-mail com máscara. No console da plataforma (F21) o campo também se chama CNPJ, com máscara.

**Back-end**
| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/public/tenants/by-slug/:slug` _(público)_ | — | `{ id, name, slug }` apenas (o front resolve a igreja pelo subdomínio) |
| GET / PUT | `/tenant` | `tenant-settings:write` (PUT) | `{ name, document, timezone, zipCode, street, number, complement, neighborhood, city, state, pastorName, phone, email }` (RN-1.8) |
| GET / PUT | `/tenant/settings` | `tenant-settings:write` | `{ weekStartsOn, allowFutureDates, payableWindowDays (0–60), payableAlertDays, attachmentMaxMb (≤25), attachmentMaxFiles (≤20), cascadeReopen, requirePaymentReceipt }` |
| GET / PUT | `/tenant/logo?theme=LIGHT|DARK` | leitura: qualquer associação; PUT: `tenant-settings:write` | Logo por tema (PNG/JPEG/WebP até 2 MB); sem a escura, usa a clara |
| GET | `/tenant/export?includeMembers` | `data:export` | Planilha XLSX gerada na hora (RN-1.5) |
| POST | `/tenant/cancel-request` | `tenant-settings:write` | `{ reason }` → registra o pedido (auditado); **não** altera o status nem envia mensagem |
| DELETE | `/tenant/cancel-request` | `tenant-settings:write` | Retira o pedido (auditado) |
| GET / PUT | `/tenant/role-access` | `tenant-settings:write` | Acesso dos perfis (§5.3) |

- Removidos em relação à v2.0: `POST /public/signup` e a tela `/signup`. Ficam proibidos no Supabase Auth: cadastro público (`enable_signup = false`) e login por _magic link_ de e-mail desconhecido.
- A criação da igreja e a emissão do primeiro convite acontecem numa única transação no banco (F21, `v2_platform_create_tenant`): `tenants` → `v2_seed_tenant_defaults` → `invitations (created_by_platform, roles = {TENANT_ADMIN})` → `platform_audit_log` e `audit_log` da igreja.
- Auditoria: `TENANT_UPDATED`, `TENANT_SETTINGS_UPDATED`, `TENANT_LOGO_UPDATED`, `TENANT_EXPORT_REQUESTED`, `TENANT_CANCEL_REQUESTED`, `TENANT_CANCEL_REQUEST_WITHDRAWN`, `TENANT_ROLE_ACCESS_UPDATED` (na igreja); `PLATFORM_TENANT_CREATED` (F21).

**Front-end**

- `/onboarding`: checklist persistente para o TENANT_ADMIN recém-chegado (importar membros, revisar catálogos, definir saldo de abertura, convidar usuários), cada item com link e marcação automática.
- Configurações da igreja (dados, preferências, logos; o quadro “Proteção dos acessos” explica a regra do MFA e leva ao acesso dos perfis); botão de exportação que baixa a planilha; bloco de cancelamento: sem pedido, “Registrar pedido” com motivo; com pedido, mostra data, quem pediu e motivo e oferece “Retirar pedido” (sem link de WhatsApp ou mensagem). Sem campos de `slug`/`status`.
- `/access` — Acesso dos perfis (§5.3).
- Subdomínio `{slug}.app…` resolve o tenant (`by-slug`); sem subdomínio, vai ao seletor de igreja (F02). Quem chega sem convite e sem conta vê apenas a tela de login (“acesso somente por convite”).

**Aceite**

- Dado `slug` já usado na criação pelo ADMIN global, então `409 SLUG_TAKEN` e nada é criado.
- Dado tenant criado, então existem 1 tenant `TRIAL`, catálogos semeados, **0 associações** e 1 convite pendente de `TENANT_ADMIN`; `by-slug` devolve só `id`, `name`, `slug`.
- Dado TENANT_ADMIN, quando tenta alterar `status`/`slug` (por API ou SQL como `ibg_api`), então é negado.
- Dado tenant `SUSPENDED`, então escritas retornam `423` e a exportação continua funcionando.
- Dado pedido de cancelamento registrado, então `GET /tenant` devolve `cancelRequest`, o status da igreja não muda, nenhuma mensagem é enviada e o console da plataforma mostra o pedido; um segundo pedido → `409 CANCEL_ALREADY_REQUESTED`.
- Dado exportação, então a planilha só contém dados da igreja da requisição.

---

### F02 — Autenticação e sessão

**Objetivo:** login seguro, **aceite de convite por link**, recuperação e MFA, com permissões resolvidas no servidor. Não há cadastro público: sem convite não se cria conta.

**Regras**

- **RN-2.1** Identidade = `auth.users` (e-mail de **login**). Diferença da v1: o login não usa mais `members.email`; os dois e-mails são independentes.
- **RN-2.2** Senha ≥ 8 caracteres com letra e número (configurado no Supabase Auth); recuperação por e-mail com resposta genérica; limite de tentativas no Auth + `Throttler` da API.
- **RN-2.3** MFA TOTP para **os perfis que fazem escrita** (D-07): a API exige `aal2` quando as permissões em vigor da associação na igreja (padrão dos perfis com os ajustes de “Acesso dos perfis”) incluem alguma de escrita: o `write` de qualquer módulo (`role-access.ts`), `catalogs:write`, `users:manage`, `tenant-settings:write` ou `data:export`; senão `403 MFA_REQUIRED`. Pelo padrão exigem MFA: TENANT_ADMIN, TREASURER, SECRETARY, PRESIDENT (reabre mês e monta a escala), RELIGIOUS_EDUCATION (escala), EBD_SUPERINTENDENT e EBD_TEACHER (chamada e anotações); o FISCAL, só de consulta, entra sem MFA. Liberar “ver e alterar” para um perfil passa a exigir MFA dele, e tirar toda a escrita dispensa. `GET /me` informa por igreja `mfa: { required, satisfied }`. **Front:** o login só leva a `/two-factor` quem vai ao console da plataforma ou já tem autenticador ativo (confirma o código); quem não tem autenticador escolhe a igreja e, se ela exigir, o `tenantAdminGuard` leva ao cadastro do MFA e depois volta à tela pedida. A lista fixa `require_mfa_roles` deixou de valer (a coluna continua no banco, sem uso) e saiu das configurações da igreja.
- **RN-2.9** **Tela de configuração do MFA** (`/two-factor`, primeiro acesso): traz um **passo a passo com o Google Authenticator** (instalar, tocar em + e “Ler código QR”, ler o QR de configuração ou digitar a chave, informar o código de 6 dígitos) e o **QR e o link das lojas** — App Store (`https://apps.apple.com/app/google-authenticator/id388497605`) e Google Play (`https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2`). Os QR das lojas são imagens fixas em `frontend/public/mfa/` (a tela não chama serviço externo para gerar QR) e a tela avisa que eles só servem para baixar o aplicativo; outros autenticadores TOTP também funcionam. Depois vêm o QR de configuração, a chave para digitar e o campo do código. O campo do código do autenticador tem o mesmo visual e comportamento em todas as telas que o pedem (verificação do login, redefinir senha, Minha conta › Segurança): centralizado, dígitos espaçados, `123 456`, teclado numérico e só até 6 dígitos (diretiva `appOtpCode`).
- **RN-2.4** Usuário com várias associações escolhe a igreja; a última escolha é lembrada. Uma só associação ativa entra direto.
- **RN-2.5** Associação `SUSPENDED/REMOVED/INVITED` → `403 MEMBERSHIP_INACTIVE`.
- **RN-2.6** Sessão: _access token_ de 1 h, _refresh_ rotativo.
- **RN-2.7** **Aceite de convite** (único caminho de entrada): o link `https://{slug}.app…/accept-invite?token=…` leva à tela de aceite, que consulta o convite (`PENDING`, `ACCEPTED`, `REVOKED` ou `EXPIRED`) e mostra igreja, e-mail e perfis. (a) E-mail **sem conta**: a pessoa define nome e senha e a API cria o usuário no Auth (API admin, e-mail já confirmado por ter recebido o link) e aceita. (b) E-mail **com conta**: precisa entrar (login) e confirmar; o e-mail do usuário deve ser **igual** ao do convite (`INVITATION_EMAIL_MISMATCH`). Falha após criar o usuário → o usuário recém-criado é removido (compensação). O token só vale uma vez e nunca é gravado em claro (só o hash).
- **RN-2.8** ADMIN global: o console exige `aal2`; no primeiro acesso o MFA TOTP é cadastrado antes de qualquer tela.

**Back-end**
| Método | Rota | Descrição |
|---|---|---|
| GET | `/me` | Sem `X-Tenant-Id`: `{ user:{id,email,displayName}, memberships:[{tenantId, slug, name, status, roles[], mfa:{required, satisfied}}] }`. Com `X-Tenant-Id`: acrescenta `permissions[]` efetivas, `tenant:{status, timezone, settings}` e `mfa:{required, satisfied}` da associação selecionada |
| GET | `/public/invitations/:token` _(público, limite de taxa)_ | Prévia: `{ tenant:{name, slug}, email, name?, roles[], status, expiresAt, accountExists }`; token desconhecido → `404` (não revela se existiu) |
| POST | `/public/invitations/:token/accept` _(público, limite de taxa)_ | Sem conta: `{ displayName, password }` → cria o usuário no Auth e aceita. Com conta: exige JWT do mesmo e-mail e corpo `{}`. Cria a associação `ACTIVE` + perfis do convite (`v2_accept_invitation`), marca `accepted_at`/`accepted_user_id`. `201 { tenantId, membershipId }` |

Login, logout, refresh, esqueci/redefinir senha e MFA são chamadas diretas do front ao Supabase Auth (D-17); a API só valida o JWT.

**Front-end** — rotas: `/login`, `/forgot-password`, `/reset-password`, `/accept-invite`, `/two-factor` (configuração do MFA com tutorial e QR das lojas, RN-2.9, ou verificação do código quando o autenticador já existe), `/select-church`. Guards: `authenticatedGuard` → `enrolledMfaGuard` (quem já ativou o autenticador confirma o código) → `tenantAdminGuard` (resolve `/me` e as permissões; perfil com escrita sem `aal2` vai a `/two-factor` com `returnUrl` da tela pedida, RN-2.3). O console da plataforma usa `mfaGuard` (sempre `aal2`). Interceptor renova a sessão em `401` uma única vez; em `403 MFA_REQUIRED` redireciona ao fluxo de MFA. Estados: carregando, credenciais inválidas (mensagem genérica), conta sem igreja (“acesso somente por convite: peça ao administrador da sua igreja”).

**Aceite**

- Dado TENANT_ADMIN (ou qualquer perfil com escrita) sem MFA verificado, quando chama qualquer rota de negócio, então `403 MFA_REQUIRED`.
- Dado FISCAL sem ajustes de acesso, com sessão `aal1`, quando consulta, então passa; se a igreja liberar “ver e alterar” a ele, passa a receber `403 MFA_REQUIRED`.
- Dado token já usado, revogado ou vencido, então a prévia informa o estado e o aceite devolve `410 INVITATION_EXPIRED`; dado e-mail de outra conta, `403 INVITATION_EMAIL_MISMATCH`.
- Dado visitante sem convite, quando tenta criar conta pelo Supabase Auth diretamente, então é recusado (`enable_signup = false`).
- Dado usuário com TENANT_ADMIN + TREASURER, então `/me` lista os dois perfis e a união das permissões.
- Dado perfil alterado há menos de 30 s no mesmo servidor, então a próxima requisição já usa o novo conjunto (cache invalidado).

---

### F03 — Perfil do usuário (autoatendimento)

**Regras**

- **RN-3.1** O usuário edita o próprio `displayName` e, no cadastro de membro vinculado, apenas campos de contato e endereço (telefone, e-mail de contato, CEP, logradouro, número, complemento, bairro, cidade, UF). Tipo de membro, status e datas da igreja continuam exclusivos de `members:write` (corrige a limitação da v1 em que o perfil abria uma edição que a API negava).
- **RN-3.2** Troca de e-mail de login passa pela confirmação do Supabase Auth; troca de senha exige senha atual.

- **RN-3.3** **Foto do perfil:** imagem até 5 MB, normalizada pela API para 256×256 WebP sem metadados; substitui a anterior; pode ser removida.

**Back-end** (só autenticado, sem permissão específica): `GET/PUT /profile` `{ displayName, contact? }` (contato do membro vinculado; sem membro vinculado → `422 MEMBER_NOT_LINKED`); `GET/PUT/DELETE /profile/avatar`. Auditoria `PROFILE_UPDATED`, `PROFILE_AVATAR_UPDATED`, `PROFILE_AVATAR_REMOVED`.
**Front-end:** `/profile` com Dados pessoais (com foto), Segurança (senha, MFA), Minhas igrejas.
**Aceite:** secretário edita o próprio telefone; tentativa de alterar `memberTypeId` pelo `/profile` retorna `400` (campo não aceito); foto que não é imagem → `400`.

---

### F04 — Usuários, convites e perfis múltiplos

**Objetivo:** o TENANT_ADMIN controla quem acessa **a própria igreja** e com quais perfis, sempre por convite com link.

**Regras**

- **RN-4.1** Convite: e-mail + ≥ 1 perfil + membro opcional; **gera um link de uso único** (token com hash no banco), válido por 7 dias; no máximo 1 convite pendente por e-mail e tenant. O link é exibido **uma única vez** para quem emitiu, que o copia e entrega. Perdeu o link: reenviar gera token novo e invalida o anterior. _TO DO (F20): enviar o link também por e-mail._
- **RN-4.2** Aceitar o convite cria a associação; perfis do convite viram `membership_roles`.
- **RN-4.3** Alterar perfis substitui o conjunto (a API calcula a diferença, grava e audita antes/depois). Aplicam-se RN-5.2 a RN-5.4: o TENANT_ADMIN pode mudar os próprios perfis se houver outro TENANT_ADMIN ativo, mas nunca a própria situação.
- **RN-4.4** Conceder um perfil com escrita a quem não tem MFA ativo é permitido; o usuário será levado a configurar MFA no próximo acesso (RN-2.3).
- **RN-4.5** Remover (`REMOVED`) ou suspender não apaga histórico; a auditoria mantém o autor.
- **RN-4.6** Um membro só pode estar vinculado a uma associação ativa.

- **RN-4.7** O TENANT_ADMIN só convida para a **própria** igreja; convites `created_by_platform` (emitidos pelo ADMIN global, sempre com perfil único TENANT_ADMIN) aparecem na lista mas **não podem ser criados nem alterados** por ele [DB: policy com `not created_by_platform`], apenas visualizados e, se preciso, revogados pelo ADMIN global.

**Back-end** (`users:manage`)
| Método | Rota | Descrição |
|---|---|---|
| GET | `/team` | Associações e convites da igreja: `{ membershipId, userId, email, displayName, member?, status, roles[] }` e convites pendentes/expirados |
| POST | `/team/invitations` | `{ email, name?, roles[≥1], memberId? }` → `201 { id, link, expiresAt }` (`link` só nesta resposta); grava `invitations` (token com hash) |
| POST | `/team/invitations/:id/resend` · `/team/invitations/:id/revoke` | Reenviar (novo token e novo `link`) / revogar (`revoked_at`) |
| PUT | `/team/users/:membershipId/roles` | `{ roles[], reason? }` |
| PUT | `/team/users/:membershipId/status` | `{ status: ACTIVE|SUSPENDED|REMOVED, reason }` |
| PUT | `/team/users/:membershipId/member` | `{ memberId|null }` |

Auditoria: `invitation.created`, `invitation.resent`, `invitation.revoked`, `membership.roles_changed`, `membership.status_changed` (a tela de auditoria traduz os nomes). Erros: `LAST_TENANT_ADMIN`, `SELF_CHANGE_FORBIDDEN`, `INVITATION_EXPIRED`, `INVITATION_EMAIL_MISMATCH`, `INVITATION_PENDING`, `ALREADY_HAS_ACCESS`, `MEMBER_ALREADY_LINKED`, `PLATFORM_INVITATION_READONLY`.

**Front-end** — `/team` (“Usuários e convites”): tabela com _chips_ de perfis, abas Ativos / Convites; diálogo **Convidar** (e-mail, grupo de caixas de seleção de perfis com descrição, busca de membro) que termina na tela “**Link do convite**” (botão copiar, aviso de que não será mostrado de novo, validade); diálogo **Editar perfis** (caixas de seleção + pré-visualização das permissões resultantes); ações suspender/remover com motivo; desabilita a mudança da própria situação. Estado vazio com chamada para convidar.

**Aceite**

- Dado usuário com TREASURER, quando o TENANT_ADMIN adiciona TENANT_ADMIN, então ele passa a ter `users:manage` e continua com `expenses:write`.
- Dado único TENANT_ADMIN ativo, quando se tenta removê-lo ou retirar o perfil, então `409 LAST_TENANT_ADMIN`.
- Dado TENANT_ADMIN editando os próprios perfis com outro TENANT_ADMIN ativo, então `200` (pode até deixar de ser administrador); sendo o único, `409 LAST_TENANT_ADMIN`; alterando a própria situação, `403 SELF_CHANGE_FORBIDDEN`.
- Dado TENANT_ADMIN da igreja A, quando tenta emitir convite para a igreja B ou um convite `created_by_platform`, então é negado (`404`/RLS).

---

### F05 — Catálogos (parâmetros)

**Objetivo:** cinco cadastros por igreja (tipos de membro, tipos de contribuição, meios de recebimento, meios de pagamento e categorias de despesa), com atributos tipados que substituem as regras por texto da v1.

**Regras**

- **RN-5.1c** Tipo de contribuição tem `category` (`TITHE, OFFERING, CONSTRUCTION_OFFERING, MISSIONS, INCOME, OTHER`), `requiresMember`, `countsForFees`, `countsAsContributor`. Meio de pagamento tem `kind` (`CASH, PIX, CARD, TRANSFER, CHECK, OTHER`). **Nenhuma regra depende do texto da descrição.**
- **RN-5.2c** Descrição única por tenant (nos meios, por cadastro: recebimento ou pagamento) ignorando caixa, acento e espaços nas pontas [DB] → `409 DUPLICATE_DESCRIPTION` (a v1 devolvia o registro existente em silêncio).
- **RN-5.3c** Item referenciado por lançamento **não é excluído**: só inativado (`active = false`); some dos formulários e permanece no histórico. Exclusão física apenas de item nunca usado (`409 IN_USE` caso contrário).
- **RN-5.4c** Alterar `category`/flags/`kind` de item já usado exige `confirm=true` e é auditado; lançamentos já feitos mantêm `category_snapshot`/`kind_snapshot` [DB].
- **RN-5.5c** Tipos de membro e categorias de despesa: somente `description` e `active`.
- **RN-5.6c** **Meios de recebimento x meios de pagamento.** Os meios ficam em `payment_methods` com `flow`: `INCOME` (meio de recebimento, só para **contribuições**) ou `EXPENSE` (meio de pagamento, só para **despesas** e **baixas de contas a pagar**). São cadastros separados na tela (`receipt-methods` e `payment-methods`), com contagem de uso do próprio lado; um cadastro não altera nem exclui item do outro (`404`). A mesma descrição pode existir nos dois (índice único por igreja + `flow` + descrição normalizada). Lançamento com meio do lado errado → `422 INVALID_REFERENCE` na API e recusa no banco (triggers de snapshot). O `flow` não muda depois de criado. Migration `20261207100000_payment_method_flow`: meio usado só em contribuições vira recebimento; só em despesas vira pagamento; usado nos dois (ou sem uso) fica como recebimento e ganha uma cópia de pagamento, e as despesas passam para a cópia **sem** mudar `kind_snapshot` nem `version`. Igreja nova nasce com Dinheiro, Pix, Cartão e Transferência nos dois cadastros.

**Back-end** — `GET/POST /settings/catalogs/:catalog` e `PUT/DELETE /settings/catalogs/:catalog/:id`, com `:catalog` ∈ `member-types`, `contribution-types`, `receipt-methods` (meios de recebimento), `payment-methods` (meios de pagamento), `expense-categories` (ativar/inativar é parte do `PUT`). Listas curtas para formulários: `GET /catalogs/contribution-types`, `/catalogs/receipt-methods` (contribuições), `/catalogs/payment-methods` (despesas e baixas), `GET /catalogs/member-types`. Leitura: `catalogs:read`; escrita: `catalogs:write`. Auditoria `CATALOG_CREATED/UPDATED/DEACTIVATED/DELETED` (com `entity` = nome do catálogo).

**Front-end** — `/settings/catalogs` com abas. Tabela com coluna Ativo (alternador) e contagem de uso; diálogo de edição; no tipo de contribuição, campos de categoria e três opções com texto de ajuda (“Dízimo: entra na base das taxas e no relatório de contribuintes”); confirmação ao alterar item em uso; inativos ocultos por padrão (filtro “mostrar inativos”).

**Aceite**

- Renomear “Dízimo” para “Dízimos e Primícias” **não** muda cálculo de taxas, contribuintes nem obrigatoriedade de membro.
- Excluir tipo com lançamentos → `409 IN_USE` com sugestão de inativar.
- Criar “dizimo ” (com espaço e sem acento) quando “Dízimo” existe → `409 DUPLICATE_DESCRIPTION`.

---

### F06 — Membros

**Regras**

- **RN-6.1** Obrigatórios: `name`, `memberTypeId` (do mesmo tenant [DB]). `email` opcional e válido.
- **RN-6.2** **Duplicidade:** na criação, se existir membro ativo com mesmo nome normalizado (`app_norm`) **e** (mesma data de nascimento, ou e-mail igual, ou telefone igual só com dígitos), responde `409 POSSIBLE_DUPLICATE` com até 5 candidatos; `force=true` cria mesmo assim. Substitui o retorno silencioso por nome exato da v1.
- **RN-6.3** Exclusão é **lógica** (`deleted_at`). Não exclui membro vinculado a associação `ACTIVE` (`409 MEMBER_HAS_ACCESS`). Contribuições antigas continuam exibindo o nome.
- **RN-6.4** `status`: `ACTIVE, INACTIVE, TRANSFERRED, DECEASED`; só `ACTIVE` aparece em seletores de novos lançamentos.
- **RN-6.5** Dados sensíveis (nascimento, batismo, endereço) só com `members:read-detail`; `consent_at` registra o consentimento (LGPD).
- **RN-6.7** Tesoureiro pode cadastrar somente nome e tipo, e editar esses campos ou excluir logicamente apenas membros criados por ele. Secretaria e administrador podem gerenciar todos os membros e campos. Registros anteriores sem criador ficam restritos à secretaria e ao administrador; perfis múltiplos recebem a união das permissões.

**Back-end**
| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/members` | `members:read-list` | `q` (busca parcial por trigrama em `app_norm(name)`), `memberTypeId`, `status`, `page`, `sort=name|type|createdAt` |
| GET | `/members/lookup?q=` · `/members/all` | `members:read-list` | Autocomplete leve (≤ 20) e lista completa para seletores: `{id, name, memberType}` |
| GET | `/members/:id` | `members:read-detail` | Todos os campos |
| POST | `/members` | `members:manage` | Campos: `name, memberTypeId, status?, phone, email, gender, birthDate, entryDate, baptismDate, zipCode, street, number, complement, neighborhood, city, state, consent?`; restrições da RN-6.7 |
| PUT / DELETE | `/members/:id` | `members:manage` | Edição parcial ou exclusão lógica, sujeitas à RN-6.7 |

Observação de dados: a API usa `gender`; o campo `genre` da v1 é copiado para `gender` na carga. Auditoria `MEMBER_CREATED/UPDATED/DELETED`. **Não há importação de membros por arquivo** (retirada do escopo em 04/12/2026).

**Front-end** — `/members`: busca com _debounce_ de 300 ms, filtros, paginação no servidor; `/members/new` e `/members/:id/edit` em **página** (seções Dados, Endereço, Igreja); CEP com preenchimento via ViaCEP tolerante a falha (campos continuam editáveis); máscaras de telefone/CEP; diálogo de possível duplicidade (“usar existente” / “criar mesmo assim”). Componente de **criação rápida** reutilizado no formulário de contribuição.

**Aceite**

- Fiscal vê a lista (nome e tipo) mas recebe `403` em `GET /members/:id`; Secretário e Presidente acessam o detalhe (matriz §5.2).
- Dado “João Silva” já cadastrado com mesma data de nascimento, quando se cria outro igual, então `409 POSSIBLE_DUPLICATE`; com `force=true` cria.
- Membro com contribuições é excluído → some das listas; contribuições continuam mostrando o nome.

---

### F07 — Contribuintes (relatórios)

**Regras**

- **RN-7.1** Contribuinte = membro **não excluído** com ≥ 1 contribuição **ativa** no período cujo tipo tenha `counts_as_contributor = true` (D-18). Contribuições sem membro são ignoradas. Cada membro aparece uma vez por período; cada mês, uma vez.
- **RN-7.2** **Só a visão anual:** matriz membro × 12 meses do ano escolhido. A consulta de um mês é a coluna dele na matriz (não há lista mensal separada).

**Back-end** (`contributors-report:read`)
| Método | Rota | Descrição |
|---|---|---|
| GET | `/members/contributors/year?year&q&page&sort` | `{ id, name, memberType, months: boolean[12] }` |
| GET | `/members/contributors/year/report?year&q` | PDF (síncrono até 2 000 membros; acima, job) |

**Front-end** — aba “Contribuintes” em Membros: seletor de ano, busca, ordenação, tabela anual com 12 colunas (marcação ✔), botão PDF, estados vazios (“Nenhum contribuinte no período”).

**Aceite:** dízimo repetido no mesmo mês conta 1 mês; oferta sem membro não gera contribuinte; membro excluído não aparece; PDF anual traz os mesmos membros e meses da tela.

---

### F08 — Contribuições

**Objetivo:** registrar e consultar entradas financeiras.

**Regras**

- **RN-8.1** Campos: `contributionTypeId`, `paymentMethodId`, `amount` (> 0, 2 casas), `occurredOn` (data), `memberId?`, `observation?`, `attachmentIds[]`.
- **RN-8.2** **Membro obrigatório** se `contribution_types.requires_member = true`; revalidado em **criação e edição** [DB `MEMBER_REQUIRED`] (corrige a v1). Se informado, o membro deve existir, estar ativo e ser do mesmo tenant.
- **RN-8.3** **Edição pode trocar o membro**, com auditoria antes/depois; trocar o tipo revalida a regra anterior.
- **RN-8.4** `occurredOn` ≤ hoje no fuso do tenant, salvo `allow_future_dates` (D-02).
- **RN-8.5** Mês fechado bloqueia criar, editar e cancelar lançamento com data naquele mês (`409 MONTH_CLOSED`) [DB] — vale a data antiga **e** a nova numa edição.
- **RN-8.6** Tipo e meio devem estar `active`.
- **RN-8.7** **Cancelar** (não excluir): `status = VOIDED`, `void_reason` ≥ 5 caracteres, preserva registro e anexos; sai de totais e relatórios. `DELETE` físico é proibido [DB `DELETE_FORBIDDEN`].
- **RN-8.8** Snapshots `category_snapshot`/`kind_snapshot` são preenchidos pelo banco no lançamento e alterados só quando o tipo/meio do lançamento muda.
- **RN-8.9** Idempotência e `version` (§2.4).
- **RN-8.10** Edição só em lançamento `ACTIVE`.
- **RN-8.11** **Possível duplicidade:** na criação com membro, se já existe contribuição **ativa** com o mesmo membro, tipo, data e valor, a API responde `409 POSSIBLE_DUPLICATE` com as contribuições parecidas e nada é gravado (a chave de idempotência fica livre). O usuário revisa os dados ou confirma, e o front reenvia com `?force=true`. Sem membro não há checagem (ofertas iguais no mesmo dia são comuns).

**Back-end**
| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/contributions` | `contributions:read` | Filtros `memberId, typeId, methodId, from, to, status=ACTIVE|VOIDED|ALL`, `page`, `sort=date|amount|member`. Sem `from` e `to`, filtra o mês vigente no fuso do tenant; com qualquer uma das datas, usa apenas os limites informados (inclusivos). Item: `{ id, occurredOn, amount, member?:{id,name}, type:{id,description,category}, method:{id,description,kind}, observation, status, attachmentsCount, version }`. `meta.totals = { amount, count }` calculado sobre **todo o filtro**, apenas `ACTIVE` |
| GET | `/contributions/:id` | `contributions:read` | Com anexos |
| POST | `/contributions?force=` | `contributions:write` | `Idempotency-Key` obrigatório → `201`; `409 POSSIBLE_DUPLICATE` (RN-8.11) se `force` não for `true` |
| PUT | `/contributions/:id` | `contributions:write` | Corpo + `version` |
| DELETE | `/contributions/:id` | `contributions:write` | Cancelamento lógico: `{ voidReason (5 a 2000 caracteres, obrigatório), version }` |

Transação do `POST`: validar → pré-checar mês fechado (mensagem amigável) → inserir → confirmar anexos (`PENDING → CONFIRMED`) → auditar `CONTRIBUTION_CREATED`. Demais: `CONTRIBUTION_UPDATED`, `CONTRIBUTION_VOIDED`.

**Front-end** — `/contributions`: barra de filtros (membro com busca assíncrona, tipo, meio, período com atalhos Semana atual/anterior e Mês), tabela paginada no servidor, **faixa de totais do filtro** (soma e quantidade), linhas canceladas em cinza quando `status=ALL`; ações por permissão (`*hasPermission`). **Formulário** (diálogo): o campo Membro é **obrigatório ou opcional conforme `requiresMember` do tipo escolhido**, vindo da API (sem lista de textos no front); data com máximo = hoje; `money-input` em reais; `file-uploader`; criação rápida de membro. Chave de idempotência gerada uma vez por abertura do formulário e reutilizada em reenvios. `MONTH_CLOSED` mostra mensagem com atalho para “Reabrir mês” se o usuário tiver `month:reopen`. Diálogo de cancelamento exige motivo (“Motivo do cancelamento”, mínimo 5 caracteres). `POSSIBLE_DUPLICATE` mostra o aviso “Possível lançamento em duplicidade” com as contribuições parecidas e as ações “Revisar dados” e “Registrar mesmo assim”. Quem só tem `contributions:read` vê a lista sem os botões de lançar, editar e cancelar.

**Aceite**

- Dado tipo com `requiresMember = true`, quando se envia sem membro, então `422 MEMBER_REQUIRED`; após editar um lançamento sem membro mudando para tipo que exige membro, idem.
- Dado mês fechado, quando se cria lançamento nele ou se muda a data de outro **para** ele, então `409 MONTH_CLOSED`.
- Dado 45 lançamentos no filtro com página de 20, então `meta.totals.count = 45` e a soma cobre os 45.
- Dado duplo clique em “Salvar”, então existe 1 lançamento.
- Dado cancelar sem motivo ou com menos de 5 caracteres, então `400 VALIDATION_ERROR`.
- Dado dízimo ativo de R$ 100,00 para Maria em 08/11, quando se registra outro igual, então `409 POSSIBLE_DUPLICATE` com o existente; com `force=true`, cria; com outro valor, data, tipo ou membro, cria sem aviso.

---

### F09 — Relatório de contribuições (PDF)

**Regras**

- **RN-9.1** Intervalo livre (`from`, `to`, inclusivos, em data de negócio), máx. 366 dias; `from ≤ to`.
- **RN-9.2** Conteúdo: cabeçalho (logo, nome e CNPJ da igreja, endereço e contatos — RN-1.8 —, período, emissor, gerado em no fuso do tenant); tabela (data, membro, tipo, meio, valor); **total geral**; totais **por `kind`** do meio (`PIX, CASH, CARD, TRANSFER, CHECK, OTHER`) mais a linha “Pix × demais” (D-06); totais **por `category`** do tipo (dízimos, ofertas, oferta de construção, missões, rendimentos, outros) lidos de `category_snapshot`/`kind_snapshot`; só lançamentos `ACTIVE`.
- **RN-9.3** Sem dados: PDF com “Sem contribuições no período”.
- **RN-9.4** O PDF é gerado e retornado diretamente na chamada, sem job.

**Back-end:** `GET /contributions/report?from&to` (`contributions-report:generate`) → `application/pdf`, com lançamentos agrupados por meio de pagamento. **Front-end:** diálogo “Gerar relatório” com período, atalhos (semana atual e anterior respeitando `weekStartsOn`, mês atual), pré-visualização/baixar.
**Aceite:** lançamentos nos dias inicial e final entram; soma por `kind` e por `category` iguala o total geral; cancelados não aparecem.

---

### F10 — Despesas

**Regras**

- **RN-10.1** Campos: `amount` (> 0), `description`, `categoryId` (ativa), `occurredOn`, `notes?`, `attachmentIds[]`. **Validação no backend também na criação** (corrige a v1).
- **RN-10.2** Mesmas regras de F08 para data futura, mês fechado, cancelamento lógico com motivo, idempotência e `version`.
- **RN-10.3** Despesa com `origin = PAYABLE` **não** é editada nem cancelada por esta feature (`409 EXPENSE_FROM_PAYABLE`): estorna-se a baixa (F16).
- **RN-10.4** Totais do filtro em `meta.totals`.
- **RN-10.5** Despesa tem **meio de pagamento** (opcional; despesas antigas ficam “Não informado”), com `kind_snapshot`; as de meio `CASH` saem do saldo em mãos (F12). Mês fechado: despesas `PAYABLE` não são alteradas; o cancelamento lógico usa `POST /expenses/:id/void` `{ reason ≥ 5, version }`.

**Back-end**
| Método | Rota | Permissão |
|---|---|---|
| GET | `/expenses` (`categoryId, from, to, status, q, page, sort`) | `expenses:read` |
| GET | `/expenses/:id` | `expenses:read` |
| POST | `/expenses` | `expenses:write` (`Idempotency-Key`) |
| PUT | `/expenses/:id` | `expenses:write` |
| POST | `/expenses/:id/void` | `expenses:write` (`{ reason, version }`) |

Auditoria `EXPENSE_CREATED/UPDATED/VOIDED`.
**Front-end:** `/expenses` com a mesma estrutura de F08; selo “Conta a pagar” nas despesas `PAYABLE` com atalho para a ocorrência; ações de edição/cancelamento desabilitadas nelas, com dica explicando o motivo.
**Aceite:** `amount = 0` na criação → `422`; despesa gerada por baixa → editar retorna `409 EXPENSE_FROM_PAYABLE`; mês fechado → `409 MONTH_CLOSED`.

---

### F11 — Anexos

**Objetivo:** upload seguro e atômico, eliminando lançamentos criados “sem anexo por falha”.

**Regras**

- **RN-11.1** **Duas fases:** (a) pedir URL assinada de envio (cria linha `PENDING`); (b) o front envia direto ao Storage; (c) ao salvar o lançamento, a API vincula (`CONFIRMED`, preenche o dono e `confirmed_at`) **na mesma transação** da entidade. Falha de envio aparece antes de salvar.
- **RN-11.2** Tipos: `pdf, png, jpg, jpeg, heic, webp`; tamanho ≤ `attachment_max_mb` (padrão 10); ≤ `attachment_max_files` por entidade (padrão 10). Na confirmação a API lê os primeiros bytes do objeto e confere a **assinatura do arquivo** (não só a extensão): divergência → `422 ATTACHMENT_INVALID`.
- **RN-11.3** Caminho `tenants/{tenantId}/…` [DB `CHECK` de prefixo em `attachments.path`]; anexos novos usam `tenants/{tenantId}/{ano}/{attachmentId}-{nomeSeguro}` e os migrados da v1 usam `tenants/{tenantId}/{entidade}/{donoId}/{attachmentId}-{nomeSeguro}` (a verificação do banco é só o prefixo). Bucket privado.
- **RN-11.4** Leitura por **URL assinada de 15 min**, gerada sob demanda e autorizada pela permissão de leitura da entidade dona. Todo anexo já está no caminho `tenants/{tenantId}/…`; anexos migrados da v1 só ficam disponíveis depois da cópia dos arquivos (`etl/tools/copy-attachments.mjs`), e o corte exige `etl.reconcile()` sem pendência de cópia.
- **RN-11.5** Remover = `status = REMOVED` (+ `removed_at`); proibido se o dono está em mês fechado ou é baixa de conta.
- **RN-11.6** Job horário remove `PENDING` com mais de 24 h (objeto e linha).
- **RN-11.7** **Prévia dos comprovantes** (despesas, contas a pagar e baixas): imagens direto na tela; PDF desenhado página a página com o pdf.js, usando o **build legacy** (`pdfjs-dist/legacy/build`, worker em `assets/pdfjs`). O build padrão depende de recursos de JavaScript recentes (ex.: `Uint8Array.prototype.toHex`, `Map.prototype.getOrInsertComputed`) e falhava em navegadores que ainda não os têm, mostrando “Não foi possível exibir o PDF” para arquivos válidos. Se a prévia falhar, o botão Baixar continua disponível.

**Back-end**
| Método | Rota | Descrição |
|---|---|---|
| POST | `/attachments/uploads` | `{ fileName, mimeType, sizeBytes }` → `201 { attachmentId, uploadUrl, expiresIn }` |
| GET | `/attachments/:id/url` | `{ url, expiresIn }` |
| DELETE | `/attachments/:id` | `204` |

Hoje há anexos em **despesas** (`/attachments/*`, `expenses:read`/`expenses:write`) e em **contas a pagar e baixas** (`/payable-attachments/*`, `payables:read`/`payables:write`). Contribuições ainda não aceitam anexos (`attachmentIds` com máximo 0; ver `docs/testes/90-divergencias.md`). Atas e documentos têm envio próprio (F23).

**Front-end:** componente reutilizável `FileUploader` (arrastar/selecionar, validação local de tipo e tamanho, barra de progresso, miniatura de imagem/PDF, remover, tentar novamente), emitindo `attachmentIds[]` ao formulário pai; visualizador que busca a URL assinada ao clicar (nunca guarda a URL por mais de 10 min).
**Aceite:** arquivo `.pdf` que na verdade é executável → `422 ATTACHMENT_INVALID` e nenhum lançamento é criado; lançamento salvo com 2 anexos tem os 2 `CONFIRMED`; envio abandonado some em até 25 h.

---

## 7. Features — financeiro, contas a pagar, painel, plataforma, atas, EBD e escala

### F12 — Saldo de abertura e fechamento mensal

**Objetivo:** fechar o mês de verdade (bloqueio + foto imutável) e encadear os saldos, corrigindo o saldo manual e o “zero silencioso” da v1.

**Modelo:** `monthly_balances` por `(tenant, year, month)` com `opening_balance`, `opening_cash` (parte em mãos), `opening_source` (`MANUAL | CARRIED_OVER | ADJUSTED`), `adjustment_reason`, `notes`, `closing_snapshot` (jsonb gerado por `v2_month_snapshot()`), `closed_at`, `closed_by_membership_id`, `reopened_at/by`, `reopen_reason`. `CHECK`: `closed_at` e `closing_snapshot` nulos ou preenchidos juntos [DB]. Conferências semanais em `monthly_cash_on_hand` (por semana) e depósitos/saques em `cash_transfers`.

**Regras**

- **RN-12.1** **Abertura encadeada:** se o mês anterior está fechado, a abertura é o `accumulated` do snapshot dele (`CARRIED_OVER`), e a parte em mãos (`opening_cash`) acompanha. Só o **primeiro mês de uso** (nenhum período anterior em `monthly_balances`) exige abertura `MANUAL`, com o total e quanto dele estava em mãos.
- **RN-12.2** **Ajuste manual** de abertura encadeada é permitido a `month:set-opening-balance`, exige `reason` e vira `ADJUSTED` (relatórios exibem “saldo ajustado manualmente”). Mês que ainda não começou → `422 MONTH_IN_FUTURE`.
- **RN-12.3** **Fechar:** o mês anterior precisa estar fechado (ou não existir período anterior) → senão `409 PREVIOUS_MONTH_OPEN`; a abertura precisa estar definida → senão `422 OPENING_UNDEFINED`; o mês precisa ter começado → senão `422 MONTH_IN_FUTURE`; já fechado → `409 MONTH_ALREADY_CLOSED`. **O saldo em mãos não é digitado** e não bloqueia o fechamento (é calculado, RN-12.9). Em uma única transação, com trava por igreja e `select … for update` na linha do mês: calcula o snapshot, grava `closed_at`, `closed_by_membership_id`, `closing_snapshot` (com o saldo em mãos calculado) e, se o mês seguinte existe, está aberto e é `CARRIED_OVER`, atualiza a abertura dele. Contas vencidas sem baixa entram no snapshot como aviso (não bloqueiam).
- **RN-12.4** **Mês fechado bloqueia** [DB]: criar/editar/cancelar contribuições e despesas com data no mês; criar/estornar pagamentos com `paid_at` no mês; alterar abertura, conferências semanais e depósitos/saques. Erro `MONTH_CLOSED`.
- **RN-12.5** **Reabrir:** exige `reason`; permitido em ordem decrescente (`409 LATER_MONTH_CLOSED` se um mês posterior está fechado); reabrir mês aberto → `409 MONTH_NOT_CLOSED`. Com `cascade=true`, apenas TENANT*ADMIN e somente se `tenant_settings.cascade_reopen` (senão `403 CASCADE_REOPEN_NOT_ALLOWED`), reabre os posteriores do mais recente ao escolhido (D-01). Reabrir grava `reopened*\*`e **zera`closed_at`e`closing_snapshot` juntos\*\*.
- **RN-12.6** Nenhum relatório ou indicador usa zero quando a abertura é desconhecida: devolve `openingDefined: false` e o PDF imprime o aviso. Erros de consulta nunca viram zero.
- **RN-12.7** Indicadores com nomes e fórmulas únicos: **Entradas** e **Saídas** do mês; **Saldo do mês = entradas − saídas**; **Saldo acumulado = abertura + entradas − saídas**, que vira a abertura do mês seguinte (RN-12.1). O acumulado se divide em **em mãos** (RN-12.9) e **em banco** (= acumulado − em mãos). O dinheiro em espécie já é lançado como contribuição de meio `CASH`, por isso o saldo em mãos **não** é somado de novo ao acumulado.
- **RN-12.9** **Saldo em mãos (dinheiro físico) é calculado:** `em mãos = abertura em mãos + contribuições CASH − despesas CASH − depósitos + saques` do mês (`v2_month_cash`, `v2_month_opening_cash`). **Depósitos e saques** (`cash_transfers`: data no mês, valor > 0, observação) movem dinheiro entre mãos e banco sem mudar entradas, saídas nem acumulado. **Conferência semanal:** por semana do mês (início conforme `week_starts_on`), quem tem `month:set-cash-on-hand` informa o valor **contado**; a tela mostra a diferença contado − calculado. A conferência não altera saldo nenhum. Semana de outro mês → `422 INVALID_WEEK`; semana futura → `422 WEEK_IN_FUTURE`. Fechamentos anteriores ao cálculo aparecem como “legacy” (só o total em mãos informado na época; o acumulado antigo é preservado).
- **RN-12.8** O banco impõe as travas; a API pré-checa para devolver mensagem amigável e **traduz** o erro do banco se a pré-checagem for ultrapassada por concorrência.

**Back-end**
| Método | Rota | Permissão | Descrição |
|---|---|---|---|
| GET | `/monthly-closings/current` | `month:read` | Mês corrente no fuso da igreja |
| GET | `/monthly-closings/:year/:month` | `month:read` | `{ period, status OPEN|CLOSED, opening:{ amount, cash, source, adjustmentReason, inheritedFrom }, totals:{ income, expense, balance, cashOnHand, accumulated, bank }, incomeByCategory[], cashOnHand:{ legacy, opening, cashIn, cashOut, deposits, withdrawals, total, weeks:[{ start, end, amount (contado), expected (calculado), difference, notes }] }, cashTransfers:{ deposits, withdrawals, items[] }, checks:{ firstPeriod, previousMonth, openingDefined, overduePayables }, closed, reopened, canClose, closeBlockers[], history[] }` (fechados: do snapshot; abertos: calculados) |
| PUT | `/monthly-closings/:year/:month/opening-balance` | `month:set-opening-balance` | `{ amount, cash? (parte em mãos), reason? }` |
| PUT / DELETE | `/monthly-closings/:year/:month/cash-on-hand/:weekStart` | `month:set-cash-on-hand` | Conferência semanal `{ amount ≥ 0, notes? }` / remover; `409 MONTH_CLOSED` se fechado |
| POST / PUT / DELETE | `/monthly-closings/:year/:month/cash-transfers[/:id]` | `month:set-cash-on-hand` | Depósito ou saque `{ direction: DEPOSIT|WITHDRAWAL, amount > 0, occurredOn (no mês, não futura), notes? }` |
| POST | `/monthly-closings/:year/:month/close` | `month:close` | Fecha; devolve avisos (ex.: contas vencidas sem baixa — não bloqueia) |
| POST | `/monthly-closings/:year/:month/reopen` | `month:reopen` | `{ reason, cascade? }` |

Auditoria: `OPENING_SET`, `OPENING_ADJUSTED`, `OPENING_CARRIED_OVER`, `CASH_ON_HAND_SET/UPDATED/REMOVED`, `CASH_DEPOSIT_CREATED`, `CASH_WITHDRAWAL_CREATED`, `CASH_TRANSFER_UPDATED/REMOVED`, `MONTH_CLOSED`, `MONTH_REOPENED` (com `reason` quando aplicável).

**Front-end** — `/closing`: seletor de mês/ano; cartões (Abertura, Entradas, Saídas, Saldo do mês, Saldo acumulado, **Em mãos** e **Em banco**) com ajuda de fórmula; _chip_ de situação; **painel de checagens** (mês anterior fechado ✔/✖, abertura definida ✔/✖, contas vencidas ⚠); **conferência semanal** (contado × calculado, com a diferença); **depósitos e saques** do mês; botões _Fechar_ e _Reabrir_ com diálogo de motivo/confirmação; diálogo de ajuste de abertura com motivo; histórico de fechamentos/reaberturas. Quem só tem `month:read` vê tudo sem as ações.

**Aceite**

- Dado janeiro fechado, quando fecha fevereiro, então a abertura de fevereiro = acumulado de janeiro (e a parte em mãos acompanha).
- Dado fevereiro fechado, quando se tenta reabrir janeiro sem cascata, então `409 LATER_MONTH_CLOSED`.
- Dado mês fechado, quando alguém edita via API ou SQL direto uma despesa dele, então é recusado (`MONTH_CLOSED`).
- Dado fechar sem abertura definida, então `422 OPENING_UNDEFINED` (nunca assume zero).
- Dado abertura 100,00 (50,00 em mãos), entradas 500,00 (120,00 em `CASH`), saídas 400,00 (30,00 em `CASH`), depósito 60,00 e saque 10,00, então saldo do mês 100,00, acumulado 200,00, em mãos 90,00, em banco 110,00 e abertura do mês seguinte 200,00 (90,00 em mãos).
- Dado depósito de 60,00, então em mãos −60,00 e em banco +60,00, com entradas, saídas e acumulado iguais.
- Dado mês aberto sem nenhuma conferência semanal, então o mês fecha.

---

### F13 — Relatório mensal (PDF)

**Regras:** `year`/`month` obrigatórios. Conteúdo: cabeçalho; **Entradas**, **Saídas**, **Saldo do mês**, **Saldo acumulado** (com **em mãos** calculado e **em banco**) e **Saldo de abertura** (com a marca “ajustado manualmente” ou o aviso “abertura não definida”); entradas por categoria e por meio (snapshot em mês fechado, consulta em mês aberto); despesas agrupadas por categoria com data, descrição, observação e valor e subtotal por categoria. Limites por `date` (primeiro ao último dia do mês, inclusivos). Somente `ACTIVE`.
**Back-end:** `GET /expenses/monthly-report?year&month` (`expenses-report:generate`) → PDF (direto) ou `202` conforme volume. **Front-end:** diálogo de mês/ano com baixar/pré-visualizar.
**Aceite:** as fórmulas (saldo do mês, acumulado, em mãos e em banco) conferem com a tela de F12; mês sem despesas gera PDF com seção vazia e totais zerados **sem** esconder a abertura.

---

### F14 — Contas a pagar (cadastro)

**Regras**

- **RN-14.1** Campos: `description`, `categoryId` (**obrigatória**), `amount` (≥ 0, opcional), `type` (`MONTHLY | ONCE`), `dueDay` 1–31 (MONTHLY) ou `dueDate` (ONCE) [DB], `startDate` (padrão hoje), `endDate?`, `notes`, `active`, anexos (contrato/boleto-base).
- **RN-14.2** Editar valor/vencimento/categoria afeta **apenas ocorrências `OPEN` futuras**; pagas permanecem como estão. Cada edição incrementa `version`.
- **RN-14.3** **Tipo não muda** depois de criada a conta (`422 PAYABLE_TYPE_IMMUTABLE`): cria-se outra conta (resolve a ambiguidade de “mudança de tipo” da v1).
- **RN-14.4** **Conta não é excluída: é inativada.** Inativar cancela (`CANCELED`, motivo “Conta inativada”) as ocorrências `OPEN` com vencimento futuro e preserva as pagas e o histórico; editar conta inativa → `409 PAYABLE_INACTIVE`. Reativar regenera as ocorrências do horizonte sem duplicar competência (`409 PAYABLE_ALREADY_ACTIVE` se já ativa).
- **RN-14.5** Vencimento mensal: dia limitado ao último dia do mês (31 → 28/29/30, ano bissexto incluso).

**Back-end** (`payables:read` para leitura, `payables:write` para escrita)
| Método | Rota |
|---|---|
| GET | `/payables` (`q, active, categoryId, page`) · `/payables/config` |
| GET | `/payables/:id` |
| POST | `/payables/preview` (próximas competências e vencimentos) |
| POST | `/payables` (`Idempotency-Key`) |
| PUT | `/payables/:id` (com `version`) |
| POST | `/payables/:id/deactivate` · `/payables/:id/reactivate` |

Ao criar/editar/reativar, o serviço gera as ocorrências do horizonte (F15) na mesma transação. Auditoria `PAYABLE_CREATED/UPDATED/DEACTIVATED/REACTIVATED`.
**Front-end:** `/payables/registry` (lista de contas, alternador de ativo) e diálogo de cadastro com **pré-visualização das próximas 3 competências** e seus vencimentos (mostra o ajuste 31 → 28/29/30).
**Aceite:** conta mensal dia 31 em fevereiro de 2028 gera vencimento 29/02; inativar conta cancela as ocorrências abertas futuras e mantém as pagas; alterar valor não muda ocorrência paga.

---

### F15 — Ocorrências e listagem

**Modelo:** uma ocorrência por conta e competência (`unique (payable_id, competence_year, competence_month)` após o corte); `amount` previsto “congelado” na geração; status persistido `OPEN | PAID | CANCELED`.

**Regras**

- **RN-15.1** **Geração idempotente** (`on conflict do nothing`) para o horizonte de 3 meses à frente, respeitando `startDate/endDate`: na mesma transação de cadastrar, editar e reativar, e antes de listar ocorrências e montar o painel (no lugar de um job diário). Competência além do horizonte → `422 OCCURRENCE_HORIZON_EXCEEDED`.
- **RN-15.2** **Situação exibida:** `PAID` se paga; senão `OVERDUE` se `due_date` < hoje no fuso do tenant; senão `OPEN`; `CANCELED` à parte. O dia do vencimento é `OPEN`.
- **RN-15.3** **Listagem padrão** (sem competência): por conta, a mais antiga `OVERDUE`; senão a do mês atual; senão a do próximo mês se vence em até `payable_window_days` (padrão 10). Com `year`+`month`: competência exata.
- **RN-15.4** **Cartões** calculados sobre **todo o filtro**: _Previsto_ = soma de `amount` das ocorrências; _Pago_ = soma de `paid_amount` dos pagamentos `ACTIVE` (o efetivamente pago, não o cadastrado); _Em atraso_; _Em aberto_; contagens.

**Back-end** (`payables:read`)
`GET /payable-occurrences?year&month&payableId&categoryId&status=OPEN|OVERDUE|PAID|CANCELED&page&sort=dueDate|description` (e `GET /payable-occurrences/:id`) → item `{ id, payable:{id,description}, category, competence:{year,month}, dueDate, expectedAmount, status, payment?:{id, paidAt, paidAmount, differenceFromExpected, expenseId}, attachmentsCount }`; `meta.totals = { expected, paid, overdue, open, counts }`.

**Front-end:** `/payables` — seletor de competência (padrão mês atual), abas Todas/Abertas/Atrasadas/Pagas, **cartões de totais do filtro**, tabela com _chips_ de situação, ações _Baixar_ / _Desfazer_ conforme situação e permissão, link para o cadastro.
**Aceite:** com 25 ocorrências no filtro e página de 10, os cartões somam as 25; ocorrência paga com valor diferente mostra “pago com diferença de R$ X”; no dia do vencimento a situação é _Aberta_.

---

### F16 — Baixa e estorno de pagamento

**Regras**

- **RN-16.1** **Baixar** (`POST …/payment`, `Idempotency-Key`): campos `paidAt` (≤ hoje, mês aberto), `paidAmount` (> 0; padrão = previsto; ausente os dois → `422`), `notes?`, `categoryId?` (padrão da conta), `attachmentIds[]` (comprovante obrigatório enquanto `tenant_settings.require_payment_receipt` estiver ligado — **padrão: ligado**; a igreja pode desligar nas configurações e então ele fica opcional), `paymentMethodId?`. Numa **única transação**: bloquear a ocorrência (`for update`, deve estar `OPEN`) → criar despesa (`origin = PAYABLE`, descrição da conta + competência, valor pago, `occurred_on = paidAt`, categoria) → confirmar anexos na despesa → inserir `payments (ACTIVE)` → marcar a ocorrência `PAID`. Sem compensação manual: ou tudo, ou nada.
- **RN-16.2** Repetir a baixa de ocorrência já paga → `409 ALREADY_PAID` (ocorrência não aberta → `409 OCCURRENCE_NOT_OPEN`) (índice `payments_one_active` [DB]); com a mesma `Idempotency-Key` devolve a resposta original.
- **RN-16.3** **Valor diferente do previsto** é aceito e registrado (D-04); resposta traz `differenceFromExpected`.
- **RN-16.4** **Estornar** (`POST …/payment/reverse`, `reason`): permitido enquanto o **mês da data de pagamento** está aberto (não “mês corrente da competência”, como na v1). Numa transação: `payments → REVERSED` (`reversed_at/by`, `reverse_reason`), despesa vinculada `VOIDED` (“Baixa estornada”), ocorrência `OPEN`. Histórico e anexos são **preservados**.
- **RN-16.5** **Cancelar ocorrência** (`POST …/cancel`, `reason`): só `OPEN`; para isentar uma conta sem pagar (pagamento zero não existe).
- **RN-16.6** A fonte da verdade do pagamento é **`payments`**. A ocorrência não tem `paid_at/paid_amount/expense_id` (campos da v1, convertidos em `payments` na carga); a coerência `status = PAID` ⇔ pagamento `ACTIVE` é garantida pela transação da baixa/estorno e verificada na carga e na reconciliação (`PAID_WITHOUT_VALID_PAYMENT`, `integrity.paid_occurrence_has_payment`).

**Back-end** (`payables:write`)
| Método | Rota |
|---|---|
| POST | `/payable-occurrences/:id/payments` (`Idempotency-Key`) |
| POST | `/payments/:id/reverse` (`{ reason }`) |
| POST | `/payable-occurrences/:id/cancel` (`{ reason }`) |
| GET | `/payments`, `/payments/:id` (`payables:read`) |

Anexos de contas e baixas: `/payable-attachments/*` (F11).

Auditoria `PAYMENT_CREATED`, `PAYMENT_REVERSED`, `PAYABLE_OCCURRENCE_CANCELED` (inclui IDs da despesa e do pagamento).
**Front-end:** `PaymentDialog` — data (padrão hoje), **valor pago** (padrão previsto, com dica de diferença), observação, categoria pré-selecionada, `FileUploader` (mínimo de 1 comprovante quando a igreja exige); `ReverseDialog` — resumo do pagamento, aviso “a despesa gerada será cancelada”, motivo obrigatório; mensagens específicas para `MONTH_CLOSED`, `ALREADY_PAID`, `PAYMENT_RECEIPT_REQUIRED`.
**Aceite**

- Baixar com 1 comprovante → existem 1 despesa `PAYABLE`, 1 pagamento `ACTIVE`, ocorrência `PAID`, comprovante `CONFIRMED` na despesa.
- Falha ao confirmar anexo → **nada** é criado (sem despesa órfã).
- Estornar pagamento de mês fechado → `409 MONTH_CLOSED`; estornar de mês aberto, mesmo de competência anterior → permitido; despesa fica `VOIDED` e o pagamento permanece no histórico.

---

### F17 — Painel

**Regras**

- **RN-17.1** Indicadores da v1 mantidos, com **definições únicas** (ícone de ajuda por cartão): entradas e saídas do período, **saldo do mês**, **saldo em mãos** (calculado, RN-12.9) e **saldo acumulado** (RN-12.7). O campo `balance.final` da resposta é mantido por compatibilidade.
- **RN-17.2** Meses **fechados** leem `closing_snapshot`; apenas o mês corrente é agregado ao vivo. Resultado em cache de 60 s por tenant.
- **RN-17.3** Semana começa em `tenant_settings.week_starts_on` (padrão segunda), tudo no fuso do tenant.
- **RN-17.4** Séries mensais do ano atual **e do anterior**, tanto de entradas (por `kind`, com “Pix × demais”) quanto de **saídas** (a v1 mostrava zero para as saídas do ano anterior).
- **RN-17.5** “Contribuintes do mês” usa a regra de F07; o antigo “contribuintes distintos no histórico” é removido ou rotulado `histórico`.
- **RN-17.6** Oferta de construção: total e quantidade por `category_snapshot = CONSTRUCTION_OFFERING` (não mais pela descrição exata).
- **RN-17.7** Contas: quantidade em atraso e a vencer em 7 dias (valor previsto).

**Back-end** (`dashboard:read`; o cartão personalizado é gravado por `PUT /dashboard/card` com `tenant-settings:write`): `GET /dashboard/summary` → `{ period, income:{week, previousWeek, month, count…}, expense:{week, month, year}, balance:{month, cashOnHand, final, accumulated, openingDefined}, byKind:{week, previousWeek, month}, members:{active, contributorsMonth}, constructionOffering:{total, count}, payables:{overdueCount, next7DaysCount, next7DaysAmount, overdue, next7Days} }`; `overdue` e `next7Days` contêm ocorrências abertas com `{id, payableId, description, dueDate, expectedAmount}` ordenadas por vencimento, ou `null` sem `payables:read`. O vencimento de hoje até hoje + 7 dias é incluído em `next7Days`; valores não informados são `null`. `GET /dashboard/series?year` → `{ income:{current[12], previous[12], byKind}, expense:{current[12], previous[12]} }`.
**Front-end:** `/dashboard` — cartões, gráficos de barras/linhas carregados com `@defer`, _skeletons_, botão Atualizar + atualização automática a cada 5 min, atalho “Calcular taxas” (F18) e “Nova contribuição” só para quem tem `contributions:write`, estado de erro por cartão (um cartão que falha não derruba a página).
**Aceite:** saldo do painel = saldo do mês do PDF; mês fechado não varia ao editar lançamento (travado) e é lido do snapshot; série de saídas do ano anterior não é zero quando há despesas.

---

### F18 — Taxas associativas

**Regras**

- **RN-18.1** **Base** = soma dos lançamentos `ACTIVE` do mês cujo tipo tem `counts_for_fees = true` (padrão migrado da v1: dízimo e ofertas gerais; construção, missões e rendimentos ficam de fora). Resposta discrimina total e contagem **por tipo**.
- **RN-18.2** `fee_rules` por tenant: `name`, `percent` (≥ 0), `rounding`, `active`, `sortOrder`. Padrão do tenant #1: ASBARE 2% (`LEGACY_CENTS_09`) e Plano Cooperativo 5% (`HALF_UP_2`) (D-03, D-12).
- **RN-18.3** `HALF_UP_2`: `round(base × percent / 100, 2)` meio para cima; **base zero → 0,00**. `LEGACY_CENTS_09` (somente compatibilidade): arredonda a 2 casas, descarta os centavos e fixa `,09` (20,86 → 20,09; base zero → 0,09).
- **RN-18.4** Total combinado = soma dos valores finais das regras ativas. Cálculo com aritmética decimal (nunca `float`).
- **RN-18.5** É uma **consulta**: não gera despesa nem conta a pagar (botão “gerar conta” fica para a fase 2).
- **RN-18.6** O cálculo usa os lançamentos ativos do mês; como mês fechado trava os lançamentos, o valor não muda depois do fechamento. Reclassificar um tipo (`counts_for_fees`) altera o histórico calculado; por isso F05 exige confirmação e audita.

**Back-end**
| Método | Rota | Permissão |
|---|---|---|
| GET | `/settings/fees/calculate?year&month` | `fees:calculate` → `{ period, base:{ total, byType:[{typeId, description, total, count}] }, rules:[{ruleId, name, percent, rounding, gross, final}], total }` |
| GET / PUT | `/settings/fees` | `tenant-settings:write` (PUT substitui a lista) |

**Front-end:** diálogo “Taxas associativas” (a partir do painel): mês/ano, tabela de base por tipo, cartão por regra com botão **copiar** (área de transferência), total combinado; `/settings/fees` (TENANT_ADMIN) para editar regras, com aviso ao escolher `LEGACY_CENTS_09`.
**Aceite:** base zero em `HALF_UP_2` → 0,00; em `LEGACY_CENTS_09` → 0,09; oferta de construção não entra na base; construção e missões aparecem em linhas separadas, sem somar.

---

### F19 — Auditoria

**Regras**

- **RN-19.1** `audit_log` é **append-only** [DB: trigger `AUDIT_IMMUTABLE`; `ibg_api` sem `UPDATE/DELETE/TRUNCATE`], particionada por mês, gravada **na mesma transação** da operação (não existe mais “audita depois e pode falhar”).
- **RN-19.2** Campos: `actor_user_id`, `actor_membership_id`, `action`, `entity`, `entity_id`, `before`, `after`, `reason`, `request_id`, `ip`, `user_agent`, `source` (`APP | V1 | SYSTEM`). Registros da v1 têm `source = V1` e `legacy_actor_id` (resolvido para a associação por `etl.link_users()` quando o usuário foi migrado; `actor_membership_id` fica nulo para usuários não migrados).
- **RN-19.3** `reason` é obrigatório em cancelamentos, estornos, reaberturas, ajuste de abertura e mudança de perfis/status.
- **RN-19.4** Nunca gravar senha, token ou segredo; `before/after` mascaram documento e e-mail quando o tenant ativar a opção. Registros migrados da v1 podem conter dados pessoais: revisar antes de abrir a tela a outros perfis.
- **RN-19.5** Retenção ≥ 5 anos (D-05); job garante partições dos próximos 3 meses.

**Back-end** (`audit:read`): `GET /audit/filters` (opções dos filtros), `GET /audit` (filtros `from, to, actorMembershipId, entity, action, entityId`, paginação **por cursor** `(created_at, id)`), `GET /audit/:id`, `GET /audit/export` (CSV gerado na hora com as **10 000** operações mais recentes do filtro; acima disso, filtrar por período — a tela ainda não avisa o corte, ver `docs/testes/90-divergencias.md` D25). `AuditService.record({ action, entity, entityId, before, after, reason })` recebe a transação corrente.
**Front-end:** `/audit` — filtros, tabela com rolagem por cursor, _drawer_ com diferença antes/depois (chaves alteradas em destaque), exportar.
**Aceite:** reabrir mês gera registro com o motivo; tentativa de `UPDATE audit_log` com `ibg_api` falha; operação que falha na transação não deixa registro de auditoria.

---

### F20 — Notificações e jobs

**Situação atual (04/12/2026):** a API **não envia e-mails** e não tem outbox nem fila de jobs. Convites são entregues pelo link copiado na tela (F04, F21); avisos de contas aparecem no painel (F17). E-mails de autenticação (recuperação de senha, convite de ADMIN global) saem pelo próprio Supabase Auth.

**Rotinas que existem hoje** (no processo da API):
| Rotina | Frequência | Observação |
|---|---|---|
| Limpeza de anexos `PENDING` (`AttachmentsCleanupService`) | a cada hora | Pedidos de envio com mais de 24 h (objeto + linha) |
| Limpeza de documentos `PENDING` (`DocumentsCleanupService`) | a cada hora | Idem, para F23 |
| Geração de ocorrências de contas | sob demanda | Na escrita da conta e antes de listar/montar o painel (RN-15.1) |

**TO DO — e-mail e notificações (fase posterior):**

- **RN-20.1** Outbox transacional: eventos (`outbox_events`, tabela já existente) gravados na transação de negócio e entregues por job, **pelo menos uma vez**; handler idempotente pelo `id` do evento; até 5 tentativas com recuo exponencial; `last_error` registrado; esgotadas → fila de falhas com alerta.
- **RN-20.2** E-mails previstos: convite e reenvio de convite (sem gravar o token em claro no outbox), conta a vencer (`payable_alert_days`, padrão 3) e resumo de atrasadas para quem tem `payables:write`, mudança de status da igreja para o TENANT_ADMIN, resumo semanal de faltas da EBD. Depende da escolha do provedor de e-mail (§14 item 9).
- **RN-20.3** Falha de e-mail nunca deixa usuário “criado pela metade” (v1): convite é reenviável.
- Jobs previstos quando houver fila: `notifications.dispatch-outbox`, `payables.notify-due` (08:00 locais), `idempotency.cleanup` (chaves > 48 h), `audit.ensure-partitions` (próximos 3 meses), `tenants.retention-sweep` (anonimiza igrejas `CANCELLED` > 90 dias, junto com a rotina de cancelamento de F21), `ebd.absence-digest`. Jobs por tenant usam `withTenantTx`; manutenção entre tenants usa `MaintenanceDb` (§4.3).

---

### F21 — Console do ADMIN global (plataforma)

**Objetivo:** o ADMIN global administra o **sistema** — igrejas, acessos de TENANT_ADMIN, status e outros ADMINs globais — **sem enxergar dados internos das igrejas**.

**Regras**

- **RN-21.1** `/platform/*` usa `PlatformAdminGuard`: usuário com linha **ACTIVE** em `platform_admins` **e** `aal2` (MFA); IP permitido opcional. Módulo Angular isolado (`/platform`, lazy, shell próprio), fora do menu das igrejas. Todas as chamadas passam por `PlatformDb` (role `ibg_platform`, §4.3).
- **RN-21.2** **O ADMIN global não vê dados internos.** Vê: slug, nome, status, fuso, datas, **contadores de uso** (usuários ativos, membros ativos, bytes de anexos) e se a igreja tem TENANT_ADMIN ativo/convite pendente. **Não vê**: membros, contribuições, despesas, contas, saldos, anexos, auditoria da igreja, e-mails dos usuários da igreja. Garantia no banco (o role não tem GRANT nas tabelas), verificada por teste. **Não existe “visualizar como” nem impersonação.**
- **RN-21.3** **Criar igreja** informa `slug`, `name`, `document?`, `timezone?` e o futuro TENANT_ADMIN (`email`, `name`). Resultado: tenant `TRIAL` semeado + **link de convite** (perfil único TENANT_ADMIN, 7 dias) mostrado **uma única vez**.
- **RN-21.4** **Recuperação:** novo convite de TENANT_ADMIN só é aceito pelo banco se a igreja **não tem** TENANT_ADMIN ativo (`TENANT_HAS_ADMIN` caso contrário); o convite pendente anterior é revogado; ação auditada na plataforma e no `audit_log` da igreja. Esse é o único ponto em que a plataforma toca o acesso de uma igreja.
- **RN-21.5** **Status da igreja** (`TRIAL/ACTIVE/PAST_DUE/SUSPENDED/CANCELLED`, §4.2) muda com **motivo obrigatório** (≥ 5 caracteres, `REASON_REQUIRED`), auditado; `CANCELLED` é irreversível (`TENANT_CANCELLED`). _TO DO (F20): avisar o TENANT_ADMIN por e-mail ao suspender/reativar._
- **RN-21.6** **ADMINs globais** são adicionados, suspensos e removidos **apenas por funções** (a tabela é somente leitura para o console), sempre auditados; a plataforma nunca fica sem ADMIN ativo (`LAST_PLATFORM_ADMIN`). O primeiro ADMIN é criado manualmente (runbook §3.4); uma pessoa nova entra por convite do Auth (e-mail com definição de senha) e tem de cadastrar MFA.
- **RN-21.7** ADMIN global **não é membro de igreja** (RN-5.7) e não pode usar rotas de igreja só por ser ADMIN.
- **RN-21.8** **Pedido de cancelamento** registrado pela igreja (RN-1.6) aparece na lista (selo “Cancelamento solicitado” com a data; filtro “Com pedido de cancelamento”; colunas na exportação CSV) e no detalhe (data, motivo e quem pediu). A plataforma não processa o pedido automaticamente: a **rotina de cancelamento** fica para uma fase posterior; até lá o ADMIN global pode mudar o status manualmente (RN-21.5).

**Back-end** (todas exigem `PlatformAdminGuard`; sem `X-Tenant-Id`)
| Método | Rota | Descrição |
|---|---|---|
| GET | `/platform/tenants` | `status, q, page`; itens com os contadores da RN-21.2 e o pedido de cancelamento (`cancelRequest:{ requestedAt, reason, requestedBy }`) (`v2_platform_list_tenants`) |
| POST | `/platform/tenants` | `{ slug, name, document?, timezone?, admin:{ name, email } }` → `201 { tenantId, invitation:{ id, link, expiresAt } }` (`link` só nesta resposta). `SLUG_TAKEN` |
| GET | `/platform/tenants/:id` | Metadados + contadores + convite de TENANT_ADMIN pendente (id, e-mail, validade) + pedido de cancelamento |
| POST | `/platform/tenants/:id/admin-invitations` | `{ email, name }` → novo link (RN-21.4); `409 TENANT_HAS_ADMIN` |
| POST | `/platform/tenants/:id/admin-invitations/:invitationId/revoke` | Revoga o convite pendente de TENANT_ADMIN |
| PUT | `/platform/tenants/:id/status` | `{ status, reason }` |
| GET | `/platform/admins` | Lista (`userId, email, status, createdAt`) |
| POST | `/platform/admins` | `{ email, name }`: cria o usuário no Auth (convite com definição de senha) e chama `v2_platform_add_admin`; falha → compensação; já é ADMIN → `409 ALREADY_PLATFORM_ADMIN` |
| PUT | `/platform/admins/:userId/access` | `{ action: SUSPEND|REACTIVATE|REMOVE, reason }` (o próprio acesso → `409 PLATFORM_SELF_CHANGE`) |
| GET | `/platform/public/tenants/by-slug/:slug` _(público)_ | `{ id, name, slug }` apenas |
| GET | `/platform/audit` | `platform_audit_log` (ação, autor, igreja, detalhe), paginado, somente leitura |

**Front-end** (`/platform`): painel com tabela de igrejas (filtro por status, contadores, selo “sem TENANT_ADMIN”); assistente **Nova igreja** (dados → administrador → tela “Link do convite” com botão copiar e aviso de exibição única); detalhe da igreja (metadados, uso, convite pendente com reemitir/revogar, pedido de cancelamento, histórico de status); diálogos de status com motivo obrigatório; aba **Administradores** (lista, convidar, suspender, remover; desabilita ações sobre si mesmo e sobre o último ativo); aba **Auditoria**. Nenhuma tela mostra dado de negócio da igreja.

**Aceite**

- Usuário comum (inclusive TENANT_ADMIN) chamando `/platform/*` → `403`; ADMIN global chamando rota de igreja sem associação → `404` (não revela a igreja).
- Igreja com pedido de cancelamento aparece com o selo e no filtro próprio; o status dela não muda sozinho.
- Como `ibg_platform`, `select` em qualquer tabela de negócio (inclusive `document_files`, `minutes`, `ebd_*`, `tenant_role_access`) → `permission denied`.
- Convite de TENANT_ADMIN só é emitido na criação ou com a igreja sem TENANT_ADMIN ativo; emissão aparece no `audit_log` da igreja e no `platform_audit_log`.
- Suspender o único ADMIN global ativo ou removê-lo → `409 LAST_PLATFORM_ADMIN`.

---

### F22 — Cobrança e planos (fase posterior)

**Fora das migrations atuais** — exige nova migration (`plans`, `subscriptions`, `usage_counters`) antes da implementação.
**Escopo mínimo:** planos com limites (membros, usuários, armazenamento); assinatura por tenant; _webhook_ do provedor (`POST /billing/webhooks/:provider`, assinatura verificada, idempotente por `event_id`); mapeamento `trial → TRIAL`, pago → `ACTIVE`, atraso → `PAST_DUE` (carência) → `SUSPENDED`; aplicação de limites com `402 PLAN_LIMIT_REACHED`; tela de plano e faturas na igreja; job `tenants.trial-expiry`. Provedor a definir (Asaas, Pagar.me ou Stripe).

---

### F23 — Atas e documentos

**Objetivo:** guardar os livros de atas digitalizados e tornar as atas pesquisáveis por texto. Entregue em duas fases: **fase A (pronta)** — envio do arquivo, cadastro manual da ata (texto digitado ou lido da camada de texto do PDF) e busca; **fase B (pendente)** — leitura das atas por IA (§14).

**Modelo:** `document_files` (arquivo: `PENDING → UPLOADED → READY`, `REMOVED`; `sha256`, `page_count`, `uploaded_by/at`, caminho `tenants/{tenantId}/documents/…` em bucket próprio) e `minutes` (ata: `DRAFT → CONFIRMED`, `REMOVED`; título, data, tipo `ORDINARY|EXTRAORDINARY|OTHER`, número, páginas inicial e final, resumo, até 20 tópicos, texto por página, `text_source`, `search_tsv`/`content_tsv`, `version`). As colunas e situações da fase B (`source`, `ai_model`, `ai_confidence`, `needs_review`, `QUEUED/PROCESSING/REVIEW/FAILED`) já existem. `DELETE` físico é proibido [DB], inclusive em `PENDING`.

**Regras**

- **RN-23.1** **Envio em duas fases** (como F11): pedir envio (PDF, PNG, JPEG, HEIC ou WebP; nome até 200 caracteres; tamanho ≤ `document_max_mb` da igreja, padrão 50 MB) → URL assinada e linha `PENDING`; enviar ao Storage; confirmar. Na confirmação a API confere existência, tamanho declarado e **assinatura do arquivo**; PDF com mais de 200 páginas é recusado (“divida o arquivo em partes”). Falha → objeto removido e `422 DOCUMENT_INVALID`/`DOCUMENT_TOO_LARGE`.
- **RN-23.2** **Arquivo repetido:** arquivo idêntico (mesmo SHA-256) a outro não removido da igreja → `409 DOCUMENT_DUPLICATE` com o existente; envios simultâneos são serializados por igreja. O mesmo arquivo em outra igreja, ou depois de removido o original, é aceito.
- **RN-23.3** Só quem pediu o envio confirma, em até 24 h; pendentes abandonados são limpos a cada hora (F20).
- **RN-23.4** **Remover arquivo** é lógico: sai da lista, as atas saem da lista e da busca; o objeto fica no Storage (retenção, D-05). Arquivo em processamento → `409 DOCUMENT_PROCESSING`.
- **RN-23.5** **Ata:** nasce `DRAFT` (ou já `CONFIRMED` com `confirm: true`); rascunho não aparece na lista nem na busca. Confirmar exige título e páginas válidas (inicial ≤ final ≤ páginas do arquivo) → senão `422 MINUTE_NOT_CONFIRMABLE`; confirmar de novo → `409 MINUTE_ALREADY_CONFIRMED`. Edição e remoção com `version` (`409 STALE_VERSION`). Tópicos repetidos são unificados; texto sem página vai para a página inicial.
- **RN-23.6** **Situação do arquivo:** `READY` quando tem atas e todas confirmadas; `UPLOADED` caso contrário.
- **RN-23.7** **Texto do PDF:** `GET /documents/:fileId/text?from&to` (até 60 páginas por pedido) lê a camada de texto do PDF para preencher a ata (`text_source = PDF_TEXT`). PDF digitalizado ou imagem → `422 DOCUMENT_TEXT_UNAVAILABLE` (“digite o texto”).
- **RN-23.8** **Busca:** `q` de 2 a 200 caracteres, sem diferenciar acento e caixa; só atas confirmadas de arquivos não removidos da igreja; no máximo 100 atas, `pageSize` ≤ 50; trechos destacados com marcadores `[[ ]]` (nunca HTML), exibidos como texto.
- **RN-23.9** A auditoria nunca grava o texto da ata, só o tamanho.

**Back-end** (leitura `documents:read`; escrita `documents:write`)
| Método | Rota | Descrição |
|---|---|---|
| POST | `/documents/uploads` | `{ fileName, mimeType, sizeBytes }` → `201 { fileId, uploadUrl, expiresIn }` |
| POST | `/documents/:fileId/confirm` | Confere e passa a `UPLOADED` |
| GET | `/documents` · `/documents/:fileId` · `/documents/:fileId/url` | Lista (com contagem de atas confirmadas e rascunhos), detalhe, URL assinada de leitura |
| DELETE | `/documents/:fileId` | Remoção lógica |
| GET | `/documents/:fileId/text?from&to` | Texto do PDF por página (`documents:write`) |
| POST | `/documents/:fileId/minutes` | Cria ata (`confirm?`) |
| GET | `/documents/minutes?year&type&q` · `/documents/minutes/:id` | Atas confirmadas; detalhe |
| PUT / DELETE | `/documents/minutes/:id` | Edita / remove (com `version`) |
| POST | `/documents/minutes/:id/confirm` | Confirma |
| GET | `/documents/minutes/search?q&from&to` | Busca |

Auditoria: `DOCUMENT_UPLOADED`, `DOCUMENT_REMOVED`, `MINUTE_CREATED`, `MINUTE_UPDATED`, `MINUTE_CONFIRMED`, `MINUTE_REMOVED`. Erros: `DOCUMENT_INVALID`, `DOCUMENT_TOO_LARGE`, `DOCUMENT_DUPLICATE`, `DOCUMENT_NOT_FOUND`, `DOCUMENT_PROCESSING`, `DOCUMENT_TEXT_UNAVAILABLE`, `DOCUMENT_STORAGE_ERROR`, `MINUTE_NOT_FOUND`, `MINUTE_NOT_CONFIRMABLE`, `MINUTE_ALREADY_CONFIRMED`.

**Front-end** — `/documents` (“Atas e documentos”): abas de busca, atas e arquivos; envio com barra de progresso e aviso de arquivo repetido; visualizador do arquivo; editor da ata com “Trazer texto do PDF”; quem só tem `documents:read` consulta e busca sem ações de escrita.

**Aceite**

- Dado PDF enviado e confirmado, então `UPLOADED` com `sha256` e `page_count`; o mesmo arquivo de novo → `409 DOCUMENT_DUPLICATE`.
- Dado `.pdf` que na verdade é outro tipo, então `422 DOCUMENT_INVALID` e o objeto é removido.
- Dado ata em rascunho, então não aparece na busca; confirmada, aparece com trechos destacados.
- Dado ata com página final maior que o total do arquivo, então `422 MINUTE_NOT_CONFIRMABLE`.
- Dado arquivo da igreja B, então `GET /documents/:fileId`, `/url` e `/text` da igreja A → `404`.

---

### F24 — Escola Bíblica Dominical (EBD)

**Objetivo:** organizar classes, alunos, aulas e chamada da EBD, com acompanhamento de frequência e anotações pastorais. **Fase 1 (pronta):** períodos, classes, professores, alunos, matrículas, aulas, chamada, frequência, alertas de faltas e anotações. **Fase 2 (pendente, §14):** promoção em lote, relatório PDF, resumo semanal de faltas por e-mail e material de apoio das aulas.

**Modelo:** `ebd_periods` (`PLANNED → ACTIVE → CLOSED`, reabrível), `ebd_classes` (`AGE` com faixa etária ou `SPECIAL`, ex.: novos convertidos; ativa/inativa), `ebd_class_teachers` (professor = **membro** da igreja, `TEACHER` ou `ASSISTANT`; não precisa ter acesso ao sistema), `ebd_students` (`kind`: `MEMBER` automático para todo membro, `VISITOR` ou `CHILD`; responsável e consentimento da criança), `ebd_enrollments` (`ACTIVE`, `TRANSFERRED`, `WITHDRAWN`, `COMPLETED`; datas de entrada e saída; comentário da saída), `ebd_lessons` (`PLANNED`, `HELD`, `CANCELLED`; conteúdo, quem ensinou — membro, `taught_by_member_id` —, visitantes, `version`), `ebd_attendance` (`PRESENT`, `ABSENT`, `JUSTIFIED`), `ebd_notes` (tipos `GENERAL` Geral, `PASTORAL` Pastoral, `PEDAGOGICAL` Pedagógico, `FOLLOW_UP` Acompanhamento, `MILESTONE` Marco). `DELETE` físico proibido em todas [DB]; FKs compostas por igreja.

**Regras**

- **RN-24.1** **Quem vê:** quem tem `ebd:read` vê todas as classes, **exceto o EBD_TEACHER**, que vê só as classes em que **o membro vinculado ao acesso dele** (`tenant_memberships.member_id`, em Usuários e convites) é professor (inclusive alunos, aulas, alertas e evolução); acesso de professor sem cadastro de membro vinculado não vê classe nenhuma. Fora do alcance, a API responde `404` (nunca `403`). O recorte vale mesmo se a igreja ampliar o acesso do professor (§5.3).
- **RN-24.2** **Períodos:** nome único na igreja; iniciar (`PLANNED → ACTIVE`); encerrar conclui as matrículas ativas (`COMPLETED`, saída no fim do período); reabrir exige motivo e devolve as matrículas a `ACTIVE`. Período encerrado bloqueia aulas, chamada e matrículas (`409 EBD_PERIOD_CLOSED`) [DB]. Mudar datas deixando aulas de fora → `422 EBD_LESSON_OUT_OF_PERIOD`.
- **RN-24.3** **Matrícula:** um aluno, uma classe por período (`409 EBD_ALREADY_ENROLLED`); data dentro do período. **Mudança de classe só por idade ou em classe especial:** classe `AGE` confere a idade **na data** da matrícula ou transferência (limites inclusivos; sem nascimento → `422 EBD_AGE_UNKNOWN`; fora da faixa → `422 EBD_AGE_OUT_OF_RANGE`); colocar ou tirar aluno de classe `SPECIAL` é só do **EBD_SUPERINTENDENT** (`403 EBD_SUPERINTENDENT_REQUIRED`). Transferir encerra a matrícula antiga (`TRANSFERRED`) e abre outra na classe destino. **Registrar saída** (`WITHDRAWN`) pede a data e aceita um **comentário** opcional (até 500 caracteres, ex.: o motivo), gravado em `ebd_enrollments.left_note`, mostrado na classe e no histórico do aluno e levado à auditoria `EBD_WITHDRAWN`.
- **RN-24.4** **Alunos** (decisão de 04/12/2026). **Todo membro é aluno:** cada membro não excluído tem o seu registro `MEMBER`, criado com o membro (gatilho no banco) — não há cadastro de membro como aluno (`POST /ebd/students` com `memberId` → `400`). O aluno membro usa nome, nascimento e telefone do cadastro de membros (sem cópia); membro inativo é aluno inativo (não matricula: `422 EBD_STUDENT_INACTIVE`) e membro excluído sai da lista. Nele a EBD muda só situação e observações (os dados pessoais seguem RN-24.5). **“Novo aluno” cadastra só quem não é membro, em dois tipos separados:** **criança** (`CHILD`) — menor de 12 anos no cadastro, nascimento obrigatório (`422 EBD_CHILD_BIRTH_REQUIRED`; 12 anos ou mais → `422 EBD_CHILD_TOO_OLD`), responsável (nome e telefone, ou membro responsável) **e** consentimento registrado (`guardian_consent_at`, LGPD art. 14) → senão `422 EBD_GUARDIAN_REQUIRED`; **visitante** (`VISITOR`) — 12 anos ou mais, nascimento opcional, sem responsável (menor de 12 → `422 EBD_VISITOR_IS_CHILD`). A idade decide o tipo no cadastro e quando o tipo muda: a criança que faz 12 anos continua criança até alguém mudar o tipo.
- **RN-24.10** **Professor é membro** (decisão de 04/12/2026): a classe recebe professores e auxiliares entre os **membros ativos** da igreja, com ou sem acesso ao sistema (`422 INVALID_REFERENCE` fora disso). Para ver a classe e fazer a chamada, o membro precisa de um acesso com o perfil EBD_TEACHER **vinculado ao cadastro de membro**. A aula registra quem ensinou como membro; o padrão é o membro vinculado a quem registra.
- **RN-24.5** **Edição do membro pela EBD** (`ebd:edit-member`): nome, nascimento, sexo, telefone e e-mail, **somente de membros que são alunos da EBD** (decisão de 04/12/2026). Aluno sem membro vinculado → `422 EBD_STUDENT_NOT_MEMBER`; outros campos do membro → `400`. Auditado como `MEMBER_UPDATED` com `source: "ebd"`.
- **RN-24.6** **Aulas:** uma por classe e data (`409 EBD_LESSON_DUPLICATE`); data dentro do período; marcar como realizada (`hold`) só aula planejada e não futura (salvo `allowFutureDates`); cancelar exige motivo e tira a aula das contas. Data de aula realizada ou cancelada não muda.
- **RN-24.7** **Chamada:** só em aula realizada (`422 EBD_LESSON_NOT_HELD`) e só de quem estava matriculado na classe **na data da aula** (`422 EBD_STUDENT_NOT_ENROLLED`). A tela começa sem marcação; **finalizar** registra quem não foi marcado como **falta**. Corrigir chamada finalizada é permitido e auditado com antes/depois por aluno. Visitantes sem cadastro entram só como contagem.
- **RN-24.8** **Frequência** = presenças ÷ (presenças + faltas), só aulas realizadas; falta justificada fica fora do denominador, mas conta como “sem presença” na sequência de faltas seguidas. **Alerta de faltas seguidas** a partir do limiar da igreja (`tenant_settings.ebd_absence_alert_min`, 1 a 20, padrão 3; alterado com `ebd:settings`).
- **RN-24.9** **Anotações:** leem o autor, os professores da classe da anotação e quem tem `ebd:notes-read-all` (leitura de anotação alheia é auditada como `EBD_NOTE_READ`, sem o texto). Só o autor edita; remove o autor ou quem tem `ebd:notes` **e** `ebd:notes-read-all`. A auditoria nunca grava o texto das anotações nem o nascimento e o telefone dos alunos.

**Back-end**
| Método | Rota | Permissão |
|---|---|---|
| GET / POST | `/ebd/periods` | `ebd:read` / `ebd:manage` |
| PUT · POST | `/ebd/periods/:id` · `/ebd/periods/:id/{activate,close,reopen}` | `ebd:manage` |
| GET | `/ebd/classes` · `/ebd/classes/:id` | `ebd:read` |
| POST / PUT | `/ebd/classes[/:id]` · `PUT /ebd/classes/:id/teachers` · `GET /ebd/teacher-options` | `ebd:manage` |
| GET | `/ebd/classes/:id/summary` · `/ebd/students/:id/progress` · `/ebd/alerts/absences` | `ebd:report` |
| GET | `/ebd/students` · `/ebd/students/:id` | `ebd:read` |
| GET | `/ebd/students?kind=MEMBER\|VISITOR\|CHILD` | `ebd:read` |
| POST / PUT | `/ebd/students[/:id]` (POST só `VISITOR` ou `CHILD`) | `ebd:manage` |
| GET | `/ebd/members/lookup?q` | `ebd:lookup-members` |
| GET / PUT | `/ebd/students/:id/member` | `ebd:edit-member` |
| POST | `/ebd/enrollments` · `/ebd/enrollments/:id/{transfer,withdraw}` | `ebd:manage` |
| GET | `/ebd/lessons` · `/ebd/lessons/:id` | `ebd:read` |
| POST / PUT | `/ebd/lessons[/:id]` · `/ebd/lessons/:id/{hold,cancel}` · `PUT /ebd/lessons/:id/attendance` | `ebd:attendance` |
| GET / PUT | `/ebd/settings` | `ebd:read` / `ebd:settings` |
| GET | `/ebd/students/:id/notes` | `ebd:read` + (`ebd:notes` ou `ebd:notes-read-all`) |
| POST · PUT · DELETE | `/ebd/students/:id/notes` · `/ebd/notes/:id` | `ebd:notes` |

Auditoria: `EBD_PERIOD_CREATED/UPDATED/CLOSED/REOPENED`, `EBD_CLASS_CREATED/UPDATED`, `EBD_TEACHER_ASSIGNED/REMOVED`, `EBD_STUDENT_CREATED/UPDATED`, `EBD_ENROLLED`, `EBD_TRANSFERRED`, `EBD_WITHDRAWN`, `EBD_LESSON_CREATED/UPDATED/HELD/CANCELLED`, `EBD_ATTENDANCE_RECORDED/CLOSED/CORRECTED`, `EBD_SETTINGS_UPDATED`, `EBD_NOTE_CREATED/UPDATED/REMOVED/READ`.

**Front-end** — `/ebd` (“Escola Bíblica”): visão das classes do período (alunos, próxima aula, alertas; “minhas classes” para o professor); aba **Alunos** com filtro por tipo (Todos, Membros, Visitantes, Crianças) e os botões **Novo visitante** e **Nova criança**; página da classe (alunos, aulas, frequência, professores escolhidos entre os membros, com busca e a indicação “sem acesso ao sistema”); página da aula com a chamada; página do aluno (dados, responsável, matrícula, evolução, anotações e o bloco “Cadastro do membro” para quem tem `ebd:edit-member`); alertas de faltas; ajustes. Quem só tem perfis da EBD entra direto nela e vê só ela no menu. O Secretário (padrão) consulta sem ações de escrita.

**Aceite**

- Dado professor da classe Juvenis, então ele não vê a classe Adultos nem os alunos dela (`404`).
- Dado aluno de 11 anos, então a matrícula na classe 12–17 → `422 EBD_AGE_OUT_OF_RANGE`; com 12 anos completos na data, aceita.
- Dado administrador (sem perfil de superintendente) movendo aluno para a classe de novos convertidos, então `403 EBD_SUPERINTENDENT_REQUIRED`.
- Dado chamada finalizada com 2 alunos sem marcação, então os 2 ficam com falta.
- Dado visitante de 10 anos sem responsável ou sem consentimento, então `422 EBD_GUARDIAN_REQUIRED`.
- Dado período encerrado, então criar aula ou lançar chamada nele → `409 EBD_PERIOD_CLOSED` (API e SQL).

---

### F25 — Escala do mês (calendário de atividades)

**Objetivo:** montar a escala mensal da igreja no modelo do calendário de atividades em papel: dirigente e mensagem de cada culto regular e a lista de atividades e lembretes do mês, com responsável opcional, e gerar o PDF com o cabeçalho da igreja (RN-1.8).

**Modelo:** `ministries` (catálogo da igreja: descrição única ignorando caixa e acento, ativo/inativo), `regular_services` (cultos regulares: nome, `weekday` 0 = domingo … 6 = sábado, `starts_at`, ativo, `has_message` (tem mensagem), ordem; um culto por dia e horário), `schedule_months` (chave igreja + ano + mês; avisos do mês até 1000 caracteres; `version`; quem gravou e quando) e `schedule_entries` (`kind` `SERVICE` culto regular, `EVENT` atividade ou `REMINDER` lembrete; data dentro do mês [DB]; horário; culto regular; descrição; destaque até 40 caracteres; ministério responsável; dirigente e preletor até 120; ordem). `SERVICE` tem data e não tem ministério; `EVENT` tem data e não tem destaque; `REMINDER` não tem data, horário, culto nem destaque [DB]; um culto regular aparece no máximo uma vez por data [DB]. FKs compostas por igreja; RLS nas quatro tabelas.

**Regras**

- **RN-25.1** **Cultos regulares** ficam nos parâmetros da igreja (Configurações › Cultos, `tenant-settings:write`): nome, dia da semana, horário, **entra na escala** (padrão sim), **tem mensagem** (padrão sim) e ativo; a ordem da lista é a de exibição. Dois cultos no mesmo dia e horário → `422 DUPLICATE_SLOT`. Salvar substitui a lista inteira e audita `REGULAR_SERVICES_UPDATED` com antes/depois. Remover ou inativar um culto **não** apaga as escalas gravadas. **Culto fora da escala** (07/12/2026, para reuniões sem dirigente por data, como o encontro das organizações): não gera datas na escala do mês nem tabela no PDF, a API recusa escalá-lo (`422 SERVICE_NOT_IN_SCHEDULE`) e ele continua na relação “CULTOS REGULARES” do PDF; o que já tinha sido gravado dele continua, como nos cultos inativados. Na tela, “Tem mensagem” fica desabilitado quando o culto não entra na escala.
- **RN-25.2** **Datas geradas:** a escala de um mês traz uma linha para cada data do mês em que cai um culto regular **ativo**, na ordem dos cultos, já com o que foi gravado (destaque, dirigente e mensagem). Só as linhas preenchidas são gravadas. Linha gravada de culto depois removido continua aparecendo com os nomes gravados (só leitura) até a próxima gravação do mês.
- **RN-25.3** **Cultos regulares não têm ministério**; o **destaque** (ex.: “EBD”, “Ceia”) sai antes do dirigente no PDF (“EBD – Dc. Fulano”); sem dirigente, sai só o destaque, sem o travessão (“EBD”). Dirigente e mensagem (preletor) são opcionais. **Culto sem mensagem** tem só destaque e dirigente: a tela não mostra o campo Mensagem e a API recusa preletor nele (`422 SERVICE_WITHOUT_MESSAGE`); no PDF o grupo do culto tem só a coluna DIRIGENTE.
- **RN-25.4** **Atividades e lembretes** (decisão de 07/12/2026, no lugar das “programações” com dirigente e preletor): **atividade** tem data dentro do mês, horário opcional, descrição e responsável opcional; **lembrete** tem descrição e responsável opcional, sem data. O responsável é um ministério do catálogo (ativo; um inativo só se já estava no mês). Lembretes ficam na ordem em que foram lançados. Ministério inválido, culto regular que não cai naquele dia da semana ou data fora do mês → `422 INVALID_REFERENCE` / `422 OUT_OF_MONTH`; o mesmo culto duas vezes na mesma data → `422 DUPLICATE_SERVICE`.
- **RN-25.5** **Gravação do mês inteiro** com versão otimista (`version` 0 quando o mês ainda não existe): versão diferente → `409 STALE_VERSION`. Audita `SCHEDULE_SAVED` (entidade `schedule_month`, id `AAAA-MM`) com antes/depois.
- **RN-25.6** **Ministérios** são um catálogo (F05, `:catalog` = `ministries`, `catalogs:write`): com uso em alguma escala só inativam (`409 IN_USE` para excluir).
- **RN-25.7** **Sugestões de nomes:** a tela sugere, ao digitar dirigente e preletor, os nomes já usados nas escalas da igreja (texto livre; não exige cadastro de membro).
- **RN-25.8** **PDF**: título “Calendário de Atividades SIGLA – MÊS/ANO”, em que a sigla são as iniciais do nome da igreja sem preposições (“Igreja Batista Getsêmani” → IBG); arquivo com o mesmo nome, trocando a barra por hífen (“Calendário de Atividades IBG – DEZEMBRO-2026.pdf”). Sem a linha “Período” do cabeçalho (o mês já está no título). Avisos do mês num **quadro com borda**, para destaque (07/12/2026); **uma tabela por dia da semana** (segunda a sábado e, por último, domingo), como o calendário em papel: uma linha por data e, para cada culto do dia em ordem de horário, um grupo de colunas com o nome do culto no cabeçalho (ex.: MANHÃ, NOITE) e, abaixo, DIRIGENTE (com o destaque) e MENSAGEM, e o quadro “ATIVIDADES / LEMBRETES”, uma linha por item: primeiro as atividades por data (“**dd/mm às HH:MM –** Descrição (Responsável);”), depois os lembretes (“Descrição (Responsável);”); o último item termina com ponto. Sem atividades e lembretes, o quadro não aparece. Por último, o quadro “CULTOS REGULARES”: os cultos **ativos** da igreja, inclusive os que não entram na escala (Configurações › Cultos), uma linha por dia da semana na mesma ordem das tabelas, em ordem de horário (“**Domingo:** Culto da manhã às 09:00; Culto da noite às 18:00.”); sem cultos ativos, o quadro não aparece. Mês sem escala gravada sai com as datas em branco.
- **RN-25.9** **Acesso padrão** (§5.2, módulo `schedule` em §5.3; decisão de 07/12/2026): administrador, presidente e o perfil **Educação religiosa** (`RELIGIOUS_EDUCATION`, criado para isso e que, pelo padrão, só tem a escala) montam e gravam (`schedule:write`); secretário, tesoureiro e fiscal consultam e baixam o PDF (`schedule:read`); perfis da EBD sem acesso. Tudo ajustável na tela “Acesso dos perfis”, exceto o administrador. Quem só tem a escala entra direto em `/schedule`.

**Back-end**
| Método | Rota | Permissão |
|---|---|---|
| GET | `/schedule/:year/:month` (datas dos cultos, atividades, lembretes, ministérios e sugestões) | `schedule:read` |
| PUT | `/schedule/:year/:month` `{ version, notes, services[{date, regularServiceId, tag, leader, speaker}], events[{date, startsAt, title, ministryId?}], reminders[{title, ministryId?}] }` | `schedule:write` |
| GET | `/schedule/:year/:month/report` (PDF) | `schedule:read` |
| GET / PUT | `/settings/regular-services` (`{ services[{id?, name, weekday, startsAt, active, hasMessage}] }`, até 30; `hasMessage` padrão `true`) | `tenant-settings:write` |
| GET / POST / PUT / DELETE | `/settings/catalogs/ministries[/:id]` | `catalogs:read` / `catalogs:write` |

A exportação da igreja (RN-1.5) inclui as abas “Escala do mês” e “Cultos regulares” e os ministérios em “Cadastros auxiliares”.

**Front-end** — `/schedule` (“Escala do mês”, menu depois de Atas): navegação entre meses (`?month=AAAA-MM`), avisos do mês, **Cultos regulares** agrupados por data (Destaque, Dirigente e Mensagem, com sugestões de nomes), **Atividades e lembretes** (atividade: data, horário, descrição e responsável; lembrete: descrição e responsável; adicionar e remover), “Salvar escala”, aviso de alterações não salvas (inclusive ao trocar de mês) e “Baixar PDF” (pede para salvar antes). Sem `schedule:write` a tela fica só leitura e mantém o PDF. Sem cultos cadastrados, a tela orienta o administrador para Configurações › Cultos (aba nova com nome, dia da semana, horário, “Tem mensagem”, ativo, subir/descer e remover). Ministérios em Configurações › Catálogos.

**Aceite**

- Dado culto “Culto de doutrina” às quartas 19:30, então a escala de dezembro/2026 traz 02, 09, 16, 23 e 30/12.
- Dado atividade ou lembrete sem responsável, então grava; com ministério de outra igreja, `422 INVALID_REFERENCE`; lembrete com data → `400`.
- Dado duas pessoas editando o mesmo mês, então a segunda gravação recebe `409 STALE_VERSION`.
- Dado tesoureiro, então vê a escala e baixa o PDF, mas `PUT /schedule/...` → `403`.
- Dado culto regular removido, então a escala já gravada continua com os nomes no PDF.
- Dado “Encontro das organizações” (sexta 19:00) fora da escala, então a escala do mês não tem as sextas, `PUT` com ele → `422 SERVICE_NOT_IN_SCHEDULE`, o PDF não tem a tabela SEXTA-FEIRA e a relação de cultos regulares traz “Encontro das organizações às 19:00”.
- Dado culto “Manhã” sem mensagem, então a escala não pede mensagem, `PUT` com preletor nele → `422 SERVICE_WITHOUT_MESSAGE` e o grupo dele no PDF tem só a coluna DIRIGENTE.

---

## 8. Mapa v1 → v2 das rotas (para a migração do front e de integrações)

| v1                                                                                    | v2                                                                                                                                     |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------- |
| `POST /auth/login`, `/auth/password/*`                                                | Supabase Auth (front) + `GET /me`                                                                                                      |
| `/users` (CRUD)                                                                       | `/team`, `/team/invitations`, `/team/users/:membershipId/roles                                                                         | status                                                                                                 | member` |
| `/members`, `/members/paginated`, `/members/search`                                   | `GET /members` (+ `/members/lookup`)                                                                                                   |
| `/members/contributors/*`                                                             | `/members/contributors/year`, `/members/contributors/year/report` (só anual)                                                           |
| `/domain/{payment-methods,contribution-types,member-types,expense-categories}`        | `/settings/catalogs/:catalog` (listas curtas em `/catalogs/…` e `/catalogs/member-types`)                                              |
| `/contributions/paginated`, `/weekly/report`                                          | `GET /contributions`, `GET /contributions/report`                                                                                      |
| `DELETE /contributions/:id`                                                           | `DELETE /contributions/:id` com `{ voidReason, version }` (cancelamento lógico)                                                        |
| `/expenses/paginated`, `/monthly/report`                                              | `GET /expenses`, `GET /expenses/monthly-report`                                                                                        |
| `/expenses/monthly/opening-balance[/close                                             | /reopen]`                                                                                                                              | `/monthly-closings/:year/:month/{opening-balance,cash-on-hand/:weekStart,cash-transfers,close,reopen}` |
| `/payables/paginated`, `POST /payables/:id/payments`, `DELETE /payables/:id/payments` | `GET /payable-occurrences`, `POST /payable-occurrences/:id/payments`, `POST /payments/:id/reverse`                                     |
| `/dashboard/summary`, `/payment-methods`, `/collection-percentage`                    | `/dashboard/summary`, `/dashboard/series`, `/settings/fees/calculate`                                                                  |
| — (novos na v2)                                                                       | `/profile`, `/tenant/*`, `/documents/*` (F23), `/ebd/*` (F24), `/schedule/*` e `/settings/regular-services` (F25), `/platform/*` (F21) |

---

## 9. Catálogo de erros

| Código                                                                                                                                                                                     | HTTP    | Quando                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_ERROR`                                                                                                                                                                         | 400     | Corpo/parâmetros inválidos (Zod), com `errors[]` por campo                                                                       |
| `IDEMPOTENCY_KEY_REQUIRED`, `TENANT_REQUIRED`                                                                                                                                              | 400     | `POST` financeiro sem chave; rota de igreja sem `X-Tenant-Id`                                                                    |
| `UNAUTHENTICATED`                                                                                                                                                                          | 401     | JWT ausente/inválido/expirado                                                                                                    |
| `FORBIDDEN`                                                                                                                                                                                | 403     | Sem a permissão da rota                                                                                                          |
| `MFA_REQUIRED`                                                                                                                                                                             | 403     | Perfil exige MFA e o JWT não é `aal2`                                                                                            |
| `MEMBERSHIP_INACTIVE`                                                                                                                                                                      | 403     | Associação não `ACTIVE`                                                                                                          |
| `SELF_CHANGE_FORBIDDEN`                                                                                                                                                                    | 403     | Alterar a própria situação                                                                                                       |
| `CASCADE_REOPEN_NOT_ALLOWED`, `EBD_SUPERINTENDENT_REQUIRED`                                                                                                                                | 403     | Reabertura em cascata sem ser TENANT_ADMIN ou com a opção desligada; mover aluno de/para classe especial sem ser superintendente |
| `INVITATION_EMAIL_MISMATCH`                                                                                                                                                                | 403     | E-mail do convite ≠ e-mail do usuário                                                                                            |
| `PLATFORM_FORBIDDEN`                                                                                                                                                                       | 403     | Quem chama `/platform/*` não é ADMIN global ativo (a API responde `FORBIDDEN`)                                                   |
| `NOT_FOUND` e `*_NOT_FOUND`                                                                                                                                                                | 404     | Inclui recurso de outra igreja, igreja sem associação e item fora do alcance do professor da EBD                                 |
| `INVITATION_EXPIRED`                                                                                                                                                                       | 410     | Convite vencido, revogado ou já usado (o `status` da prévia detalha)                                                             |
| `SLUG_TAKEN`, `DUPLICATE_DESCRIPTION`, `DUPLICATE_NAME`, `DUPLICATE_PERIOD`, `DOCUMENT_DUPLICATE`, `EBD_STUDENT_EXISTS`, `EBD_LESSON_DUPLICATE`                                            | 409     | Unicidade                                                                                                                        |
| `POSSIBLE_DUPLICATE`                                                                                                                                                                       | 409     | Membro parecido (`candidates[]`, RN-6.2) ou contribuição igual ativa (RN-8.11); repetir com `force=true`                         |
| `IN_USE`, `MEMBER_HAS_ACCESS`, `MEMBER_ALREADY_LINKED`, `ALREADY_HAS_ACCESS`, `INVITATION_PENDING`                                                                                         | 409     | Vínculo existente                                                                                                                |
| `LAST_TENANT_ADMIN`                                                                                                                                                                        | 409     | A igreja ficaria sem TENANT_ADMIN ativo                                                                                          |
| `LAST_PLATFORM_ADMIN`, `PLATFORM_SELF_CHANGE`, `ALREADY_PLATFORM_ADMIN`, `PLATFORM_INVITATION_READONLY`                                                                                    | 409     | Plataforma                                                                                                                       |
| `TENANT_HAS_ADMIN`                                                                                                                                                                         | 409     | Convite de TENANT_ADMIN pela plataforma, mas a igreja já tem um ativo                                                            |
| `TENANT_CANCELLED_IRREVERSIBLE`                                                                                                                                                            | 409     | Tentativa de mudar o status de igreja cancelada                                                                                  |
| `CANCEL_ALREADY_REQUESTED`, `CANCEL_NOT_REQUESTED`                                                                                                                                         | 409     | Pedido de cancelamento da igreja (RN-1.6)                                                                                        |
| `MONTH_CLOSED`, `MONTH_ALREADY_CLOSED`, `MONTH_NOT_CLOSED`                                                                                                                                 | 409     | Situação do mês                                                                                                                  |
| `PREVIOUS_MONTH_OPEN`, `LATER_MONTH_CLOSED`                                                                                                                                                | 409     | Ordem de fechamento/reabertura                                                                                                   |
| `STALE_VERSION`                                                                                                                                                                            | 409     | Edição sobre versão antiga (todos os módulos)                                                                                    |
| `EXPENSE_FROM_PAYABLE`, `CONTRIBUTION_VOIDED`, `EXPENSE_VOIDED`, `ALREADY_VOIDED`                                                                                                          | 409     | Estado do lançamento                                                                                                             |
| `ALREADY_PAID`, `OCCURRENCE_NOT_OPEN`, `OCCURRENCE_NOT_PAID`, `PAYMENT_REVERSED`, `PAYABLE_INACTIVE`, `PAYABLE_ALREADY_ACTIVE`                                                             | 409     | Estado da conta, da ocorrência ou do pagamento                                                                                   |
| `DOCUMENT_PROCESSING`, `MINUTE_ALREADY_CONFIRMED`                                                                                                                                          | 409     | Estado do documento ou da ata                                                                                                    |
| `EBD_PERIOD_CLOSED`, `EBD_PERIOD_NOT_PLANNED`, `EBD_PERIOD_NOT_CLOSED`, `EBD_ALREADY_ENROLLED`, `EBD_ENROLLMENT_NOT_ACTIVE`, `EBD_LESSON_NOT_PLANNED`, `EBD_LESSON_CANCELLED`              | 409     | Estado na EBD                                                                                                                    |
| `IDEMPOTENCY_IN_PROGRESS`                                                                                                                                                                  | 409     | Mesma chave ainda em processamento                                                                                               |
| `MEMBER_REQUIRED`, `INVALID_REFERENCE`, `FUTURE_DATE_NOT_ALLOWED`, `MEMBER_NOT_LINKED`, `CONFIRMATION_REQUIRED`                                                                            | 422     | Regra de negócio                                                                                                                 |
| `OPENING_UNDEFINED`, `REASON_REQUIRED`, `MONTH_IN_FUTURE`, `INVALID_WEEK`, `WEEK_IN_FUTURE`, `DATE_OUTSIDE_PERIOD`                                                                         | 422     | Fechamento, abertura, conferência e transferências                                                                               |
| `PAYABLE_TYPE_IMMUTABLE`, `OCCURRENCE_HORIZON_EXCEEDED`, `PAYMENT_RECEIPT_REQUIRED`, `PAYMENT_EXPENSE_INVALID`                                                                             | 422     | Contas a pagar                                                                                                                   |
| `ATTACHMENT_INVALID`, `ATTACHMENT_TOO_LARGE`, `ATTACHMENT_LIMIT_EXCEEDED`                                                                                                                  | 422     | Anexos                                                                                                                           |
| `DOCUMENT_INVALID`, `DOCUMENT_TOO_LARGE`, `DOCUMENT_TEXT_UNAVAILABLE`, `MINUTE_NOT_CONFIRMABLE`                                                                                            | 422     | Atas e documentos                                                                                                                |
| `EBD_*` (ex.: `EBD_AGE_OUT_OF_RANGE`, `EBD_AGE_UNKNOWN`, `EBD_GUARDIAN_REQUIRED`, `EBD_STUDENT_NOT_ENROLLED`, `EBD_LESSON_NOT_HELD`, `EBD_LESSON_OUT_OF_PERIOD`, `EBD_STUDENT_NOT_MEMBER`) | 422     | Regras da EBD (F24)                                                                                                              |
| `IDEMPOTENCY_KEY_REUSED`, `REPORT_RANGE_TOO_LARGE`                                                                                                                                         | 422     | —                                                                                                                                |
| `TENANT_SUSPENDED`, `TENANT_CANCELLED`                                                                                                                                                     | 423     | Status do tenant (§4.2)                                                                                                          |
| `RATE_LIMITED`                                                                                                                                                                             | 429     | Limite de taxa                                                                                                                   |
| `PLAN_LIMIT_REACHED`                                                                                                                                                                       | 402     | Fase de cobrança                                                                                                                 |
| `*_STORAGE_ERROR`, `*_UNAVAILABLE`                                                                                                                                                         | 500/503 | Falha do Storage ou de consulta (sem dados parciais)                                                                             |
| `INTERNAL`                                                                                                                                                                                 | 500     | Inesperado (sem detalhes ao cliente; `requestId` para suporte)                                                                   |

---

## 10. Eventos de auditoria (`audit_log.action`)

`TENANT_CREATED` (gravado pela plataforma na criação), `TENANT_UPDATED`, `TENANT_SETTINGS_UPDATED`, `TENANT_LOGO_UPDATED`, `TENANT_EXPORT_REQUESTED`, `TENANT_CANCEL_REQUESTED`, `TENANT_CANCEL_REQUEST_WITHDRAWN`, `TENANT_ROLE_ACCESS_UPDATED`, `DASHBOARD_CARD_UPDATED` · `PROFILE_UPDATED`, `PROFILE_AVATAR_UPDATED`, `PROFILE_AVATAR_REMOVED` · `invitation.created`, `invitation.resent`, `invitation.revoked`, `membership.roles_changed`, `membership.status_changed` · `CATALOG_CREATED`, `CATALOG_UPDATED`, `CATALOG_DELETED` · `MEMBER_CREATED`, `MEMBER_UPDATED`, `MEMBER_DELETED` · `CONTRIBUTION_CREATED`, `CONTRIBUTION_UPDATED`, `CONTRIBUTION_VOIDED` · `EXPENSE_CREATED`, `EXPENSE_UPDATED`, `EXPENSE_VOIDED` · `ATTACHMENT_REMOVED` · `OPENING_SET`, `OPENING_ADJUSTED`, `OPENING_CARRIED_OVER`, `CASH_ON_HAND_SET`, `CASH_ON_HAND_UPDATED`, `CASH_ON_HAND_REMOVED`, `CASH_DEPOSIT_CREATED`, `CASH_WITHDRAWAL_CREATED`, `CASH_TRANSFER_UPDATED`, `CASH_TRANSFER_REMOVED`, `MONTH_CLOSED`, `MONTH_REOPENED` · `PAYABLE_CREATED`, `PAYABLE_UPDATED`, `PAYABLE_DEACTIVATED`, `PAYABLE_REACTIVATED`, `PAYABLE_OCCURRENCES_GENERATED`, `PAYABLE_OCCURRENCE_CANCELED`, `PAYMENT_CREATED`, `PAYMENT_REVERSED` · `FEE_RULES_UPDATED` · `DOCUMENT_UPLOADED`, `DOCUMENT_REMOVED`, `MINUTE_CREATED`, `MINUTE_UPDATED`, `MINUTE_CONFIRMED`, `MINUTE_REMOVED` · `EBD_*` (lista em F24) · `SCHEDULE_SAVED`, `REGULAR_SERVICES_UPDATED` (F25) · **`platform_audit_log.action`** (log próprio e append-only da plataforma; os eventos que tocam uma igreja também vão ao `audit_log` dela): `platform.tenant.created, platform.tenant.admin_invitation_issued, platform.tenant.admin_invitation_revoked, platform.tenant.status_changed, platform.admin.added, platform.admin.status_changed, platform.admin.removed`. A tela de auditoria traduz todos os nomes para rótulos em português.

---

## 11. Estratégia de testes

| Camada                        | O que cobre                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Ferramentas                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Banco e carga                 | Esquema final; preflight que **bloqueia** dado inválido; carga; usuários; reconciliação; guards, RLS, último TENANT_ADMIN/ADMIN global, separação ADMIN global × TENANT_ADMIN (`ibg_platform` sem acesso a dados de negócio), convite por link, auditoria imutável; reset + recarga idempotentes; ausência de resquícios de coexistência                                                                                                                                                                                                                                                                                                                                                                                                                                   | `etl/tests/run.sh` (já existente; 10 etapas)                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Domínio (unitário)            | Mês fechado, obrigatoriedade de membro, arredondamento (`HALF_UP_2`, `LEGACY_CENTS_09`, base zero), vencimento 31 → fevereiro/bissexto, situação de ocorrência, permissões por união de perfis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Vitest/Jest, ≥ 90% nas regras financeiras                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Integração (API + banco real) | Cada caso de uso numa transação, RLS ativa, traduções de erro do banco                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Implementado:** `test/helpers/api-harness.cjs` sobe a API real (`dist/`) sobre um banco descartável em memória (PGlite) com **todas** as migrations de `supabase/migrations/` e um Supabase falso local (JWKS, login por senha, Auth admin, Storage). Cada pool conecta com o role da sua URL (`ibg_api`, `ibg_platform` ou dono). `test/helpers/seed.cjs` cria pela API os dados de todos os módulos. Suítes: `contributions-void`, `platform-db`, `ebd-member-edit` e as de isolamento |
| Isolamento entre tenants      | §4.4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **Implementado:** `test/isolation.test.cjs` (tabelas lidas do catálogo, rotas lidas dos controllers, ids de B pedidos por A, referência cruzada, `ibg_platform` sem tabelas de negócio). Obrigatória; bloqueia o merge                                                                                                                                                                                                                                                                     |
| Contrato                      | OpenAPI gerado = cliente commitado                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| E2E (Playwright)              | **Implementado** (`frontend/e2e/*.e2e.ts`, `npm run e2e` no front, após `npm run build` no back): menu e telas de cada um dos 7 perfis, inclusive URL digitada sem permissão; URL de outra igreja negada; seletor de igreja; acesso por igreja (§5.3) mudando o menu; contribuição com aviso de duplicidade e cancelamento com motivo; despesa; conta a pagar paga com comprovante e estornada; relatório mensal; fechar e reabrir o mês; convite e aceite; pedido de cancelamento visto pela plataforma; exportação; primeiro acesso com cadastro do MFA (tutorial, QR das lojas, código errado e certo); atas (busca, envio, leitura); EBD (chamada do professor, Secretário só lê, superintendente altera só aluno); membros; contribuintes do ano; perfil e foto; sair | Playwright + `backend/test/e2e-server.cjs` (API real, banco em memória, Supabase falso, portas 3999/54399; front na configuração `e2e`, porta 4300). Nenhum serviço externo                                                                                                                                                                                                                                                                                                                |
| Homologação                   | Os 12 cenários do Apêndice F, ajustados às decisões do §1, executados em staging com dados migrados                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Roteiro manual + automação parcial                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Carga                         | 50 usuários simultâneos no painel e listagens com 1 M de linhas financeiras                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | k6                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**Pipeline de CI:** lint → testes de domínio → `etl/tests/run.sh` → build do back → integração e isolamento (`node --test test/*.test.cjs`, sem banco externo) → geração/verificação do OpenAPI → build do front → E2E local (`npm run e2e`) → E2E em staging.

**Comandos:** back — `npm run build && node --test test/*.test.cjs`; front — `npx ng test --watch=false` e `npm run e2e` (na primeira vez, `npx playwright install chromium`).

---

## 12. Definição de pronto (por feature)

1. Regras RN-x implementadas e cobertas por teste unitário; travas [DB] cobertas por teste de integração.
2. Endpoints no OpenAPI com exemplos e códigos de erro; cliente regenerado.
3. Permissões declaradas em `permissions.ts` e conferidas por teste (cada perfil × rota).
4. Escrita auditada na mesma transação; `reason` onde exigido.
5. Totais e paginação sobre todo o filtro; dinheiro como string decimal; datas no fuso do tenant.
6. Front: estados de carregando, vazio, erro e sem permissão; teclado e leitor de tela (WCAG AA); _responsivo_ até 360 px.
7. Teste de isolamento entre tenants para as rotas novas (entram sozinhas na suíte; rota com `:id` exige fixture em `idRouteFixtures()`); E2E do fluxo principal em `frontend/e2e/`.
8. Sem consulta fora de `withTenantTx`; sem `service_role` na API.

---

## 13. Ordem de construção

| Etapa                      | Entregas                                                                                                                                                                  | Depende de |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **0 — Fundação**           | Repositório, CI (`etl/tests/run.sh`), F00, banco de staging com as migrations aplicadas, suíte de isolamento esqueleto                                                    | —          |
| **1 — Acesso**             | F02 (login, aceite de convite, MFA), F04, F01 (configurações da igreja), F03; mínimo de F21 para **criar a primeira igreja e o convite** (sem ele ninguém entra)          | 0          |
| **2 — Cadastros**          | F05, F06, F07, F11 (anexos)                                                                                                                                               | 1          |
| **3 — Financeiro**         | F08, F10, F12, F13, F09                                                                                                                                                   | 2          |
| **4 — Contas**             | F14, F15, F16                                                                                                                                                             | 3          |
| **5 — Visão e controle**   | F17, F18, F19, F20                                                                                                                                                        | 3–4        |
| **6 — Migração e piloto**  | Ensaios repetidos da carga em staging com dumps reais (runbook §3.4, `etl.reconcile()` sem divergência), homologação, piloto com 1–2 igrejas, corte (`etl/run.sh freeze`) | 1–5        |
| **7 — Plataforma**         | F21 completo (administradores, auditoria, painel de uso), F22 (nova migration), limites por plano, exportação/LGPD completas, rotina de cancelamento de igreja            | 6          |
| **8 — Atas e documentos**  | F23 fase A (envio, cadastro manual, texto do PDF, busca) — **pronta**; fase B (leitura por IA)                                                                            | 2          |
| **9 — EBD**                | F24 fase 1 (piloto com uma classe antes de abrir a todas) — **pronta**; fase 2 (promoção em lote, PDF, resumo semanal, material de apoio)                                 | 1          |
| **10 — Acesso por igreja** | §5.3 (tela “Acesso dos perfis”) — **pronta**                                                                                                                              | 1          |
| **11 — Escala do mês**     | F25 (cultos regulares, escala, ministérios, PDF) — **pronta**                                                                                                             | 1, 2       |

**Reconciliação (critério de aceite do corte):** `etl.reconcile()` já automatiza contagens, somas e diferenças por mês/tipo/membro/categoria; o que ela não cobre é conferido à mão. Diferença zero, ou explicada e documentada, em: contagem por tabela; soma de contribuições por mês × tipo × meio; soma de despesas por mês × categoria (tolerância R$ 0,01 por linha pelo tipo `real`); saldo do mês de todos os meses; contribuintes por mês e ano; base de taxas por mês; ocorrências por situação em data fixa; anexos (contagem, tamanho e amostra de download); usuários ativos × associações com perfis. Dois PDFs históricos comparados lado a lado.

---

## 14. Pendências abertas

| #   | Pendência                                                                                                                                                                                                                                                                                                                            | Quem decide           | Bloqueia                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ----------------------------- |
| 1   | Como a v1 gravou `contributions.date` (query G.2) → `etl.config.contribution_date_mode`                                                                                                                                                                                                                                              | Negócio + dados       | Carga (`etl.load()`)          |
| 2   | Origem do arredondamento “,09” da ASBARE                                                                                                                                                                                                                                                                                             | Tesouraria            | Corte (D-03)                  |
| 3   | Mapeamento ASBARE = 2% / Plano Cooperativo = 5% (D-12)                                                                                                                                                                                                                                                                               | Tesouraria            | F18                           |
| 4   | Definir como o Supabase novo expõe os roles `ibg_api` e `ibg_platform` (senha, pooler) e apontar `SUPABASE_DB_URL` (como `ibg_api`, nunca `postgres`) e `SUPABASE_PLATFORM_DB_URL` (como `ibg_platform`) da API (§4.3)                                                                                                               | Dev/Infra             | Etapa 0                       |
| 5   | Constraints/triggers/colunas reais da v1 (R-01): comparar com a fixture e ajustar `etl/`                                                                                                                                                                                                                                             | Dev                   | Primeiro ensaio com dump real |
| 6   | Revisão dos catálogos derivados do texto (`etl.catalog_review`, R-02)                                                                                                                                                                                                                                                                | Tesouraria            | Corte                         |
| 7   | Revisar aberturas de saldo ≠ fechamento anterior (`MONTH_OPENING_NOT_CHAINED`)                                                                                                                                                                                                                                                       | Tesouraria            | Corte (aviso)                 |
| 8   | Despesas ≥ R$ 131.072 vindas de `real` (`REAL_PRECISION_RISK`)                                                                                                                                                                                                                                                                       | Tesouraria            | Corte (aviso)                 |
| 9   | Provedor de e-mail transacional (**TO DO**: hoje não há envio de e-mail pela API); provedor de cobrança; hospedagem da API/worker                                                                                                                                                                                                    | Produto/Infra         | F20, F22                      |
| 10  | ~~Perfis customizáveis por tenant~~ — **resolvido em 03/12/2026** com o acesso dos perfis por igreja (§5.3); criar perfis novos continua fora do escopo                                                                                                                                                                              | —                     | —                             |
| 11  | Plano para os avisos da carga que o preflight só sinaliza (e-mail inválido, valor com mais de 2 casas, membro sem tipo, lançamento sem membro em tipo que exige)                                                                                                                                                                     | Tesouraria/Secretaria | Corte (aviso)                 |
| 12  | Política de retenção/anonimização por tenant cancelado (prazo e escopo) e termos LGPD                                                                                                                                                                                                                                                | Jurídico              | F01, F21                      |
| 13  | Confirmar que o ADMIN global vê só metadados e contadores de uso (D-21) e a regra de recuperação de igreja sem TENANT_ADMIN (D-22)                                                                                                                                                                                                   | Produto               | F21                           |
| 14  | Envio do link de convite: hoje só cópia manual; e-mail transacional fica como TO DO (o token não pode ficar gravado em claro no outbox)                                                                                                                                                                                              | Produto/Dev           | F02, F04, F21                 |
| 15  | F23 fase B: aprovação do envio das atas à IA (Anthropic) e amostra real de atas                                                                                                                                                                                                                                                      | Produto/Jurídico      | F23 fase B                    |
| 16  | Rotina de cancelamento de igreja a partir do pedido (mudar status, retenção e anonimização)                                                                                                                                                                                                                                          | Produto               | F21 (RN-21.8)                 |
| 17  | Anexos em contribuições (RN-8.1): a API ainda recusa (`attachmentIds` com máximo 0)                                                                                                                                                                                                                                                  | Produto               | F08                           |
| 18  | Aplicar em banco de desenvolvimento descartável as migrations `20261203190000`, `…200000`, `…210000`, `20261204120000`, `20261204130000`, `20261204140000`, `20261204150000`, `20261207100000`, `20261207120000`, `20261207130000`, `20261207140000`, `20261207150000`, `20261207160000`, `20261207170000` e `20261207180000` antes do deploy (testadas em PGlite com todas as migrations) | Dev                   | Deploy                        |

---

## Apêndice A — Exemplo de contrato (contribuição)

`POST /v1/contributions` · headers: `Authorization`, `X-Tenant-Id`, `Idempotency-Key: 6f1c…`

```json
{
  "contributionTypeId": "c0f9…",
  "paymentMethodId": "a3d1…",
  "amount": "250.00",
  "occurredOn": "2026-11-08",
  "memberId": "9b52…",
  "observation": "Dízimo de novembro",
  "attachmentIds": ["e7a4…"]
}
```

`201`

```json
{
  "id": "5d2b…",
  "occurredOn": "2026-11-08",
  "amount": "250.00",
  "member": { "id": "9b52…", "name": "Maria Souza" },
  "type": { "id": "c0f9…", "description": "Dízimo", "category": "TITHE" },
  "method": { "id": "a3d1…", "description": "Pix", "kind": "PIX" },
  "observation": "Dízimo de novembro",
  "status": "ACTIVE",
  "attachmentsCount": 1,
  "version": 1
}
```

Erro (mês fechado):

```json
{
  "type": "https://api.ibg/errors/month-closed",
  "title": "Mês fechado",
  "status": 409,
  "code": "MONTH_CLOSED",
  "detail": "O mês 11/2026 está fechado.",
  "requestId": "01J…"
}
```

## Apêndice B — Estado da validação deste pacote

| Item                                                                                                                                         | Situação                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10 migrations finais aplicadas em banco vazio                                                                                                | **Executadas** em PostgreSQL 16 (com _stubs_ de `auth.users` e dos roles do Supabase)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Equivalência com o esquema pós-contract do fluxo arquivado                                                                                   | **Comparada** (colunas, funções, triggers): só diferem o que é intencional (colunas legadas e funções de coexistência removidas; `NOT NULL` mais estritos; `created_at` nos catálogos)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Carga completa (`etl/tests/run.sh`, 10 etapas)                                                                                               | **Executada com sucesso**: preflight bloqueia valor zero e nada é gravado; carga; asserts de conversão (fuso, `real`, VOIDED, snapshots, pagamentos, anexos, auditoria); usuários; reconciliação sem divergência; guards (`MONTH_CLOSED`, `DELETE_FORBIDDEN`, `MEMBER_REQUIRED`, `LAST_TENANT_ADMIN`, `AUDIT_IMMUTABLE`); RLS entre dois tenants com o role `ibg_api`; **saldo em mãos** (obrigatório para fechar, não negativo, soma no saldo final e no acumulado, trava com o mês); **etapa 7b (`35_assert_platform`)**: criação de igreja só pelo ADMIN global, `ibg_platform` negado em 21 tabelas de negócio e nos schemas `legacy`/`etl`, `ibg_api` sem acesso às funções de plataforma, convite por link (prévia, aceite, uso único, e-mail diferente, revogado, vencido, igreja suspensa/cancelada), `TENANT_HAS_ADMIN`, convite da plataforma limitado a TENANT_ADMIN, TENANT_ADMIN sem poder alterar `status`/`slug`/criar igreja/ler `platform_audit_log`/forjar convite da plataforma, gestão de ADMINs globais só por função, `LAST_PLATFORM_ADMIN`; reset + recarga idempotentes; `freeze` |
| Erros de unaccent em índice e precisão de `real::numeric`                                                                                    | **Verificados** em PostgreSQL 16                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Fluxo in-place anterior (`archive/inplace-expand/`)                                                                                          | Passou na bateria própria antes de ser arquivado; **não faz parte da estratégia atual**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `etl/tools/migrate-users.mjs`, `copy-attachments.mjs`, `etl/load-legacy.sh`                                                                  | Revisados, **não executados** (exigem Supabase/Storage e dump reais)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Esquema real da v1                                                                                                                           | **Não visto**: os testes usam um esquema reconstruído da listagem de colunas (R-01)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Roles `ibg_api` e `ibg_platform` (senhas, pooler), `enable_signup = false` e criação de usuário pela API admin do Auth em Supabase hospedado | **Não testados** (ensaiar em staging)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Endpoints, telas e regras das features                                                                                                       | **Implementados** no back-end (`backend/src/modules`) e no front-end (`frontend/src/app/modules`) até F21, F23 fase A, F24 fase 1 e F25; F20 (e-mail) e F22 pendentes. Cobertura por cenário em `docs/testes/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Todas as migrations (fundação + incrementais) aplicadas em banco vazio                                                                       | **Executadas** em PGlite (Postgres em memória) com _stubs_ de `auth` e `storage`, pela suíte de isolamento (§11)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| API real sobre o banco completo (RLS ativa, roles `ibg_api` e `ibg_platform`)                                                                | **Executada** pelas suítes de integração e isolamento (§11): 152 testes do back passando em 07/12/2026                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| E2E (Playwright)                                                                                                                             | **Executado**: 45 fluxos passando em 07/12/2026 (§11). Correções que a bateria revelou: anular contribuição falhava no banco (`contributions_void_ck`: faltava gravar `voided_at`/`voided_by`); o console da plataforma usava a conexão `ibg_api` e não conseguia executar `v2_platform_*` (criado o `PlatformDb`, §4.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Apêndice C — Visão, princípios e decisões de arquitetura

A v2 deixa de ser “o sistema de uma igreja” e passa a ser uma **plataforma SaaS**: cada igreja (tenant) tem dados, usuários, parâmetros e regras isolados.

**Princípios**

1. **Isolamento primeiro.** Nenhum dado de uma igreja pode ser lido ou alterado por outra; garantido em duas camadas (aplicação + RLS no banco).
2. **Regras explícitas, não textuais.** Nada de descobrir “dízimo” ou “Pix” pelo texto da descrição: catálogos têm atributos tipados.
3. **Histórico financeiro imutável.** Lançamentos não são apagados; são cancelados/estornados, com auditoria.
4. **Servidor é a fonte da verdade.** Validações, totais e permissões vivem no back-end; o front reflete.
5. **Monólito modular.** Um deploy NestJS com módulos delimitados; microserviços só com necessidade comprovada.
6. **Escala por desenho, não por reescrita.** Toda tabela de negócio nasce com `tenant_id` e índices compostos; tarefas pesadas vão para fila.
7. **LGPD desde o início.** Dados de membros de igreja revelam convicção religiosa, dado pessoal sensível (art. 5º, II, LGPD).

**Decisões de arquitetura (complementam D-13 a D-17 do §1)**

| #    | Decisão            | Escolha                                                                                                            | Motivo                                                                                                           |
| ---- | ------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| A-01 | Estilo             | Monólito modular NestJS                                                                                            | Equipe pequena, deploy simples, fronteiras claras para extrair depois                                            |
| A-02 | Multi-tenancy      | Banco único, schema único, `tenant_id` em todas as tabelas + RLS                                                   | Menor custo operacional; escala para milhares de igrejas pequenas                                                |
| A-03 | Acesso ao Postgres | Conexão direta via pooler (Supavisor, _transaction mode_) com `set_config('app.tenant_id', …, true)` por transação | O `supabase-js` com _service role_ **ignora RLS**; a conexão direta permite RLS real como defesa em profundidade |
| A-04 | Identidade         | Supabase Auth (e-mail/senha, convite, recuperação, MFA)                                                            | Remove código próprio de senha/hash/token; convite substitui “senha temporária por e-mail”                       |
| A-05 | Autorização        | Perfis → permissões `recurso:ação`, resolvidas **no servidor a cada requisição** (cache curto)                     | Corrige o perfil desatualizado no JWT da v1 e permite vários perfis                                              |
| A-06 | Seleção de tenant  | Header `X-Tenant-Id` validado contra as associações; subdomínio `igreja.app.com` escolhe o tenant no front         | Um usuário pode pertencer a várias igrejas                                                                       |
| A-07 | Jobs               | `pg-boss` (fila sobre Postgres)                                                                                    | Sem Redis no início; migrável para BullMQ                                                                        |
| A-08 | Arquivos           | Upload direto ao Storage por URL assinada, caminho prefixado por tenant                                            | Tira tráfego pesado do back-end; isolamento por prefixo                                                          |
| A-09 | Contrato           | OpenAPI gerado pelo Nest; cliente Angular gerado                                                                   | Evita divergência front/back (problema recorrente na v1)                                                         |
| A-10 | Dinheiro           | `numeric(14,2)` no banco, string decimal na API; nunca `float`                                                     | Precisão financeira                                                                                              |
| A-11 | Datas              | `date` para datas de negócio; fuso por tenant (padrão `America/Sao_Paulo`)                                         | Elimina a mistura UTC/local da v1                                                                                |

**Modelo de tenant.** Tenant = igreja/organização (slug único, nome, CNPJ opcional, fuso, status). Usuário é global (identidade única por e-mail); o vínculo é a **associação** (`tenant_memberships`) com os perfis. Membro pertence a um único tenant (a mesma pessoa em duas igrejas são dois membros). Acima dos tenants existe o **ADMIN global** (`platform_admins`), com console próprio (F21), que administra a plataforma **sem acesso aos dados internos** das igrejas; dentro de cada igreja o nível máximo é o **TENANT_ADMIN** (D-20). Não há autocadastro: todo acesso vem de convite por link (D-19).

**Resolução do tenant em cada requisição.** (1) O front resolve o slug pelo subdomínio (`GET /v1/public/tenants/by-slug/{slug}`: só nome e logo). (2) Toda chamada autenticada envia `X-Tenant-Id`. (3) O `TenantGuard` confirma associação ativa e status do tenant que permita a operação. (4) O contexto (`tenantId`, `userId`, `membershipId`, perfis, permissões) vive em `AsyncLocalStorage`. (5) A camada de dados abre a transação e executa `set_config('app.tenant_id', …, true)`; a RLS passa a valer (§2.3).

## Apêndice D — Ciclo de vida, LGPD, auditoria, segurança e continuidade

**Ciclo de vida do tenant** (comportamento por status no §4.2). `TRIAL` (uso completo por N dias, padrão 30) → `ACTIVE` → `PAST_DUE` (aviso e carência) → `SUSPENDED` (leitura e exportação) → `CANCELLED` (dados retidos 90 dias, depois anonimização/exclusão — D-05). **Onboarding:** **não há cadastro público**. O ADMIN global cria a igreja no console (semeia catálogos, configurações e taxas) e entrega o **link de convite** do primeiro TENANT_ADMIN; os demais usuários entram **só por convite** do TENANT_ADMIN (F01, F04, F21). **Exportação:** o TENANT_ADMIN exporta todos os dados da igreja (CSV/ZIP) a qualquer momento.

**LGPD.** O tenant é o controlador; a plataforma é operadora. Registro de tratamento e base legal por finalidade; **consentimento** para dados sensíveis (`members.consent_at`); direito de acesso, correção e eliminação (rotina de **anonimização de membro** preservando os totais financeiros); mapeamento dos operadores (Supabase, provedor de e-mail, hospedagem); política de privacidade e termos por tenant; comunicação à ANPD e aos titulares em incidente. Exclusão de membro com histórico é **sempre lógica**; a anonimização ocorre por pedido.

**Auditoria** (F19, §10). Append-only, na mesma transação da operação, retenção mínima de 5 anos (D-05), particionada por mês; arquivamento a frio (Storage/Parquet) após 24 meses; `reason` obrigatório em cancelamentos, reaberturas, ajustes de saldo e mudança de perfis; redação de dados sensíveis (senhas nunca existem ali).

**Notificações.** Outbox transacional (F20): e-mail de convite, recuperação, conta vencendo e exportação pronta; falha de e-mail nunca deixa usuário “criado pela metade” (convite reenviável).

**Segurança.** Meta OWASP ASVS nível 2; RLS ativa; segredos em gerenciador (nunca no repositório); CORS restrito ao domínio e subdomínios de tenants; `helmet` e CSP; _rate limiting_; dependências auditadas (Dependabot/Renovate); log de acesso a dados sensíveis; **pentest antes de abrir para terceiros**; política de resposta a incidentes.

**Continuidade.** PITR do Supabase; teste de restauração trimestral; **RPO ≤ 15 min, RTO ≤ 4 h**; backup lógico semanal em armazenamento independente; exportação por tenant como camada extra. **Ambientes:** local (Supabase CLI), `dev`, `staging` (dados sintéticos ou dump anonimizado), `prod`; dados reais de produção nunca em ambientes inferiores, **exceto no ensaio da carga (§3.4), que usa dump real em ambiente restrito e descartável**.

## Apêndice E — Planejamento de escala

**Volume de referência.** Igreja média: ~300 membros ativos, ~1.500 contribuições/mês, ~150 despesas/mês, ~10 anexos/semana → ~20 mil linhas financeiras/ano e ~50 MB de anexos/ano por tenant.

| Tenants | Linhas financeiras/ano | Anexos/ano | Usuários simultâneos (pico) |
| ------- | ---------------------- | ---------- | --------------------------- |
| 100     | 2 M                    | 5 GB       | ~30–60                      |
| 1.000   | 20 M                   | 50 GB      | ~300–600                    |
| 10.000  | 200 M                  | 500 GB     | ~3.000–6.000                |

O tráfego é **concentrado** (pós-culto, fechamento de mês, vencimentos): planejar para pico de 5 a 10 vezes a média.

| Estágio             | Tenants   | Infraestrutura                                                                                                                                                                                                                                                       | Gatilho para avançar                                                |
| ------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **0 — Lançamento**  | 1–50      | Supabase Pro (compute small/medium); Nest em 2 instâncias (container); CDN para o Angular; worker no mesmo processo                                                                                                                                                  | p95 > 500 ms ou CPU do banco > 60% sustentada                       |
| **1 — Crescimento** | 50–500    | Compute maior; pooler em _transaction mode_; Nest com autoscaling horizontal (stateless); **worker separado**; cache (Redis/Upstash) para painel e `/me`; PITR                                                                                                       | Relatórios lentos; > 70% das conexões do pool                       |
| **2 — Escala**      | 500–5.000 | **Réplica de leitura** para relatórios/painel/PDF; agregados incrementais além de `monthly_balances`; partição de `audit_log` e, se necessário, de `contributions`/`expenses` por hash de `tenant_id` ou por data; cotas por tenant; filas dedicadas por tipo de job | Tabelas > 100–200 M de linhas; contenção em tenants grandes         |
| **3 — Hiperescala** | 5.000+    | **Células** (várias instâncias do banco, `tenant_directory` mapeia tenant → célula); tenants grandes em banco dedicado; roteamento por célula na API                                                                                                                 | Limite de um cluster Postgres ou requisito contratual de isolamento |

| Gargalo                           | Mitigação                                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conexões ao Postgres              | Pooler em _transaction mode_; pool pequeno por instância; `set_config(…, true)` dentro da transação (compatível)                                   |
| Agregações do painel/relatórios   | `closing_snapshot` dos meses fechados; só o mês corrente ao vivo; índices `(tenant_id, occurred_on)`; cache de 60 s por tenant; réplica de leitura |
| PDF (CPU/memória)                 | Worker dedicado, limite de concorrência, resultado no Storage com link assinado; `pdfmake` (sem Chromium)                                          |
| Vizinho barulhento                | `ThrottlerGuard` por tenant, cotas por plano, `statement_timeout`, filas com limites por tenant                                                    |
| Crescimento de auditoria          | Partição mensal; arquivamento a frio após 24 meses                                                                                                 |
| Anexos                            | Lifecycle no Storage; compressão de imagens no upload (job); cota por plano                                                                        |
| Picos de segunda-feira/fechamento | Autoscaling por CPU/latência (mínimo 2 instâncias); jobs pesados fora do horário comercial                                                         |
| Migrações em tabelas grandes      | Expand/contract, `CREATE INDEX CONCURRENTLY`, lotes                                                                                                |
| RLS e desempenho                  | Policies simples (`tenant_id = app_tenant_id()`), índices começando por `tenant_id`, conferir planos de execução                                   |
| Consistência                      | Transações curtas, idempotência, outbox, bloqueio otimista (`version`)                                                                             |

**Observabilidade.** Logs JSON com `request_id`, `tenant_id`, `user_id`, rota e latência, **sem** dados pessoais/financeiros no corpo. Métricas (OpenTelemetry/Prometheus): latência p50/p95/p99 por rota, taxa de erro, filas (tamanho e idade do job mais antigo), conexões, uso por tenant. Sentry no back e no front. **SLOs:** disponibilidade 99,9% mensal; p95 < 400 ms (leituras) e < 800 ms (escritas); PDF < 30 s (assíncrono). **Alertas:** 5xx > 1%, fila atrasada > 5 min, conexões > 80%, falha de backup, job diário não executado. **CI/CD:** lint + testes + isolamento + banco efêmero + build; staging automático, produção aprovada; _feature flags_ por tenant.

**Custos.** O estágio 0 cabe em dezenas a poucas centenas de dólares por mês (Supabase Pro, 2 containers, e-mail, monitoramento); cresce sobretudo com compute do banco, armazenamento e _egress_ de anexos — cotas por plano e compressão de imagens protegem a margem.

**Riscos principais do produto**

| Risco                                     | Prob. | Impacto | Mitigação                                                                    |
| ----------------------------------------- | ----- | ------- | ---------------------------------------------------------------------------- |
| Vazamento entre tenants                   | Baixa | Crítico | RLS + FKs compostas + suíte de isolamento (§4.4) + revisão de segurança      |
| Divergência de valores na migração        | Média | Alto    | `etl.reconcile()`, ensaios repetidos, conferência manual por mês (§3.4, §13) |
| Regras de negócio não homologadas         | Alta  | Médio   | Resolver o Apêndice H antes da etapa 2; registrar em ADRs                    |
| Complexidade multi-tenant atrasando o MVP | Média | Médio   | Escopo enxuto nas etapas 0–3; cobrança e perfis customizáveis depois         |
| Dependência do Supabase                   | Baixa | Médio   | Postgres padrão + SQL puro + Storage atrás de uma interface                  |
| Sobrecarga operacional de equipe pequena  | Média | Médio   | Serviços gerenciados, IaC, observabilidade desde o início                    |

## Apêndice F — Comportamento da v1, divergências e homologação

Esta tabela substitui a leitura da especificação funcional da v1: lista o que a v1 fazia de **diferente do desejável** e **onde a v2 resolve**. O restante do comportamento da v1 está reproduzido nas features F02–F20.

| Ponto                        | Na v1                                                          | Na v2                                                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fechamento de mês            | Só bloqueava o saldo de abertura                               | Bloqueia criar/editar/cancelar lançamentos e baixas com data no mês [DB `MONTH_CLOSED`]; reabertura com motivo, em ordem decrescente (RN-12.4, RN-12.5, D-01) |
| Permissões de interface      | Menu divergia da API (Secretário/Fiscal)                       | Matriz única (§5.2) ajustável por igreja (§5.3); menus derivados das permissões efetivas (D-10)                                                               |
| Guarda de navegação          | Avaliava só o primeiro segmento da URL                         | `permissionGuard` avalia a rota completa (F00)                                                                                                                |
| Autocadastro                 | Tela chamava rota inexistente                                  | **Removido**: igreja criada pelo ADMIN global; acesso só por convite por link (D-19, F01, F02, F04, F21)                                                      |
| Administração                | Um perfil `ADMIN` por usuário, sem separar plataforma e igreja | ADMIN **global** (plataforma, sem dados das igrejas) × **TENANT_ADMIN** (só a própria igreja) (D-20, RN-5.7)                                                  |
| Identificação de tipos       | Dependia do texto da descrição                                 | `category`, `kind` e flags tipados (RN-5.1c); na carga, derivados do texto e revisáveis (R-02)                                                                |
| Alterar contribuição         | Não trocava membro nem revalidava                              | Troca de membro permitida e regra revalidada [DB `MEMBER_REQUIRED`] (RN-8.2, RN-8.3)                                                                          |
| Totais em listas             | Calculados sobre a página                                      | Totais sobre **todo o filtro** (DoD item 5)                                                                                                                   |
| Arredondamento de associação | Centavos viravam `,09`, inclusive em base zero                 | `fee_rules.rounding`; tenant #1 mantém `LEGACY_CENTS_09` até confirmação; base zero → 0,00 em `HALF_UP_2` (D-03, RN-18.3)                                     |
| Saldo e relatório            | Manual; zero quando ausente ou em erro de consulta             | Abertura encadeada; ausência vira `openingDefined: false`; erro nunca vira zero (RN-12.1, RN-12.6)                                                            |
| Saldo no painel              | Entradas − saídas, sem abertura                                | Nomes e fórmulas fixos: **Saldo do mês**, **Saldo acumulado**, **em mãos** (calculado) e **em banco** (RN-12.7, RN-12.9, RN-17.1)                             |
| Datas                        | Mistura de local e UTC; data futura só no front                | `date` + fuso do tenant; futuro proibido por padrão (D-02, A-11)                                                                                              |
| Exclusão e histórico         | Física em contribuições, despesas, parâmetros, contas          | Cancelamento lógico e `RESTRICT` nas FKs financeiras; itens de catálogo só inativados (RN-8.7, RN-5.3c)                                                       |
| Pagamentos                   | Aceitava diferente e zero; desfazer só na competência corrente | Diferente aceito e registrado; zero recusado; estorno enquanto o mês do pagamento está aberto; histórico em `payments` (D-04, RN-16.1 a RN-16.4)              |
| Anexos e falhas parciais     | Lançamento criado sem anexos após falha; baixa sem transação   | Duas fases, vínculo na mesma transação do lançamento (RN-11.1)                                                                                                |
| Cadastro duplicado           | Devolvia o existente em silêncio                               | `409 DUPLICATE_DESCRIPTION` (RN-5.2c)                                                                                                                         |
| Auditoria                    | Campos perdidos; sem consulta                                  | Estruturada, na transação, com tela de consulta (F19)                                                                                                         |
| Restrições de banco          | Desconhecidas                                                  | Esquema final com constraints, FKs compostas e travas (§3); esquema real da v1 verificado no ensaio (R-01)                                                    |

**Cenários de homologação** (executar em staging com dados migrados; os ligados à tabela acima seguem a decisão da v2, não o comportamento da v1)

1. Criar membro, convidar o usuário associado, aceitar convite, autenticar, trocar senha e bloquear o acesso após suspensão.
2. Testar cada perfil — inclusive combinações como TENANT_ADMIN + TREASURER — contra a matriz (§5.2), pela interface e **diretamente pela API**.
3. Registrar dízimo com membro e oferta sem membro; conferir filtros, anexos, edição e totais do filtro.
4. Consultar contribuintes por mês e ano com dízimos repetidos, contribuição sem membro e membro inativo; conferir o PDF anual.
5. Gerar o relatório de contribuições com entradas nas datas inicial e final; verificar a classificação por `kind` e `category` (Pix, dinheiro, dízimo, ofertas, construção, missões).
6. Registrar despesas e contribuições, definir a abertura (com a parte em mãos), registrar um depósito e conferir as fórmulas do relatório mensal (Saldo do mês, Saldo acumulado, em mãos e em banco).
7. Fechar o mês, tentar editar saldo e lançamentos, reabrir e editar de novo; conferir a cascata e `LATER_MONTH_CLOSED`.
8. Criar conta mensal com vencimento dia 31 e verificar fevereiro (e bissexto); janela de dez dias, atrasos e filtro de competência.
9. Baixar conta com comprovante; conferir despesa e anexo gerados; repetir a baixa (`ALREADY_PAID`); estornar com o mês aberto e tentar com o mês fechado.
10. Calcular taxas com base zero, tipos elegíveis e excluídos, e resultado com centavos diferentes de 09; conferir valores separados e combinado.
11. Simular falhas de e-mail, upload, Storage e auditoria e conferir que nada fica pela metade.
12. Verificar limites de data e fuso na virada de dia, semana, mês e ano, inclusive em ano bissexto.

## Apêndice G — Achados do esquema da v1 e diagnóstico

**G.0 Achados que mudam a migração** (esquema `public` da v1 informado pelo cliente: 16 tabelas) e onde cada um é tratado:

| #   | Achado                                                                                | Tratamento                                                                                        |
| --- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | `expenses.value` é **`real`** (~7 dígitos): valores grandes já podem estar imprecisos | Conversão por `double precision` (`etl.money`); aviso `REAL_PRECISION_RISK` (≥ 131.072)           |
| 2   | `contributions.date` é `timestamp` sem fuso; `expenses.date` é `timestamptz`          | `etl.contrib_day` (`contribution_date_mode`) e `etl.expense_day` (fuso do tenant); D-08           |
| 3   | `expenses.deleted_at` existe, apesar de a spec v1 dizer exclusão física               | Migram como `VOIDED` com motivo “Migrado da v1”                                                   |
| 4   | `expenses.attachment_url` coexiste com `expense_attachments`                          | Vira linha em `attachments`, sem duplicar quando o caminho já existe na tabela                    |
| 5   | Existe `payable_attachments`, não descrita antes                                      | Vira anexo da conta                                                                               |
| 6   | `contributions` não tem `deleted_at`, `updated_at`, `created_by`                      | v2 acrescenta `status`, `version`, `updated_at`, `created_by`; autor histórico só pela auditoria  |
| 7   | `app_users` não tem e-mail/nome/status (vêm de `members`)                             | `etl.user_report`: `NO_EMAIL`, `DUPLICATE_EMAIL`, `NO_AUTH_USER`, `INVALID_ROLE`, `READY`, `DONE` |
| 8   | `app_users.role` é texto livre (um valor)                                             | Perfil válido vira `membership_roles`; inválido → associação `SUSPENDED`, sem perfil inventado    |
| 9   | `monthly_balances` sem unicidade conhecida em (ano, mês)                              | Preflight `MONTHLY_BALANCE_INVALID` (BLOCKER)                                                     |
| 10  | `payable_occurrences` sem unicidade em (conta, ano, mês)                              | Preflight `OCCURRENCE_INVALID` (BLOCKER)                                                          |
| 11  | Pagamento é atributo da ocorrência (`paid_*`, `expense_id`)                           | Uma linha em `payments` por ocorrência `PAID`; `PAID_WITHOUT_VALID_PAYMENT` (BLOCKER)             |
| 12  | `audit_logs` pouco estruturada                                                        | Migra com `source = V1` e `legacy_actor_id`                                                       |
| 13  | Catálogos só têm descrição (e `type` no pagamento)                                    | Classificação derivada do texto + `etl.catalog_review`                                            |
| 14  | `members.genre`, endereço solto, sem status/consentimento                             | `gender`; `status` (`INACTIVE` se `deleted_at`); `consent_at` nulo                                |
| 15  | `password_reset_tokens` é auth própria                                                | Não migra (Supabase Auth)                                                                         |
| 16  | Nenhuma tabela tem `tenant_id`                                                        | Tudo recebe o tenant #1 (`etl.config.tenant_id`)                                                  |

**G.1 Metadados que faltam** (rodar na v1, somente leitura; comparar com `etl/tests/fixtures/00_v1_fixture.sql` — R-01):

```sql
select conrelid::regclass as tabela, conname, contype, pg_get_constraintdef(oid) as definicao
  from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2;
select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2;
select table_name, column_name, data_type, is_nullable, column_default
  from information_schema.columns where table_schema = 'public' order by 1, ordinal_position;
select event_object_table, trigger_name, action_timing, event_manipulation, action_statement
  from information_schema.triggers where trigger_schema = 'public';
select c.relname, c.relrowsecurity, c.relforcerowsecurity from pg_class c
 where c.relnamespace = 'public'::regnamespace and c.relkind = 'r';
select * from pg_policies where schemaname = 'public';
select relname, n_live_tup from pg_stat_user_tables order by n_live_tup desc;
```

**G.2 Datas — como foram gravadas** (decide `contribution_date_mode`, D-08):

```sql
select extract(hour from date) as hora, count(*) from contributions group by 1 order by 1;
select count(*) filter (where (date at time zone 'UTC')::date
                             <> (date at time zone 'America/Sao_Paulo')::date) as divergentes,
       count(*) as total
  from expenses;
```

Se a maioria das contribuições está em `00:00:00`, o dia gravado é o dia de negócio (`LOCAL`). Se há horas variadas, descobrir como o front enviou (local ou UTC) e usar `UTC` só se foi UTC. Despesas “divergentes” são registros de fim de dia que cairiam no dia seguinte em UTC (a carga usa o fuso do tenant).

**G.3 Precisão de `expenses.value (real)`** — atenção: `real::numeric` já descarta dígitos (12345.67 → 12345.7); a medição correta passa por `double precision`:

```sql
select count(*) filter (where value::double precision::numeric <> round(value::double precision::numeric, 2)) as com_ruido,
       max(abs(value::double precision::numeric - round(value::double precision::numeric, 2))) as maior_diferenca,
       sum(value::double precision::numeric) as soma_real,
       sum(round(value::double precision::numeric, 2)) as soma_arredondada
  from expenses where deleted_at is null;
```

**G.4 Usuários e perfis:**

```sql
select u.id, u.role, m.id as member_id, m.email
  from app_users u left join members m on m.id = u.member_id
 where u.deleted_at is null and (m.id is null or m.email is null or btrim(m.email) = '');
select lower(btrim(m.email)) as email, count(*) from app_users u join members m on m.id = u.member_id
 where u.deleted_at is null group by 1 having count(*) > 1;
select role, count(*) from app_users where deleted_at is null group by 1;
```

**G.5 Duplicatas e integridade** (o `etl.preflight()` repete estes controles; rodar antes poupa um ciclo de ensaio):

```sql
select year, month, count(*) from monthly_balances group by 1, 2 having count(*) > 1;
select payable_id, competence_year, competence_month, count(*)
  from payable_occurrences group by 1, 2, 3 having count(*) > 1;
select count(*) from contributions c left join members m on m.id = c.member_id
 where c.member_id is not null and m.id is null;
select count(*) from contributions c join members m on m.id = c.member_id where m.deleted_at is not null;
select count(*) from payable_occurrences where status = 'PAID' and expense_id is null;
select count(*) from payable_occurrences o left join expenses e on e.id = o.expense_id
 where o.expense_id is not null and (e.id is null or e.deleted_at is not null);
select count(*) from expenses where deleted_at is not null;
select count(*) from expenses where attachment_url is not null;
select count(*) from payable_attachments;
select count(*) from contributions where amount <= 0;
select count(*) from expenses where value <= 0;
select 'contribution_types', lower(btrim(description)), count(*) from contribution_types group by 2 having count(*) > 1
union all select 'payment_methods', lower(btrim(description)), count(*) from payment_methods group by 2 having count(*) > 1
union all select 'expense_categories', lower(btrim(description)), count(*) from expense_categories group by 2 having count(*) > 1
union all select 'member_types', lower(btrim(description)), count(*) from member_types group by 2 having count(*) > 1;
```

(O preflight compara descrições sem acento e sem caixa; esta versão simplificada só acha duplicatas exatas ignorando caixa.)

**G.6 Catálogos a classificar** (insumo da revisão em `etl.catalog_review`):

```sql
select t.id, t.description, count(c.id) as usos, coalesce(sum(c.amount), 0) as total
  from contribution_types t left join contributions c on c.contribution_type_id = t.id
 group by 1, 2 order by usos desc;
select p.id, p.description, p.type, count(c.id) as usos
  from payment_methods p left join contributions c on c.payment_method_id = p.id group by 1, 2, 3;
```

## Apêndice H — Decisões de negócio pendentes (consolidado)

Todas têm **padrão assumido** (§1) e seguem valendo até resposta contrária; as que são configuração mudam sem nova versão.

| #   | Tema                                                  | Padrão assumido                                                                                                                                                 | Referência      |
| --- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | Escopo do bloqueio de mês fechado                     | Bloquear tudo com data no mês                                                                                                                                   | RN-12.4         |
| 2   | Reabertura em cascata                                 | Ordem decrescente; cascata só TENANT_ADMIN e se habilitada                                                                                                      | D-01            |
| 3   | Perfis customizáveis por tenant                       | **Decidido:** 7 perfis fixos com acesso ajustável por igreja e módulo (sem acesso / só ver / ver e alterar)                                                     | §5.3, D-23      |
| 4   | Visibilidade de menus (Secretário/Fiscal)             | **Decidido:** menu derivado das permissões efetivas; Secretário sem contribuições, com painel e EBD só para consulta                                            | D-10, §5.2      |
| 5   | Datas futuras em lançamentos                          | Proibidas, configurável                                                                                                                                         | D-02            |
| 6   | Arredondamento “,09” da ASBARE                        | Mantido só no tenant #1 até confirmação                                                                                                                         | D-03            |
| 7   | Pagamento diferente/zero em contas                    | Diferença permitida e sinalizada; zero não                                                                                                                      | D-04            |
| 8   | Retenção de anexos e auditoria                        | 5 anos                                                                                                                                                          | D-05            |
| 9   | Resumo “Pix × demais”                                 | Detalhar por `kind` e manter a linha de paridade                                                                                                                | D-06            |
| 10  | Exclusão de membros com histórico                     | Sempre lógica; anonimização por pedido LGPD                                                                                                                     | Apêndice D      |
| 11  | Snapshot das flags no lançamento                      | Sim                                                                                                                                                             | RN-8.8          |
| 12  | MFA para os perfis que fazem escrita (e ADMIN global) | Obrigatório                                                                                                                                                     | D-07            |
| 13  | Modelo de preço e planos                              | Definir antes da fase de cobrança                                                                                                                               | F22             |
| 14  | Como a v1 gravou `contributions.date`                 | `LOCAL` até confirmar pela query G.2                                                                                                                            | D-08            |
| 15  | Quem é “contribuinte”                                 | Pelo tipo **atual** do lançamento (limitação conhecida)                                                                                                         | D-18            |
| 16  | O que o ADMIN global vê das igrejas                   | Só metadados e contadores de uso (sem dados financeiros/membros); **sem impersonação**                                                                          | D-21            |
| 17  | Recuperação de igreja sem TENANT_ADMIN                | Novo convite só se não houver TENANT_ADMIN ativo; auditado                                                                                                      | D-22            |
| 18  | ADMIN global que também atua numa igreja              | Entra nela por convite comum; os papéis não se herdam                                                                                                           | RN-5.7          |
| 19  | Cancelamento de igreja                                | **Decidido:** só o ADMIN global altera status; a igreja registra o pedido no próprio cadastro e a plataforma o vê na grade; a rotina de cancelamento vem depois | RN-1.6, RN-21.8 |
| 20  | Saldo em mãos                                         | **Decidido (30/11/2026):** calculado a partir dos lançamentos em dinheiro, depósitos e saques; faz parte do acumulado; semanas são só conferência               | RN-12.9         |
| 21  | Edição de membro pela EBD                             | **Decidido (04/12/2026):** só membros que são alunos da EBD                                                                                                     | RN-24.5         |
| 22  | Importação de membros por arquivo                     | **Decidido (04/12/2026):** fora do escopo                                                                                                                       | F06             |
| 23  | Exportação de dados da igreja                         | **Decidido (04/12/2026):** planilha XLSX gerada na hora                                                                                                         | RN-1.5          |
