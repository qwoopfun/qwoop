-- Back to 0034: the review queue goes (pending, approved and rejected requests with it; an approved
-- one's proposal stays in qwoop.proposals), and a vote's signed transaction is again at most 4,000
-- characters. A Falcon vote over that is dropped first: the old limit cannot hold it.

drop table qwoop.proposal_requests;
drop function qwoop.proposal_requests_review();

delete from qwoop.proposal_votes where char_length(signed_txn) > 4000;
alter table qwoop.proposal_votes drop constraint proposal_votes_signed_txn_check;
alter table qwoop.proposal_votes add constraint proposal_votes_signed_txn_check check (char_length(signed_txn) <= 4000);
