CREATE TABLE "device_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"home_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "device_credentials_token_hash_ck" CHECK (length("device_credentials"."token_hash") = 64)
);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "firmware_version" varchar(50);--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "protocol_version" varchar(30);--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "device_credentials" ADD CONSTRAINT "device_credentials_home_device_fk" FOREIGN KEY ("home_id","device_id") REFERENCES "public"."devices"("home_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "device_credentials_token_hash_uq" ON "device_credentials" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "device_credentials_device_idx" ON "device_credentials" USING btree ("home_id","device_id");