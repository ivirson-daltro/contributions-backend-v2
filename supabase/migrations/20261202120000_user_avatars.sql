-- Foto de perfil do usuário (global, não depende da igreja).
-- A imagem é normalizada pela API (256x256 WebP, sem metadados) antes de ir para o bucket privado.
alter table user_profiles
  add column avatar_key text,
  add column avatar_updated_at timestamptz;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('user-avatars', 'user-avatars', false, 524288, array['image/webp'])
on conflict (id) do nothing;

do $$
begin
  if exists (select 1 from storage.buckets where id = 'user-avatars' and public) then
    raise exception 'O bucket user-avatars deve ser privado';
  end if;
end $$;
