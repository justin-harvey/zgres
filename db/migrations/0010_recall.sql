-- M3: hybrid recall (doc 02 Query A), ADR-0001 D15.

-- Lexical side of recall. plainto_tsquery ANDs every lexeme, so a natural
-- question ("how do we prevent infinite loops ...") matches almost nothing.
-- Recall ORs the query's lexemes instead and lets ts_rank_cd reward notes
-- that cover more of them. NULL when the query has no lexemes (stopwords).
CREATE FUNCTION zg_recall_tsquery(p_query text) RETURNS tsquery
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT string_agg(
           '''' || replace(replace(lexeme, '\', '\\'), '''', '''''') || '''',
           ' | ' ORDER BY lexeme
         )::tsquery
  FROM unnest(to_tsvector('english'::regconfig, p_query))
$$;

GRANT EXECUTE ON FUNCTION zg_recall_tsquery(text) TO zg_api, zg_worker, zg_admin;

-- Lexical candidates for recall. Under RLS the planner may not use the GIN
-- index for `search_tsv @@ q`, because @@ is not leakproof and so must run
-- after the row-security filter: every visible row gets scanned (about
-- 100 ms at 100k notes). This definer function applies the same read
-- predicate as the atomic_notes read policy (zg_tenant_can_read, migration
-- 0006) explicitly, which lets the index lead. It returns ids and scores
-- only, for active notes the caller could read anyway. If the read policy
-- changes, change this predicate with it (db/tests/recall.test.ts checks
-- tenant isolation).
CREATE FUNCTION zg_recall_lexical(p_query text, p_limit int DEFAULT 50)
RETURNS TABLE (id uuid, score real)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$
  SELECT n.id, ts_rank_cd(n.search_tsv, q.tsq) AS score
  FROM atomic_notes n, (SELECT zg_recall_tsquery(p_query) AS tsq) q
  WHERE n.search_tsv @@ q.tsq
    AND n.status = 'active'
    AND zg_tenant_can_read(n.tenant_id)
  ORDER BY score DESC, n.id
  LIMIT greatest(1, least(p_limit, 200))
$$;
REVOKE EXECUTE ON FUNCTION zg_recall_lexical(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION zg_recall_lexical(text, int) TO zg_api, zg_worker, zg_admin;
