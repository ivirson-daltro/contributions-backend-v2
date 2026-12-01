alter table attachments
  add column purpose text,
  add constraint attachments_purpose_ck check (purpose is null or purpose in ('CONTRIBUTION', 'EXPENSE', 'PAYABLE', 'PAYMENT'));

alter table attachments drop constraint attachments_owner_ck;
alter table attachments add constraint attachments_owner_ck check (
  status = 'PENDING'
  or (status = 'REMOVED' and num_nonnulls(contribution_id, expense_id, payable_id) = 0)
  or num_nonnulls(contribution_id, expense_id, payable_id) = 1
);

create index attachments_expense_upload_cleanup_idx on attachments (created_at, id)
  where purpose = 'EXPENSE' and status in ('PENDING', 'REMOVED')
    and expense_id is null and contribution_id is null and payable_id is null;

insert into storage.buckets as bucket (id, name, public, file_size_limit)
values ('attachments', 'attachments', false, 26214400)
on conflict (id) do update
  set file_size_limit = least(coalesce(bucket.file_size_limit, excluded.file_size_limit), excluded.file_size_limit);

do $$
begin
  if exists (select 1 from storage.buckets where id = 'attachments' and public) then
    raise exception 'O bucket attachments deve ser privado';
  end if;
end $$;
