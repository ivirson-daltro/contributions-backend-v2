-- =============================================================================
-- Cabeçalho dos documentos: endereço em partes e telefone só com números (RN-1.8)
-- A 20261207120000 criou o endereço em texto livre. Aqui ele passa a ter as mesmas partes do
-- cadastro de membros (CEP, logradouro, número, complemento, bairro, cidade e UF); CEP e telefone
-- guardam só os números e a máscara é aplicada ao exibir.
-- O endereço em texto livre que já tiver sido preenchido vai para o logradouro, para revisão.
-- =============================================================================

alter table tenants
  add column address_zip_code     text check (address_zip_code is null or address_zip_code ~ '^[0-9]{8}$'),
  add column address_street       text check (address_street is null or char_length(address_street) between 1 and 200),
  add column address_number       text check (address_number is null or char_length(address_number) between 1 and 30),
  add column address_complement   text check (address_complement is null or char_length(address_complement) between 1 and 120),
  add column address_neighborhood text check (address_neighborhood is null or char_length(address_neighborhood) between 1 and 120),
  add column address_city         text check (address_city is null or char_length(address_city) between 1 and 120),
  add column address_state        text check (address_state is null or address_state in (
    'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA',
    'PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'));

update tenants set address_street = address where address is not null;
alter table tenants drop column address;

-- Telefone: só números (DDD + 8 ou 9 dígitos); o que não couber nisso é descartado
alter table tenants drop constraint if exists tenants_phone_check;
update tenants set phone = nullif(regexp_replace(phone, '[^0-9]', '', 'g'), '') where phone is not null;
update tenants set phone = null where phone is not null and phone !~ '^[0-9]{10,11}$';
alter table tenants add constraint tenants_phone_check check (phone is null or phone ~ '^[0-9]{10,11}$');

-- A API só altera estas colunas pela política tenants_update_current (igreja da transação)
grant update (
  address_zip_code, address_street, address_number, address_complement, address_neighborhood,
  address_city, address_state
) on tenants to ibg_api;
