-- 0001: required extensions and version gate (doc 02 §1, ADR-0001 D9)
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

DO $$
DECLARE
  v TEXT;
BEGIN
  SELECT extversion INTO v FROM pg_extension WHERE extname = 'vector';
  -- Compare numerically: text comparison says '0.10.0' < '0.8.0'.
  IF string_to_array(v, '.')::int[] < '{0,8,0}'::int[] THEN
    RAISE EXCEPTION 'pgvector >= 0.8.0 is required for iterative HNSW scans, found %', v;
  END IF;
  IF current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION 'PostgreSQL 16+ is required, found %', current_setting('server_version');
  END IF;
END $$;
