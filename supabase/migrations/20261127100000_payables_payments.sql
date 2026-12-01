alter table tenant_settings
  add column require_payment_receipt boolean not null default true;

alter table payables add column generation_start_date date;
update payables set generation_start_date = start_date;

alter table payable_occurrences
  add column description_snapshot text,
  add column category_id_snapshot uuid,
  add column notes_snapshot text,
  add constraint payable_occ_category_fk foreign key (tenant_id, category_id_snapshot)
    references expense_categories (tenant_id, id);

update payable_occurrences o
   set description_snapshot = p.description, category_id_snapshot = p.category_id,
       notes_snapshot = p.notes
  from payables p
 where p.tenant_id = o.tenant_id and p.id = o.payable_id;

create index attachments_payables_cleanup_idx on attachments (created_at, id)
  where purpose in ('PAYABLE', 'PAYMENT') and status in ('PENDING', 'REMOVED')
    and expense_id is null and contribution_id is null and payable_id is null;
