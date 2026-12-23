-- This disposable login is for the local Compose example only.
CREATE ROLE city_reader LOGIN PASSWORD 'demo-only-reader';
GRANT SELECT ON city TO city_reader;
