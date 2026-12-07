# 00 — Cenários transversais

Valem para todas as rotas. A maior parte vira **teste dirigido por tabela**: uma lista de rotas × perfis × resultado esperado, percorrida num laço.

Pipeline de uma requisição (código atual): `JwtAuthGuard` → `TenantGuard` → `MfaGuard` → `PermissionsGuard` → validação Zod → `IdempotencyInterceptor` (só onde é exigido) → serviço em `withTenantTx` → `AuditService` na mesma transação → `ProblemDetailsFilter`.

---

## 1. Autenticação (JWT)

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-001 | P0 | §9 | Rota autenticada chamada sem `Authorization` | `401 UNAUTHENTICATED` | API | — |
| CT-TRV-002 | P0 | §9 | JWT com assinatura inválida, emissor errado ou expirado | `401 UNAUTHENTICATED`; nada é gravado | API | — |
| CT-TRV-003 | P1 | §2.4 | Rota `@Public` (`GET /health`, `GET /public/invitations/:token`, `GET /platform/public/tenants/by-slug/:slug`) sem token | Responde normalmente | API | — |
| CT-TRV-004 | P1 | §2.6 | `GET /health/ready` com o banco fora do ar | `503`; com banco no ar, `200` | API | — |

## 2. Igreja da requisição (`X-Tenant-Id`) e situação da igreja

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-010 | P0 | §4.1 | Rota de igreja sem `X-Tenant-Id` | `400 TENANT_REQUIRED` | API | — |
| CT-TRV-011 | P1 | §4.1 | `X-Tenant-Id` que não é UUID | `400 VALIDATION_ERROR` | API | — |
| CT-TRV-012 | P0 | §4.4 | `ADMIN_A` envia `X-Tenant-Id` da igreja B (sem associação nela) | `404 NOT_FOUND` (não `403`, para não revelar que a igreja existe) | API | — |
| CT-TRV-013 | P0 | RN-2.5 | `SUSP_A` (associação `SUSPENDED`), e também `REMOVED` e `INVITED`, chama qualquer rota da igreja A | `403 MEMBERSHIP_INACTIVE` | API | — |
| CT-TRV-014 | P0 | §4.2 | Igreja `SUSPENDED`: `GET` de qualquer rota | `200` (leitura liberada) | API | — |
| CT-TRV-015 | P0 | §4.2 | Igreja `SUSPENDED`: `POST`/`PUT`/`DELETE` em qualquer rota | `423 TENANT_SUSPENDED`; nada gravado, nenhuma auditoria | API | — |
| CT-TRV-016 | P0 | §4.2 | Igreja `CANCELLED`: qualquer rota, inclusive `GET` | `423 TENANT_CANCELLED` | API | — |
| CT-TRV-017 | P0 | §4.2 | Igreja `CANCELLED`: `GET /tenant/export` | `200` (exportação continua disponível) | API | — |
| CT-TRV-018 | P1 | §4.2 | Igreja `PAST_DUE`: qualquer rota | Funciona e a resposta traz o cabeçalho `X-Tenant-Warning: PAST_DUE` | API | — |
| CT-TRV-019 | P1 | §4.2 | Igreja `TRIAL` e `ACTIVE` | Leitura e escrita normais, sem cabeçalho de aviso | API | — |
| CT-TRV-020 | P0 | RN-21.7 | `PLAT` (ADMIN global sem associação) chama rota de igreja com `X-Tenant-Id` da igreja A | `404 NOT_FOUND`; ser ADMIN global não abre a igreja | API | — |
| CT-TRV-021 | P1 | COD | `GET /me` e `POST /public/invitations/:token/accept` (rotas `@TenantOptional`) sem `X-Tenant-Id` | Respondem sem exigir igreja | API | — |

## 3. MFA

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-030 | P0 | RN-2.3, D-07 | Cada perfil com escrita pelo padrão (`TENANT_ADMIN`, `TREASURER`, `SECRETARY`, `PRESIDENT`, `RELIGIOUS_EDUCATION`, `EBD_SUPERINTENDENT`, `EBD_TEACHER`) com JWT `aal1` chama rota de negócio | `403 MFA_REQUIRED`; `GET /me` continua liberado e traz `mfa: { required: true, satisfied: false }` | API | ✅ `mfa.test.cjs` |
| CT-TRV-031 | P0 | RN-2.3 | Mesmo caso com JWT `aal2` | Passa | API | ✅ (todas as suítes da API usam `aal2`) |
| CT-TRV-032 | P1 | RN-2.3 | `FISCAL_A` (só consulta) com `aal1` | Passa; `/me` com e sem igreja traz `mfa.required = false` | API | ✅ `mfa.test.cjs` |
| CT-TRV-033 | P1 | RN-2.3 | Igreja libera “ver e alterar” ao FISCAL em algum módulo; depois volta ao padrão | Com o ajuste, `FISCAL` `aal1` recebe `403 MFA_REQUIRED` e a equipe (`GET /team`) lista o FISCAL entre os perfis com MFA; sem o ajuste, passa de novo | API | ✅ `mfa.test.cjs`, `role-access.test.cjs` |
| CT-TRV-035 | P1 | RN-2.3 | Associação com mais de um perfil (ex.: FISCAL + TREASURER) | Exige MFA: basta um perfil com escrita | API | ✅ `role-access.test.cjs` (união das permissões) |
| CT-TRV-034 | P0 | RN-21.1 | `PLAT` com `aal1` chama `/platform/*` | `403 MFA_REQUIRED` | API | ◐ `platform-console.test.cjs` |

## 4. Matriz de permissões (perfil × rota)

**Fonte da verdade:** `backend/src/common/authorization/permissions.ts`. O front espelha em `frontend/src/app/core/tenant/tenant-access.ts`. Permissão efetiva = **união** dos perfis (RN-5.1).

### 4.1 Permissões padrão por perfil (código atual, sem ajustes da igreja)

| Permissão | ADMIN | TES | SEC | FIS | PRE | SUP | PROF | EDU |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:| :-: |
| `dashboard:read` | ✔ | ✔ | ✔ | ✔ | ✔ | | | |
| `fees:calculate` | ✔ | ✔ | | | | | | |
| `members:read-list` | ✔ | ✔ | ✔ | ✔ | ✔ | | | |
| `members:read-detail` | ✔ | ✔ | ✔ | | ✔ | | | |
| `members:manage` | ✔ | ✔ | ✔ | | | | | |
| `members:write` | ✔ | | ✔ | | | | | |
| `contributors-report:read` | ✔ | | | | ✔ | | | |
| `users:manage` | ✔ | | | | | | | |
| `catalogs:read` | ✔ | ✔ | ✔ | ✔ | ✔ | | | |
| `catalogs:write` | ✔ | ✔ | | | | | | |
| `contributions:read` | ✔ | ✔ | | ✔ | ✔ | | | |
| `contributions:write` | ✔ | ✔ | | | | | | |
| `contributions-report:generate` | ✔ | ✔ | | | | | | |
| `expenses:read` | ✔ | ✔ | | ✔ | ✔ | | | |
| `expenses:write` | ✔ | ✔ | | | | | | |
| `expenses-report:generate` | ✔ | ✔ | | | | | | |
| `month:read` | ✔ | ✔ | | ✔ | ✔ | | | |
| `month:set-opening-balance` | ✔ | ✔ | | | | | | |
| `month:set-cash-on-hand` | ✔ | ✔ | | | | | | |
| `month:close` | ✔ | ✔ | | | | | | |
| `month:reopen` | ✔ | ✔ | | | ✔ | | | |
| `payables:read` | ✔ | ✔ | | ✔ | ✔ | | | |
| `payables:write` | ✔ | ✔ | | | | | | |
| `documents:read` | ✔ | ✔ | ✔ | ✔ | ✔ | | | |
| `documents:write` | ✔ | | ✔ | | | | | |
| `schedule:read` | ✔ | ✔ | ✔ | ✔ | ✔ | | | ✔ |
| `schedule:write` | ✔ | | | | ✔ | | | ✔ |
| `audit:read` | ✔ | | | ✔ | ✔ | | | |
| `tenant-settings:write` | ✔ | | | | | | | |
| `data:export` | ✔ | | | | | | | |
| `ebd:read` | ✔ | | ✔ | | ✔ | ✔ | ✔ | |
| `ebd:manage` | ✔ | | | | | ✔ | | |
| `ebd:attendance` | ✔ | | | | | ✔ | ✔ | |
| `ebd:notes` | ✔ | | | | | ✔ | ✔ | |
| `ebd:notes-read-all` | ✔ | | | | ✔ | ✔ | | |
| `ebd:report` | ✔ | | ✔ | | ✔ | ✔ | ✔ | |
| `ebd:lookup-members` | ✔ | | | | | ✔ | | |
| `ebd:settings` | ✔ | | | | | ✔ | | |
| `ebd:edit-member` | ✔ | | | | | ✔ | | |

Secretário (decisão de 03/12/2026): membresia, atas e documentos; painel e EBD **só para consulta**; sem contribuições. Escala do mês só para consulta (07/12/2026).

EDU = `RELIGIOUS_EDUCATION`, perfil “Educação religiosa” (decisão de 07/12/2026): pelo padrão só a escala do mês, com escrita; a igreja libera os demais módulos em “Acesso dos perfis”.

### 4.1.1 Ajustes de acesso por igreja

O administrador da igreja ajusta, por perfil e módulo, o nível de acesso na tela **Acesso dos perfis** (`GET/PUT /tenant/role-access`, `tenant-settings:write`). Níveis: `NONE` (sem acesso), `READ` (só ver) e `WRITE` (ver e alterar). Módulos e permissões em `src/common/authorization/role-access.ts`:

| Módulo | Só ver | Ver e alterar (acrescenta) |
|---|---|---|
| `dashboard` | `dashboard:read` | — (só consulta) |
| `members` | `members:read-list`, `members:read-detail` | `members:manage`, `members:write` |
| `contributions` | `contributions:read`, `contributions-report:generate`, `contributors-report:read` | `contributions:write` |
| `expenses` | `expenses:read`, `expenses-report:generate` | `expenses:write` |
| `closings` | `month:read` | `month:set-opening-balance`, `month:set-cash-on-hand`, `month:close`, `month:reopen` |
| `payables` | `payables:read` | `payables:write` |
| `fees` | `fees:calculate` | — |
| `documents` | `documents:read` | `documents:write` |
| `schedule` | `schedule:read` | `schedule:write` |
| `ebd` | `ebd:read`, `ebd:report` (+ `ebd:notes-read-all` se o padrão tiver) | `ebd:manage`, `ebd:attendance`, `ebd:notes`, `ebd:lookup-members`, `ebd:edit-member`, `ebd:settings` |
| `audit` | `audit:read` | — |

Regras: sem ajuste vale **exatamente** o padrão (com as nuances, ex.: tesoureiro com `members:manage` sem `members:write`). "Só ver" mantém o recorte de consulta do padrão (fiscal continua sem a ficha do membro); se o padrão não tinha consulta, libera o conjunto inteiro. "Ver e alterar" libera o módulo inteiro. Quem ganha um módulo de membros ou financeiro recebe `catalogs:read`. TENANT_ADMIN não é configurável. Usuários, configurações, exportação e escrita de cadastros auxiliares seguem o padrão. Na EBD, o professor continua restrito às próprias classes mesmo com acesso ampliado; os demais perfis com `ebd:read` veem todas.

### 4.2 Rotas por permissão (para o teste de tabela)

| Permissão exigida | Rotas |
|---|---|
| `dashboard:read` | `GET /dashboard/summary`, `GET /dashboard/series` |
| `tenant-settings:write` | `PUT /dashboard/card`, `GET/PUT /tenant`, `GET/PUT /tenant/settings`, `PUT /tenant/logo`, `GET /settings/fees`, `PUT /settings/fees` |
| `data:export` | `GET /tenant/export` |
| `fees:calculate` | `GET /settings/fees/calculate` |
| `catalogs:read` | `GET /settings/catalogs/:catalog`, `GET /catalogs/contribution-types`, `GET /catalogs/payment-methods`, `GET /catalogs/member-types` |
| `catalogs:write` | `POST /settings/catalogs/:catalog`, `PUT/DELETE /settings/catalogs/:catalog/:id` |
| `members:read-list` | `GET /members`, `GET /members/lookup`, `GET /members/all` |
| `members:read-detail` | `GET /members/:id` |
| `members:manage` | `POST /members`, `PUT /members/:id`, `DELETE /members/:id` (mais a regra de campos da RN-6.7) |
| `contributors-report:read` | `GET /members/contributors/year`, `GET /members/contributors/year/report` |
| `contributions:read` | `GET /contributions` |
| `contributions:write` | `POST /contributions`, `PUT /contributions/:id`, `DELETE /contributions/:id` |
| `contributions-report:generate` | `GET /contributions/report` |
| `expenses:read` | `GET /expenses`, `GET /expenses/:id`, `GET /attachments/:id/url` |
| `expenses:write` | `POST /expenses`, `PUT /expenses/:id`, `POST /expenses/:id/void`, `POST /attachments/uploads`, `DELETE /attachments/:id` |
| `expenses-report:generate` | `GET /expenses/monthly-report` |
| `month:read` | `GET /monthly-closings/current`, `GET /monthly-closings/:year/:month` |
| `month:set-opening-balance` | `PUT /monthly-closings/:y/:m/opening-balance` |
| `month:set-cash-on-hand` | `PUT/DELETE /monthly-closings/:y/:m/cash-on-hand/:weekStart`, `POST /monthly-closings/:y/:m/cash-transfers`, `PUT/DELETE …/cash-transfers/:id` |
| `month:close` | `POST /monthly-closings/:y/:m/close` |
| `month:reopen` | `POST /monthly-closings/:y/:m/reopen` |
| `payables:read` | `GET /payables/config`, `GET /payables`, `GET /payables/:id`, `GET /payable-occurrences`, `GET /payable-occurrences/:id`, `GET /payments`, `GET /payments/:id`, `GET /payable-attachments/:id/url` |
| `payables:write` | `POST /payables/preview`, `POST /payables`, `PUT /payables/:id`, `POST /payables/:id/deactivate`, `POST /payables/:id/reactivate`, `POST /payable-occurrences/:id/cancel`, `POST /payable-occurrences/:id/payments`, `POST /payments/:id/reverse`, `POST /payable-attachments/uploads`, `DELETE /payable-attachments/:id` |
| `audit:read` | `GET /audit`, `GET /audit/filters`, `GET /audit/export`, `GET /audit/:id` |
| `users:manage` | `GET /team`, `POST /team/invitations`, `POST /team/invitations/:id/resend`, `POST /team/invitations/:id/revoke`, `PUT /team/users/:id/roles`, `PUT /team/users/:id/status`, `PUT /team/users/:id/member` |
| `documents:read` | `GET /documents`, `GET /documents/:fileId`, `GET /documents/:fileId/url`, `GET /documents/minutes`, `GET /documents/minutes/:id`, `GET /documents/minutes/search` |
| `documents:write` | `POST /documents/uploads`, `POST /documents/:fileId/confirm`, `GET /documents/:fileId/text`, `POST /documents/:fileId/minutes`, `DELETE /documents/:fileId`, `PUT /documents/minutes/:id`, `POST /documents/minutes/:id/confirm`, `DELETE /documents/minutes/:id` |
| `schedule:read` | `GET /schedule/:year/:month`, `GET /schedule/:year/:month/report` |
| `schedule:write` | `PUT /schedule/:year/:month` |
| `ebd:read` | `GET /ebd/periods`, `GET /ebd/classes`, `GET /ebd/classes/:id`, `GET /ebd/students`, `GET /ebd/students/:id`, `GET /ebd/lessons`, `GET /ebd/lessons/:id`, `GET /ebd/settings`, `GET /ebd/students/:id/notes` |
| `ebd:manage` | `POST/PUT /ebd/periods…`, `POST /ebd/periods/:id/{activate,close,reopen}`, `GET /ebd/teacher-options`, `POST/PUT /ebd/classes…`, `PUT /ebd/classes/:id/teachers`, `POST/PUT /ebd/students…`, `POST /ebd/enrollments`, `POST /ebd/enrollments/:id/{transfer,withdraw}` |
| `ebd:attendance` | `POST /ebd/lessons`, `PUT /ebd/lessons/:id`, `POST /ebd/lessons/:id/{hold,cancel}`, `PUT /ebd/lessons/:id/attendance` |
| `ebd:report` | `GET /ebd/classes/:id/summary`, `GET /ebd/students/:id/progress`, `GET /ebd/alerts/absences` |
| `ebd:lookup-members` | `GET /ebd/members/lookup` |
| `ebd:edit-member` | `GET/PUT /ebd/students/:id/member` |
| `ebd:settings` | `PUT /ebd/settings` |
| `ebd:notes` | `POST /ebd/students/:id/notes`, `PUT /ebd/notes/:id`, `DELETE /ebd/notes/:id` |
| sem permissão (só autenticado) | `GET /me`, `GET/PUT /profile`, `GET/PUT/DELETE /profile/avatar`, `GET /tenant/logo` |

### 4.3 Cenários

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-040 | P0 | §12 item 3 | Para **cada rota** da tabela 4.2 e **cada perfil** da massa padrão: o perfil tem a permissão | Não recebe `403` (pode receber 2xx, 404 ou 422 conforme os dados) | API | ◐ (metadados conferidos em `ebd`, `documents`, `team`, `settings`, `expenses`) |
| CT-TRV-041 | P0 | §12 item 3 | Mesma tabela: o perfil **não** tem a permissão | `403 FORBIDDEN`; nada gravado | API | ◐ idem |
| CT-TRV-042 | P0 | COD | Teste de contrato: toda rota de controller (exceto `@Public`, `/me`, `/profile*`, `/tenant/logo` GET e `/platform/*`) tem `@RequirePermissions` | Falha se aparecer rota nova sem permissão declarada | UNIT | — |
| CT-TRV-043 | P0 | RN-5.1 | `MULTI_A` (TENANT_ADMIN + TREASURER) | `GET /me` lista os dois perfis; permissões = união | API | — |
| CT-TRV-044 | P1 | RN-5.5 | Perfil de `TES_A` trocado para SECRETARY e, logo em seguida, `TES_A` chama `POST /expenses` | `403 FORBIDDEN` na primeira requisição após a troca (perfis resolvidos por requisição) | API | — |
| CT-TRV-045 | P1 | D-10 | Front: a matriz reserva de `tenant-access.ts` (usada só sem `permissions` no `/me`) é igual a `permissions.ts`, perfil a perfil | Teste compara as duas tabelas (ou gera uma a partir da outra) | UNIT/FE | — |
| CT-TRV-047 | P0 | COD | `/me` e `TenantGuard` aplicam os ajustes da igreja (`tenant_role_access`) | `permissions` de cada associação e o `403` das rotas refletem o nível ajustado na **próxima** requisição | API | ✅ `role-access` (resolução e contexto) |
| CT-TRV-048 | P0 | COD | Sem ajuste, cada perfil tem exatamente as permissões padrão | Igual a `permissionsForRoles` | UNIT | ✅ `role-access` |
| CT-TRV-049 | P0 | COD | Ajuste `NONE`/`READ`/`WRITE` por módulo (ex.: SEC contribuições READ; FIS membros WRITE; PRE fechamento READ; PRE EBD NONE) | Permissões conforme a tabela 4.1.1, inclusive `ebd:notes-read-all` retirado em `NONE` e `month:reopen` retirado em `READ` | UNIT | ✅ `role-access` |
| CT-TRV-140 | P0 | COD | `PUT /tenant/role-access` com perfil TENANT_ADMIN, módulo desconhecido, nível inválido ou `WRITE` em módulo só de consulta | `400 VALIDATION_ERROR`; nada gravado | API | ✅ `role-access` (contrato) |
| CT-TRV-141 | P0 | COD | `PUT /tenant/role-access` | Grava só o que difere do padrão (o restante volta ao padrão); auditoria `TENANT_ROLE_ACCESS_UPDATED` com a matriz antes/depois | API | ✅ `role-access` |
| CT-TRV-142 | P0 | COD | RLS de `tenant_role_access` como `ibg_api` | Lê ajustes da igreja da transação e das igrejas do usuário; grava/apaga só na igreja da transação | DB | ✅ `role-access` (PGlite) |
| CT-TRV-143 | P1 | COD | Não-admin chama `GET/PUT /tenant/role-access` | `403 FORBIDDEN` | API | ◐ metadados |
| CT-TRV-144 | P1 | COD | Professor da EBD com EBD em `WRITE` | Continua vendo só as próprias classes; FIS com EBD `READ` vê todas | UNIT | ✅ `role-access` |
| CT-TRV-046 | P0 | RN-5.7 | `ADMIN_A` chama qualquer `/platform/*` | `403 FORBIDDEN` | API | ◐ `platform-console.test.cjs` |

## 5. Isolamento entre igrejas

Suíte: `backend/test/isolation.test.cjs` (API real e banco em memória com todas as migrations, como `ibg_api`; massa de `test/helpers/seed.cjs` nas igrejas A e B). Tabelas e rotas são lidas do catálogo do banco e dos controllers: tabela ou rota nova entra sozinha; rota nova com `:id` falha até ganhar fixture em `idRouteFixtures()`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-050 | P0 | §4.4 | Para **cada rota com `:id`** (membro, contribuição, despesa, anexo, conta, ocorrência, pagamento, arquivo, ata, período, classe, aluno, matrícula, aula, anotação, auditoria, convite, usuário): `ADMIN_A` usa ID existente na igreja B | `404` (código da entidade ou `NOT_FOUND`), nunca `403`, nunca dado de B; impressão digital dos dados de B (linhas e Storage) inalterada | API | ✅ `isolation.test.cjs` (todas as rotas com id, GET e escrita) |
| CT-TRV-051 | P0 | §4.4 | Referência cruzada: contribuição da igreja A com `memberId`, `contributionTypeId` ou `paymentMethodId` de B | `422 INVALID_REFERENCE` ou `404`; nada gravado | API | ✅ `isolation.test.cjs` |
| CT-TRV-052 | P0 | §4.4 | Idem para despesa (categoria/meio de B), conta a pagar (categoria de B), matrícula EBD (aluno/classe de B), professor de classe (associação de B), escala do mês (ministério ou culto regular de B), vínculo de membro na equipe | `422 INVALID_REFERENCE` ou `404` | API | ✅ `isolation.test.cjs` |
| CT-TRV-053 | P0 | §4.4 | SQL como `ibg_api` com `app.tenant_id = A`: `select` em cada tabela com `tenant_id` | Zero linhas de B | DB | ✅ `isolation.test.cjs` (todas as tabelas do catálogo), `etl/tests` |
| CT-TRV-054 | P0 | §4.4 | SQL como `ibg_api` com `app.tenant_id = A`: `insert`/`update`/`delete` com `tenant_id = B` | Falha (RLS) ou nenhuma linha afetada | DB | ✅ `isolation.test.cjs` |
| CT-TRV-055 | P0 | §4.4 | Listas e totais (`meta.totals`, painel, relatórios PDF, exportação, busca de atas, alertas da EBD) com dados nas duas igrejas | Só valores da igreja da requisição | API | ✅ `isolation.test.cjs` (cada GET de igreja com o cabeçalho de B e usuário de A → 404) e ◐ conteúdo (`dashboard-income`, `contributors`, `tenant-export`, `documents`); E2E `access.e2e.ts` |
| CT-TRV-056 | P0 | RN-11.3 | URL assinada de anexo/documento/logo/foto: o caminho sempre começa com `tenants/{tenantId}/` da igreja da requisição | Caminho de outra igreja nunca é assinado | API | ◐ `documents`, `expenses`; `isolation.test.cjs` confere que o Storage de B não muda |
| CT-TRV-057 | P0 | §4.4 | Tabelas novas (F23 `document_files`, `minutes`, `minute_chunks`; F24 `ebd_*`; `tenant_role_access`) entram na suíte de RLS | Mesmo resultado de CT-TRV-053/054 | DB | ✅ `isolation.test.cjs` (lista lida do catálogo) |
| CT-TRV-058 | P0 | §4.3 | Como `ibg_platform`: `select` em tabelas de negócio e em `auth.users` | `permission denied` | DB | ✅ `isolation.test.cjs`, `platform-db.test.cjs` |
| CT-TRV-059 | P0 | §4.3 | Console da plataforma pela API com a conexão `ibg_platform` (lista, detalhe, promover ADMIN global por e-mail); administrador de igreja chamando o console | `200` para ADMIN global; `403` para os demais | API | ✅ `platform-db.test.cjs` |

## 6. Formato de erro, validação e limites

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-060 | P1 | §2.4 | Qualquer erro | Corpo `application/problem+json` com `type`, `title`, `status`, `code`, `detail`, `requestId` (e `errors[]` em validação) | API | — |
| CT-TRV-061 | P1 | §9 | Corpo com campo desconhecido (DTOs são `.strict()`) | `400 VALIDATION_ERROR` com `errors[]` apontando o campo | API | ◐ (contratos em vários arquivos) |
| CT-TRV-062 | P0 | §9 | Exceção inesperada (erro de banco não mapeado) | `500 INTERNAL`, `detail` genérico, sem SQL, pilha ou dado pessoal; `requestId` presente | API | — |
| CT-TRV-063 | P1 | §2.4 | `pageSize` = 0, 101 ou texto; `page` = 0 | `400 VALIDATION_ERROR` | API | — |
| CT-TRV-064 | P1 | §2.4 | Lista sem `page`/`pageSize` | `page=1`, `pageSize=20`, `meta.total` presente | API | — |
| CT-TRV-065 | P2 | §9 | Mais de 100 requisições por minuto do mesmo cliente | `429 RATE_LIMITED` | API | — |
| CT-TRV-066 | P1 | §2.6 | Resposta de erro e logs | Nenhum corpo com dado pessoal ou financeiro no log | API | — |

## 7. Idempotência (POST financeiros)

Rotas que exigem `Idempotency-Key`: `POST /contributions`, `POST /expenses`, `POST /payables`, `POST /payable-occurrences/:id/payments`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-070 | P0 | F00 aceite | Rota acima sem o cabeçalho | `400 IDEMPOTENCY_KEY_REQUIRED`; nada gravado | API | ✅ `contributions`, `expenses`, ◐ `payables` |
| CT-TRV-071 | P0 | §2.4 | Mesma chave e mesmo corpo, duas vezes | Uma única linha criada; a segunda resposta é igual à primeira (mesmo status e corpo) | API | ✅ `contributions`, `expenses` |
| CT-TRV-072 | P0 | §2.4 | Mesma chave, corpo diferente | `422 IDEMPOTENCY_KEY_REUSED`; nada gravado | API | ✅ `contributions` |
| CT-TRV-073 | P0 | §2.4 | Duas requisições simultâneas com a mesma chave (duplo clique) | Uma cria; a outra recebe `409 IDEMPOTENCY_IN_PROGRESS` ou a resposta gravada; nunca duas linhas | API | — |
| CT-TRV-074 | P1 | COD | Primeira tentativa falha (ex.: `MONTH_CLOSED`) e é repetida com a mesma chave depois de reabrir o mês | A chave foi liberada na falha; a repetição grava normalmente | API | — |
| CT-TRV-075 | P1 | COD | Chave com mais de 200 caracteres | `400 VALIDATION_ERROR` | API | — |
| CT-TRV-076 | P2 | COD | Mesma chave usada na igreja A e na igreja B | São independentes (escopo por igreja) | API | — |

## 8. Concorrência otimista (`version`)

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-080 | P0 | §2.4 | Edição ou cancelamento com `version` antiga em contribuição, despesa, conta a pagar | `409 STALE_VERSION`; nada muda | API | ✅ `expenses`, ◐ `contributions`, `payables` |
| CT-TRV-081 | P0 | §2.4 | Edição com `version` antiga em ata, aula da EBD, anotação da EBD | `409 STALE_VERSION` | API | ◐ `documents` |
| CT-TRV-082 | P1 | §2.4 | Edição bem-sucedida | `version` da resposta = anterior + 1 | API | ◐ |

Todos os módulos usam `STALE_VERSION` desde 03/12/2026 (D5 resolvida).

## 9. Dinheiro e datas

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-090 | P0 | A-10 | Todo valor em resposta | String decimal com 2 casas (`"1234.50"`), nunca `number` | API | ◐ |
| CT-TRV-091 | P0 | A-10 | Valor com 3 casas, negativo, `"0"`, `"0.00"`, vazio, com vírgula, notação científica | `400 VALIDATION_ERROR` (ou `422` onde a regra é de negócio); nada gravado | API | ◐ |
| CT-TRV-092 | P0 | A-10 | Soma de 0,10 + 0,20 repetida 1 000 vezes em totais e relatórios | Exata (sem erro de ponto flutuante) | API/UNIT | ◐ `fees` |
| CT-TRV-093 | P0 | A-11 | Igreja em `America/Sao_Paulo`, 23h30 do dia 31 (já dia 1 em UTC) | "Hoje" = dia 31; lançamento de dia 1 é futuro; semana/mês do painel usam o dia 31 | API | ◐ `platform-timezone`, `audit` |
| CT-TRV-094 | P1 | A-11 | Datas inválidas (`2026-02-30`, `2026-13-01`, texto) | `400 VALIDATION_ERROR` | API | ◐ |
| CT-TRV-095 | P1 | F12 aceite | Ano bissexto (29/02/2028) em lançamentos, fechamento, vencimento | Aceito; limites de mês corretos | API | — |

## 10. Auditoria transversal

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-100 | P0 | RN-19.1 | Operação de escrita que falha depois de gravar parte (ex.: erro no meio da transação) | Nenhuma linha de negócio e nenhuma linha de auditoria | API | — |
| CT-TRV-101 | P0 | RN-19.1 | `update`/`delete` em `audit_log` como `ibg_api` | Recusado (`AUDIT_IMMUTABLE` ou sem privilégio) | DB | ✅ `etl/tests` |
| CT-TRV-102 | P1 | RN-19.2 | Toda escrita auditada | Linha com `actor_user_id`, `actor_membership_id`, `action`, `entity`, `entity_id`, `request_id` | API | ◐ |
| CT-TRV-103 | P0 | RN-19.4 | Auditoria de convite, perfil, anotações da EBD, nascimento de aluno, texto de ata | Nunca contém token, senha, texto da anotação, nascimento ou telefone do aluno, texto da ata (só tamanho) | API | ◐ `ebd`, `documents` |

## 11. Erros do banco traduzidos pela API (`db-error-mapper.ts`)

Cada linha: provocar a trava **passando por fora da pré-checagem da API** (concorrência ou chamada direta ao serviço) e conferir a tradução.

| ID | P | Origem no banco | Então | Camada | Hoje |
|---|---|---|---|---|---|
| CT-TRV-110 | P0 | `MONTH_CLOSED:` | `409 MONTH_CLOSED` | API | ✅ `closings` |
| CT-TRV-111 | P0 | `MEMBER_REQUIRED:` | `422 MEMBER_REQUIRED` | API | ✅ `contributions` |
| CT-TRV-112 | P0 | `LAST_TENANT_ADMIN:` | `409 LAST_TENANT_ADMIN` | API | ✅ `team` |
| CT-TRV-113 | P0 | `LAST_PLATFORM_ADMIN:` | `409 LAST_PLATFORM_ADMIN` | API | ✅ `platform-console` |
| CT-TRV-114 | P1 | `TENANT_HAS_ADMIN:` | `409 TENANT_HAS_ADMIN` | API | ◐ |
| CT-TRV-115 | P1 | `REASON_REQUIRED:` | `422 REASON_REQUIRED` | API | ◐ |
| CT-TRV-116 | P1 | `TENANT_CANCELLED:` | `409 TENANT_CANCELLED_IRREVERSIBLE` | API | ◐ |
| CT-TRV-117 | P1 | `INVITATION_ALREADY_USED` / `_REVOKED` / `_EXPIRED` | `410 INVITATION_EXPIRED` | API | — |
| CT-TRV-118 | P1 | `INVITATION_EMAIL_MISMATCH:` | `403 INVITATION_EMAIL_MISMATCH` | API | — |
| CT-TRV-119 | P1 | `TENANT_UNAVAILABLE:` | `423 TENANT_SUSPENDED` | API | — |
| CT-TRV-120 | P0 | `DELETE_FORBIDDEN:` / `AUDIT_IMMUTABLE:` | `500 INTERNAL` (indica bug; a API nunca apaga financeiro) | API | — |
| CT-TRV-121 | P1 | `EBD_*:` (ex.: `EBD_STUDENT_NOT_ENROLLED`) | `422` com o código `EBD_*`; `EBD_PERIOD_CLOSED` → `409` | API | ✅ `ebd` |
| CT-TRV-122 | P1 | `23505` em `*_desc_uk` | `409 DUPLICATE_DESCRIPTION` | API | ✅ `settings` |
| CT-TRV-123 | P1 | `23505` em `fee_rules_name_uk`, `ebd_periods_name_uk`, `ebd_classes_name_uk` | `409 DUPLICATE_NAME` | API | ✅ `settings` (taxas) |
| CT-TRV-124 | P0 | `23505` em `payments_one_active` | `409 ALREADY_PAID` | API | ◐ `payables` |
| CT-TRV-125 | P1 | `23505` em `ebd_enrollments_active_uk` / `ebd_lessons_day_uk` / `ebd_students_member_uk` | `409 EBD_ALREADY_ENROLLED` / `EBD_LESSON_DUPLICATE` / `EBD_STUDENT_EXISTS` | API | ✅ `ebd` |
| CT-TRV-126 | P1 | `23505` em `invitations_one_pending` / `tenant_memberships_member_uk` / índice de `slug` | `409 INVITATION_PENDING` / `MEMBER_ALREADY_LINKED` / `SLUG_TAKEN` | API | ◐ `team` |
| CT-TRV-127 | P1 | `23503` (FK) | `422 INVALID_REFERENCE` | API | — |
| CT-TRV-128 | P2 | `P0001` com prefixo desconhecido | `500 INTERNAL`, mensagem genérica | API | — |

## 12. Sessão no front (renovação do token)

Arquivo: `frontend/src/app/core/auth/auth-token.interceptor.ts`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-TRV-130 | P0 | RN-2.6 | Tela aberta há mais de 1 h guardou o token antigo; faz uma chamada | A chamada sai com o token atual da sessão (não o guardado pela tela) | FE | ✅ `auth-token.interceptor.spec.ts` |
| CT-TRV-131 | P0 | RN-2.6 | API responde `401` | Renova a sessão uma vez e repete a chamada com o token novo; o usuário não vê erro | FE | ✅ idem |
| CT-TRV-132 | P0 | RN-2.6 | Renovação falha (refresh revogado) | Limpa a sessão local e vai para `/login` (sem travar a tela) | FE | ✅ idem |
| CT-TRV-133 | P1 | RN-2.6 | Várias chamadas recebem `401` ao mesmo tempo | Uma única renovação compartilhada (`refreshAccessToken`) | FE | — |
| CT-TRV-134 | P1 | COD | Chamada a serviço externo (ViaCEP) ou sem `Bearer` | Passa intacta, sem buscar token | FE | ✅ idem |
| CT-TRV-135 | P1 | RN-2.6 | A chamada repetida também recebe `401` | Não entra em laço: devolve o erro | FE | — |
| CT-TRV-136 | P1 | RN-2.3 | API responde `403 MFA_REQUIRED` | Front leva ao fluxo de MFA | FE | — |
