CREATE TABLE "refresh_state" (
	"id" smallint PRIMARY KEY NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "refresh_state_single_row" CHECK ("refresh_state"."id" = 1)
);
