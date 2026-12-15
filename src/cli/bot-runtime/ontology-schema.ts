export const ontologySchema = `PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS ontology_record (
  bot_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version >= 1),
  key_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('Claim','Event','Link')),
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object_ref TEXT NOT NULL,
  scope_ref TEXT NOT NULL,
  summary TEXT NOT NULL CHECK(length(summary) <= 500),
  state TEXT NOT NULL CHECK(state IN ('active','disputed','stale','revoked')),
  reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(bot_id,id,version),
  UNIQUE(bot_id,key_hash,version),
  CHECK((kind='Claim' AND predicate='demonstrated') OR (kind='Event' AND predicate='participated_in') OR (kind='Link' AND predicate='relevant_to')),
  CHECK(state <> 'revoked' OR summary='')
);
CREATE INDEX IF NOT EXISTS ontology_subject ON ontology_record(bot_id,subject,predicate,scope_ref);
CREATE INDEX IF NOT EXISTS ontology_object ON ontology_record(bot_id,object_ref,predicate,scope_ref);
CREATE TABLE IF NOT EXISTS ontology_evidence (
  bot_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  source_ref TEXT NOT NULL,
  source_version TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('support','counter')),
  PRIMARY KEY(bot_id,record_id,version,source_ref,source_version),
  FOREIGN KEY(bot_id,record_id,version) REFERENCES ontology_record(bot_id,id,version) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ontology_source ON ontology_evidence(bot_id,source_ref,source_version);
CREATE TABLE IF NOT EXISTS ontology_receipt (
  bot_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(bot_id,request_id),
  FOREIGN KEY(bot_id,record_id,version) REFERENCES ontology_record(bot_id,id,version) ON DELETE CASCADE
);
CREATE VIEW IF NOT EXISTS ontology_latest AS
SELECT r.* FROM ontology_record r
WHERE NOT EXISTS (
  SELECT 1 FROM ontology_record n
  WHERE n.bot_id=r.bot_id AND n.id=r.id AND n.version>r.version
);
CREATE VIEW IF NOT EXISTS ontology_active AS
SELECT * FROM ontology_latest WHERE state='active';
CREATE TABLE IF NOT EXISTS ontology_anchor(
  bot_id TEXT NOT NULL, ref TEXT NOT NULL, input_id TEXT NOT NULL,
  PRIMARY KEY(bot_id,ref)
);
CREATE INDEX IF NOT EXISTS ontology_input ON ontology_anchor(bot_id,input_id);
CREATE TABLE IF NOT EXISTS ontology_suppressed(
  bot_id TEXT NOT NULL, key_hash TEXT NOT NULL, PRIMARY KEY(bot_id,key_hash)
);
CREATE TABLE IF NOT EXISTS ontology_private(
  bot_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(bot_id,id)
);
CREATE TABLE IF NOT EXISTS ontology_purge_receipt(
  bot_id TEXT NOT NULL,request_hash TEXT NOT NULL,payload_hash TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(bot_id,request_hash)
);
`
