# 05 — Atas e documentos (F23)

F23 não está na especificação de construção; a fonte é o código (`backend/src/modules/documents`, migrations `20261202120011_documents_minutes.sql` e `20261203100000_documents_bucket.sql`). Esta é a fase **sem IA**: envio do arquivo, cadastro manual da ata (com texto digitado ou lido da camada de texto do PDF) e busca.

Permissões: leitura `documents:read` (os cinco perfis da igreja); escrita `documents:write` (TENANT_ADMIN e SECRETARY).

Situações do arquivo: `PENDING` (pedido de envio) → `UPLOADED` (conferido) → `READY` (tem atas e todas confirmadas) / volta a `UPLOADED` se surgir rascunho; `REMOVED` (remoção lógica). Situações da ata: `DRAFT` → `CONFIRMED`; `REMOVED`.

---

## Envio de arquivo (duas fases)

Rotas: `POST /documents/uploads`, `POST /documents/:fileId/confirm`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-DOC-001 | P0 | COD | Pedir envio de PDF/PNG/JPEG/HEIC/WebP válido | `201` com URL assinada; linha `PENDING`; caminho `tenants/{tenantId}/documents/…` | API | ✅ `documents` |
| CT-DOC-002 | P1 | COD | Tipo fora da lista, extensão que não bate com o tipo, nome vazio ou > 200 | `400 VALIDATION_ERROR` / `422 DOCUMENT_INVALID` | API | ✅ `documents` |
| CT-DOC-003 | P1 | COD | Tamanho acima de `document_max_mb` da igreja (padrão 50 MB) | `422 DOCUMENT_TOO_LARGE` | API | ◐ |
| CT-DOC-004 | P0 | COD | Confirmar arquivo que não chegou ao Storage | `422 DOCUMENT_INVALID` "Envie de novo" | API | ◐ |
| CT-DOC-005 | P0 | COD | Confirmar arquivo cujo conteúdo não bate com o tipo, ou com tamanho diferente do declarado | `422 DOCUMENT_INVALID`; objeto removido do Storage | API | ✅ `documents` |
| CT-DOC-006 | P1 | COD | PDF com mais de 200 páginas | `422 DOCUMENT_TOO_LARGE` "Divida o arquivo em partes"; objeto removido | API | ✅ `documents` |
| CT-DOC-007 | P0 | COD | Arquivo idêntico (mesmo SHA-256) a outro não removido da igreja | `409 DOCUMENT_DUPLICATE` com o arquivo existente; o novo é descartado | API | ✅ `documents` |
| CT-DOC-008 | P1 | COD | Mesmo arquivo em igrejas diferentes, ou depois de remover o original | Aceito | API | — |
| CT-DOC-009 | P0 | COD | Dois envios simultâneos do mesmo arquivo | Um aceito, outro `409 DOCUMENT_DUPLICATE` (trava por igreja) | API | — |
| CT-DOC-010 | P0 | COD | Confirmar pendente de outro usuário, de outra igreja, ou com mais de 24 h | `404 DOCUMENT_NOT_FOUND` | API | ◐ |
| CT-DOC-011 | P1 | COD | Confirmação bem-sucedida | `UPLOADED`, `sha256` e `page_count` gravados; auditoria `DOCUMENT_UPLOADED` | API | ✅ `documents` |
| CT-DOC-012 | P1 | COD | Limpeza: pendentes abandonados | Removidos pelo job de limpeza (objeto e linha) | API | — |

## Arquivos

Rotas: `GET /documents`, `GET /documents/:fileId`, `GET /documents/:fileId/url`, `DELETE /documents/:fileId`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-DOC-020 | P1 | COD | Lista | Só `UPLOADED`/`READY` da igreja, com contagem de atas confirmadas e rascunhos | API | ◐ |
| CT-DOC-021 | P0 | COD | `GET /documents/:fileId` ou `/url` de arquivo `PENDING`, `REMOVED` ou de outra igreja | `404 DOCUMENT_NOT_FOUND` | API | ✅ `documents` |
| CT-DOC-022 | P0 | COD | URL de leitura | Assinada; caminho obrigatoriamente `tenants/{tenantId}/documents/`; caminho fora disso → `404` | API | ✅ `documents` |
| CT-DOC-023 | P0 | COD | Remover arquivo | Remoção lógica: sai da lista; atas saem da lista e da busca; objeto continua no Storage (retenção); auditoria `DOCUMENT_REMOVED` | API | ◐ |
| CT-DOC-024 | P1 | COD | Remover arquivo em processamento | `409 DOCUMENT_PROCESSING` | API | — |
| CT-DOC-025 | P0 | COD | `DELETE` físico em `document_files`/`minutes` via SQL | Proibido (inclusive `PENDING`) | DB | ◐ |

## Atas

Rotas: `POST /documents/:fileId/minutes`, `GET /documents/minutes`, `GET/PUT/DELETE /documents/minutes/:id`, `POST /documents/minutes/:id/confirm`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-DOC-030 | P1 | COD | Criar ata (rascunho) com título, data, tipo (`ORDINARY`/`EXTRAORDINARY`/`OTHER`), número, páginas, resumo, tópicos, texto por página | `201 DRAFT`; auditoria `MINUTE_CREATED` só com o **tamanho** do texto | API | ✅ `documents` |
| CT-DOC-031 | P0 | COD | Rascunho | Fora de `GET /documents/minutes` e da busca até ser confirmado | API | ✅ `documents` |
| CT-DOC-032 | P0 | COD | Confirmar sem título | `422 MINUTE_NOT_CONFIRMABLE` "Informe o título" | API | ✅ `documents` |
| CT-DOC-033 | P0 | COD | Página inicial maior que a final | `400`/`422 MINUTE_NOT_CONFIRMABLE` | API | ✅ `documents` |
| CT-DOC-034 | P1 | COD | Página além do total do arquivo | `422 MINUTE_NOT_CONFIRMABLE` "O arquivo tem N páginas" | API | ✅ `documents` |
| CT-DOC-035 | P1 | COD | Criar com `confirm: true` | Já nasce `CONFIRMED`; auditoria `MINUTE_CREATED` + `MINUTE_CONFIRMED` | API | ◐ |
| CT-DOC-036 | P1 | COD | Confirmar ata já confirmada | `409 MINUTE_ALREADY_CONFIRMED` | API | — |
| CT-DOC-037 | P0 | COD | Editar/remover com `version` antiga | `409 STALE_VERSION` | API | ✅ `documents` |
| CT-DOC-038 | P1 | COD | Remover ata | `REMOVED`; sai da lista e da busca; auditoria `MINUTE_REMOVED` | API | ✅ `documents` |
| CT-DOC-039 | P1 | COD | Situação do arquivo após criar/confirmar/remover atas | `READY` quando há atas e todas confirmadas; `UPLOADED` caso contrário | API | ◐ |
| CT-DOC-040 | P1 | COD | Criar ata em arquivo em processamento | `409 DOCUMENT_PROCESSING` | API | — |
| CT-DOC-041 | P1 | COD | Tópicos repetidos; mais de 20 tópicos; tópico > 60 | Repetidos são unificados; excesso → `400` | API | — |
| CT-DOC-042 | P1 | COD | Texto sem página informada | Vai para a página inicial da ata | API | — |
| CT-DOC-043 | P1 | COD | Edição sem `textSource` | Mantém a origem atual; com `PDF_TEXT`, grava a origem | API | ✅ `documents` |
| CT-DOC-044 | P1 | COD | Filtros da lista: `year`, `type`, `q` | Só confirmadas, filtradas | API | ◐ |

## Texto do PDF e busca

Rotas: `GET /documents/:fileId/text?from&to` (`documents:write`), `GET /documents/minutes/search?q&from&to`.

| ID | P | Regra | Dado / Quando | Então | Camada | Hoje |
|---|---|---|---|---|---|---|
| CT-DOC-050 | P1 | COD | PDF com camada de texto, páginas 2 a 4 | Texto por página | API | ✅ `documents` |
| CT-DOC-051 | P1 | COD | Mais de 60 páginas por pedido; `from > to` | `400 VALIDATION_ERROR` | API | ✅ `documents` (contrato) |
| CT-DOC-052 | P1 | COD | PDF digitalizado (sem texto) ou imagem | `422 DOCUMENT_TEXT_UNAVAILABLE` "Digite o texto" | API | ◐ |
| CT-DOC-053 | P0 | COD | Texto de arquivo de outra igreja | `404 DOCUMENT_NOT_FOUND` | API | ◐ |
| CT-DOC-054 | P1 | COD | Busca com `q` de 1 caractere ou > 200; `from > to` | `400 VALIDATION_ERROR` | API | — |
| CT-DOC-055 | P1 | COD | Busca sem acento e sem caixa | Encontra; trechos destacados com `[[ ]]` (não HTML) | API | ◐ |
| CT-DOC-056 | P0 | COD | Busca | Só atas confirmadas, de arquivos não removidos, da igreja; no máximo 100 atas; `pageSize` limitado a 50 | API | ✅ `documents` (isolamento) |
| CT-DOC-057 | P0 | COD | Trecho com marcação HTML no texto da ata (`<script>`) | Exibido como texto na tela, nunca interpretado | FE | — |
