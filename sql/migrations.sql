alter table room add column "roomTitle" text;
alter table room add column "roomDescription" text;
alter table room add column "roomTitleColor" text;

CREATE TABLE IF NOT EXISTS vbrowser_host(
  id bigserial PRIMARY KEY,
  cluster text NOT NULL,
  "hostId" text NOT NULL,
  ip text,
  state text NOT NULL,
  "creationTime" timestamp with time zone NOT NULL,
  "totalCpus" int NOT NULL DEFAULT 0,
  "totalMemMb" int NOT NULL DEFAULT 0,
  image text
);
CREATE UNIQUE INDEX IF NOT EXISTS vbrowser_host_cluster_hostid_idx on vbrowser_host(cluster, "hostId");
CREATE INDEX IF NOT EXISTS vbrowser_host_cluster_state_idx on vbrowser_host(cluster, state);
