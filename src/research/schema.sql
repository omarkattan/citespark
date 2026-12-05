CREATE SCHEMA IF NOT EXISTS gcc_research;
CREATE TABLE IF NOT EXISTS gcc_research.panel_reviews (
 id bigserial PRIMARY KEY, digest text NOT NULL, intent text NOT NULL, language text NOT NULL CHECK(language IN ('en','ar')), approved boolean NOT NULL, reviewer integer NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gcc_research.observations (
 id bigserial PRIMARY KEY, digest text NOT NULL, intent text NOT NULL, market text NOT NULL, lang text NOT NULL, engine text NOT NULL, period integer NOT NULL, rep integer NOT NULL,
 prompt text NOT NULL, model text NOT NULL, config jsonb NOT NULL, ceiling integer NOT NULL CHECK(ceiling>0), status text NOT NULL DEFAULT 'reserved',
 request jsonb, receipt jsonb, answer text, error text, evidence jsonb, actual integer CHECK(actual>=0), collected_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(digest,intent,market,lang,engine,period,rep)
);
CREATE TABLE IF NOT EXISTS gcc_research.evaluations (
 id bigserial PRIMARY KEY, observation bigint NOT NULL REFERENCES gcc_research.observations, data jsonb NOT NULL, reviewer integer NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gcc_research.reports (
 id bigserial PRIMARY KEY, kind text NOT NULL, document jsonb NOT NULL, reviewer integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gcc_research.report_reviews (
 id bigserial PRIMARY KEY, report bigint NOT NULL REFERENCES gcc_research.reports, reviewer integer NOT NULL,
 decision text NOT NULL CHECK(decision IN ('approved','revise')), note text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now()
);
