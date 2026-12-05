# 06 — Escola Bíblica Dominical (F24)

F24 não está na especificação de construção; a fonte é o código (`backend/src/modules/ebd`, migrations `20261202120012_ebd.sql` e `20261203130000_ebd_rules.sql`) e as regras definidas pelo usuário em 03/12/2026.

**Quem vê o quê.** TENANT_ADMIN, SECRETARY (só consulta), PRESIDENT e EBD_SUPERINTENDENT enxergam **todas** as classes (e qualquer outro perfil a quem a igreja liberar a EBD). EBD_TEACHER enxerga **só as classes em que está atribuído**; fora delas recebe `404` (nunca `403`). Permissões por perfil na tabela 4.1 de [`00-transversal.md`](00-transversal.md).

Massa extra: período `P1` (ativo, contém hoje), período `P0` (encerrado); classes `JUV` (AGE, 12–17), `ADU` (AGE, 18+), `NOV` (SPECIAL, novos convertidos); `PROF_A1` atribuído a `JUV`, `PROF_A2` atribuído a `ADU`.

---

## Períodos

Rotas: `GET/POST /ebd/periods`, `PUT /ebd/periods/:id`, `POST /ebd/periods/:id/{activate,close,reopen}`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-001 | P1 | COD | Criar período com nome e datas | `201 PLANNED`; auditoria `EBD_PERIOD_CREATED` | API | ◐ |
| CT-EBD-002 | P1 | COD | Fim anterior ao início; nome vazio ou > 80 | `400 VALIDATION_ERROR` | API | ✅ `ebd` (contrato) |
| CT-EBD-003 | P1 | COD | Nome repetido (sem acento/caixa) na igreja | `409 DUPLICATE_NAME` | API | — |
| CT-EBD-004 | P1 | COD | Iniciar período `PLANNED` | `ACTIVE`; iniciar de novo → `409 EBD_PERIOD_NOT_PLANNED` | API | — |
| CT-EBD-005 | P0 | COD | Mudar datas deixando aulas fora do novo intervalo | `422 EBD_LESSON_OUT_OF_PERIOD`; nada muda | API | — |
| CT-EBD-006 | P0 | COD | Editar período encerrado | `409 EBD_PERIOD_CLOSED` | API | — |
| CT-EBD-007 | P0 | COD | Encerrar | `CLOSED`, `closed_at/by`; matrículas `ACTIVE` viram `COMPLETED` com saída no fim do período; auditoria com a quantidade | API | ✅ `ebd` |
| CT-EBD-008 | P1 | COD | Encerrar período já encerrado | `409 EBD_PERIOD_CLOSED` | API | — |
| CT-EBD-009 | P0 | COD | Reabrir com motivo ≥ 5 | `ACTIVE`; matrículas `COMPLETED` voltam a `ACTIVE` (salvo se o aluno já tiver outra ativa no período); auditoria `EBD_PERIOD_REOPENED` | API | ✅ `ebd` |
| CT-EBD-010 | P1 | COD | Reabrir sem motivo; reabrir período aberto | `400` / `409 EBD_PERIOD_NOT_CLOSED` | API | ◐ |
| CT-EBD-011 | P0 | COD | Período encerrado: criar/editar aula, lançar chamada (API e SQL direto) | `409 EBD_PERIOD_CLOSED` | API/DB | ✅ `ebd` |
| CT-EBD-012 | P1 | COD | Período de referência das telas sem `periodId` | O ativo mais recente; senão o planejado já iniciado; senão o mais recente | API | — |
| CT-EBD-013 | P0 | COD | `DELETE` físico de qualquer tabela `ebd_*` via SQL | `DELETE_FORBIDDEN` | DB | — |

## Classes e professores

Rotas: `GET /ebd/classes`, `GET /ebd/classes/:id`, `POST/PUT /ebd/classes…`, `PUT /ebd/classes/:id/teachers`, `GET /ebd/teacher-options`, `GET /ebd/classes/:id/summary`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-020 | P1 | COD | Criar classe AGE com faixa 12–17 | `201`; auditoria `EBD_CLASS_CREATED` | API | ◐ |
| CT-EBD-021 | P1 | COD | Idade máxima menor que a mínima; idade > 120 | `400 VALIDATION_ERROR` | API | — |
| CT-EBD-022 | P1 | COD | Classe SPECIAL enviada com faixa etária | Faixa descartada (gravada nula) | API | — |
| CT-EBD-023 | P1 | COD | Nome repetido na igreja | `409 DUPLICATE_NAME` | API | — |
| CT-EBD-024 | P0 | RN-24.10 | Definir professores entre os **membros ativos** (com ou sem acesso ao sistema) | `200`; membro inativo, excluído ou de outra igreja → `422 INVALID_REFERENCE`; professor repetido → `400`; corpo antigo com `membershipId` → `400` | API | ✅ `ebd` |
| CT-EBD-029 | P0 | RN-24.10 | Professor com acesso: perfil EBD_TEACHER vinculado ao cadastro do membro professor | Vê só as classes desse membro; sem vínculo, não vê classe nenhuma; `GET /ebd/teacher-options` traz `hasAccess` e os perfis | API/FE | ✅ `ebd`, tela |
| CT-EBD-025 | P1 | COD | Trocar a lista de professores | Substitui; auditoria `EBD_TEACHER_ASSIGNED` e `EBD_TEACHER_REMOVED` só com as diferenças | API | — |
| CT-EBD-026 | P0 | COD | `PROF_A1` lista classes | Só `JUV`; `GET /ebd/classes/{ADU}` → `404 EBD_CLASS_NOT_FOUND` | API | ✅ `ebd` |
| CT-EBD-027 | P1 | COD | Resumo da classe | Frequência % = presentes / (presentes + faltas), justificada fora do denominador; faltas seguidas contadas da aula mais recente para trás até a primeira presença | API | ✅ `ebd` |
| CT-EBD-028 | P1 | COD | Lista de classes | Alunos e aulas do período de referência, próxima aula planejada, quantidade de alertas, `mine` para o professor | API | ◐ |

## Alunos

Rotas: `GET /ebd/students`, `GET /ebd/students/:id`, `POST/PUT /ebd/students…`, `GET /ebd/members/lookup` (`ebd:lookup-members`), `GET /ebd/students/:id/progress`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-030 | P0 | RN-24.4 | Todo membro é aluno: membro criado (por qualquer caminho) | Registro `MEMBER` criado na hora (gatilho); usa nome, nascimento e telefone do cadastro de membro, sem cópia; membro de outra igreja não aparece | API/DB | ✅ `ebd` |
| CT-EBD-031 | P0 | RN-24.4 | Cadastrar membro como aluno (`POST /ebd/students` com `memberId`) | `400 VALIDATION_ERROR` (só `VISITOR` ou `CHILD`) | API | ✅ `ebd` |
| CT-EBD-032 | P1 | RN-24.4 | Sem `kind` ou sem nome | `400 VALIDATION_ERROR` | API | ✅ `ebd` (contrato) |
| CT-EBD-033 | P0 | LGPD art. 14 | Criança sem responsável (nome **e** telefone, ou membro responsável) | `422 EBD_GUARDIAN_REQUIRED` | API/FE | ✅ `ebd`, tela |
| CT-EBD-034 | P0 | LGPD art. 14 | Criança com responsável, **sem consentimento** | `422 EBD_GUARDIAN_REQUIRED` | API | ✅ `ebd` |
| CT-EBD-035 | P0 | LGPD art. 14 | Criança com responsável e consentimento | `201`, `kind = CHILD`; `guardian_consent_at` gravado; edição posterior mantém a data original | API/E2E | ✅ `ebd`, `documents-ebd.e2e.ts` |
| CT-EBD-036 | P0 | RN-24.4 | Criança sem nascimento; criança com 12 anos ou mais; visitante menor de 12 | `422 EBD_CHILD_BIRTH_REQUIRED` / `422 EBD_CHILD_TOO_OLD` / `422 EBD_VISITOR_IS_CHILD` | API/FE | ✅ `ebd`, tela |
| CT-EBD-037 | P0 | COD | `guardianMemberId` excluído ou de outra igreja | `422 INVALID_REFERENCE` "Membro não encontrado" | API | ✅ `isolation` |
| CT-EBD-044 | P1 | RN-24.4 | Visitante de 12 anos ou mais, sem nascimento ou sem responsável | `201`, `kind = VISITOR`; campos de responsável gravados nulos | API/FE | ✅ `ebd`, tela |
| CT-EBD-045 | P0 | RN-24.4 | Membro inativo / excluído | Aluno `INACTIVE` e matrícula recusada (`422 EBD_STUDENT_INACTIVE`) / some da lista de alunos | API | ✅ `ebd` |
| CT-EBD-046 | P1 | RN-24.4 | Editar aluno membro | Só situação e observações mudam; nome e dados vêm do cadastro de membros | API/FE | ✅ `ebd` |
| CT-EBD-047 | P1 | RN-24.4 | Lista de alunos com `kind` | Filtra por Membros, Visitantes, Crianças; a tela mostra o filtro e os botões Novo visitante e Nova criança | API/FE | ✅ `ebd`, tela |
| CT-EBD-048 | P1 | migração | Dados anteriores | Aluno com membro → `MEMBER`; sem membro e com menos de 12 anos → `CHILD`; demais → `VISITOR`; todo membro sem registro ganha o seu; professor/“quem ensinou” mapeados pelo vínculo do acesso | DB | ◐ (migração aplicada nas suítes; sem dado antigo de teste) |
| CT-EBD-038 | P1 | COD | Nascimento no futuro | Recusado (`CHECK` do banco) | DB | — |
| CT-EBD-039 | P0 | RN-19.4 | Auditoria de aluno | Só tipo, nome, situação e se houve consentimento; **sem** telefone nem nascimento | API | ✅ `ebd` |
| CT-EBD-040 | P1 | COD | Lista mostra responsável e telefone dele (criança) | `guardianPhone` = telefone informado ou do membro responsável | API | — |
| CT-EBD-041 | P0 | COD | `PROF_A1` abre aluno que nunca esteve em `JUV` | `404 EBD_STUDENT_NOT_FOUND` | API | ✅ `ebd` |
| CT-EBD-042 | P1 | COD | Busca de membros (`q` ≥ 2) | Só membros ativos não excluídos; indica se já é aluno; máximo 20 | API | — |
| CT-EBD-043 | P1 | COD | Evolução do aluno | Por período e classe, mais as últimas 40 presenças; para o professor, só das classes dele | API | — |

### Cadastro do membro pela EBD

Rotas: `GET/PUT /ebd/students/:id/member` (`ebd:edit-member`: TENANT_ADMIN, EBD_SUPERINTENDENT). Campos: nome, nascimento, sexo, telefone, e-mail.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-050 | P0 | COD | `SUP_A` altera os cinco campos do membro de um aluno | `200`; membro atualizado; auditoria `MEMBER_UPDATED` com `changedFields`, `source: "ebd"` e `studentId` | API | ◐ `ebd-member-edit.test.cjs` (falta conferir a auditoria); E2E `documents-ebd.e2e.ts` |
| CT-EBD-051 | P0 | COD | Corpo com `memberTypeId`, `status`, endereço ou datas da igreja | `400 VALIDATION_ERROR` (campos não aceitos) | API | — |
| CT-EBD-052 | P0 | COD | Aluno sem membro vinculado, ou membro excluído | `422 EBD_STUDENT_NOT_MEMBER` | API | — |
| CT-EBD-053 | P0 | COD | `PROF_A1`, `PRE_A`, `TES_A`, `FIS_A` | `403 FORBIDDEN` | API | ◐ `ebd-member-edit.test.cjs` (professor) |
| CT-EBD-054 | P1 | COD | Nada mudou | `200` sem auditoria | API | — |
| CT-EBD-055 | P1 | COD | E-mail vazio | Gravado como nulo; e-mail inválido → `400` | API | — |
| CT-EBD-056 | P1 | COD | Membro que **não** é aluno da EBD | Não há rota para isso (decisão confirmada em 04/12: **apenas membros alunos**, RN-24.5). A rota é pelo aluno: id de membro que não é aluno → `404`; `/members/:id` → `403` para o superintendente | API | ✅ `ebd-member-edit.test.cjs` |
| CT-EBD-057 | P2 | COD | Front: Enter dentro do bloco "Cadastro do membro" | Salva só o membro, não envia o formulário do aluno | FE | ◐ |

## Matrículas

Rotas: `POST /ebd/enrollments`, `POST /ebd/enrollments/:id/transfer`, `POST /ebd/enrollments/:id/withdraw`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-060 | P0 | COD | Matricular sem data | Data = hoje, limitada às datas do período | API | — |
| CT-EBD-061 | P0 | COD | Aluno já matriculado no período (outra classe) | `409 EBD_ALREADY_ENROLLED` (um aluno, uma classe por período) | API | ✅ `ebd` |
| CT-EBD-062 | P0 | COD | Período encerrado | `409 EBD_PERIOD_CLOSED` | API | — |
| CT-EBD-063 | P1 | COD | Classe inativa | `422 EBD_CLASS_INACTIVE` | API | — |
| CT-EBD-064 | P1 | COD | Aluno inativo; aluno inexistente | `422 EBD_STUDENT_INACTIVE` / `404 EBD_STUDENT_NOT_FOUND` | API | — |
| CT-EBD-065 | P0 | COD | Data fora do período | `422 EBD_ENROLLMENT_OUT_OF_PERIOD` | API | — |
| CT-EBD-066 | P0 | regra 03/12 | Classe AGE: aluno sem nascimento | `422 EBD_AGE_UNKNOWN` | API | — |
| CT-EBD-067 | P0 | regra 03/12 | Classe AGE 12–17: aluno com 11 ou 18 anos **na data da matrícula** | `422 EBD_AGE_OUT_OF_RANGE` com a idade e a faixa | API | — |
| CT-EBD-068 | P0 | regra 03/12 | Aluno que faz 12 anos exatamente na data da matrícula | Aceito (limite inclusivo; aniversário conta no dia) | UNIT/API | — |
| CT-EBD-069 | P0 | regra 03/12 | Classe SPECIAL: matricular sendo `ADMIN_A` | `403 EBD_SUPERINTENDENT_REQUIRED` (`SEC_A` recebe `403 FORBIDDEN`: não tem `ebd:manage`) | API | — |
| CT-EBD-070 | P0 | regra 03/12 | Classe SPECIAL: matricular sendo `SUP_A` | `201`, sem checar idade | API | — |
| CT-EBD-071 | P0 | COD | Transferir | Matrícula antiga `TRANSFERRED` com saída na data; nova `ACTIVE` na classe destino a partir da data; auditoria `EBD_TRANSFERRED` | API | — |
| CT-EBD-072 | P1 | COD | Transferir para a mesma classe | `422 EBD_SAME_CLASS` | API | — |
| CT-EBD-073 | P0 | regra 03/12 | Transferir **saindo** de classe SPECIAL sem ser superintendente | `403 EBD_SUPERINTENDENT_REQUIRED` | API | — |
| CT-EBD-074 | P0 | regra 03/12 | Transferir para classe AGE com idade fora da faixa na data | `422 EBD_AGE_OUT_OF_RANGE` | API | — |
| CT-EBD-075 | P1 | COD | Data de transferência antes da matrícula ou depois do fim do período | `422 EBD_ENROLLMENT_OUT_OF_PERIOD` | API | — |
| CT-EBD-076 | P1 | COD | Registrar saída antes da matrícula | `422 EBD_ENROLLMENT_OUT_OF_PERIOD` | API | — |
| CT-EBD-077 | P1 | COD | Transferir/registrar saída de matrícula não ativa | `409 EBD_ENROLLMENT_NOT_ACTIVE` | API | — |
| CT-EBD-078 | P0 | COD | Transferir/registrar saída com o período encerrado | `409 EBD_PERIOD_CLOSED` | API | — |
| CT-EBD-092 | P1 | pedido 04/12 | Registrar saída com comentário “Mudou de cidade” | `200`; `left_note` gravado; aparece no resumo da classe (`leftNote`) e no histórico do aluno; auditoria `EBD_WITHDRAWN` com `note`. Sem comentário → `left_note` nulo; comentário só com espaços vira nulo; acima de 500 caracteres → `400 VALIDATION_ERROR`; transferência não leva comentário | API/FE | ✅ `ebd` |

## Aulas

Rotas: `GET /ebd/lessons`, `GET /ebd/lessons/:id`, `POST /ebd/lessons`, `PUT /ebd/lessons/:id`, `POST /ebd/lessons/:id/{hold,cancel}`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-080 | P1 | COD | Criar aula sem informar quem ensinou | `taughtBy` = quem criou | API | — |
| CT-EBD-081 | P0 | COD | Data fora do período | `422 EBD_LESSON_OUT_OF_PERIOD` (gatilho) | API/DB | ✅ `ebd` |
| CT-EBD-082 | P0 | COD | Segunda aula da mesma classe na mesma data | `409 EBD_LESSON_DUPLICATE` | API | ✅ `ebd` |
| CT-EBD-083 | P1 | COD | Professor informado sem acesso ativo | `422 INVALID_REFERENCE` "Professor não encontrado" | API | — |
| CT-EBD-084 | P0 | COD | `PROF_A1` cria aula em `ADU` | `404 EBD_CLASS_NOT_FOUND` | API | ✅ `ebd` |
| CT-EBD-085 | P0 | COD | Editar com `version` antiga | `409 STALE_VERSION` | API | — |
| CT-EBD-086 | P1 | COD | Mudar a data de aula já realizada ou cancelada | `422 EBD_LESSON_DATE_LOCKED` | API | — |
| CT-EBD-087 | P1 | COD | Mudar classe ou período de uma aula (SQL) | `EBD_LESSON_MOVE_FORBIDDEN` | DB | — |
| CT-EBD-088 | P0 | COD | Marcar como realizada aula de data futura (sem `allowFutureDates`) | `422 EBD_FUTURE_ATTENDANCE` | API | ✅ `ebd` |
| CT-EBD-089 | P1 | COD | Marcar como realizada aula que não está planejada | `409 EBD_LESSON_NOT_PLANNED` | API | — |
| CT-EBD-090 | P1 | COD | Cancelar aula com motivo | `CANCELLED`, chamada destravada e fora das contas; cancelar de novo → `409 EBD_LESSON_CANCELLED` | API | — |
| CT-EBD-091 | P1 | COD | Cancelar sem motivo | `400 VALIDATION_ERROR` | API | — |

## Chamada

Rota: `PUT /ebd/lessons/:id/attendance` com `{ items:[{studentId, status: PRESENT|ABSENT|JUSTIFIED, note?}], visitorsCount?, finalize? }`. Quem lança: TENANT_ADMIN e EBD_SUPERINTENDENT em qualquer classe; EBD_TEACHER só nas próprias. O Secretário só consulta (padrão).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-100 | P0 | COD | Chamada de aula **planejada** (não realizada) | `422 EBD_LESSON_NOT_HELD` | API | ✅ `ebd` |
| CT-EBD-101 | P0 | COD | Aluno não matriculado na classe **na data da aula** (entrou depois ou saiu antes) | `422 EBD_STUDENT_NOT_ENROLLED`; nada gravado | API/DB | ✅ `ebd` |
| CT-EBD-102 | P0 | COD | Lista de chamada | Só quem estava matriculado na data da aula, com a marcação atual e as 3 últimas presenças | API | ✅ `ebd` |
| CT-EBD-103 | P0 | regra 03/12 | `finalize: true` com alunos sem marcação | Os não marcados entram como **falta** (`ABSENT`); chamada finalizada; auditoria `EBD_ATTENDANCE_RECORDED` (com quantos completados) e `EBD_ATTENDANCE_CLOSED` | API | ✅ `ebd` |
| CT-EBD-104 | P0 | COD | Corrigir chamada **já finalizada** | Permitido; auditoria `EBD_ATTENDANCE_CORRECTED` com status antes e depois de cada aluno alterado | API | ◐ |
| CT-EBD-105 | P1 | COD | Reenviar a mesma chamada sem mudanças | Sem auditoria nova | API | — |
| CT-EBD-106 | P1 | COD | Aluno repetido em `items`; mais de 300 itens; `visitorsCount` > 999 | `400 VALIDATION_ERROR` | API | ✅ `ebd` (contrato) |
| CT-EBD-107 | P0 | COD | `PROF_A1` lança chamada de aula de `ADU` | `404 EBD_LESSON_NOT_FOUND` | API | ✅ `ebd` |
| CT-EBD-108 | P0 | COD | `PRE_A` (sem `ebd:attendance`) | `403 FORBIDDEN` | API | ✅ `ebd` |
| CT-EBD-109 | P1 | COD | Visitantes sem cadastro | `visitorsCount` gravado; não entra na frequência | API | — |
| CT-EBD-110 | P1 | COD | Frequência e faltas seguidas | Só aulas `HELD` contam. Falta justificada fica fora do denominador da frequência, mas conta como "sem presença" na sequência de faltas seguidas | API | ✅ `ebd` |

## Alertas e ajustes

Rotas: `GET /ebd/alerts/absences?min&classId` (`ebd:report`), `GET /ebd/settings`, `PUT /ebd/settings` (`ebd:settings`).

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-120 | P1 | regra 03/12 | Limiar padrão | 3 faltas seguidas | API | — |
| CT-EBD-121 | P1 | regra 03/12 | `PUT /ebd/settings` com 1 e com 20 | `200`; auditoria `EBD_SETTINGS_UPDATED` | API | — |
| CT-EBD-122 | P1 | regra 03/12 | Limiar 0 ou 21 | `400 VALIDATION_ERROR` (e `CHECK` no banco) | API/DB | — |
| CT-EBD-123 | P0 | COD | `SEC_A` altera o limiar | `403 FORBIDDEN` (só ADMIN e superintendente) | API | — |
| CT-EBD-124 | P0 | COD | Alertas para `PROF_A1` | Só alunos das classes dele | API | — |
| CT-EBD-125 | P1 | COD | Alerta traz contato | Telefone do aluno e do responsável | API | ◐ |

## Anotações

Rotas: `GET /ebd/students/:id/notes` (`ebd:read` + `ebd:notes` ou `ebd:notes-read-all`), `POST /ebd/students/:id/notes`, `PUT /ebd/notes/:id`, `DELETE /ebd/notes/:id?version=`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-130 | P0 | COD | Quem lê | O autor, os professores da classe da anotação e quem tem `ebd:notes-read-all` (ADMIN, PRESIDENT, superintendente) | API | ✅ `ebd` |
| CT-EBD-131 | P0 | COD | `SEC_A` (tem `ebd:read`, sem `ebd:notes*`) lista anotações | `403 FORBIDDEN` | API | — |
| CT-EBD-132 | P0 | COD | `PRE_A` ou `SUP_A` lê anotação de classe que não é dele | Lê; auditoria `EBD_NOTE_READ` com a quantidade lida (sem o texto) | API | ✅ `ebd` |
| CT-EBD-133 | P0 | RN-19.4 | Auditoria de anotação (criar, editar, remover, ler) | Nunca contém o texto | API | ✅ `ebd` |
| CT-EBD-134 | P0 | COD | Criar sem classe, sendo professor, para aluno sem matrícula ativa na classe dele | `422 EBD_STUDENT_NOT_ENROLLED` | API | — |
| CT-EBD-135 | P1 | COD | Criar sem classe | Usa a classe atual do aluno (dentro do alcance de quem escreve) e a data de hoje | API | — |
| CT-EBD-136 | P0 | COD | Editar anotação de outra pessoa | `404 EBD_NOTE_NOT_FOUND` (só o autor edita) | API | — |
| CT-EBD-137 | P0 | COD | Remover anotação de outra pessoa sendo professor | `404 EBD_NOTE_NOT_FOUND` | API | — |
| CT-EBD-138 | P1 | COD | Remover anotação de outra pessoa com `ebd:notes` **e** `ebd:notes-read-all` (superintendente, ADMIN) | Remoção lógica; auditoria `EBD_NOTE_REMOVED` | API | — |
| CT-EBD-139 | P1 | COD | Editar/remover com `version` antiga | `409 STALE_VERSION` | API | — |
| CT-EBD-140 | P1 | COD | Trocar autor ou aluno da anotação (SQL) | `EBD_NOTE_IMMUTABLE_OWNER` | DB | — |
| CT-EBD-142 | P1 | pedido 04/12 | Anotação do tipo **Pedagógico** (`PEDAGOGICAL`) | `201`; aceita pelo banco; lida com as mesmas regras dos outros tipos; a lista de tipos da tela mostra “Pedagógico” | API/FE | ✅ `ebd` |
| CT-EBD-141 | P1 | COD | Texto vazio ou > 4000; tipo fora de `GENERAL, PASTORAL, PEDAGOGICAL, FOLLOW_UP, MILESTONE` | `400 VALIDATION_ERROR` | API | — |

## Isolamento

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-EBD-150 | P0 | §4.4 | Com o role da API e `app.tenant_id = A`, consultar períodos, classes, alunos, matrículas, aulas, chamadas e anotações | Nada da igreja B | DB | ✅ `ebd` |
| CT-EBD-151 | P0 | §4.4 | Matricular aluno de B em classe de A; professor de B em classe de A | Recusado (FK composta / `INVALID_REFERENCE`) | API/DB | — |
