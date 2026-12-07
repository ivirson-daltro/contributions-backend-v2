-- =============================================================================
-- Cabeçalho dos documentos da igreja (RN-1.8)
-- Endereço, pastor, telefone e e-mail da igreja, editados em Configurações › Dados da igreja.
-- Aparecem abaixo do logo nos relatórios em PDF e no resumo da exportação. Todos são opcionais:
-- o que estiver vazio não é impresso.
-- Esta é a primeira versão (endereço em texto livre), já aplicada em bancos de desenvolvimento;
-- a 20261207130000 separa o endereço em partes e passa o telefone a só números.
-- =============================================================================

alter table tenants
  add column address     text check (address is null or char_length(address) between 1 and 200),
  add column pastor_name text check (pastor_name is null or char_length(pastor_name) between 1 and 120),
  add column phone       text check (phone is null or char_length(phone) between 1 and 30),
  add column email       text check (email is null or (char_length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'));

-- A API só altera estas colunas pela política tenants_update_current (igreja da transação)
grant update (address, pastor_name, phone, email) on tenants to ibg_api;
