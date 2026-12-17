drop policy api_update on qwoop.proposal_votes;
drop policy api_insert on qwoop.proposal_votes;
drop policy api_read on qwoop.proposal_votes;
drop policy api_insert on qwoop.proposal_power;
drop policy api_read on qwoop.proposal_power;
drop policy api_insert on qwoop.proposals;
drop policy api_read on qwoop.proposals;

create policy api_rw on qwoop.proposals for all to qwoop_api using (true) with check (true);
create policy api_rw on qwoop.proposal_power for all to qwoop_api using (true) with check (true);
create policy api_rw on qwoop.proposal_votes for all to qwoop_api using (true) with check (true);

revoke update (option, signed_at, signer, signed_txn, proposal_hash, updated_at) on qwoop.proposal_votes from qwoop_api;
grant update on qwoop.proposals to qwoop_api;
grant update on qwoop.proposal_power to qwoop_api;
grant update on qwoop.proposal_votes to qwoop_api;

drop trigger proposal_votes_check on qwoop.proposal_votes;
drop trigger proposal_power_keep on qwoop.proposal_power;
drop trigger proposals_keep_content on qwoop.proposals;
drop function qwoop.proposal_votes_check();
drop function qwoop.proposal_power_keep();
drop function qwoop.proposals_keep_content();

alter table qwoop.proposal_votes drop column proposal_hash;
alter table qwoop.proposals
  drop column content_hash,
  drop column snapshot_hash,
  drop column cap_wallet_min_power;
