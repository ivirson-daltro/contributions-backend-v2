-- =============================================================================
-- IBG v2 · 11 · Módulo de documentos: atas de assembleia (upload, leitura por IA, busca)
-- -----------------------------------------------------------------------------
--  * `document_files`  arquivo enviado (PDF/imagem). Um arquivo pode conter VÁRIAS atas.
--  * `minutes`         cada ata, separada (título, data, tipo, nº, páginas, resumo, assuntos).
--  * `minute_chunks`   texto da ata em trechos por página (é o que a busca varre).
--  * `ai_usage`        consumo de IA (auditoria de custo e de envio de dados).
--  * `tenant_settings` ganha o interruptor e o consentimento de uso de IA (padrão: DESLIGADO).
--  * Busca: texto completo em português SEM acento (config `ibg_pt`) + similaridade (erros de OCR)
--    + termos relacionados informados pela API (expansão por IA da CONSULTA, nunca do conteúdo).
-- Aditiva: não altera nem remove nada das migrations anteriores.
-- =============================================================================
set search_path = public, extensions, pg_temp;

-- ---------------------------------------------------------------- config de busca
do $$
begin
  if not exists (select 1 from pg_ts_config c join pg_namespace n on n.oid = c.cfgnamespace
                  where c.cfgname = 'ibg_pt' and n.nspname = 'public') then
    create text search configuration public.ibg_pt (copy = pg_catalog.portuguese);
    -- tira o acento ANTES de reduzir ao radical: "aquisição" = "aquisicao"; o texto original é preservado
    alter text search configuration public.ibg_pt
      alter mapping for hword, hword_part, word with unaccent, portuguese_stem;
  end if;
end $$;

-- ---------------------------------------------------------------- IA: opt-in por igreja
alter table tenant_settings
  add column if not exists ai_documents_enabled boolean not null default false,
  add column if not exists ai_consent_by        uuid,
  add column if not exists ai_consent_at        timestamptz,
  add column if not exists document_max_mb      smallint not null default 50 check (document_max_mb between 1 and 200);
alter table tenant_settings drop constraint if exists tenant_settings_ai_consent_ck;
alter table tenant_settings add constraint tenant_settings_ai_consent_ck
  check (not ai_documents_enabled or (ai_consent_by is not null and ai_consent_at is not null));

-- ---------------------------------------------------------------- arquivos
create table document_files (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants(id),
  kind        text not null default 'MINUTES' check (kind in ('MINUTES')),
  path        text not null,
  name        text not null,
  mime_type   text,
  size_bytes  bigint check (size_bytes is null or size_bytes >= 0),
  sha256      text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  page_count  int check (page_count is null or page_count > 0),
  -- PENDING (URL de envio emitida) → UPLOADED → QUEUED → PROCESSING → REVIEW → READY | FAILED | REMOVED
  status      text not null default 'PENDING'
              check (status in ('PENDING','UPLOADED','QUEUED','PROCESSING','REVIEW','READY','FAILED','REMOVED')),
  error       text,
  uploaded_by uuid,
  created_at  timestamptz not null default now(),
  uploaded_at timestamptz,
  processed_at timestamptz,
  removed_at  timestamptz,
  constraint document_files_tenant_id_uk unique (tenant_id, id),
  constraint document_files_path_ck check (path like 'tenants/' || tenant_id::text || '/documents/%'),
  constraint document_files_removed_ck check ((status = 'REMOVED') = (removed_at is not null))
);
-- o mesmo arquivo (conteúdo idêntico) não entra duas vezes na igreja
create unique index document_files_sha_uk on document_files (tenant_id, sha256)
  where sha256 is not null and status <> 'REMOVED';
create index document_files_tenant_status_idx on document_files (tenant_id, status, created_at desc);
create index document_files_pending_idx on document_files (created_at) where status = 'PENDING';

-- Consentimento é imposto no banco: sem o interruptor ligado, nenhum arquivo entra na fila da IA
create or replace function v2_guard_document_ai() returns trigger
language plpgsql as $$
begin
  if new.status in ('QUEUED','PROCESSING')
     and (tg_op = 'INSERT' or new.status is distinct from old.status)
     and not coalesce((select ts.ai_documents_enabled from tenant_settings ts where ts.tenant_id = new.tenant_id), false)
  then
    raise exception 'AI_NOT_ENABLED: a igreja não autorizou o uso de IA nos documentos' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger trg_document_files_ai before insert or update of status on document_files
  for each row execute function v2_guard_document_ai();

-- ---------------------------------------------------------------- atas
create table minutes (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  file_id       uuid not null,
  seq           int  not null check (seq > 0),               -- ordem da ata dentro do arquivo
  title         text,
  meeting_date  date,
  meeting_type  text check (meeting_type in ('ORDINARY','EXTRAORDINARY','OTHER')),
  minute_number text,                                        -- "Ata nº 123", como escrito
  page_from     int check (page_from > 0),
  page_to       int check (page_to > 0),
  summary       text,
  topics        text[] not null default '{}',                -- assuntos/palavras-chave
  -- DRAFT = proposta da IA (ou rascunho) aguardando conferência; CONFIRMED = vale para a busca
  status        text not null default 'DRAFT' check (status in ('DRAFT','CONFIRMED','REMOVED')),
  text_source   text not null default 'MANUAL' check (text_source in ('PDF_TEXT','AI_VISION','MANUAL')),
  ai_model      text,
  ai_confidence numeric(3,2) check (ai_confidence is null or ai_confidence between 0 and 1),
  needs_review  boolean not null default false,
  confirmed_by  uuid,
  confirmed_at  timestamptz,
  created_by    uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  version       int not null default 1,
  search_tsv    tsvector,                                    -- mantido por trigger (título + resumo + assuntos)
  constraint minutes_tenant_id_uk unique (tenant_id, id),
  constraint minutes_file_fk foreign key (tenant_id, file_id) references document_files (tenant_id, id),
  constraint minutes_file_seq_uk unique (tenant_id, file_id, seq),
  constraint minutes_pages_ck check (page_from is null or page_to is null or page_to >= page_from),
  -- CONFIRMED exige quem/quando; DRAFT não tem; REMOVED conserva o que já tinha
  constraint minutes_confirmed_ck check ((status <> 'CONFIRMED' or confirmed_at is not null) and (status <> 'DRAFT' or confirmed_at is null)),
  constraint minutes_confirmed_title_ck check (status <> 'CONFIRMED' or nullif(btrim(title), '') is not null)
);
create index minutes_tenant_date_idx on minutes (tenant_id, meeting_date desc nulls last) where status = 'CONFIRMED';
create index minutes_file_idx on minutes (tenant_id, file_id);
create index minutes_search_idx on minutes using gin (search_tsv);

create or replace function v2_minutes_maintain() returns trigger
language plpgsql
set search_path = public, extensions, pg_temp
as $$
begin
  new.search_tsv :=
      setweight(to_tsvector('public.ibg_pt'::regconfig, coalesce(new.title, '')), 'A')
   || setweight(to_tsvector('public.ibg_pt'::regconfig, coalesce(array_to_string(new.topics, ' '), '')), 'B')
   || setweight(to_tsvector('public.ibg_pt'::regconfig, coalesce(new.summary, '')), 'C');
  if tg_op = 'UPDATE' then
    new.updated_at := now();
    if row(new.title, new.meeting_date, new.meeting_type, new.minute_number, new.page_from, new.page_to,
           new.summary, new.topics, new.status)
       is distinct from
       row(old.title, old.meeting_date, old.meeting_type, old.minute_number, old.page_from, old.page_to,
           old.summary, old.topics, old.status) then
      new.version := old.version + 1;
    end if;
  end if;
  return new;
end $$;
create trigger trg_minutes_maintain before insert or update on minutes
  for each row execute function v2_minutes_maintain();

-- Remover o arquivo remove (logicamente) as atas dele, e elas saem da busca
create or replace function v2_document_file_removed() returns trigger
language plpgsql as $$
begin
  if new.status = 'REMOVED' and old.status <> 'REMOVED' then
    update minutes set status = 'REMOVED' where tenant_id = new.tenant_id and file_id = new.id and status <> 'REMOVED';
  end if;
  return new;
end $$;
create trigger trg_document_file_removed after update of status on document_files
  for each row execute function v2_document_file_removed();

-- Histórico de atas não é apagado (reaproveita a trava das tabelas financeiras)
create trigger trg_v2_z_no_delete before delete on minutes        for each row execute function v2_forbid_delete();
create trigger trg_v2_z_no_delete before delete on document_files for each row execute function v2_forbid_delete();

-- ---------------------------------------------------------------- trechos (o que a busca varre)
create table minute_chunks (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants(id),
  minute_id  uuid not null,
  page       int  not null check (page > 0),
  seq        int  not null check (seq > 0),
  content    text not null check (btrim(content) <> ''),
  content_tsv tsvector generated always as (to_tsvector('public.ibg_pt'::regconfig, content)) stored,
  constraint minute_chunks_minute_fk foreign key (tenant_id, minute_id) references minutes (tenant_id, id),
  constraint minute_chunks_uk unique (minute_id, page, seq)
);
create index minute_chunks_tsv_idx  on minute_chunks using gin (content_tsv);
-- tolera erro de OCR ("ventiIador"): similaridade de trigramas sobre o texto sem acento
create index minute_chunks_trgm_idx on minute_chunks using gin ((app_norm(content)) gin_trgm_ops);
create index minute_chunks_minute_idx on minute_chunks (tenant_id, minute_id, page, seq);

-- ---------------------------------------------------------------- consumo de IA
create table ai_usage (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants(id),
  purpose       text not null check (purpose in ('EXTRACT','QUERY_EXPANSION')),
  file_id       uuid,
  model         text not null,
  input_tokens  int  not null default 0 check (input_tokens >= 0),
  output_tokens int  not null default 0 check (output_tokens >= 0),
  pages         int  check (pages is null or pages >= 0),
  created_by    uuid,
  created_at    timestamptz not null default now()
);
create index ai_usage_tenant_time_idx on ai_usage (tenant_id, created_at desc);
create or replace function v2_ai_usage_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'APPEND_ONLY: ai_usage não pode ser alterado nem apagado' using errcode = 'P0001';
end $$;
create trigger trg_ai_usage_append_only before update or delete on ai_usage
  for each row execute function v2_ai_usage_append_only();

-- ---------------------------------------------------------------- RLS e privilégios
do $$
declare t text;
begin
  foreach t in array array['document_files','minutes','minute_chunks','ai_usage'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I using (tenant_id = app_tenant_id()) with check (tenant_id = app_tenant_id())', t);
  end loop;
end $$;
grant select, insert, update, delete on document_files, minutes, minute_chunks to ibg_api;
grant select, insert on ai_usage to ibg_api;
revoke all on document_files, minutes, minute_chunks, ai_usage from anon, authenticated;

-- ---------------------------------------------------------------- busca
-- A API chama com a consulta digitada e, se a IA estiver ligada, com termos relacionados
-- (ex.: "compra de ventilador" → {"aquisição de ventilador","ventiladores"}). A IA vê só a CONSULTA.
-- Roda como o chamador (RLS vale): só atas CONFIRMED da igreja da transação.
create or replace function v2_search_minutes(
  p_query      text,
  p_expansions text[]  default '{}',
  p_from       date    default null,
  p_to         date    default null,
  p_limit      int     default 20,
  p_offset     int     default 0
) returns table (
  minute_id uuid, file_id uuid, title text, meeting_date date, minute_number text,
  page_from int, page_to int, score real, hits jsonb
)
language sql stable
set search_path = public, extensions, pg_temp
as $$
  with q as (
    select
      websearch_to_tsquery('public.ibg_pt'::regconfig, p_query) as exact,
      -- OR entre a consulta e cada termo relacionado (ignora os que viram vazio, ex.: só stopwords)
      (select string_agg('(' || tq::text || ')', ' | ')::tsquery
         from (select websearch_to_tsquery('public.ibg_pt'::regconfig, x) as tq
                 from unnest(array[p_query] || coalesce(p_expansions, '{}')) x) s
        where numnode(tq) > 0) as anyq,
      app_norm(p_query) as qnorm
  ),
  chunk_hits as (
    select c.minute_id, c.page, c.seq, c.content,
           (ts_rank_cd(c.content_tsv, q.exact) * 2
            + ts_rank_cd(c.content_tsv, coalesce(q.anyq, q.exact))
            + word_similarity(q.qnorm, app_norm(c.content)))::real as r,
           ts_headline('public.ibg_pt'::regconfig, c.content, coalesce(q.anyq, q.exact),
                       'StartSel=<mark>, StopSel=</mark>, MaxFragments=2, MaxWords=35, MinWords=12, FragmentDelimiter= … ') as snippet
      from minute_chunks c, q
     where c.tenant_id = app_tenant_id()
       and (c.content_tsv @@ coalesce(q.anyq, q.exact)
            or (length(q.qnorm) >= 4 and q.qnorm <% app_norm(c.content)))
  ),
  by_minute as (
    select h.minute_id,
           max(h.r) as best,
           jsonb_agg(jsonb_build_object('page', h.page, 'snippet', h.snippet) order by h.r desc, h.page, h.seq) as all_hits
      from chunk_hits h
     group by h.minute_id
  ),
  title_hits as (   -- atas cujo título/resumo/assuntos casam, mesmo sem trecho
    select m.id as minute_id, (ts_rank_cd(m.search_tsv, coalesce(q.anyq, q.exact)) * 2)::real as best
      from minutes m, q
     where m.tenant_id = app_tenant_id() and m.status = 'CONFIRMED'
       and m.search_tsv @@ coalesce(q.anyq, q.exact)
  ),
  merged as (
    select coalesce(b.minute_id, t.minute_id) as minute_id,
           greatest(coalesce(b.best, 0), 0) + coalesce(t.best, 0) as score,
           coalesce(b.all_hits, '[]'::jsonb) as all_hits
      from by_minute b full join title_hits t on t.minute_id = b.minute_id
  )
  select m.id, m.file_id, m.title, m.meeting_date, m.minute_number, m.page_from, m.page_to,
         g.score::real,
         (select coalesce(jsonb_agg(e), '[]'::jsonb)
            from (select e from jsonb_array_elements(g.all_hits) with ordinality t(e, n) order by n limit 3) s) as hits
    from merged g
    join minutes m on m.id = g.minute_id and m.tenant_id = app_tenant_id() and m.status = 'CONFIRMED'
   where (p_from is null or m.meeting_date >= p_from)
     and (p_to   is null or m.meeting_date <= p_to)
   order by g.score desc, m.meeting_date desc nulls last, m.id
   limit least(greatest(coalesce(p_limit, 20), 1), 100) offset greatest(coalesce(p_offset, 0), 0)
$$;
grant execute on function v2_search_minutes(text, text[], date, date, int, int) to ibg_api;
