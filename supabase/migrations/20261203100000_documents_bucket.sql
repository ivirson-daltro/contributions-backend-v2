-- Documentos (F23): bucket privado dos arquivos de atas. O esquema (document_files, minutes,
-- minute_chunks, ai_usage, v2_search_minutes) vem da migration 20261202120011_documents_minutes.
do $$
begin
  if to_regclass('storage.buckets') is not null then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('documents', 'documents', false, 52428800,
            array['application/pdf','image/png','image/jpeg','image/heic','image/webp'])
    on conflict (id) do nothing;
    if exists (select 1 from storage.buckets where id = 'documents' and public) then
      raise exception 'O bucket documents deve ser privado';
    end if;
  end if;
end $$;
