-- Base de données de l'agent IA WhatsApp (Supabase / PostgreSQL).
-- À exécuter une fois dans Supabase : SQL Editor > New query > coller ce fichier > Run.
-- Peut être relancé sans risque (aucune donnée n'est effacée).

create table if not exists kv (
  key text primary key,
  value jsonb not null
);

create table if not exists contacts (
  phone text primary key,
  name text not null default '',
  stage text not null default 'nouveau',
  summary text not null default '',
  bot_active boolean not null default true,
  unread integer not null default 0,
  needs_human text not null default '',
  last_error text not null default '',
  last_inbound_voice boolean not null default false,
  last_provider text not null default '',
  last_client_at bigint not null default 0,
  last_reply_at bigint not null default 0,
  lock_until bigint not null default 0,
  human_until bigint not null default 0,   -- l'agent attend jusqu'à cette heure (vous écrivez / avez repris la main)
  last_admin_at bigint not null default 0, -- dernier message envoyé par vous (0 = l'agent a la main)
  created_at bigint not null,
  updated_at bigint not null
);
create index if not exists contacts_updated on contacts (updated_at desc);

create table if not exists messages (
  id bigserial primary key,
  phone text not null references contacts(phone) on delete cascade,
  role text not null,            -- user | assistant
  source text not null,          -- client | bot | admin | relance
  text text not null,
  voice boolean not null default false,
  external_id text,
  media_id text not null default '',  -- photo envoyée par le client, ou lien de la photo/vidéo envoyée
  reply_to bigint not null default 0,  -- message du client auquel l'agent répondait
  ts bigint not null
);
create index if not exists messages_phone_ts on messages (phone, ts);
create unique index if not exists messages_external on messages (external_id) where external_id is not null and external_id <> '';

create table if not exists orders (
  id text primary key,
  phone text not null,
  customer_name text not null default '',
  address text not null default '',
  items jsonb not null,
  total double precision,
  currency text not null default '',
  notes text not null default '',
  status text not null default 'nouvelle',
  created_at bigint not null
);
create index if not exists orders_phone on orders (phone);

create table if not exists followups (
  id bigserial primary key,
  phone text not null references contacts(phone) on delete cascade,
  due_at bigint not null,
  reason text not null,
  kind text not null,            -- promesse | sans_date | silence
  status text not null default 'prévue', -- prévue | envoi | envoyée | annulée | échec
  created_at bigint not null,
  sent_at bigint,
  answered boolean not null default false,
  message text not null default '',
  error text not null default ''
);
create index if not exists followups_due on followups (status, due_at);

create table if not exists knowledge (
  id bigserial primary key,
  question text not null,
  answer text not null,
  status text not null default 'proposée', -- proposée | validée
  origin text not null default '',
  count integer not null default 1,
  phone text not null default '',
  created_at bigint not null,
  updated_at bigint not null
);

-- Vocaux générés par l'agent (servis à WhatsApp)
create table if not exists media (
  id text primary key,
  mime text not null,
  data bytea not null,
  created_at bigint not null
);

-- Connexion : codes, défis biométriques, limitation des tentatives
create table if not exists auth_state (
  key text primary key,
  value jsonb not null,
  expires_at bigint not null
);
create table if not exists auth_attempts (
  key text not null,
  at bigint not null
);
create index if not exists auth_attempts_key on auth_attempts (key, at);

-- Mises à jour (sans effet si les colonnes existent déjà ; l'application les ajoute aussi toute seule)
alter table contacts add column if not exists human_until bigint not null default 0;
alter table contacts add column if not exists last_admin_at bigint not null default 0;
alter table messages add column if not exists media_id text not null default '';
alter table messages add column if not exists reply_to bigint not null default 0;

-- Sécurité : seul le serveur (connexion directe à la base) accède aux données.
-- La sécurité au niveau des lignes est activée sans aucune règle : l'API publique de Supabase ne voit rien.
alter table kv enable row level security;
alter table contacts enable row level security;
alter table messages enable row level security;
alter table orders enable row level security;
alter table followups enable row level security;
alter table knowledge enable row level security;
alter table media enable row level security;
alter table auth_state enable row level security;
alter table auth_attempts enable row level security;
