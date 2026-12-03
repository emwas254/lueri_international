-- Distance-based pricing engine (additive). Does NOT touch get_delivery_price, bookings, payments or any existing policy.
-- Service-role only: RLS enabled with no policies, and anon/authenticated have no grants.

create table if not exists public.pricing_config (
  id         integer primary key default 1 check (id = 1),
  config     jsonb not null default '{}'::jsonb,   -- overrides merged over DEFAULT_CONFIG in pricing-engine.ts
  updated_at timestamptz not null default now(),
  updated_by uuid
);
comment on table public.pricing_config is
  'Single-row override of pricing assumptions (fuelPerLitre, riderRatePerHr, targetMargin ...). Update fuelPerLitre after each EPRA review (~14th of the month).';
insert into public.pricing_config (id, config) values (1, '{}'::jsonb) on conflict (id) do nothing;

create table if not exists public.distance_quotes (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  pickup_lat  double precision not null,
  pickup_lng  double precision not null,
  drop_lat    double precision not null,
  drop_lng    double precision not null,
  service     text not null default 'standard' check (service in ('standard','express','scheduled')),
  inputs      jsonb not null,
  legs        jsonb not null,
  quote       jsonb not null,                       -- full breakdown, staff only, never sent to customers
  price_kes   integer,                              -- null when decision is review or decline
  decision    text not null check (decision in ('auto','review','decline')),
  estimated   boolean not null default false,       -- true when routing API failed and straight-line x circuity was used
  booking_id  uuid                                  -- set when a booking consumes the quote (no FK on purpose: additive migration)
);
create index if not exists distance_quotes_expires_idx on public.distance_quotes (expires_at);
create index if not exists distance_quotes_booking_idx on public.distance_quotes (booking_id) where booking_id is not null;

-- Learning loop: record what each job really cost so the assumptions can be recalibrated after ~50 jobs.
create table if not exists public.cost_actuals (
  id             uuid primary key default gen_random_uuid(),
  recorded_at    timestamptz not null default now(),
  quote_id       uuid references public.distance_quotes(id) on delete set null,
  booking_id     uuid,
  actual_km      numeric(7,1),
  actual_minutes integer,
  fuel_kes       integer,
  extras_kes     integer,
  rider_paid_kes integer,
  notes          text
);
create index if not exists cost_actuals_quote_idx on public.cost_actuals (quote_id);

alter table public.pricing_config  enable row level security;
alter table public.distance_quotes enable row level security;
alter table public.cost_actuals    enable row level security;
revoke all on table public.pricing_config, public.distance_quotes, public.cost_actuals from anon, authenticated;
