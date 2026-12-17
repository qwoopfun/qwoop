import { type RawBuilder, sql } from 'kysely'

/**
 * The public moderation log's rule, as a condition: a target is hidden when its latest hide/unhide is
 * a hide. `target` is the log's target kind ('launch', 'thesis', ...), `id` the column (as text) that
 * holds the target's id in the query this goes into.
 */
export const notHiddenSql = (target: 'launch' | 'thesis', id: RawBuilder<unknown>) => sql<boolean>`not exists (
    select 1 from qwoop.moderation m where m.target = ${sql.lit(target)} and m.target_id = ${id} and m.action = 'hide'
      and m.created_at = (select max(m2.created_at) from qwoop.moderation m2
                          where m2.target = ${sql.lit(target)} and m2.target_id = ${id} and m2.action in ('hide', 'unhide')))`

/** The same rule for a call (posts aliased p): hidden when the post or its writer is. */
export const notHidden = sql<boolean>`not exists (
    select 1 from qwoop.moderation m where m.action = 'hide'
      and ((m.target = 'post' and m.target_id = p.id::text) or (m.target = 'account' and m.target_id = p.author))
      and m.created_at = (select max(m2.created_at) from qwoop.moderation m2
                          where m2.target = m.target and m2.target_id = m.target_id and m2.action in ('hide', 'unhide')))`
