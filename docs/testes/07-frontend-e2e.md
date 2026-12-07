# 07 — Front-end, ponta a ponta e homologação

Os testes de tela (Vitest, `frontend/src/**/*.spec.ts`) conferem o que a API não vê: guardas de rota, o que cada perfil enxerga, mensagens de erro e comportamento dos formulários. Os testes E2E (Playwright, ainda não existem) percorrem os fluxos inteiros contra uma API e um banco descartáveis.

---

## 1. Testes de tela (FE)

| ID | P | Regra | Dado / Quando | Então | Hoje |
|---|---|---|---|---|---|
| CT-FE-001 | P0 | F00 | Usuário sem sessão abre `/tenant/:slug/...` | Vai para `/login` | ◐ |
| CT-FE-002 | P0 | RN-2.3 | Sessão `aal1` abre rota da igreja | Perfil com escrita: vai para `/two-factor` com `returnUrl` da tela pedida e volta a ela após o código; perfil só de consulta: abre direto; quem já tem autenticador confirma o código no login | ✅ `mfa-rule.spec.ts`, `login.component.spec.ts`, `mfa.e2e.ts` |
| CT-FE-003 | P0 | F00 | Guarda de permissão avalia a **rota completa** (ex.: `/tenant/:slug/contributions` para `SEC_A`) | Bloqueia; não basta ter acesso ao primeiro segmento; rota sem indicador (usuários, configurações, acesso dos perfis) só para o administrador | ✅ `tenant-access.spec`, `tenant-layout.component.spec` |
| CT-FE-004 | P0 | D-10 | Menu lateral por perfil (os 7 perfis e `MULTI_A`) | Segue `permissions` do `/me` (com os ajustes da igreja): `SEC_A` vê Visão geral e Membros, **não** vê Contribuições; `FIS_A` vê Membros só para consulta | ◐ |
| CT-FE-019 | P0 | COD | Ao entrar na igreja | Vai para a primeira área liberada (painel, EBD se só EBD, membros...); sem nenhuma área, aviso | ✅ `select-church.component.spec`, `tenant-access.spec` |
| CT-FE-020 | P0 | COD | Tela "Acesso dos perfis" (admin) | Matriz módulo × perfil; módulos só de consulta sem "Ver e alterar"; marca o que difere do padrão; "Restaurar padrão" e "Salvar"; erro mantém o rascunho | ✅ `role-access-page.component.spec` |
| CT-FE-021 | P0 | COD | Telas só de consulta (contribuições, membros, painel, EBD) | Sem botões de cadastro, edição, cancelamento e atalhos de lançamento para quem não tem a escrita | ◐ |
| CT-FE-005 | P1 | COD | Usuário só com perfis EBD entra na igreja | Vai direto para a EBD | ◐ |
| CT-FE-006 | P1 | RN-2.4 | Usuário com uma igreja ativa | Entra direto; com várias, vê `/select-church` e a última escolha é lembrada | ◐ |
| CT-FE-007 | P1 | §9 | Cada `code` de erro do catálogo | Tem mensagem em português; código desconhecido mostra mensagem genérica com `requestId` | — |
| CT-FE-008 | P0 | F08 | Formulário de contribuição: tipo com `requiresMember` | Campo membro vira obrigatório; sem ele, não envia | ◐ |
| CT-FE-009 | P0 | F08 | Reenviar o mesmo formulário após erro de rede | Reusa a mesma `Idempotency-Key` gerada na abertura | — |
| CT-FE-010 | P1 | F08 | Erro `MONTH_CLOSED` | Mensagem com atalho "Reabrir mês" só para quem tem `month:reopen` | — |
| CT-FE-011 | P1 | COD | Busca ao digitar (membros, responsável, matrícula) | Só busca a partir de 3 letras, espera 300 ms, ignora resposta atrasada de busca anterior | ✅ `typeahead.spec.ts` |
| CT-FE-012 | P1 | COD | Máscaras de telefone, CEP, CNPJ em todos os campos de entrada e exibição | Formatação consistente; colar número cru funciona | ◐ |
| CT-FE-013 | P1 | COD | Botões de ação das grades (atas, EBD e demais) | Padrão `app-grid-action` com `aria-label` e cor primária | ✅ specs das telas |
| CT-FE-014 | P1 | COD | Telas de autenticação | Logo Eklesis (versão clara ou escura conforme o tema) no lugar do texto | ✅ `brand-logo` |
| CT-FE-015 | P0 | DoD 6 | Cada tela de lista | Estados carregando, vazio, erro e sem permissão | ◐ |
| CT-FE-016 | P1 | F17 | Cartão do painel que falha | Mostra erro **no cartão**, sem zero; os demais carregam | — |
| CT-FE-017 | P1 | COD | Chips e etiquetas ("Membro da igreja", perfis) | Sem texto comprimido (classe `.brand` global só vale para `a`) | ✅ |
| CT-FE-022 | P1 | RN-2.9 | Tela de configuração do MFA | Passo a passo do Google Authenticator aberto; QR e link da App Store e do Google Play (abrem em nova aba, `noopener`); os QR leem exatamente os links das lojas; QR de configuração e chave em seguida | ✅ `two-factor.component.spec.ts`, `mfa.e2e.ts` |
| CT-FE-023 | P2 | RN-2.9 | Campo do código do autenticador em todas as telas (verificação do login, redefinir senha, Minha conta › Segurança) | Mesmo visual do login (centralizado, dígitos espaçados, `123 456`), teclado numérico, só até 6 dígitos (diretiva `appOtpCode`) | ✅ `otp-code-input.directive.spec.ts` |
| CT-FE-024 | P2 | COD | Saldo negativo (painel: saldo do mês, saldo acumulado e cartão configurável; fechamento: saldo do mês no cartão e no resumo, saldo acumulado no resumo) | Valor em vermelho (`--color-danger-foreground`), nos temas claro e escuro; positivo na cor normal. O saldo em mãos negativo segue em âmbar (alerta) | ◐ `tenant-dashboard.component.spec.ts` |
| CT-FE-025 | P1 | §10 (layout) | Celular (até 680 px) | Barra superior com menu, igreja e notificações; menu lateral fechado fora da tela e fora do foco; abre como diálogo “Menu” com foco no botão fechar; Esc, clique fora, botão fechar ou escolher item fecham (Esc devolve o foco ao botão de menu); sem barra inferior; no computador nada disso aparece | ✅ `mobile-nav.e2e.ts` |
| CT-FE-026 | P2 | §10 (EBD) | Tela da EBD com várias classes de nome, professores e próxima aula de tamanhos diferentes | Cards na mesma linha começam na mesma altura e têm a mesma largura e altura (o espaço entre painéis empilhados não vale na grade) | ✅ `documents-ebd.e2e.ts` |
| CT-FE-027 | P1 | RN-1.8 | Configurações › Igreja: bloco “Cabeçalho dos documentos” | CEP, Logradouro, Número, Complemento, Bairro, Cidade, UF, Pastor, Telefone e E-mail; CEP e telefone com máscara ao digitar e ao carregar; CEP completo consulta o endereço e preenche logradouro, bairro, cidade e UF (não encontrado: aviso); CEP incompleto, telefone incompleto ou e-mail inválido desabilitam “Salvar dados”; envio com CEP e telefone só em dígitos e vazios como `null` | ✅ `settings-page.component.spec` |
| CT-FE-028 | P1 | F25 | Escala do mês, Configurações › Cultos e catálogo Ministérios | Cenários CT-ESC-050 a CT-ESC-058 de [`08-escala-do-mes.md`](08-escala-do-mes.md) | ✅ `schedule-page.component.spec`, `schedule.service.spec`, `settings-page.component.spec`, `tenant-access.spec` |
| CT-FE-018 | P0 | §2.4 | Valores em reais | Enviados como string decimal com ponto; exibidos em `pt-BR` | ◐ |

## 2. Fluxos ponta a ponta (E2E, Playwright)

**Como rodar:** no back, `npm run build`; no front, `npm run e2e` (na primeira vez, `npx playwright install chromium`). O Playwright sobe `backend/test/e2e-server.cjs` (API real, banco em memória com todas as migrations, Supabase falso; portas 3999 e 54399) e o front na configuração `e2e` (porta 4300). A massa vem de `backend/test/helpers/seed.cjs`: igrejas A e B com um usuário por perfil (`<perfil>.a@example.test`, senha `Senha123`), um usuário com as duas igrejas e um ADMIN global. Nenhum serviço externo é usado.

| ID | P | Fluxo | Pontos de conferência | Hoje |
|---|---|---|---|---|
| CT-E2E-001 | P0 | Plataforma cria igreja → copia link → futuro admin aceita, define senha, cadastra MFA → entra | Igreja `TRIAL`; link usado não funciona de novo; MFA exigido | ◐ `mfa.e2e.ts`: primeiro acesso de tesoureiro sem autenticador → `/two-factor` → código errado recusado → código certo entra na igreja (o Supabase falso agora simula cadastrar, desafiar e verificar o TOTP); aceite de convite em `admin.e2e.ts`; falta a criação da igreja pela plataforma no mesmo fluxo |
| CT-E2E-002 | P0 | Admin convida tesoureiro → tesoureiro aceita → lança contribuição (com e sem membro) → lança despesa com comprovante | Totais do filtro; comprovante abre por URL assinada | ◐ `admin.e2e.ts` (convite e aceite com perfil Fiscal), `finance.e2e.ts` (contribuição com membro, despesa sem comprovante) |
| CT-E2E-003 | P0 | Tesoureiro define abertura → faz depósito → confere semana → fecha o mês → tenta editar despesa do mês → reabre com motivo → edita | `MONTH_CLOSED` na tela; abertura do mês seguinte encadeada | ◐ `finance.e2e.ts`: fechar, cancelamento bloqueado no mês fechado, reabrir com motivo (abertura, depósito e conferência vêm da massa) |
| CT-E2E-004 | P0 | Conta mensal dia 31 → baixa com comprovante → repete a baixa → estorna → tenta estornar com mês fechado | `ALREADY_PAID`/estado; despesa `PAYABLE` gerada e cancelada no estorno | ◐ `finance.e2e.ts`: conta avulsa, baixa com comprovante obrigatório, estorno com motivo |
| CT-E2E-005 | P0 | Gerar relatório de contribuições e relatório mensal; comparar com a tela de fechamento e o painel | Mesmos números nos três lugares | ◐ `finance.e2e.ts`: relatório mensal baixado (PDF); sem comparação de números |
| CT-E2E-006 | P0 | Um fluxo curto **por perfil** (ADMIN, TES, SEC, FIS, PRE, EDU, SUP, PROF): abrir cada item do menu e tentar uma escrita proibida pela URL | Menus corretos; escrita proibida bloqueada na tela e na API | ✅ `access.e2e.ts` (menu e todas as telas dos 8 perfis, inclusive “Escala do mês”, URL sem permissão → "Acesso não disponível"; botões de escrita ausentes para quem só lê) |
| CT-E2E-007 | P1 | Secretária envia PDF de atas → cadastra ata com texto do PDF → confirma → busca por termo sem acento | Rascunho fora da busca; ata confirmada encontrada com destaque | ◐ `documents-ebd.e2e.ts`: envio de PDF, busca no texto e abertura da ata (a ata da massa já está confirmada) |
| CT-E2E-008 | P1 | Superintendente cria período e classes → cadastra criança com responsável e consentimento → matricula → professor marca aula como realizada e finaliza a chamada → alerta de faltas aparece após 3 domingos | Não marcados viram falta; professor não vê outras classes | ◐ `documents-ebd.e2e.ts`: professor cria aula, marca como realizada e finaliza a chamada (período, classe e matrícula vêm da massa) |
| CT-E2E-009 | P0 | Sessão expira com a tela aberta (simular token vencido) → usuário clica em salvar | Salva sem erro (renovação silenciosa); com refresh revogado, vai ao login | — |
| CT-E2E-010 | P0 | Admin suspende a igreja pelo console → usuário da igreja tenta salvar → exporta dados | Escrita `423` com mensagem; exportação funciona | — |
| CT-E2E-011 | P0 | Admin da igreja A abre URLs da igreja B (painel, contribuições, membros, configurações, ata) e ids de B dentro de A | "Acesso não disponível"; nada de B aparece | ✅ `access.e2e.ts` |
| CT-E2E-012 | P0 | Usuário com duas igrejas escolhe A, vê só dados de A; troca para B, vê só dados de B | Seletor de igreja; dados separados | ✅ `access.e2e.ts` |
| CT-E2E-013 | P0 | Admin libera "Contribuições: só ver" ao Secretário → Secretário vê o menu e a lista, sem cadastrar → admin restaura o padrão → acesso negado de novo | §5.3; igreja B com ajuste próprio | ✅ `admin.e2e.ts`, `access.e2e.ts` |
| CT-E2E-014 | P0 | Contribuição igual a uma ativa → aviso de duplicidade → registrar mesmo assim → cancelar sem motivo (erro) e com motivo | RN-8.11, RN-8.6 | ✅ `finance.e2e.ts` |
| CT-E2E-015 | P1 | Admin registra pedido de cancelamento (motivo curto recusado) → ADMIN global vê "Cancelamento solicitado" só na igreja A → admin retira o pedido | RN-1.6, RN-21.8 | ✅ `admin.e2e.ts` |
| CT-E2E-016 | P1 | Exportação dos dados da igreja | Planilha `.xlsx` baixada na hora | ✅ `admin.e2e.ts` |
| CT-E2E-017 | P1 | Secretário vê a EBD sem botões de cadastro; superintendente altera o cadastro de membro de um aluno e não abre Membros | RN-24.5 | ✅ `documents-ebd.e2e.ts` |
| CT-E2E-018 | P1 | Secretário cadastra membro (três etapas); Fiscal só consulta; Presidente vê contribuintes do ano | F06, F07 (anual) | ✅ `people.e2e.ts` |
| CT-E2E-020 | P1 | EBD: membros já aparecem como alunos (filtro Membros); superintendente cadastra uma criança com responsável e consentimento pelo botão Nova criança | RN-24.4 | ✅ `documents-ebd.e2e.ts` |
| CT-E2E-019 | P2 | Perfil: nome de exibição, enviar e remover foto; sair e voltar a uma tela da igreja | F03; sessão encerrada vai ao login | ✅ `people.e2e.ts` |
| CT-E2E-021 | P1 | Fiscal sem autenticador entra e vai direto à igreja, sem passar por `/two-factor` | RN-2.3 (MFA só para quem altera dados) | ✅ `mfa.e2e.ts` |
| CT-E2E-022 | P1 | Tesoureiro cadastra despesa com comprovante em PDF e abre a prévia simulando navegador sem os recursos novos de JavaScript (na página e no worker do pdf.js) | RN-11.7: a página do PDF aparece, sem a mensagem de erro | ✅ `finance.e2e.ts` |
| CT-E2E-023 | P1 | Admin cadastra meio de recebimento em Configurações › Catálogos | RN-5.6c: aparece no formulário de contribuição (“Meio de recebimento”) e não no de despesa nem no cadastro de meios de pagamento | ✅ `admin.e2e.ts` |
| CT-E2E-024 | P1 | Navegação no celular (390 px): admin abre o menu, vê todos os itens e a conta, vai a Despesas, reabre e fecha com Esc, clicando fora e pelo botão fechar | CT-FE-025 | ✅ `mobile-nav.e2e.ts` |
| CT-E2E-025 | P2 | Tela da EBD (1280 px) com três classes de conteúdos diferentes | CT-FE-026: mesmo topo, altura e largura | ✅ `documents-ebd.e2e.ts` |
| CT-E2E-026 | P1 | Admin preenche CNPJ, CEP (endereço preenchido pela consulta, simulada), pastor, telefone e e-mail em Configurações e salva | RN-1.8: máscaras de CNPJ, CEP e telefone; e-mail inválido bloqueia; depois de recarregar os valores continuam; o teste limpa ao final | ✅ `admin.e2e.ts` |
| CT-E2E-027 | P1 | Admin cadastra em Configurações › Cultos um culto no sábado, sem mensagem, e uma reunião na sexta fora da escala | RN-25.1, RN-25.3: o culto aparece nas datas da escala do mês com “Sem mensagem” e sem o campo Mensagem; a reunião não aparece (e “Tem mensagem” fica desabilitado nela) | ✅ `schedule.e2e.ts` |
| CT-E2E-028 | P1 | Educação religiosa abre a escala gravada, adiciona uma atividade (com horário e responsável) e um lembrete, salva, recarrega e baixa o PDF | RN-25.4, RN-25.8: atividade e lembrete continuam depois de recarregar; arquivo “Calendário de Atividades SIGLA – MÊS-ANO.pdf” | ✅ `schedule.e2e.ts` |
| CT-E2E-029 | P1 | Secretário e tesoureiro abrem a escala | RN-25.9: vê o dirigente gravado, campos desabilitados, sem salvar nem adicionar; PDF disponível | ✅ `schedule.e2e.ts` |

## 3. Homologação (Apêndice F da especificação, ajustado ao código atual)

Executar em staging com dados migrados. Onde a v1 divergia, vale a decisão da v2.

| ID | Cenário | Ajuste em relação ao Apêndice F |
|---|---|---|
| CT-HOM-01 | Criar membro, convidar o usuário associado, aceitar, autenticar, trocar senha, bloquear acesso após suspensão | — |
| CT-HOM-02 | Cada perfil, inclusive combinações (TENANT_ADMIN + TREASURER), contra a matriz, pela tela **e pela API** | Matriz do código (inclui perfis EBD, `documents:*`, `ebd:*`; Secretário sem contribuições e com EBD só para consulta) e pelo menos um ajuste em "Acesso dos perfis" |
| CT-HOM-03 | Dízimo com membro, oferta sem membro; filtros, edição e totais do filtro | Contribuição ainda **sem anexos** |
| CT-HOM-04 | Contribuintes por ano com dízimos repetidos, contribuição sem membro e membro inativo; PDF anual | Só visão anual (`/members/contributors/year`) |
| CT-HOM-05 | Relatório de contribuições com entradas nas datas inicial e final; classificação por `kind` e `category` | — |
| CT-HOM-06 | Despesas e contribuições, abertura, depósitos/saques, conferência semanal; fórmulas do relatório mensal | Saldo em mãos **calculado**; acumulado = abertura + entradas − saídas |
| CT-HOM-07 | Fechar, tentar editar, reabrir, editar; cascata e `LATER_MONTH_CLOSED` | Fechamento não exige mais saldo em mãos digitado |
| CT-HOM-08 | Conta mensal dia 31 em fevereiro (e bissexto); janela de dias, atrasos, filtro de competência | — |
| CT-HOM-09 | Baixa com comprovante, repetição, estorno com mês aberto e fechado | Comprovante obrigatório só se `requirePaymentReceipt` |
| CT-HOM-10 | Taxas com base zero, tipos elegíveis e excluídos, centavos ≠ 09 | — |
| CT-HOM-11 | Falhas de e-mail, upload, Storage e auditoria sem deixar nada pela metade | Incluir upload de atas e foto/logo |
| CT-HOM-12 | Datas e fuso na virada de dia, semana, mês e ano, inclusive bissexto | Incluir aula da EBD no domingo à noite (fuso) |
| CT-HOM-13 | **Novo:** EBD com uma classe piloto por um mês (chamadas, alertas, anotações) | Etapa de piloto da F24 |
| CT-HOM-14 | **Novo:** Atas de um ano real enviadas, cadastradas e buscadas | Fase sem IA da F23 |
