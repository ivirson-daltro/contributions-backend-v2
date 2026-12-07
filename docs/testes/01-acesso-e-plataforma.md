# 01 — Acesso, igreja, equipe e plataforma

F01 (igreja e preferências), F02 (convite e sessão), F03 (perfil), F04 (equipe) e F21 (console do ADMIN global).

---

## F01 — Dados e preferências da igreja

Rotas: `GET/PUT /tenant`, `GET/PUT /tenant/settings`, `GET/PUT /tenant/logo`, `POST/DELETE /tenant/cancel-request`, `GET/PUT /tenant/role-access`, `GET /tenant/export` (`tenant-settings:write`; exportação `data:export`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-IGR-001 | P1 | RN-1.7 | `ADMIN_A` altera `name`, `document`, `timezone` | `200`; auditoria `TENANT_UPDATED` com antes/depois | API | — |
| CT-IGR-002 | P0 | RN-1.7 | `ADMIN_A` envia `slug`, `status` ou `trialEndsAt` no `PUT /tenant` | `400 VALIDATION_ERROR` (campo não aceito); nada muda | API | — |
| CT-IGR-003 | P0 | RN-1.7 | SQL como `ibg_api`: `update tenants set status/slug` | Negado (sem privilégio de coluna) | DB | ✅ `etl/tests` (35_assert_platform) |
| CT-IGR-004 | P1 | RN-1.4 | `timezone` inválido (`Mars/Base`) | `400 VALIDATION_ERROR`; o fuso anterior continua | API | — |
| CT-IGR-005 | P1 | COD | `PUT /tenant/settings` com `payableWindowDays` 61, `payableAlertDays` 31, `attachmentMaxMb` 0 ou 26, `weekStartsOn` 7 | `400 VALIDATION_ERROR` | API | — |
| CT-IGR-006 | P1 | COD | `PUT /tenant/settings` válido (inclui `requirePaymentReceipt`, `allowFutureDates`, `cascadeReopen`) | `200`; auditoria `TENANT_SETTINGS_UPDATED`; a próxima requisição já usa o valor novo | API | — |
| CT-IGR-007 | P1 | RN-2.3 | `PUT /tenant/settings` com `requireMfaRoles` | `400` (o MFA segue o acesso dos perfis; a lista fixa saiu das configurações); `GET /tenant/settings` não traz mais o campo | API | ✅ `mfa.test.cjs` |
| CT-IGR-008 | P1 | COD | Logo: envio de PNG/JPEG/WebP até 2 MB, por tema (claro/escuro) | `200`; a do outro tema é preservada; `GET /tenant/logo` devolve a do tema pedido e cai na clara se não houver escura | API | ✅ `settings` |
| CT-IGR-009 | P1 | COD | Logo: arquivo que não é imagem, acima de 2 MB, ou falha do Storage | `400 VALIDATION_ERROR` / `500 LOGO_STORAGE_ERROR`; nenhum objeto órfão | API | ✅ `settings` |
| CT-IGR-010 | P0 | RN-1.5 | `GET /tenant/export` | Planilha com uma aba por entidade, **só da igreja da requisição**; auditoria `TENANT_EXPORT_REQUESTED` | API | ✅ `tenant-export` |
| CT-IGR-011 | P1 | RN-1.5 | Exportação sem membros (`includeMembers=false` ou nenhum membro) | Omite a aba e o nome do membro nas contribuições | API | ✅ `tenant-export` |
| CT-IGR-012 | P0 | §4.2 | Exportação com a igreja `SUSPENDED` ou `CANCELLED` | `200` | API | — |
| CT-IGR-013 | P0 | RN-1.6 | `ADMIN_A` registra o pedido de cancelamento com motivo de 5 a 500 caracteres | `200`; `tenants.cancel_requested_at/reason/by` preenchidos; `GET /tenant` devolve `cancelRequest`; auditoria `TENANT_CANCEL_REQUESTED`; **nenhuma mensagem é enviada** e o status da igreja não muda | API | ✅ `settings` |
| CT-IGR-015 | P1 | RN-1.6 | Pedido sem motivo ou com menos de 5 caracteres | `400 VALIDATION_ERROR` | API | ✅ `settings` (contrato) |
| CT-IGR-016 | P1 | COD | Segundo pedido com um já registrado | `409 CANCEL_ALREADY_REQUESTED`; o primeiro é mantido | API | ✅ `settings` |
| CT-IGR-017 | P1 | COD | `DELETE /tenant/cancel-request` (retirar o pedido) | `200`; colunas limpas; auditoria `TENANT_CANCEL_REQUEST_WITHDRAWN`; sem pedido → `409 CANCEL_NOT_REQUESTED` | API | ✅ `settings` |
| CT-IGR-018 | P0 | COD | Não-admin chama `POST/DELETE /tenant/cancel-request` | `403 FORBIDDEN` | API | ✅ metadados (`settings`) |
| CT-IGR-019 | P1 | COD | Banco: motivo com menos de 5 ou mais de 500 caracteres, ou data sem motivo | Recusado pelas restrições de `tenants` | DB | ✅ `platform-console` (PGlite) |
| CT-IGR-020 | P1 | COD | Tela de configurações | Sem link de WhatsApp; com pedido registrado mostra data, quem pediu e motivo, e oferece "Retirar pedido" | FE | ✅ `settings-page.component.spec` |
| CT-IGR-021 | P1 | RN-1.8 | Admin grava CNPJ, endereço em partes, pastor, telefone e e-mail por `PUT /tenant`, com CEP e telefone mascarados, UF minúscula e número em branco | `200`; CEP e telefone só com dígitos; UF em maiúsculas; número `null`; `GET /tenant` devolve o mesmo; nome preservado; outra igreja continua sem eles | API | ✅ `tenant-letterhead.test.cjs` |
| CT-IGR-022 | P1 | RN-1.8 | Campo omitido; texto vazio; e-mail sem `@`; logradouro com 201 caracteres; CEP com 7 dígitos; telefone sem DDD; UF inexistente; Tesoureiro tenta gravar | Omitido fica como está; vazio vira `null`; `400` nos inválidos; `403` | API | ✅ `tenant-letterhead.test.cjs` |
| CT-IGR-023 | P1 | RN-1.8 | Relatórios de contribuições, despesas do mês e contribuintes com o cabeçalho preenchido | No PDF gerado: “CNPJ: 34.326.413/0001-82”, “Rua …, S/N, Bairro, Cidade–UF, CEP: 00000-000” e “PASTOR: … TEL: (00) 0 0000-0000 EMAIL: …” | API | ✅ `tenant-letterhead.test.cjs`, `contributions.test.cjs` |
| CT-IGR-024 | P2 | RN-1.8 | Cabeçalho só com telefone e e-mail; completo; sem nenhum dado; máscaras (CNPJ, telefone de 10 e 11 dígitos, CEP, endereço parcial) | Ordem: nome, CNPJ (com respiro), endereço, contato, título (12 pt acima); imprime só o preenchido (sem logradouro não há “S/N”); CNPJ fora do padrão sai como gravado | COD | ✅ `contributions.test.cjs` |
| CT-IGR-025 | P2 | RN-1.8, RN-1.5 | Exportação da igreja | Aba “Resumo”: CNPJ com máscara, Endereço em uma linha, Pastor, Telefone com máscara e E-mail | API | ✅ `tenant-export.test.cjs` |
| CT-IGR-026 | P1 | RN-1.8 | Banco que já tinha a primeira versão do cabeçalho (`20261207120000`, endereço em texto livre) recebe a `20261207130000` | Endereço preenchido vai para o logradouro; coluna `address` removida; telefone “(71) 98121-5544” vira “71981215544” e texto sem número vira `null`; depois disso o banco recusa telefone com máscara, CEP com 7 dígitos e UF inexistente | DB | ✅ `tenant-letterhead.test.cjs` |
| CT-IGR-014 | P1 | RN-1.1 | `GET /platform/public/tenants/by-slug/:slug` (público) | Devolve só `id`, `name`, `slug` (nunca status, documento, contadores) | API | — |

## F02 — Convite, aceite e `/me`

Rotas: `GET /me`, `GET /public/invitations/:token` (público), `POST /public/invitations/:token/accept`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-AUT-001 | P0 | RN-2.7 | Prévia de convite `PENDING` | `200 { tenant:{name,slug}, email, roles[], status, expiresAt, accountExists }`; sem dados além desses | API | — |
| CT-AUT-002 | P0 | RN-2.7 | Prévia com token desconhecido, com menos de 32 ou mais de 512 caracteres | `404 NOT_FOUND` (não revela se existiu) | API | — |
| CT-AUT-003 | P1 | RN-2.7 | Prévia de convite aceito, revogado ou vencido | Prévia informa o `status` correspondente | API | ✅ `etl/tests` (35) |
| CT-AUT-004 | P0 | RN-2.7 | Aceite **sem conta**: `{ displayName, password }` válidos | `201 { tenantId, membershipId }`; usuário criado no Auth com e-mail confirmado; associação `ACTIVE` com os perfis do convite; convite `ACCEPTED`; auditoria `INVITATION_ACCEPTED` | API | — |
| CT-AUT-005 | P0 | RN-2.2 | Aceite sem conta com senha de 7 caracteres, só letras ou só números | `400 VALIDATION_ERROR`; nenhum usuário criado | API | — |
| CT-AUT-006 | P1 | COD | Aceite sem conta com só `displayName` ou só `password` | `400 VALIDATION_ERROR` | API | — |
| CT-AUT-007 | P0 | RN-2.7 | Aceite sem login, mas o e-mail do convite **já tem conta** | `401 UNAUTHENTICATED` (precisa entrar e confirmar) | API | — |
| CT-AUT-008 | P1 | COD | Corrida: a conta é criada entre a prévia e o aceite | `409 ACCOUNT_EXISTS_LOGIN_REQUIRED` | API | — |
| CT-AUT-009 | P0 | RN-2.7 | Aceite **com conta** (JWT do mesmo e-mail, corpo `{}`) | `201`; associação criada | API | — |
| CT-AUT-010 | P0 | RN-2.7 | Aceite com JWT de **outro** e-mail | `403 INVITATION_EMAIL_MISMATCH`; nada criado | API | ✅ `etl/tests` (35) |
| CT-AUT-011 | P1 | COD | Aceite com JWT **e** `displayName`/`password` no corpo | `400 VALIDATION_ERROR` | API | — |
| CT-AUT-012 | P0 | RN-2.7 | Mesmo token aceito duas vezes | Segunda: `410 INVITATION_EXPIRED`; uma única associação | API | ✅ `etl/tests` (35) |
| CT-AUT-013 | P0 | RN-2.7 | Aceite de convite revogado ou vencido | `410 INVITATION_EXPIRED` | API | ✅ `etl/tests` (35) |
| CT-AUT-014 | P0 | RN-2.7 | Aceite com a igreja `SUSPENDED` ou `CANCELLED` | `423 TENANT_SUSPENDED`; nada criado | API | ✅ `etl/tests` (35) |
| CT-AUT-015 | P0 | RN-2.7 | Falha ao gravar a associação **depois** de criar o usuário no Auth | Usuário recém-criado é removido do Auth (compensação); erro traduzido | API | — |
| CT-AUT-016 | P0 | RN-2.7 | Token no banco | Só o hash é gravado; o token em claro não aparece em `invitations`, `audit_log` nem `outbox_events` | DB | — |
| CT-AUT-017 | P1 | RN-2.4 | `GET /me` sem `X-Tenant-Id` para quem tem 2 igrejas | `{ user, memberships:[…] }` com perfis e situação de MFA por igreja | API | — |
| CT-AUT-018 | P1 | RN-2.4 | `GET /me` com `X-Tenant-Id` | Acrescenta `permissions[]` efetivas, `tenant:{status, timezone, settings}` e `mfa` | API | — |
| CT-AUT-019 | P0 | D-19 | Cadastro direto no Supabase Auth (`signUp`) sem convite | Recusado (`enable_signup = false`) | E2E/infra | — |
| CT-AUT-020 | P2 | RN-2.2 | Rotas públicas de convite chamadas em rajada | `429 RATE_LIMITED` | API | — |

## F03 — Perfil do usuário

Rotas: `GET/PUT /profile`, `GET/PUT/DELETE /profile/avatar` (só autenticado, sem permissão específica).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-PRF-001 | P1 | RN-3.1 | Usuário com membro vinculado altera `displayName` e contato (telefone, e-mail, sexo, nascimento, endereço) | `200`; membro atualizado; auditoria `PROFILE_UPDATED`; tipo e situação do membro preservados | API | ✅ `profile` |
| CT-PRF-002 | P0 | RN-3.1 | Corpo com `memberTypeId`, `status`, `entryDate` ou `baptismDate` | `400 VALIDATION_ERROR` (campo não aceito); nada muda | API | ✅ `profile` (contrato) |
| CT-PRF-003 | P1 | COD | Usuário **sem** membro vinculado envia `contact` | `422 MEMBER_NOT_LINKED`; com só `displayName`, `200` | API | ✅ `profile` |
| CT-PRF-004 | P1 | COD | `displayName` com 1 caractere ou mais de 120 | `400 VALIDATION_ERROR` | API | — |
| CT-PRF-005 | P1 | COD | Foto: imagem válida | Normalizada para 256×256 WebP sem metadados, substitui a anterior, auditada | API | ✅ `profile-avatar` |
| CT-PRF-006 | P1 | COD | Foto: arquivo que não é imagem ou acima de 5 MB; falha do Storage | `400 VALIDATION_ERROR` / `500 AVATAR_STORAGE_ERROR`; sem objeto órfão | API | ✅ `profile-avatar` |
| CT-PRF-007 | P2 | COD | Remover foto | Foto some; `displayName` preservado; `GET /profile/avatar` → `404 AVATAR_NOT_FOUND` | API | ✅ `profile-avatar` |
| CT-PRF-008 | P0 | RN-3.2 | Troca de senha no front com senha atual errada | Erro "Senha atual incorreta"; a sessão do usuário não é afetada (conferência em cliente separado) | FE | — |

## F04 — Equipe: convites, perfis e situação

Rotas (`users:manage`, só TENANT_ADMIN): `GET /team`, `POST /team/invitations`, `POST /team/invitations/:id/{resend,revoke}`, `PUT /team/users/:id/roles`, `PUT /team/users/:id/status`, `PUT /team/users/:id/member`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EQP-001 | P1 | RN-4.1 | Convidar com e-mail, ≥ 1 perfil e membro opcional | `201 { id, link, expiresAt }` (7 dias); `link` só nesta resposta; auditoria `invitation.created` sem o token | API | ✅ `team` |
| CT-EQP-002 | P1 | RN-4.1 | Convite sem perfil, com perfil repetido ou perfil inexistente | `400 VALIDATION_ERROR` | API | ✅ `team` (contrato) |
| CT-EQP-003 | P1 | RN-4.1 | Segundo convite pendente para o mesmo e-mail | `409 INVITATION_PENDING` | API | ✅ `team` |
| CT-EQP-004 | P1 | COD | Convite para e-mail que já tem acesso ativo à igreja | `409 ALREADY_HAS_ACCESS` | API | ✅ `team` |
| CT-EQP-005 | P1 | RN-4.6 | Convite com membro já vinculado a outro acesso ativo | `409 MEMBER_ALREADY_LINKED` | API | ✅ `team` |
| CT-EQP-006 | P0 | RN-4.1 | Reenviar convite | Novo token e novo link; o link anterior passa a dar `410`/`404` | API | ◐ `team` |
| CT-EQP-007 | P1 | RN-4.1 | Revogar convite | Prévia do link informa `REVOKED`; aceite → `410` | API | ◐ `team` |
| CT-EQP-008 | P0 | RN-4.7 | `ADMIN_A` reenvia/revoga convite `created_by_platform` | `403 PLATFORM_INVITATION_READONLY` | API | ✅ `team` |
| CT-EQP-009 | P0 | RN-4.7 | `ADMIN_A` age sobre convite da igreja B | `404 INVITATION_NOT_FOUND` | API | — |
| CT-EQP-010 | P0 | RN-4.3 | Trocar perfis de outra pessoa (`TES_A` + TENANT_ADMIN) com motivo | `200`; ela ganha `users:manage` e mantém `expenses:write`; auditoria `membership.roles_changed` com antes/depois e motivo | API | ✅ `team` |
| CT-EQP-011 | P1 | RN-19.3 | Trocar perfis sem motivo ou com motivo < 5 caracteres | `400 VALIDATION_ERROR` | API | ✅ `team` (contrato) |
| CT-EQP-012 | P1 | COD | Trocar perfis para o mesmo conjunto | `200` sem auditoria nova | API | — |
| CT-EQP-013 | P0 | COD (muda RN-5.4) | `ADMIN_A` altera **os próprios** perfis, com outro TENANT_ADMIN ativo | `200`; pode inclusive deixar de ser TENANT_ADMIN | API | ✅ `team` |
| CT-EQP-014 | P0 | RN-5.3 | `ADMIN_A`, **único** TENANT_ADMIN ativo, retira o próprio TENANT_ADMIN | `409 LAST_TENANT_ADMIN` com mensagem "Você é o único administrador ativo…"; perfis inalterados | API | ✅ `team` |
| CT-EQP-015 | P0 | RN-5.3 | A igreja tem só dois admins, `ADMIN_A` e `ADMIN_A2`; `ADMIN_A` retira o TENANT_ADMIN de `ADMIN_A2` | `200` (o próprio `ADMIN_A` continua admin) | API | — |
| CT-EQP-016 | P0 | RN-5.3 | Concorrência: dois admins (A1 e A2, únicos) retiram o próprio TENANT_ADMIN ao mesmo tempo | Exatamente um consegue; o outro recebe `409 LAST_TENANT_ADMIN` (trava consultiva na API e no gatilho) | API/DB | — (migration `20261203190000` ainda não testada em banco) |
| CT-EQP-017 | P0 | RN-5.3 | SQL direto como `ibg_api`: remover o último `membership_roles` TENANT_ADMIN ou suspender a associação dele | `LAST_TENANT_ADMIN` do gatilho | DB | ✅ `etl/tests` |
| CT-EQP-018 | P0 | RN-5.4 | `ADMIN_A` altera a **própria** situação (`PUT /team/users/{self}/status`) | `403 SELF_CHANGE_FORBIDDEN` | API | ✅ `team` |
| CT-EQP-019 | P0 | RN-4.5 | Suspender outra pessoa com motivo | `200`; na próxima requisição dela, `403 MEMBERSHIP_INACTIVE`; histórico preservado | API | ◐ `team` |
| CT-EQP-020 | P1 | COD | Remover (`REMOVED`) outra pessoa | Perfis apagados; reativar depois exige novo convite (não devolve perfis antigos) | API | ◐ `team` |
| CT-EQP-021 | P1 | RN-4.6 | Vincular membro a um acesso (`PUT /team/users/:id/member`) já vinculado a outro acesso ativo | `409 MEMBER_ALREADY_LINKED` | API | ✅ `team` |
| CT-EQP-022 | P1 | COD | Vincular membro inexistente ou excluído | `404 MEMBER_NOT_FOUND` | API | — |
| CT-EQP-023 | P0 | §4.4 | `ADMIN_A` altera perfis/situação de usuário da igreja B | `404 USER_NOT_FOUND` | API | — |
| CT-EQP-024 | P1 | RN-4.4 | Dar um perfil com escrita a quem não tem MFA | `200`; no próximo acesso à igreja a pessoa é levada a configurar MFA | API/E2E | ◐ `mfa.e2e.ts` (tesoureiro sem autenticador) |
| CT-EQP-025 | P1 | COD | Perfis EBD (`EBD_SUPERINTENDENT`, `EBD_TEACHER`) em convite e troca de perfis | Aceitos (constraint `membership_roles_role_check` atualizada) | API | — |
| CT-EQP-026 | P1 | COD | Front: o próprio admin abre "Editar meus perfis" sendo o único admin | Caixa de TENANT_ADMIN travada com dica; ao deixar de ser admin (havendo outro), a tela vai para a página inicial da igreja | FE | ✅ `team` specs |

## F21 — Console do ADMIN global

Rotas (`PlatformAdminGuard`: `platform_admins` ACTIVE + `aal2`): `GET/POST /platform/tenants`, `GET /platform/tenants/:id`, `PUT /platform/tenants/:id/status`, `POST /platform/tenants/:id/admin-invitations`, `POST /platform/tenants/:id/admin-invitations/:invitationId/revoke`, `GET/POST /platform/admins`, `PUT /platform/admins/:userId/access`, `GET /platform/audit`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-PLT-001 | P0 | RN-21.1 | Usuário comum ou TENANT_ADMIN chama `/platform/*` | `403 FORBIDDEN` | API | ✅ `platform-db.test.cjs` (TENANT_ADMIN → 403, banco completo), `platform-console` |
| CT-PLT-002 | P0 | RN-21.1 | ADMIN global com `aal1` | `403 MFA_REQUIRED` | API | ◐ |
| CT-PLT-003 | P0 | RN-21.3 | Criar igreja com `slug`, `name`, `adminEmail` | `201`; igreja `TRIAL`, catálogos e taxas semeados, **0 associações**, 1 convite TENANT_ADMIN pendente; link só nesta resposta; `platform_audit_log` e `audit_log` da igreja | API | ✅ `etl/tests` (35), ◐ `platform-console` |
| CT-PLT-004 | P1 | RN-1.1 | `slug` com maiúscula, iniciando por hífen, 1 caractere, 42 caracteres, ou reservado (`www, api, app, admin, platform, auth, static`) | `400 VALIDATION_ERROR` | API | ◐ |
| CT-PLT-005 | P0 | F01 aceite | `slug` já usado | `409 SLUG_TAKEN`; nada criado | API | — |
| CT-PLT-006 | P1 | COD | Igreja criada sem `timezone` | Fuso `America/Sao_Paulo` | API | ✅ `platform-timezone` |
| CT-PLT-007 | P0 | RN-21.2 | Respostas do console (lista, detalhe, auditoria) | Só metadados e contadores; nenhum nome de membro, valor, anexo, e-mail de usuário da igreja | API | ◐ |
| CT-PLT-008 | P0 | RN-21.2 | Como `ibg_platform`, `select` em qualquer tabela de negócio (inclusive `document_files`, `minutes`, `ebd_*`) | `permission denied` | DB | ✅ `isolation.test.cjs`, `platform-db.test.cjs` |
| CT-PLT-009 | P0 | RN-21.4 | Novo convite de TENANT_ADMIN com a igreja **sem** admin ativo | `201`; convite pendente anterior revogado; auditado nos dois logs | API | ◐ |
| CT-PLT-010 | P0 | RN-21.4 | Novo convite com a igreja **com** admin ativo | `409 TENANT_HAS_ADMIN` | API | ✅ `etl/tests` (35) |
| CT-PLT-011 | P1 | RN-21.4 | Revogar convite que não é o pendente da igreja | `404 NOT_FOUND` | API | — |
| CT-PLT-012 | P0 | RN-21.5 | Mudar status com motivo ≥ 5 | `200`; auditado; a igreja passa a responder conforme §4.2 | API | ✅ `platform-console` |
| CT-PLT-013 | P1 | RN-21.5 | Mudar status sem motivo ou motivo curto | `400 VALIDATION_ERROR` / `422 REASON_REQUIRED` | API | ✅ `platform-console` |
| CT-PLT-014 | P0 | RN-21.5 | Mudar status de igreja `CANCELLED` | `409 TENANT_CANCELLED_IRREVERSIBLE` | API | ◐ |
| CT-PLT-015 | P1 | RN-21.6 | Convidar ADMIN global (conta nova) | Usuário criado no Auth sem senha + e-mail de definição; adicionado à plataforma; falha → compensação | API | ✅ `platform-console` |
| CT-PLT-016 | P1 | COD | Convidar quem já é ADMIN global | `409 ALREADY_PLATFORM_ADMIN` | API | — |
| CT-PLT-017 | P0 | RN-21.6 | Suspender ou remover o **único** ADMIN global ativo | `409 LAST_PLATFORM_ADMIN` | API/DB | ✅ `etl/tests`, ◐ `platform-console` |
| CT-PLT-018 | P1 | COD | ADMIN global altera o **próprio** acesso | `409 PLATFORM_SELF_CHANGE` | API | ✅ `platform-console` |
| CT-PLT-019 | P1 | RN-21.6 | `PUT /platform/admins/:userId/access` sem motivo | `400 VALIDATION_ERROR` | API | ✅ `platform-console` |
| CT-PLT-020 | P1 | F21 | `GET /platform/audit` com filtros `from`, `to`, `action` e cursor | Paginação por cursor estável, sem repetir nem pular linha; cursor malformado → `400` | API | ✅ `platform-console` |
| CT-PLT-021 | P0 | RN-5.7 | ADMIN global entra numa igreja só por convite comum; os papéis não se herdam | Sem convite: `404` nas rotas da igreja; com convite: só os perfis convidados | API | — |
| CT-PLT-022 | P0 | RN-1.6 | Igreja com pedido de cancelamento registrado | Grade e detalhe da plataforma mostram "Cancelamento solicitado", data, motivo e quem pediu; filtro "Com pedido de cancelamento"; CSV com data e motivo | API/FE | ✅ `platform-console`, `tenants.component.spec` |
