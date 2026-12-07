# Cenários de teste — Eklesis (IBG v2)

Catálogo de cenários para alimentar os testes automatizados. Cada linha é um caso a virar teste: diz em que situação, o que se faz e o que se espera, com o código HTTP e o código de erro exatos.

Fontes, nesta ordem de prioridade:

1. **O código atual** (`backend/src`, `backend/supabase/migrations`, `frontend/src`): é o que roda em produção.
2. **A especificação** [`../ESPECIFICACAO-CONSTRUCAO-V2.md`](../ESPECIFICACAO-CONSTRUCAO-V2.md) (regras `RN-x`, decisões `D-x`, §9 erros, §10 auditoria).
3. **Decisões tomadas depois da especificação** (registradas nos commits e nas conversas de produto): saldo em mãos calculado, EBD (F24), Atas (F23), administrador alterando os próprios perfis.

Quando código e especificação discordam, o cenário segue o código e a diferença vai para [`90-divergencias.md`](90-divergencias.md). Lá ficam os pontos que precisam de decisão antes de virar teste definitivo.

## Arquivos

| Arquivo | Conteúdo |
|---|---|
| [`00-transversal.md`](00-transversal.md) | Autenticação, igreja (tenant), MFA, matriz de permissões, isolamento entre igrejas, formato de erro, idempotência, versão, paginação, dinheiro e datas, auditoria, tradução de erros do banco, renovação de sessão no front |
| [`01-acesso-e-plataforma.md`](01-acesso-e-plataforma.md) | F01 igreja e preferências, F02 convite e sessão, F03 perfil, F04 equipe, F21 console da plataforma |
| [`02-cadastros.md`](02-cadastros.md) | F05 catálogos, F06 membros, F07 contribuintes |
| [`03-financeiro.md`](03-financeiro.md) | F08 contribuições, F09 relatório, F10 despesas, F11 anexos, F12 fechamento e saldo em mãos, F13 relatório mensal, F17 painel, F18 taxas, F19 auditoria, exportação |
| [`04-contas-a-pagar.md`](04-contas-a-pagar.md) | F14 contas, F15 ocorrências, F16 baixa e estorno |
| [`05-atas-e-documentos.md`](05-atas-e-documentos.md) | F23 arquivos, atas, texto do PDF e busca |
| [`06-ebd.md`](06-ebd.md) | F24 períodos, classes, alunos, matrículas, aulas, chamada, alertas e anotações |
| [`08-escala-do-mes.md`](08-escala-do-mes.md) | F25 cultos regulares, escala do mês, ministérios, PDF e perfis |
| [`07-frontend-e2e.md`](07-frontend-e2e.md) | Testes de tela (Vitest), fluxos ponta a ponta (Playwright) e roteiro de homologação |
| [`90-divergencias.md`](90-divergencias.md) | Diferenças entre especificação e código, riscos encontrados e decisões pendentes |

## Como ler uma linha

| Coluna | Significado |
|---|---|
| **ID** | `CT-<ÁREA>-<nº>`. Estável: use o ID no nome do teste (`test("CT-CON-012 · mês fechado recusa criação", …)`) para rastrear cobertura |
| **P** | Prioridade. **P0**: dinheiro, isolamento entre igrejas, acesso indevido ou perda de dados; precisa estar automatizado antes de cada deploy. **P1**: regra de negócio. **P2**: borda, mensagem, conforto |
| **Regra** | `RN-x`/`D-x` da especificação, ou `COD` quando a regra só existe no código |
| **Dado / Quando** | Estado inicial e ação |
| **Então** | Resultado esperado: status HTTP, `code`, efeitos no banco e na auditoria |
| **Camada** | `API` integração com Postgres real (estilo `backend/test/*.test.cjs`); `DB` trava no banco (SQL direto como `ibg_api`); `UNIT` função pura; `FE` teste de tela (Vitest); `E2E` navegador (Playwright) |
| **Hoje** | Cobertura atual: ✅ coberto (arquivo do teste); ◐ parcial; — sem teste |

## Massa de dados padrão

Os cenários assumem esta massa, criada por um *helper* comum (hoje cada arquivo de teste monta a sua; vale unificar em `backend/test/helpers/`):

- **Igreja A** (`TRIAL`, fuso `America/Sao_Paulo`) e **Igreja B** (`ACTIVE`, fuso `UTC`), cada uma com catálogos semeados (`v2_seed_tenant_defaults`).
- Na igreja A, uma pessoa por perfil: `ADMIN_A` (TENANT_ADMIN), `TES_A` (TREASURER), `SEC_A` (SECRETARY), `FIS_A` (FISCAL), `PRE_A` (PRESIDENT), `SUP_A` (EBD_SUPERINTENDENT), `PROF_A1` e `PROF_A2` (EBD_TEACHER), `MULTI_A` (TENANT_ADMIN + TREASURER), `SUSP_A` (associação `SUSPENDED`).
- Na igreja B, `ADMIN_B`. Um ADMIN global `PLAT` sem associação em nenhuma igreja.
- Datas relativas a "hoje" no fuso da igreja: escreva `hoje`, `hoje-1`, `mês-1`, nunca datas fixas que envelhecem (exceto cenários de calendário, como 31 → fevereiro).

## Como rodar o que já existe

- Back-end: `cd backend && pnpm build && node --test test/` (integração com PGlite ou Postgres descartável, sem tocar o banco do `.env`).
- Banco e carga: `PGHOST=… PGUSER=… ./backend/etl/tests/run.sh` (Postgres descartável).
- Front-end: `cd frontend && npm test` (Vitest via `ng test`).

Nunca aponte as suítes para o banco do `.env`: ele pode ser compartilhado.

## Ordem sugerida para automatizar o que falta

1. Os **P0 com "—"** de [`00-transversal.md`](00-transversal.md): matriz de permissões por rota, isolamento HTTP (404 entre igrejas) e status da igreja (423). Uma tabela dirigida por dados cobre centenas de casos com pouco código.
2. Os P0 financeiros sem cobertura de [`03-financeiro.md`](03-financeiro.md) e [`04-contas-a-pagar.md`](04-contas-a-pagar.md).
3. Os itens de [`90-divergencias.md`](90-divergencias.md) marcados como **risco**: decidir, corrigir e só então fixar o teste.
4. O fluxo E2E principal de [`07-frontend-e2e.md`](07-frontend-e2e.md).
