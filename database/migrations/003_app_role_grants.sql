-- Least-privilege access for the application role used by n8n (aswan_app).
-- The role itself is created by database/init/01-init.sh; skip silently if absent
-- (e.g. when running migrations against a plain test database).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aswan_app') THEN
    GRANT USAGE ON SCHEMA aswan TO aswan_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA aswan TO aswan_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA aswan TO aswan_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA aswan TO aswan_app;
    REVOKE INSERT, UPDATE, DELETE ON aswan.schema_migrations FROM aswan_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA aswan GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aswan_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA aswan GRANT USAGE, SELECT ON SEQUENCES TO aswan_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA aswan GRANT EXECUTE ON FUNCTIONS TO aswan_app;
  END IF;
END $$;
